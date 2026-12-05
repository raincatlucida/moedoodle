import { randomInt, randomUUID, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WebSocket } from 'ws'
import type { BoardEvent } from '../shared/board.js'
import type { RoomGamePluginMember, RoomGamePluginView } from '../shared/game-plugins.js'
import { bundledGamePlugins, hasMinigameRuntime, isGuessRoomMode, isMinigame, type MinigamePlayer, type MinigameReplayStep, type MinigameResult } from '../shared/minigames.js'
import type { ChatLine, Command, Mark, Player, RoomConfig, RoomEditableConfig, RoomEvent, RoomOptions, RoomState, RoomSummary, RoomVoteState, RoomWordbank, RoomWordbankSummary, RoundAction, User, VoiceMember, VoteKind } from '../shared/protocol.js'
import { minimumReviewMarks } from '../shared/review-posts.js'
import { normalizeWord, validatePrivateWords, type RoomGamePluginCommand } from '../shared/validation.js'
import { RoomBoards, type BoardKey } from './boards/room-boards.js'
import { isBoardGame, normalizeRoomGameConfig, openBoardGame, openGuessGame } from './plugins/games/bundled/index.js'
import type { GuessGameDriver, MinigameDriver } from './plugins/games/bundled/minigame-driver.js'
import { PluginError } from './plugin-archive.js'
import { RoomGamePlugin, type RoomGamePluginSettlement } from './plugins/games/installed/room-game.js'
import type { Store } from './store.js'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const gracePeriod = 45_000
const choiceDuration = 5_000
const revealDuration = 5_000
const choiceCount = 4
const unavailableRoundAction: Record<RoundAction, string> = {
  skip: '当前没有进行中的回合',
  restart: '当前无法重开',
  reroll: '当前阶段无法换题',
  end: '当前阶段无法结束对局',
}

type RoomCommand = Exclude<Command, { type: 'join' }>
export interface AiDrawingContext { roundKey: string; prompt?: string; board: BoardKey }
export function isRoomGamePluginCommand(command: RoomCommand): command is RoomGamePluginCommand {
  return command.type.startsWith('room-game-plugin-')
}

type RevealTransition = 'advance' | 'reroll' | 'restart' | 'finish'
interface Question { word: string; aliases: string[]; category?: string }
const guessMinPlayers = (mode: RoomConfig['mode']) => hasMinigameRuntime(mode, 'guess') ? bundledGamePlugins[mode].minPlayers : 2
const isFreeDrawMode = (mode: RoomConfig['mode']) => mode === 'together' || mode === 'host'

function requireRoomGameAvailable(mode: RoomConfig['mode'], store: Store) {
  if (isMinigame(mode) && !store.bundledGames.isEnabled(mode)) {
    throw new PluginError(409, 'bundled_game_disabled', `「${bundledGamePlugins[mode].name}」已停用`)
  }
}

function questions(config: RoomConfig, store: Store) {
  validatePrivateWords(config)
  const defaults = config.wordSource === 'private' ? [] : store.words(config.category)
  if (config.wordSource !== 'private' && !defaults.length) throw new Error('题库分类不存在或为空')
  const entries: Question[] = config.wordSource === 'default' ? defaults : [...config.privateWords, ...defaults]
  const byAnswer = new Map<string, Question>()
  for (const entry of entries) {
    const answer = normalizeWord(entry.word)
    if (!byAnswer.has(answer)) byAnswer.set(answer, entry)
  }
  return [...byAnswer.values()]
}

function minigameWords(config: RoomConfig, store: Store) {
  return questions({ ...config, wordSource: 'default', privateWords: [] }, store)
}

function summarizeWordbank({ category, wordSource, privateWords }: RoomWordbank): RoomWordbankSummary {
  return { category, wordSource, privateWordCount: privateWords.length }
}

interface Member extends Player {
  role: User['role']
  socket?: WebSocket
  disconnectedAt?: number
  muted: boolean
}

interface VoteEntry {
  key: string
  kind: VoteKind
  targetId?: string
  targetName?: string
  wordbank?: RoomWordbank
  initiatorId: string
  voters: Set<string>
}

export function sendRaw(socket: WebSocket, payload: string, ephemeral = false) {
  if (socket.readyState !== socket.OPEN) return
  if (socket.bufferedAmount > 1_048_576) {
    try { socket.terminate() } catch {}
    return
  }
  if (ephemeral && socket.bufferedAmount > 256_000) return
  try {
    socket.send(payload, error => {
      if (error) {
        try { socket.terminate() } catch {}
      }
    })
  } catch {
    try { socket.terminate() } catch {}
  }
}

// 笔迹点是画布增量，漏掉任何一帧都会让接收端的画布不完整。
function canDrop(event: RoomEvent) { return event.type === 'guess-feedback' }

export function send(socket: WebSocket, event: RoomEvent) {
  sendRaw(socket, JSON.stringify(event), canDrop(event))
}

export class Room {
  private readonly members = new Map<string, Member>()
  private readonly voice = new Map<string, VoiceMember>()
  private readonly boards = new RoomBoards(
    (event, key) => this.broadcastBoard(event, key),
    (actor, stroke) => this.store.stats.recordOnline(actor, stroke),
  )
  private minigame?: MinigameDriver
  private gamePlugin?: RoomGamePlugin
  private replayId?: string
  private guessGame?: GuessGameDriver
  private readonly messages: ChatLine[] = []
  private readonly votes = new Map<string, VoteEntry>()
  private activeVoteKey: string | null = null
  private readonly playedWords = new Set<string>()
  private readonly removed = new Map<string, string>()
  private roundPlayers: string[] = []
  private nextArtistIndex = 0
  private phase: RoomState['phase'] = 'lobby'
  private deadline: number | null = null
  private round = 0
  private completedRounds = 0
  private waitingForReconnect = false
  private artist: string | null = null
  private word: Question | null = null
  private choices: Question[] = []
  private choiceSetId = 0
  private aiBoardRevision = 0
  private readonly correctPlayers = new Map<string, Pick<Player, 'id' | 'name'>>()
  private afterReveal: RevealTransition = 'advance'
  private flowers = new Set<string>()
  private halfGuessed = new Set<string>()
  private gameWords: Question[] = []
  private excludedChoiceWord?: string
  private fixedArtist: string | null = null
  private hintLevel = 0
  private wordHintAt = 0
  private chatId = 0
  private lastArchived = ''
  private host: string
  private options: RoomConfig
  private password: Buffer | null
  private readonly salt = randomBytes(12)
  private readonly createdAt = Date.now()
  private lastActivityAt = this.createdAt

  constructor(
    readonly id: string,
    { password, ...options }: RoomOptions,
    host: User,
    private readonly store: Store,
    private readonly idleTimeoutMs = 30 * 60 * 1000,
    private readonly gamePluginSettlements = new RoomGamePluginSettlements(store.stats.games),
  ) {
    this.host = host.id
    this.options = normalizeRoomGameConfig(options)
    this.password = this.hashPassword(password)
    this.members.set(host.id, this.newMember(host))
  }

  rename(id: string, name: string) {
    const member = this.members.get(id)
    if (!member) return
    const playerNameChanged = member.name !== name
    member.name = name
    const voiceMember = this.voice.get(id)
    const voiceChanged = Boolean(voiceMember && voiceMember.name !== name)
    if (voiceMember) voiceMember.name = name
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
    if (playerNameChanged && this.gamePlugin) this.broadcastGamePlugin(Date.now())
  }

  syncUser(user: Pick<User, 'id' | 'name' | 'avatarEmoji' | 'avatarColor' | 'showOnline'>) {
    const member = this.members.get(user.id)
    if (!member) return
    const playerNameChanged = member.name !== user.name
    member.name = user.name
    if (user.avatarEmoji !== undefined) member.avatarEmoji = user.avatarEmoji
    if (user.avatarColor !== undefined) member.avatarColor = user.avatarColor
    if (user.showOnline !== undefined) member.showOnline = user.showOnline
    const voiceMember = this.voice.get(user.id)
    const voiceChanged = Boolean(voiceMember && voiceMember.name !== user.name)
    if (voiceMember) voiceMember.name = user.name
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
    if (playerNameChanged && this.gamePlugin) this.broadcastGamePlugin(Date.now())
  }

  canModerate(user: Pick<User, 'id' | 'role'>) { return user.id === this.host || user.role === 'admin' }

  *guestAccountIds() {
    for (const member of this.members.values()) if (member.role === 'guest') yield member.id
  }

  config(): RoomEditableConfig {
    return { ...this.options, hasPassword: this.password !== null }
  }

  remapWordCategory(source: string, target: string) {
    const changedPool = this.options.category === source
    if (changedPool) {
      this.options = { ...this.options, category: target }
      if (isGuessRoomMode(this.options.mode) && this.options.wordSource !== 'private' && this.gameWords.length) {
        // Keep the current offer and answer; only refresh the pool used for subsequent offers.
        this.gameWords = questions(this.options, this.store)
      }
    }
    const vote = this.votes.get('wordbank')
    const changedVote = vote?.wordbank?.category === source
    if (changedVote && vote?.wordbank) vote.wordbank = { ...vote.wordbank, category: target }
    if (changedPool || changedVote) this.broadcastStates()
    return changedPool || changedVote
  }

  updateConfig({ password, ...config }: RoomConfig & { password?: string }): RoomEditableConfig {
    if (this.options.mode !== config.mode) {
      this.requireNoGamePlugin()
      requireRoomGameAvailable(config.mode, this.store)
    }
    if (!['lobby', 'finished'].includes(this.phase)) throw new Error('对局进行中，暂不能修改规则')
    if (config.capacity < this.members.size) throw new Error('人数上限不能低于已占用名额')
    config = normalizeRoomGameConfig(config)
    if (isGuessRoomMode(config.mode)) questions(config, this.store)
    else if (isMinigame(config.mode)) minigameWords(config, this.store)
    else validatePrivateWords(config)
    this.lastActivityAt = Date.now()
    if (password !== undefined) this.password = this.hashPassword(password)
    if (this.options.mode !== config.mode) {
      this.phase = 'lobby'
      this.minigame = undefined
      this.guessGame = undefined
      this.replayId = undefined
      this.boards.discardPrivate()
      this.artist = null
      this.word = null
      this.round = 0
      this.completedRounds = 0
      this.deadline = null
      this.choices = []
      this.correctPlayers.clear()
      this.afterReveal = 'advance'
      this.hintLevel = 0
      this.flowers.clear()
      this.halfGuessed.clear()
      this.playedWords.clear()
      this.votes.clear()
      this.activeVoteKey = null
      for (const member of this.members.values()) {
        this.boards.finish(member.id)
        member.score = 0
        member.guessed = false
      }
    }
    this.clearVote('wordbank')
    const changedMode = this.options.mode !== config.mode
    this.options = config
    if (changedMode) {
      this.aiBoardRevision++
      this.closeGamePlugin()
      this.boards.resetMain()
    }
    this.broadcastStates()
    return this.config()
  }

  private hashPassword(password: string) {
    return password ? scryptSync(password, this.salt, 32, { N: 1024 }) : null
  }

  summary(): RoomSummary {
    const mode = this.options.mode
    const minigame = isMinigame(mode)
    return { id: this.id, title: this.options.title, mode, count: this.members.size,
      capacity: this.options.capacity, locked: this.password !== null, visibility: this.options.visibility,
      ...(minigame ? { minigameEnabled: this.store.bundledGames.isEnabled(mode) } : {}),
      ...((minigame || mode === 'guess')
        && this.phase !== 'lobby' && this.phase !== 'finished' ? { inProgress: true } : {}) }
  }

  onlineCount() {
    let count = 0
    for (const member of this.members.values()) if (member.online) count++
    return count
  }

  verifyJoin(user: string, password: string) {
    const removal = this.removed.get(user)
    if (removal) return { status: 403, error: removal }
    if (this.members.has(user)) return
    if (this.password && !timingSafeEqual(this.password, scryptSync(password, this.salt, 32, { N: 1024 }))) {
      return { status: 403, error: '画室密码不正确' }
    }
    if (this.members.size >= this.options.capacity) return { status: 409, error: '画室已满' }
  }

  join(user: User, password: string, socket: WebSocket, resume = false) {
    const now = Date.now()
    const reserved = this.members.get(user.id)
    if (resume && (!reserved || reserved.disconnectedAt !== undefined && now - reserved.disconnectedAt >= gracePeriod)) {
      throw new Error('重连窗口已结束，请重新加入画室')
    }
    const failure = this.verifyJoin(user.id, password)
    if (failure) throw new Error(failure.error)
    this.lastActivityAt = now
    let member = reserved
    const rosterChanged = !member?.online || member.name !== user.name
    if (!member) {
      member = this.newMember(user)
      this.members.set(user.id, member)
      if (!this.members.has(this.host)) this.host = user.id
    } else {
      member.name = user.name
      member.role = user.role
      if (user.avatarEmoji !== undefined) member.avatarEmoji = user.avatarEmoji
      if (user.avatarColor !== undefined) member.avatarColor = user.avatarColor
      if (user.showOnline !== undefined) member.showOnline = user.showOnline
    }
    let voiceRemoved = false
    if (member.socket && member.socket !== socket) {
      this.boards.finish(member.id)
      voiceRemoved = this.voice.delete(user.id)
      member.socket.close(4001, 'replaced')
    }
    member.socket = socket
    member.online = true
    member.disconnectedAt = undefined
    const roundScore = this.guessGame?.participants.find(player => player.id === user.id)
    if (roundScore) member.score = roundScore.score
    this.syncBoard(member, true)
    for (const line of this.messages) send(socket, { type: 'message', line })
    if (this.waitingForReconnect) this.advance(now)
    else this.broadcastStates()
    if (voiceRemoved) this.broadcastVoiceState()
    const game = this.gamePlugin
    if (game && (game.tick(now) || rosterChanged)) this.broadcastGamePlugin(now)
    else send(socket, { type: 'room-game-plugin', game: game?.view(user.id, this.gamePluginMembers(), now) ?? null })
  }

  disconnect(id: string, socket: WebSocket) {
    const member = this.members.get(id)
    if (member?.socket !== socket) return
    this.boards.finish(member.id)
    member.socket = undefined
    member.online = false
    const now = Date.now()
    member.disconnectedAt = now
    const voiceChanged = this.voice.delete(id)
    for (const entry of this.votes.values()) entry.voters.delete(id)
    this.reconcileVotes()
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
    if (this.gamePlugin) {
      this.gamePlugin.tick(now)
      this.broadcastGamePlugin(now)
    }
  }

  announce(message: string) { this.say(message) }

  close(message: string) {
    const now = Date.now()
    this.finishMinigame(now)
    this.closeGamePlugin(now, false)
    for (const member of this.members.values()) {
      if (!member.socket) continue
      send(member.socket, { type: 'closed', message })
      try { member.socket.close(4003, 'room closed') } catch {}
    }
    this.voice.clear()
    this.votes.clear()
    this.activeVoteKey = null
    this.boards.dispose()
    this.messages.length = 0
    this.choices = []
    this.correctPlayers.clear()
    this.gameWords = []
    this.excludedChoiceWord = undefined
    this.playedWords.clear()
    this.flowers.clear()
    this.halfGuessed.clear()
    this.members.clear()
  }

  remove(id: string, message: string) {
    const member = this.members.get(id)
    if (!member) return
    this.boards.forget(id)
    this.members.delete(id)
    const minigameId = this.minigame?.id ?? this.guessGame?.id
    if (minigameId && this.phase !== 'finished') {
      this.recordMinigameStats(() => this.store.stats.games.leave(minigameId, id))
    }
    if (this.guessGame && this.phase !== 'finished' && this.roundPlayers.includes(id)) this.guessGame.remove(id)
    const voiceChanged = this.voice.delete(id)
    if (member.socket) {
      send(member.socket, { type: 'closed', message })
      try { member.socket.close(4003, 'removed') } catch {}
    }
    for (const prefix of ['kick', 'mute', 'unmute']) {
      const targetKey = `${prefix}:${id}`
      this.votes.delete(targetKey)
      if (this.activeVoteKey === targetKey) this.activeVoteKey = null
    }
    for (const entry of this.votes.values()) entry.voters.delete(id)
    if (this.host === id && this.members.size) {
      let successorId: string | undefined
      for (const player of this.members.values()) {
        if (player.online) { successorId = player.id; break }
      }
      this.host = successorId ?? this.members.keys().next().value!
    }
    if (this.minigame && this.minigame.phase !== 'finished') {
      const now = Date.now()
      if (this.minigame.deadline !== null && now >= this.minigame.deadline) {
        for (const participant of this.members.values()) this.boards.finish(participant.id)
      }
      this.minigame.remove(id, now)
      if (!this.members.size && this.minigame.deadline !== null) this.finishMinigame(now)
      else this.syncMinigame(now)
    } else if (this.guessGame && !this.replayId && !this.members.size) {
      this.finishMinigame(Date.now())
    } else if (this.artist === id && this.phase === 'drawing') {
      this.reveal(Date.now(), 'advance', member.name)
    } else if (this.artist === id && this.phase === 'choosing') {
      this.archiveGuessGame('left', member.name)
      this.round--
      this.advance(Date.now())
    } else if (this.waitingForReconnect) {
      this.advance(Date.now())
    } else {
      const executed = this.reconcileVotes()
      if (!executed) this.broadcastStates()
    }
    if (voiceChanged) this.broadcastVoiceState()
    const game = this.gamePlugin
    if (game) {
      const now = Date.now()
      game.tick(now)
      const wasPlaying = game.phase === 'question' || game.phase === 'reveal'
      if (game.remove(id, now) && wasPlaying) {
        this.recordMinigameStats(() => this.store.stats.games.leave(game.id, id))
      }
      this.broadcastGamePlugin(now)
    }
  }

  tick(now: number) {
    for (const member of this.members.values()) {
      if (member.disconnectedAt !== undefined && now - member.disconnectedAt >= gracePeriod) {
        this.remove(member.id, '重连窗口已结束')
      }
    }
    let allOfflineNeverConnected = true
    for (const member of this.members.values()) {
      if (member.online || member.disconnectedAt !== undefined) {
        allOfflineNeverConnected = false
        break
      }
    }
    if (!this.members.size || (now - this.createdAt > gracePeriod && allOfflineNeverConnected)) return false
    if (this.idleTimeoutMs > 0 && now - this.lastActivityAt >= this.idleTimeoutMs) {
      this.close('画室长时间未活动，已自动关闭')
      return false
    }
    if (this.gamePlugin?.tick(now)) this.broadcastGamePlugin(now)
    if (this.minigame) {
      if (this.minigame.deadline !== null && now >= this.minigame.deadline) {
        for (const member of this.members.values()) this.boards.finish(member.id)
        this.minigame.tick(now)
        this.syncMinigame(now)
      }
      return true
    }
    if (this.deadline !== null && now >= this.deadline) {
      if (this.phase === 'choosing') this.offerChoices(now, this.choices)
      else if (this.phase === 'drawing') this.reveal(now)
      else if (this.phase === 'reveal') this.finishReveal(now)
    } else if (this.phase === 'drawing' && this.deadline !== null && this.options.hints === 'automatic') {
      if (now >= this.wordHintAt && this.hintLevel === 0) this.hint(1)
      else if (this.deadline - now <= 15_000 && this.hintLevel === 1) this.hint(2)
    }
    return true
  }

  command(id: string, socket: WebSocket, command: RoomCommand) {
    const member = this.members.get(id)
    if (member?.socket !== socket) throw new Error('请重新加入房间')
    const now = Date.now()
    this.lastActivityAt = now
    const choicesExpired = this.phase === 'choosing' && this.deadline !== null && now >= this.deadline
    if (this.deadline !== null && now >= this.deadline) this.tick(now)
    if (member.socket !== socket || !this.members.has(id)) throw new Error('请重新加入房间')
    if (command.type === 'leave') return this.remove(id, '已离开画室')
    if (isRoomGamePluginCommand(command)) return this.commandGamePlugin(member, command, now)
    if (command.type === 'minigame-action') {
      if (this.minigame) {
        const view = this.minigame.view(id)
        if (command.action === 'submit' && view.task === 'draw' && view.stepId === command.stepId) this.boards.finish(member.id)
        this.minigame.submit(id, command, now)
        return this.syncMinigame(now)
      }
      if (this.guessGame && command.action === 'guess' && command.text && command.stepId === this.guessGameStepId()) {
        return this.submitGuessGameAnswer(member, command.text, now)
      }
      throw new Error('当前无法提交，请确认本轮任务')
    }
    if (command.type === 'choose') {
      if (this.phase !== 'choosing' || id !== this.artist || !this.choices[command.index]) throw new Error('当前无法选择该题目')
      if (choicesExpired || (command.choiceSetId !== undefined && command.choiceSetId !== this.choiceSetId)) {
        throw new Error('题目已刷新，请重新选择')
      }
      return this.beginDrawing(command.index, now)
    }
    if (command.type === 'chat') {
      if (this.minigamePrivacy()) throw new Error('当前阶段暂停聊天')
      return this.chat(member, command.text)
    }
    if (command.type === 'vote') {
      const kind = command.action ?? command.kind
      if (!kind) throw new Error('请指定投票类型')
      return this.vote(member, kind, command.target ?? command.targetId)
    }
    if (command.type === 'host-mute') return this.hostMute(member, command.target, command.muted)
    if (command.type === 'host-kick') return this.hostKick(member, command.target)
    if (command.type === 'host-round-action') {
      if (!this.canModerate(member)) throw new Error('只有房主或管理员可以直接调整对局')
      if (this.minigame && command.action === 'end' && this.minigame.phase !== 'finished') return this.finishMinigame(now)
      this.requireRoundAction(command.action)
      this.clearVote(command.action)
      return this.applyRoundAction(command.action, member.id === this.host ? '房主' : '管理员')
    }
    if (command.type === 'wordbank') {
      const { category, wordSource, privateWords } = command
      return this.proposeWordbank(member, { category, wordSource, privateWords })
    }
    if (command.type === 'hint') {
      if (isGuessRoomMode(this.options.mode) && this.phase === 'drawing' && this.options.hints !== 'off' && this.hintLevel < 2) {
        const maximum = this.options.hints === 'manual' ? 2 : 1
        if (this.hintLevel < maximum) this.hint(this.hintLevel + 1)
      }
      return
    }
    if (command.type === 'toggle-host-draw') {
      if (id !== this.host || !isFreeDrawMode(this.options.mode)) throw new Error('只有自由画室的房主可以切换权限')
      const mode = this.options.mode === 'host' ? 'together' : 'host'
      for (const participant of this.members.values()) this.boards.finish(participant.id)
      this.options = { ...this.options, mode }
      this.aiBoardRevision++
      this.broadcastStates()
      return
    }
    if (command.type === 'flower') {
      if (this.options.mode === 'guess' && this.artist && this.artist !== id && this.phase === 'drawing' && !this.flowers.has(id)) {
        this.flowers.add(id)
        this.recordRanking(this.artist, 0, 1)
        this.say(`${member.name} 送出一朵小红花 🌸`)
      }
      return
    }
    if (command.type === 'start') {
      if (id !== this.host || isFreeDrawMode(this.options.mode) || !['lobby', 'finished'].includes(this.phase)) {
        throw new Error('当前无法开始游戏')
      }
      requireRoomGameAvailable(this.options.mode, this.store)
      if (isGuessRoomMode(this.options.mode)) this.start()
      else this.startMinigame(now)
      return
    }
    if (command.type === 'voice-join') {
      if (this.minigamePrivacy()) throw new Error('当前阶段暂停语音')
      if (!this.voice.has(id)) {
        this.voice.set(id, { id, name: member.name, muted: Boolean(member.muted || command.muted), speaking: false })
        this.broadcastVoiceState()
      } else {
        send(socket, { type: 'voice-state', members: this.voiceMembers() })
      }
      return
    }
    if (command.type === 'voice-leave') {
      if (this.voice.delete(id)) this.broadcastVoiceState()
      return
    }
    if (command.type === 'voice-mute') {
      const voiceMember = this.voice.get(id)
      if (!voiceMember) return
      if (member.muted && !command.muted) {
        const changed = !voiceMember.muted || voiceMember.speaking
        voiceMember.muted = true
        voiceMember.speaking = false
        if (changed) this.broadcastVoiceState()
        throw new Error('你已被禁言，暂时无法开麦')
      }
      const nextMuted = member.muted ? true : command.muted
      const nextSpeaking = nextMuted ? false : voiceMember.speaking
      if (voiceMember.muted !== nextMuted || voiceMember.speaking !== nextSpeaking) {
        voiceMember.muted = nextMuted
        voiceMember.speaking = nextSpeaking
        this.broadcastVoiceState()
      }
      return
    }
    if (command.type === 'voice-speaking') {
      const voiceMember = this.voice.get(id)
      if (!voiceMember) return
      const nextSpeaking = (member.muted || voiceMember.muted) ? false : command.speaking
      if (voiceMember.speaking !== nextSpeaking) {
        voiceMember.speaking = nextSpeaking
        this.broadcastVoiceState()
      }
      return
    }
    if (command.type === 'voice-signal') {
      if (this.minigamePrivacy()) throw new Error('当前阶段暂停语音')
      if (!this.voice.has(id)) throw new Error('请先加入语音频道')
      if (command.to === id || !this.voice.has(command.to)) return
      const target = this.members.get(command.to)
      if (target?.socket) send(target.socket, { type: 'voice-signal', from: id, signal: command.signal })
      return
    }
    if (!this.canDraw(id)) throw new Error('当前轮到其他人作画')
    const key = this.minigame?.drawingBoard(id) ?? undefined
    if (command.type === 'save') {
      if (this.options.mode === 'guess') throw new Error('猜画回合结束后自动保存')
      if (!isFreeDrawMode(this.options.mode)) throw new Error('本玩法结束后会自动保存')
      if (this.archive()) this.say(`${member.name} 保存了画板复盘。`)
      else throw new Error(`保存复盘需要至少 ${minimumReviewMarks} 笔已完成的笔画，且画板有新内容`)
    } else if (command.type === 'clear') {
      const mode = this.options.mode
      if (isMinigame(mode) && !bundledGamePlugins[mode].canClearBoard) {
        throw new Error(`${bundledGamePlugins[mode].name}不能清空共用画布`)
      }
      if (this.minigame && key !== undefined) {
        this.boards.clearPrivate(id, key)
        this.aiBoardRevision++
        this.broadcastStates()
        return
      }
      if (id !== this.host && id !== this.artist) throw new Error('只有房主或当前画师可以清空画布')
      if (!this.guessGame) this.archive()
      this.boards.resetMain()
      this.aiBoardRevision++
      this.broadcastStates()
    } else if (command.type === 'begin' || command.type === 'points' || command.type === 'end'
      || command.type === 'cancel' || command.type === 'undo' || command.type === 'redo') {
      this.boards.apply(id, key, command)
    }
  }

  private newMember(user: User): Member {
    return {
      id: user.id,
      name: user.name,
      role: user.role,
      online: false,
      score: 0,
      guessed: false,
      muted: false,
      avatarEmoji: user.avatarEmoji ?? '🐱',
      avatarColor: user.avatarColor ?? '#3b82f6',
      showOnline: user.showOnline ?? true,
    }
  }

  private canDraw(id: string) {
    if (this.minigame) return this.minigame.drawingBoard(id) !== null
    if (this.options.mode === 'together') return true
    if (this.options.mode === 'host') return id === this.host
    return this.phase === 'drawing' && id === this.artist
  }

  aiDrawingContext(id: string, socket: WebSocket): AiDrawingContext | undefined {
    const member = this.members.get(id)
    if (member?.socket !== socket || !member.online || socket.readyState !== socket.OPEN) return
    return this.aiDrawingContextFor(member)
  }

  private aiDrawingContextFor(member: Member): AiDrawingContext | undefined {
    if (!this.canDraw(member.id) || (this.deadline !== null && Date.now() >= this.deadline)) return
    const board = this.minigame?.drawingBoard(member.id)
    if (board === null) return
    const game = this.minigame?.view(member.id)
    if (game && game.task !== 'draw') return
    return {
      roundKey: JSON.stringify([this.aiBoardRevision, this.options.mode, this.phase, this.round, this.choiceSetId, this.deadline, game?.stepId]),
      prompt: game ? game.prompt : this.phase === 'drawing' && member.id === this.artist ? this.word?.word : undefined,
      board,
    }
  }

  applyAiDrawing(id: string, socket: WebSocket, expected: AiDrawingContext, marks: Mark[]) {
    const current = this.aiDrawingContext(id, socket)
    if (!current || current.roundKey !== expected.roundKey || current.board !== expected.board || current.prompt !== expected.prompt) {
      throw new Error('当前绘画任务已变化，请重新生成')
    }
    this.boards.appendCompleted(id, current.board, marks)
    this.lastActivityAt = Date.now()
  }

  gameControlState(id: string, socket: WebSocket, gameId: string): RoomGamePluginView | undefined {
    const member = this.members.get(id)
    const game = this.gamePlugin
    if (member?.socket !== socket || !member.online || socket.readyState !== socket.OPEN
      || game?.id !== gameId || game.phase === 'waiting') return
    const now = Date.now()
    if (game.tick(now)) this.broadcastGamePlugin(now)
    const view = game.view(id, this.gamePluginMembers(), now)
    if (view.joined) return view
  }

  private gamePluginBusy() {
    return Boolean(this.gamePlugin && this.gamePlugin.phase !== 'finished')
  }

  private requireNoGamePlugin() {
    if (this.gamePluginBusy()) throw new Error('请先结束当前多人插件游戏')
  }

  private gamePluginMembers(): RoomGamePluginMember[] {
    return [...this.members.values()].map(({ id, name, online }) => ({ id, name, online }))
  }

  private broadcastGamePlugin(now: number) {
    const game = this.gamePlugin
    if (!game) return
    this.persistGamePluginResult(game)
    const members = this.gamePluginMembers()
    for (const member of this.members.values()) {
      const socket = member.socket
      if (socket && socket.readyState === socket.OPEN) {
        send(socket, { type: 'room-game-plugin', game: game.view(member.id, members, now) })
      }
    }
  }

  private persistGamePluginResult(game: RoomGamePlugin) {
    const settlement = game.takeSettlement()
    if (settlement) this.gamePluginSettlements.save(settlement)
  }

  private closeGamePlugin(now = Date.now(), notify = true) {
    const game = this.gamePlugin
    if (!game) return
    game.tick(now)
    game.cancel(now)
    this.persistGamePluginResult(game)
    this.gamePlugin = undefined
    if (notify) this.broadcast({ type: 'room-game-plugin', game: null })
  }

  invalidateGamePluginInvitation(pluginId: string) {
    if (this.gamePlugin?.pluginId === pluginId && this.gamePlugin.phase === 'waiting') this.closeGamePlugin()
  }

  private commandGamePlugin(member: Member, command: RoomGamePluginCommand, now: number) {
    if (command.type !== 'room-game-plugin-join' && command.type !== 'room-game-plugin-answer' && member.id !== this.host) {
      throw new Error('只有房主可以管理多人插件游戏')
    }

    const game = this.gamePlugin
    if (game?.tick(now)) this.broadcastGamePlugin(now)
    if (command.type === 'room-game-plugin-invite') {
      this.requireNoGamePlugin()
      if (isMinigame(this.options.mode) || !['lobby', 'finished'].includes(this.phase) || this.waitingForReconnect) {
        throw new Error('请在普通画室未进行对局时邀请好友')
      }
      const bundle = this.store.gamePlugins.bundle(command.pluginId)
      if (!bundle) throw new Error('该游戏插件未启用或已移除')
      this.gamePlugin = new RoomGamePlugin(bundle, member, now)
      const voteCount = this.votes.size
      this.clearRoundVotes()
      if (this.votes.size !== voteCount) this.broadcastStates()
      return this.broadcastGamePlugin(now)
    }

    if (!game || game.id !== command.gameId) throw new Error('该多人插件游戏已关闭或已更换')
    if (command.type === 'room-game-plugin-close') return this.closeGamePlugin(now)
    let changed: boolean
    switch (command.type) {
      case 'room-game-plugin-join':
        changed = game.setJoined(member, command.joined, now)
        break
      case 'room-game-plugin-start':
        if (!this.store.gamePlugins.bundle(game.pluginId)) throw new Error('该游戏插件未启用或已移除')
        changed = game.start(this.gamePluginMembers(), now, (plugin, accounts) => {
          try { this.store.stats.games.startPlugin(game.id, plugin, 'room', accounts, now) }
          catch (error) {
            console.error('多人插件对局开局记录写入失败', error)
            throw new Error('暂时无法记录对局，请稍后再试')
          }
        })
        break
      case 'room-game-plugin-answer':
        changed = game.answer(member.id, command.step, command.option, now)
        break
      case 'room-game-plugin-next':
        changed = game.next(command.step, now)
        break
    }
    if (changed) this.broadcastGamePlugin(now)
    else if (member.socket) {
      send(member.socket, { type: 'room-game-plugin', game: game.view(member.id, this.gamePluginMembers(), now) })
    }
  }

  private startMinigame(now: number) {
    this.requireNoGamePlugin()
    const mode = this.options.mode
    if (!isBoardGame(mode)) return
    const participants = this.onlinePlayers()
    const { minPlayers } = bundledGamePlugins[mode]
    if (participants.length < minPlayers) throw new Error(`至少需要 ${minPlayers} 位在线玩家`)
    const words = minigameWords(this.options, this.store)
    const prompt = words[randomInt(words.length)].word
    this.closeGamePlugin()
    for (const member of this.members.values()) {
      this.boards.finish(member.id)
      member.score = 0
      member.guessed = false
    }
    this.boards.discardPrivate()
    this.replayId = undefined
    this.votes.clear()
    this.activeVoteKey = null
    const options = {
      id: randomUUID(), participants, prompt, now,
      readBoard: (key: string) => this.boards.completed(key),
    }
    this.minigame = openBoardGame(mode, options)
    this.recordMinigameStats(() => this.store.stats.games.start(options.id, mode, participants.map(player => player.id), now))
    this.pauseMinigameVoice()
    this.syncMinigame(now, true)
  }

  private onlinePlayers(): MinigamePlayer[] {
    return [...this.members.values()].filter(member => member.online).map(({ id, name }) => ({ id, name }))
  }

  private minigamePrivacy() {
    const mode = this.options.mode
    return isMinigame(mode) && bundledGamePlugins[mode].privatePlay
      && (this.phase === 'choosing' || this.phase === 'drawing')
  }

  private pauseMinigameVoice() {
    if (!this.voice.size) return
    const mode = this.options.mode
    if (!isMinigame(mode) || !bundledGamePlugins[mode].privatePlay) return
    this.voice.clear()
    this.broadcastVoiceState()
  }

  private syncMinigame(now: number, newMatch = false) {
    const game = this.minigame
    if (!game) return
    const view = game.view('')
    this.phase = game.phase === 'finished' ? 'finished' : 'drawing'
    this.artist = view.actorId ?? null
    this.round = view.step
    this.deadline = game.deadline
    for (const member of this.members.values()) this.syncBoard(member, newMatch)
    if (game.result && !this.replayId) this.saveMinigame(game.id, game.participants, game.result, now)
    this.broadcastStates()
  }

  private finishMinigame(now: number) {
    if (this.minigame && this.minigame.phase !== 'finished') {
      for (const member of this.members.values()) this.boards.finish(member.id)
      this.minigame.finish(now)
      this.syncMinigame(now)
    } else if (this.guessGame && this.phase !== 'finished') {
      for (const member of this.members.values()) this.boards.finish(member.id)
      this.guessGame.endEarly()
      this.archiveGuessGame('ended')
      this.finishMatch()
    }
  }

  private saveMinigame(id: string, participants: readonly MinigamePlayer[], result: MinigameResult, now: number) {
    if (!isMinigame(this.options.mode)) return
    let settled = false
    this.recordMinigameStats(() => { settled = this.store.stats.games.finish(id, result.endedEarly, now) })
    try {
      this.store.minigameReplays.save(id, this.options.mode, this.options.title, participants.map(player => player.id),
        result, now)
      this.replayId = id
    } catch (error) {
      console.error('小游戏回放保存失败', error)
      this.say('本次小游戏回放保存失败。')
    }
    if (!settled && this.replayId === id) {
      this.recordMinigameStats(() => this.store.stats.games.backfill(id))
    }
  }

  private recordMinigameStats(write: () => void) {
    try { write() }
    catch (error) { console.error('小游戏统计记录失败', error) }
  }

  private syncBoard(member: Member, force = false) {
    const snapshot = this.boards.sync(member.id, this.minigame?.boardKey(member.id), force)
    if (member.socket && snapshot) send(member.socket, snapshot)
  }

  private broadcastBoard(event: BoardEvent, key: BoardKey) {
    if (key === undefined) { this.broadcast(event); return }
    // 独立画布的笔画和重连快照使用同一套可见性规则。
    for (const member of this.members.values()) {
      if (member.socket && this.minigame?.boardKey(member.id) === key) send(member.socket, event)
    }
  }

  private voiceMembers(): VoiceMember[] {
    return [...this.voice.values()].map(member => ({ ...member }))
  }

  private broadcastVoiceState() {
    this.broadcast({ type: 'voice-state', members: this.voiceMembers() })
  }

  private broadcast(event: RoomEvent) {
    let hasOpen = false
    for (const member of this.members.values()) {
      if (member.socket && member.socket.readyState === member.socket.OPEN) {
        hasOpen = true
        break
      }
    }
    if (!hasOpen) return
    const payload = JSON.stringify(event)
    const ephemeral = canDrop(event)
    for (const member of this.members.values()) {
      if (member.socket) sendRaw(member.socket, payload, ephemeral)
    }
  }

  refreshBundledGameAvailability() {
    if (isMinigame(this.options.mode)) this.broadcastStates()
  }

  private broadcastStates() {
    const players: Player[] = []
    for (const { id, name, online, score, guessed, muted, avatarEmoji, avatarColor, showOnline, role } of this.members.values()) {
      players.push({
        id,
        name,
        online,
        score,
        guessed,
        spectator: this.isSpectator(id),
        muted: Boolean(muted),
        avatarEmoji: avatarEmoji ?? '🐱',
        avatarColor: avatarColor ?? '#3b82f6',
        showOnline: showOnline ?? true,
        ...(role === 'admin' ? { moderationProtected: true } : {}),
      })
    }
    const voice = this.voiceMembers()
    const vote = this.currentVoteState()
    const room = this.summary()
    const choices = this.phase === 'choosing' ? this.choices.map(entry => entry.word) : undefined
    const reveal = this.phase === 'reveal' && this.word
      ? { answer: this.word.word, correctPlayers: [...this.correctPlayers.values()] }
      : undefined
    const wordbank = this.canEditWordbank() ? summarizeWordbank(this.options) : undefined
    const serialized = new Map<string, string>()

    for (const member of this.members.values()) {
      if (!member.socket || member.socket.readyState !== member.socket.OPEN) continue
      const isArtist = member.id === this.artist
      const canDraw = this.canDraw(member.id)
      const canModerate = this.canModerate(member)
      const cacheKey = this.minigame || this.guessGame ? member.id
        : `${isArtist ? 1 : 0}:${canDraw ? 1 : 0}:${canModerate ? 1 : 0}`
      let payload = serialized.get(cacheKey)
      if (!payload) {
        const prompt = this.phase === 'drawing' && !isArtist ? null : this.word?.word ?? null
        const minigame = this.minigame?.view(member.id) ?? this.guessGameView(member)
        const aiContext = this.aiDrawingContextFor(member)
        const participants = this.minigame?.participants ?? this.guessGame?.participants
        if (minigame && this.replayId && participants?.some(player => player.id === member.id)) minigame.replayId = this.replayId
        const state: RoomState = {
          room,
          host: this.host,
          players,
          artist: this.artist,
          phase: this.phase,
          round: this.round,
          drawSeconds: this.options.seconds,
          ...(choices && isArtist ? { choices, choiceSetId: this.choiceSetId } : {}),
          ...(reveal ? { reveal } : {}),
          ...(wordbank ? { wordbank } : {}),
          rounds: minigame?.totalSteps ?? this.options.rounds,
          artistOrder: this.options.artistOrder,
          hints: this.options.hints,
          deadline: this.deadline,
          prompt: this.minigame ? null : prompt,
          canDraw,
          ...(aiContext ? { aiRoundKey: aiContext.roundKey, aiPrompt: aiContext.prompt } : {}),
          canModerate,
          voice,
          vote,
          ...(minigame ? { minigame } : {}),
        }
        payload = JSON.stringify({ type: 'state', state })
        serialized.set(cacheKey, payload)
      }
      sendRaw(member.socket, payload, false)
    }
  }

  private say(text: string, member?: Member, cue?: ChatLine['cue']) {
    const line = { id: ++this.chatId, from: member?.id ?? null, name: member?.name ?? '喵朵朵', text }
    this.messages.push(line)
    if (this.messages.length > 40) this.messages.shift()
    this.broadcast({ type: 'message', line: cue ? { ...line, cue } : line })
  }

  private recordRanking(id: string, score: number, flowers: number) {
    try { this.store.recordRanking(id, score, flowers) }
    catch (error) { console.error('保存全站积分失败', error) }
  }

  private isSpectator(id: string) {
    if (this.minigame) return !this.minigame.participants.some(player => player.id === id)
    return isGuessRoomMode(this.options.mode) && this.phase !== 'lobby'
      && (!this.roundPlayers.includes(id) || Boolean(this.guessGame?.hasLeft(id)))
  }

  private guessGameStepId() {
    return this.guessGame?.stepId(this.round, this.choiceSetId)
  }

  private guessGameView(member: Member) {
    const game = this.guessGame
    const phase = this.phase
    if (!game || phase === 'lobby') return
    return game.view({ id: member.id, guessed: member.guessed, spectator: this.isSpectator(member.id) }, {
      phase, step: this.round, totalSteps: this.options.rounds, choiceSetId: this.choiceSetId,
      artist: this.artist, prompt: this.word?.word,
    })
  }

  private submitGuessGameAnswer(member: Member, text: string, now: number) {
    const game = this.guessGame
    if (member.muted) throw new Error('你已被禁言，暂时无法猜词')
    if (!game || this.phase !== 'drawing' || !this.word || this.deadline === null
      || this.isSpectator(member.id) || member.id === this.artist || this.correctPlayers.has(member.id)) {
      throw new Error('当前无法提交答案')
    }
    if (!member.socket) return
    const points = game.guessPoints(now, this.deadline)
    if (!points) throw new Error('本轮时间已到')
    const value = normalizeWord(text)
    if (![this.word.word, ...this.word.aliases].some(answer => this.isCloseMatch(value, normalizeWord(answer)))) {
      send(member.socket, { type: 'guess-feedback', feedback: 'wrong' })
      return
    }
    for (const player of game.award(member.id, this.artist, points)) {
      const participant = this.members.get(player.id)
      if (participant) participant.score = player.score
    }
    member.guessed = true
    this.correctPlayers.set(member.id, { id: member.id, name: member.name })
    this.say(`${member.name} 猜中了！+${points} 分（画师 +3 分）`, undefined, 'correct')
    if ([...this.members.values()].every(player =>
      !player.online || player.id === this.artist || this.isSpectator(player.id) || player.guessed)) {
      this.reveal(now)
    } else this.broadcastStates()
  }

  private isCloseMatch(guess: string, candidate: string) {
    if (guess === candidate) return true
    const g = [...guess]
    const c = [...candidate]
    if (c.length < 4 || Math.abs(g.length - c.length) > 1) return false
    // 允许长词差 1 个字（插入/删除/替换）也视为同义相近词命中。
    let i = 0
    let j = 0
    let diffs = 0
    while (i < g.length && j < c.length) {
      if (g[i] === c[j]) { i++; j++; continue }
      if (++diffs > 1) return false
      if (g.length > c.length) i++
      else if (c.length > g.length) j++
      else { i++; j++ }
    }
    return diffs + (g.length - i) + (c.length - j) <= 1
  }

  private chat(member: Member, text: string) {
    if (member.muted) throw new Error('你已被禁言，暂时无法发言或猜词')
    if (this.phase === 'choosing' && member.id === this.artist) throw new Error('选题期间画师暂时无法发言')
    if (this.phase === 'drawing' && this.word) {
      if (member.id === this.artist || member.guessed) throw new Error('本轮已知答案，揭晓后可以发言')
      const answer = normalizeWord(text)
      const candidates = [this.word.word, ...this.word.aliases].map(normalizeWord)
      if (candidates.some(candidate => this.isCloseMatch(answer, candidate))) {
        if (this.isSpectator(member.id)) throw new Error('本局为观战状态，下一局可参与猜词')
        const fullScore = 5
        const alreadyHalf = this.halfGuessed.has(member.id)
        const points = alreadyHalf ? fullScore - 2 : fullScore
        const artistPoints = 3
        member.guessed = true
        this.correctPlayers.set(member.id, { id: member.id, name: member.name })
        member.score += points
        const artist = this.artist && this.members.get(this.artist)
        if (artist) {
          artist.score += artistPoints
          this.recordRanking(artist.id, artistPoints, 0)
        }
        this.recordRanking(member.id, points, 0)
        this.say(`${member.name} 猜中了！+${points} 分${alreadyHalf ? '（补全满分 5 分）' : ''}（画师 +${artistPoints} 分）`, undefined, 'correct')
        let allGuessed = true
        for (const player of this.members.values()) {
          if (player.online && player.id !== this.artist && !this.isSpectator(player.id) && !player.guessed) {
            allGuessed = false
            break
          }
        }
        if (allGuessed) this.reveal()
        else this.broadcastStates()
        return
      }
      if (answer && member.socket && !this.isSpectator(member.id)) {
        const guessed = new Set(answer)
        let bestMatched = 0
        let bestTargetLen = [...normalizeWord(this.word.word)].length
        for (const candidate of candidates) {
          const target = [...candidate]
          const matched = [...new Set(target)].filter(character => guessed.has(character)).length
          if (matched > bestMatched) {
            bestMatched = matched
            bestTargetLen = target.length
          }
        }
        const halfThreshold = Math.max(1, Math.ceil(bestTargetLen / 2))
        if (bestMatched >= halfThreshold && bestTargetLen >= 2 && !this.halfGuessed.has(member.id)) {
          this.halfGuessed.add(member.id)
          member.score += 2
          this.recordRanking(member.id, 2, 0)
          this.say(`${member.name} 猜出了一半线索！+2 分`)
          this.broadcastStates()
        }
        const feedback: RoomEvent = bestMatched
          ? { type: 'guess-feedback', feedback: 'close', matchedChars: bestMatched, sameLength: [...answer].length === bestTargetLen }
          : { type: 'guess-feedback', feedback: 'wrong' }
        send(member.socket, feedback)
      }
    }
    this.say(text, member)
  }

  private eligibleVoters(kind: VoteKind, targetId?: string) {
    const excluded = kind === 'skip' ? this.artist : (kind === 'kick' || kind === 'mute' || kind === 'unmute') ? targetId : null
    const eligible: string[] = []
    for (const player of this.members.values()) {
      if (!player.online || player.id === excluded) continue
      if ((kind === 'skip' || kind === 'reroll' || kind === 'end') && this.isSpectator(player.id)) continue
      eligible.push(player.id)
    }
    return eligible
  }

  private voteThreshold(kind: VoteKind, eligibleCount: number) {
    if (kind === 'kick') return Math.max(1, Math.ceil(eligibleCount * 0.7))
    if (kind === 'skip') return Math.max(1, Math.ceil(eligibleCount / 2))
    return Math.max(1, Math.floor(eligibleCount / 2) + 1)
  }

  private isVoteValidInPhase(kind: VoteKind) {
    if (this.gamePluginBusy() && (kind === 'skip' || kind === 'restart' || kind === 'reroll' || kind === 'end')) {
      return false
    }
    if (kind === 'skip') return this.options.mode === 'guess' && this.phase === 'drawing'
    if (kind === 'restart') return this.options.mode === 'guess' && this.phase !== 'lobby'
    if (kind === 'reroll') return this.options.mode === 'guess' && ['choosing', 'drawing'].includes(this.phase)
    if (kind === 'end') return (isGuessRoomMode(this.options.mode) || Boolean(this.minigame))
      && ['choosing', 'drawing', 'reveal'].includes(this.phase)
    if (kind === 'wordbank') return this.canEditWordbank()
    return true
  }

  private clearVote(key: string) {
    this.votes.delete(key)
    if (this.activeVoteKey === key) this.activeVoteKey = null
  }

  private clearRoundVotes() {
    for (const key of ['skip', 'reroll', 'end', 'restart']) this.clearVote(key)
  }

  private currentVoteState(): RoomVoteState | null {
    if (this.activeVoteKey && !this.votes.has(this.activeVoteKey)) {
      this.activeVoteKey = null
    }
    if (!this.activeVoteKey && this.votes.size > 0) {
      this.activeVoteKey = this.votes.keys().next().value ?? null
    }
    if (!this.activeVoteKey) return null
    const entry = this.votes.get(this.activeVoteKey)
    if (!entry || !this.isVoteValidInPhase(entry.kind)) return null
    const eligible = this.eligibleVoters(entry.kind, entry.targetId)
    const eligibleSet = new Set(eligible)
    const voters: string[] = []
    for (const id of entry.voters) if (eligibleSet.has(id)) voters.push(id)
    if (!voters.length) return null
    return {
      kind: entry.kind,
      action: entry.kind,
      ...(entry.targetId ? { targetId: entry.targetId } : {}),
      ...(entry.targetName ? { targetName: entry.targetName } : {}),
      ...(entry.wordbank ? { wordbank: summarizeWordbank(entry.wordbank) } : {}),
      initiatorId: entry.initiatorId,
      voters,
      needed: this.voteThreshold(entry.kind, eligible.length),
    }
  }

  private reconcileVotes() {
    let executed = false
    for (const [key, entry] of [...this.votes.entries()]) {
      if (!this.votes.has(key)) continue
      if (!this.isVoteValidInPhase(entry.kind)) {
        this.votes.delete(key)
        if (this.activeVoteKey === key) this.activeVoteKey = null
        continue
      }
      if ((entry.kind === 'kick' || entry.kind === 'mute' || entry.kind === 'unmute') &&
        (!entry.targetId || !this.members.has(entry.targetId))) {
        this.votes.delete(key)
        if (this.activeVoteKey === key) this.activeVoteKey = null
        continue
      }
      const eligible = this.eligibleVoters(entry.kind, entry.targetId)
      const eligibleSet = new Set(eligible)
      for (const voterId of [...entry.voters]) {
        if (!eligibleSet.has(voterId)) entry.voters.delete(voterId)
      }
      if (!entry.voters.size) {
        this.votes.delete(key)
        if (this.activeVoteKey === key) this.activeVoteKey = null
        continue
      }
      if (!entry.voters.has(entry.initiatorId)) {
        entry.initiatorId = entry.voters.values().next().value!
      }
      const threshold = this.voteThreshold(entry.kind, eligible.length)
      if (entry.voters.size >= threshold) {
        this.executeVote(entry)
        executed = true
      }
    }
    return executed
  }

  private applyMute(target: Member, muted: boolean, notice?: string) {
    target.muted = muted
    for (const key of [`mute:${target.id}`, `unmute:${target.id}`]) {
      this.votes.delete(key)
      if (this.activeVoteKey === key) this.activeVoteKey = null
    }
    let voiceChanged = false
    const voiceMember = this.voice.get(target.id)
    if (voiceMember && muted) {
      if (!voiceMember.muted || voiceMember.speaking) {
        voiceMember.muted = true
        voiceMember.speaking = false
        voiceChanged = true
      }
    }
    if (notice) this.say(notice)
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
  }

  private moderationTarget(actor: Member, targetId: string) {
    if (!this.canModerate(actor)) throw new Error('只有房主或管理员可以直接管理玩家')
    if (targetId === actor.id) throw new Error('不能对自己执行此操作')
    const target = this.members.get(targetId)
    if (!target) throw new Error('目标玩家不在房间内')
    if (target.role === 'admin') throw new Error('不能对管理员执行此操作')
    return target
  }

  private hostMute(actor: Member, targetId: string, muted: boolean) {
    const target = this.moderationTarget(actor, targetId)
    const operator = actor.id === this.host ? '房主' : '管理员'
    this.applyMute(target, muted, muted ? `${operator}已禁言 ${target.name}。` : `${operator}已解除 ${target.name} 的禁言。`)
  }

  private hostKick(actor: Member, targetId: string) {
    const target = this.moderationTarget(actor, targetId)
    const operator = actor.id === this.host ? '房主' : '管理员'
    this.kick(target.id, `你已被${operator}移出房间`)
  }

  private kick(id: string, message: string) {
    if (this.removed.size >= 100) throw new Error('该画室已达到移出记录上限')
    this.removed.set(id, message)
    this.remove(id, message)
  }

  private canEditWordbank() {
    return isGuessRoomMode(this.options.mode)
  }

  private updateWordbank(wordbank: RoomWordbank, notice: string) {
    const config = { ...this.options, ...wordbank }
    const nextWords = questions(config, this.store)
    this.options = config
    // 已显示的候选与已经选中的答案保留到当前阶段结束。
    this.gameWords = nextWords
    this.clearVote('wordbank')
    this.say(notice)
    this.broadcastStates()
  }

  private proposeWordbank(member: Member, wordbank: RoomWordbank) {
    if (!this.canEditWordbank()) throw new Error('只有你画我猜房间可以修改词库')
    if (this.canModerate(member)) {
      this.updateWordbank(wordbank, '房间词库已更新。')
      return
    }
    if (this.votes.has('wordbank')) throw new Error('房间已有进行中的词库投票')
    questions({ ...this.options, ...wordbank }, this.store)
    this.vote(member, 'wordbank', undefined, wordbank)
  }

  private executeVote(entry: VoteEntry) {
    this.clearVote(entry.key)
    if (entry.kind === 'skip' || entry.kind === 'restart' || entry.kind === 'reroll' || entry.kind === 'end') {
      this.applyRoundAction(entry.kind, '投票')
    } else if (entry.kind === 'kick' && entry.targetId) {
      this.kick(entry.targetId, '你已被投票移出房间')
    } else if (entry.kind === 'mute' && entry.targetId) {
      const target = this.members.get(entry.targetId)
      if (target) this.applyMute(target, true, `${target.name} 已被投票禁言。`)
    } else if (entry.kind === 'unmute' && entry.targetId) {
      const target = this.members.get(entry.targetId)
      if (target) this.applyMute(target, false, `${target.name} 已被投票解除禁言。`)
    } else if (entry.kind === 'wordbank' && entry.wordbank) {
      try {
        this.updateWordbank(entry.wordbank, '词库投票通过，房间词库已更新。')
      } catch (error) {
        this.say(error instanceof Error ? error.message : '词库未更新。')
        this.broadcastStates()
      }
    }
  }

  private requireRoundAction(action: RoundAction) {
    this.requireNoGamePlugin()
    if (!this.isVoteValidInPhase(action)) throw new Error(unavailableRoundAction[action])
  }

  private vote(member: Member, action: VoteKind, target?: string, wordbank?: RoomWordbank) {
    if (action === 'skip' || action === 'restart' || action === 'reroll' || action === 'end') {
      this.requireRoundAction(action)
    }
    if (action === 'wordbank' && (!this.canEditWordbank() || (!wordbank && !this.votes.has('wordbank')))) {
      throw new Error('当前没有可参与的词库投票')
    }
    if (action === 'kick' && (!target || target === this.host || target === member.id || !this.members.has(target))) {
      throw new Error('无法发起该投票')
    }
    let targetMember: Member | undefined
    if (action === 'mute' || action === 'unmute') {
      if (!target || target === member.id) throw new Error('无法对目标发起该投票')
      targetMember = this.members.get(target)
      if (!targetMember) throw new Error('目标玩家不在房间内')
      if (action === 'mute' && targetMember.muted) throw new Error('该玩家已被禁言')
      if (action === 'unmute' && !targetMember.muted) throw new Error('该玩家未被禁言')
    } else if (action === 'kick' && target) {
      targetMember = this.members.get(target)
    }
    if (targetMember?.role === 'admin') throw new Error('不能对管理员发起该投票')

    const isTargeted = action === 'kick' || action === 'mute' || action === 'unmute'
    const key = isTargeted ? `${action}:${target}` : action
    const entry: VoteEntry = this.votes.get(key) ?? {
      key,
      kind: action,
      ...(isTargeted && target ? { targetId: target } : {}),
      ...(isTargeted && targetMember ? { targetName: targetMember.name } : {}),
      ...(wordbank ? { wordbank } : {}),
      initiatorId: member.id,
      voters: new Set<string>(),
    }
    if (entry.voters.has(member.id)) return

    const eligible = this.eligibleVoters(action, target)
    if (!eligible.includes(member.id)) throw new Error('当前不能参与该投票')
    const threshold = this.voteThreshold(action, eligible.length)
    entry.voters.add(member.id)
    this.votes.set(key, entry)
    this.activeVoteKey = key

    let count = 0
    for (const id of eligible) if (entry.voters.has(id)) count++
    const label = {
      skip: '跳过',
      restart: '重开',
      kick: '移出玩家',
      mute: '禁言',
      unmute: '解除禁言',
      reroll: '换题',
      end: '结束对局',
      wordbank: '修改词库',
    }[action]
    const targetSuffix = targetMember ? `（${targetMember.name}）` : ''
    this.say(`${label}${targetSuffix}投票 ${count}/${threshold}`)
    if (count < threshold) {
      this.broadcastStates()
      return
    }
    this.executeVote(entry)
  }

  private offerChoices(now: number, previous: Question[] = []) {
    const excluded = new Set(previous.map(question => question.word))
    const pool = this.excludedChoiceWord && this.gameWords.length > 1
      ? this.gameWords.filter(question => question.word !== this.excludedChoiceWord)
      : this.gameWords
    const alternatives = pool.filter(question => !excluded.has(question.word))
    const unused = pool.filter(question => !this.playedWords.has(question.word))
    const picked: Question[] = []
    const pickedWords = new Set<string>()
    const pickFrom = (pool: Question[]) => {
      const remaining = pool.filter(question => !pickedWords.has(question.word))
      while (remaining.length && picked.length < choiceCount) {
        const [item] = remaining.splice(randomInt(remaining.length), 1)
        picked.push(item)
        pickedWords.add(item.word)
      }
    }
    pickFrom(alternatives.filter(question => !this.playedWords.has(question.word)))
    if (picked.length < choiceCount) pickFrom(alternatives)
    if (picked.length < choiceCount) pickFrom(unused)
    if (picked.length < choiceCount) pickFrom(pool)
    if (picked.length > 1 && picked.every((question, index) => question === previous[index])) {
      const first = picked[0]
      picked[0] = picked[1]
      picked[1] = first
    }
    this.choices = picked
    this.choiceSetId++
    this.deadline = now + choiceDuration
    this.broadcastStates()
  }

  private prepareChoices(now: number, previous?: Question[], excludeWord?: string) {
    this.word = null
    this.phase = 'choosing'
    this.excludedChoiceWord = excludeWord
    this.hintLevel = 0
    this.clearRoundVotes()
    this.flowers.clear()
    this.halfGuessed.clear()
    this.correctPlayers.clear()
    for (const member of this.members.values()) member.guessed = false
    this.boards.resetMain()
    this.offerChoices(now, previous)
  }

  private reroll(now: number) {
    const previous = this.word ? [this.word] : this.choices
    this.prepareChoices(now, previous, this.word?.word)
  }

  private applyRoundAction(action: RoundAction, source: '房主' | '管理员' | '投票') {
    const label = { skip: '跳过本轮', reroll: '更换本轮题目', restart: '重开对局', end: '提前结束对局' }[action]
    this.say(source === '投票' ? `${label}的投票已通过。` : `${source}已选择${label}。`)
    if (action === 'end' && this.minigame) return this.finishMinigame(Date.now())
    if (action === 'skip') this.reveal()
    else this.requestTransition(action === 'end' ? 'finish' : action)
  }

  private requestTransition(transition: Exclude<RevealTransition, 'advance'>) {
    const now = Date.now()
    if (this.guessGame && transition === 'finish') {
      this.guessGame.endEarly()
      if (this.phase === 'choosing') this.archiveGuessGame('ended')
    }
    if (this.phase === 'drawing') {
      this.reveal(now, transition)
      return
    }
    if (this.phase === 'reveal' && this.deadline !== null) {
      if (this.afterReveal !== 'finish') this.afterReveal = transition
      this.broadcastStates()
      return
    }
    this.transition(transition, now)
  }

  private finishReveal(now: number) {
    const transition = this.afterReveal
    this.afterReveal = 'advance'
    this.transition(transition, now)
  }

  private transition(transition: RevealTransition, now: number) {
    if (transition === 'finish') return this.finishMatch()
    if (transition === 'reroll' && this.artist && this.members.has(this.artist)) return this.reroll(now)
    if (transition === 'restart') {
      const reuseQuestions = this.phase !== 'finished'
      const fixedArtist = reuseQuestions ? this.fixedArtist : this.options.artistOrder === 'host' ? this.host : null
      if (this.onlineCount() >= 2 && (!fixedArtist || this.members.get(fixedArtist)?.online)) {
        this.start(reuseQuestions)
        return
      }
      this.say('当前在线玩家不足，无法重开。')
      if (this.phase === 'finished' || this.phase === 'choosing') {
        this.broadcastStates()
        return
      }
    }
    this.advance(now)
  }

  private finishMatch() {
    this.waitingForReconnect = false
    let winner: string | null = null
    let topScore = -Infinity
    for (const member of this.members.values()) {
      if (member.score > topScore) {
        topScore = member.score
        winner = member.name
      }
    }
    if (this.guessGame) {
      this.saveMinigame(this.guessGame.id, this.guessGame.participants,
        this.guessGame.result(this.completedRounds, this.options.rounds), Date.now())
    } else {
      try {
        this.store.logMatch(this.options.title, this.roundPlayers.length, this.completedRounds, this.id, winner)
        this.store.incrementGamesPlayed(this.roundPlayers)
      } catch (error) {
        console.error('保存对局日志失败', error)
      }
    }
    this.phase = 'finished'
    this.artist = null
    this.word = null
    this.choices = []
    this.correctPlayers.clear()
    this.afterReveal = 'advance'
    this.deadline = null
    this.clearRoundVotes()
    this.broadcastStates()
  }

  private start(reuseQuestions = false) {
    this.requireNoGamePlugin()
    const now = Date.now()
    this.lastActivityAt = now
    const online = [...this.members.values()].filter(member => member.online)
    const mode = this.options.mode
    const minimum = guessMinPlayers(mode)
    if (online.length < minimum) throw new Error(minimum === 2 ? '至少需要两位玩家' : `至少需要 ${minimum} 位在线玩家`)
    const fixedArtist = reuseQuestions ? this.fixedArtist : this.options.artistOrder === 'host' ? this.host : null
    if (fixedArtist && !this.members.get(fixedArtist)?.online) throw new Error('固定画师需要在线作画')
    const gameWords = reuseQuestions ? this.gameWords : questions(this.options, this.store)
    if (!gameWords.length) throw new Error('题库为空')
    this.closeGamePlugin()
    this.gameWords = gameWords
    this.fixedArtist = fixedArtist
    this.roundPlayers = online.map(member => member.id)
    if (hasMinigameRuntime(mode, 'guess')) {
      const id = randomUUID()
      this.guessGame = openGuessGame(mode, id, online)
      this.recordMinigameStats(() => this.store.stats.games.start(id, mode, this.roundPlayers, now))
      this.replayId = undefined
      this.pauseMinigameVoice()
    }
    this.nextArtistIndex = 0
    this.playedWords.clear()
    this.round = 0
    this.completedRounds = 0
    for (const member of this.members.values()) member.score = 0
    this.advance(now)
  }

  private advance(now: number) {
    this.lastActivityAt = now
    const artists = this.roundPlayers.filter(id => this.members.get(id)?.online && !this.guessGame?.hasLeft(id))
    const fixedArtist = this.fixedArtist
    const enoughPlayers = artists.length >= guessMinPlayers(this.options.mode)
    const artistAvailable = !fixedArtist || artists.includes(fixedArtist)
    if (this.round >= this.options.rounds || !enoughPlayers || !artistAvailable) {
      if (this.round < this.options.rounds && this.canResumeAfterReconnect(artists, fixedArtist)) {
        if (!this.waitingForReconnect) this.say('正在等待玩家重连，返回后继续下一轮。')
        this.waitingForReconnect = true
        this.deadline = null
        this.broadcastStates()
        return
      }
      this.finishMatch()
      return
    }
    this.waitingForReconnect = false
    this.artist = fixedArtist ?? this.nextArtist(artists)
    this.round++
    this.prepareChoices(now)
  }

  private beginDrawing(index: number, now: number) {
    this.lastActivityAt = now
    this.word = this.choices[index]
    this.choices = []
    this.playedWords.add(this.word.word)
    this.phase = 'drawing'
    this.deadline = now + this.options.seconds * 1000
    this.wordHintAt = now + this.options.seconds * 500
    this.say(`第 ${this.round} 轮开始，${this.members.get(this.artist ?? '')?.name ?? '画师'} 作画。`)
    this.broadcastStates()
  }

  private canResumeAfterReconnect(online: string[], fixedArtist: string | null) {
    const reserved = this.roundPlayers.filter(id => this.members.get(id)?.disconnectedAt !== undefined && !this.guessGame?.hasLeft(id))
    return online.length + reserved.length >= guessMinPlayers(this.options.mode) &&
      (!fixedArtist || online.includes(fixedArtist) || reserved.includes(fixedArtist))
  }

  private nextArtist(online: string[]) {
    // 从上一位画师的下一个席位开始，掉线只跳过当前席位。
    for (let offset = 0; offset < this.roundPlayers.length; offset++) {
      const index = (this.nextArtistIndex + offset) % this.roundPlayers.length
      const candidate = this.roundPlayers[index]
      if (online.includes(candidate)) {
        this.nextArtistIndex = (index + 1) % this.roundPlayers.length
        return candidate
      }
    }
    throw new Error('没有可用的画师')
  }

  private hint(level: number) {
    if (!this.word) return
    this.hintLevel = level
    const letters = [...this.word.word]
    this.say(level === 2 && letters.length > 1 ? `线索：${letters.length} 个字，开头是「${letters[0]}」。` :
      `线索：${letters.length} 个字${this.word.category ? '，分类为' + this.word.category : ''}。`, undefined, 'hint')
  }

  private reveal(now = Date.now(), transition: RevealTransition = 'advance', authorName?: string) {
    if (this.phase !== 'drawing' || !this.word) return
    this.lastActivityAt = now
    this.phase = 'reveal'
    this.afterReveal = transition
    this.completedRounds = Math.max(this.completedRounds, this.round)
    const timedOut = this.deadline !== null && now >= this.deadline
    this.deadline = now + revealDuration
    for (const key of ['skip', 'reroll']) this.clearVote(key)
    for (const member of this.members.values()) this.boards.finish(member.id)
    if (this.guessGame) this.archiveGuessGame(authorName ? 'left' : transition === 'finish' ? 'ended' : timedOut ? 'timeout' : 'submitted', authorName)
    else this.archive(this.word.word, authorName)
    this.say(`答案是「${this.word.word}」。`)
    if (!this.reconcileVotes()) this.broadcastStates()
  }

  private archiveGuessGame(status: MinigameReplayStep['status'], authorName?: string) {
    const game = this.guessGame
    const artist = this.artist
    if (!game || !artist) return
    game.recordDrawing(game.stepId(this.round, this.choiceSetId), artist, {
      authorName, status, prompt: this.word?.word, marks: this.boards.completed(),
      correctPlayers: [...this.correctPlayers.values()].map(player => player.name),
    })
  }

  private archive(answer: string | null = null, authorName?: string) {
    try {
      const completed = this.boards.completed()
      if (completed.length < minimumReviewMarks) return false
      const signature = completed.map(mark => mark.id).join(',')
      if (signature === this.lastArchived) return false
      const authorId = this.artist ?? this.host
      const author = this.members.get(authorId)?.name ?? authorName
      this.store.saveReview(this.options.title, answer, completed, this.members.keys(), {
        mode: this.options.mode, author, authorId, roomCode: this.id,
      })
      this.lastArchived = signature
      return true
    } catch (error) {
      console.error('复盘保存失败', error)
      this.say('本次画板复盘保存失败。')
      return false
    }
  }


}

class RoomGamePluginSettlements {
  private readonly pending = new Map<string, { result: RoomGamePluginSettlement; retryAt: number; attempts: number }>()

  constructor(private readonly games: Pick<Store['stats']['games'], 'finishPlugin' | 'rememberRoomSettlement'>) {}

  private write({ id, status, at, scores, rounds }: RoomGamePluginSettlement) {
    this.games.finishPlugin(id, status, at, scores, rounds)
  }

  save(result: RoomGamePluginSettlement) {
    try { this.write(result) }
    catch (error) {
      console.error('多人插件对局结算写入失败', error)
      try { this.games.rememberRoomSettlement(result) }
      catch (queueError) { console.error('多人插件对局待结算记录写入失败', queueError) }
      // 画室关闭后也可重试。队列有上限，数据库中的开局记录仍保留。
      if (this.pending.size < 256) {
        this.pending.set(result.id, { result, retryAt: Date.now() + 1_000, attempts: 0 })
      }
    }
  }

  retry(now: number, closing = false) {
    let attempted = 0
    for (const [id, item] of this.pending) {
      if (!closing && item.retryAt > now) continue
      if (!closing && attempted >= 8) break
      attempted++
      try {
        this.write(item.result)
        this.pending.delete(id)
      } catch (error) {
        if (closing || ++item.attempts >= 5) {
          console.error('多人插件对局结算重试失败', error)
          this.pending.delete(id)
        } else {
          item.retryAt = now + 1_000 * (2 ** item.attempts)
        }
      }
    }
  }
}

export class Rooms {
  readonly active = new Map<string, Room>()
  private readonly idleTimeoutMs: number
  private readonly gamePluginSettlements: RoomGamePluginSettlements

  constructor(private readonly store: Store, options: { idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000
    this.gamePluginSettlements = new RoomGamePluginSettlements(store.stats.games)
    store.gamePlugins.onInvitationInvalidated = pluginId => {
      for (const room of this.active.values()) room.invalidateGamePluginInvitation(pluginId)
    }
  }

  create(options: RoomOptions, user: User) {
    if (this.active.size >= this.store.serviceSettings().maxRooms) throw new Error('服务器画室已满')
    requireRoomGameAvailable(options.mode, this.store)
    normalizeRoomGameConfig(options)
    if (isGuessRoomMode(options.mode)) questions(options, this.store)
    else if (isMinigame(options.mode)) minigameWords(options, this.store)
    else validatePrivateWords(options)
    let id: string
    do {
      id = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
    } while (this.active.has(id))
    const room = new Room(id, options, user, this.store, this.idleTimeoutMs, this.gamePluginSettlements)
    this.active.set(id, room)
    return room.summary()
  }

  publicSummaries() {
    const result: RoomSummary[] = []
    for (const room of this.active.values()) {
      const summary = room.summary()
      if (summary.visibility === 'public') result.push(summary)
    }
    return result
  }

  *guestAccountIds() {
    for (const room of this.active.values()) yield* room.guestAccountIds()
  }

  tick(now: number) {
    this.gamePluginSettlements.retry(now)
    for (const [id, room] of this.active) if (!room.tick(now)) this.active.delete(id)
  }

  refreshBundledGameAvailability() {
    for (const room of this.active.values()) room.refreshBundledGameAvailability()
  }

  rename(id: string, name: string) {
    for (const room of this.active.values()) room.rename(id, name)
  }

  syncUser(user: Pick<User, 'id' | 'name' | 'avatarEmoji' | 'avatarColor' | 'showOnline'>) {
    for (const room of this.active.values()) room.syncUser(user)
  }

  close(id: string) {
    const room = this.active.get(id)
    room?.close('房间已被管理员关闭')
    this.active.delete(id)
    return Boolean(room)
  }

  closeAll(message = '画室已关闭') {
    for (const room of this.active.values()) room.close(message)
    this.active.clear()
    this.gamePluginSettlements.retry(Date.now(), true)
  }
}
