import { randomInt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WebSocket } from 'ws'
import type { ChatLine, Command, Mark, Player, RoomConfig, RoomEditableConfig, RoomEvent, RoomOptions, RoomState, RoomSummary, RoomVoteState, RoomWordbank, RoomWordbankSummary, RoundAction, User, VoiceMember, VoteKind } from '../shared/protocol.js'
import { normalizeWord, validatePrivateWords } from '../shared/validation.js'
import type { Store } from './store.js'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const maxBoardPoints = 16_000
const maxMarks = 600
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
type RevealTransition = 'advance' | 'reroll' | 'restart' | 'finish'
interface Question { word: string; aliases: string[]; category?: string }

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

function summarizeWordbank({ category, wordSource, privateWords }: RoomWordbank): RoomWordbankSummary {
  return { category, wordSource, privateWordCount: privateWords.length }
}

interface Member extends Player {
  role: User['role']
  socket?: WebSocket
  disconnectedAt?: number
  active?: string
  redo: Mark[]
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

export function send(socket: WebSocket, event: RoomEvent) {
  const ephemeral = event.type === 'points' || event.type === 'guess-feedback'
  sendRaw(socket, JSON.stringify(event), ephemeral)
}

export class Room {
  private readonly members = new Map<string, Member>()
  private readonly voice = new Map<string, VoiceMember>()
  private readonly marks = new Map<string, Mark>()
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
  private pointCount = 0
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
  ) {
    this.host = host.id
    this.options = options
    this.password = this.hashPassword(password)
    this.members.set(host.id, this.newMember(host))
  }

  rename(id: string, name: string) {
    const member = this.members.get(id)
    if (!member) return
    member.name = name
    const voiceMember = this.voice.get(id)
    const voiceChanged = Boolean(voiceMember && voiceMember.name !== name)
    if (voiceMember) voiceMember.name = name
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
  }

  syncUser(user: Pick<User, 'id' | 'name' | 'avatarEmoji' | 'avatarColor' | 'showOnline'>) {
    const member = this.members.get(user.id)
    if (!member) return
    member.name = user.name
    if (user.avatarEmoji !== undefined) member.avatarEmoji = user.avatarEmoji
    if (user.avatarColor !== undefined) member.avatarColor = user.avatarColor
    if (user.showOnline !== undefined) member.showOnline = user.showOnline
    const voiceMember = this.voice.get(user.id)
    const voiceChanged = Boolean(voiceMember && voiceMember.name !== user.name)
    if (voiceMember) voiceMember.name = user.name
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
  }

  canModerate(user: Pick<User, 'id' | 'role'>) { return user.id === this.host || user.role === 'admin' }

  config(): RoomEditableConfig {
    return { ...this.options, hasPassword: this.password !== null }
  }

  updateConfig({ password, ...config }: RoomConfig & { password?: string }): RoomEditableConfig {
    if (!['lobby', 'finished'].includes(this.phase)) throw new Error('对局进行中，暂不能修改规则')
    if (config.capacity < this.members.size) throw new Error('人数上限不能低于已占用名额')
    if (config.mode === 'guess') questions(config, this.store)
    else validatePrivateWords(config)
    this.lastActivityAt = Date.now()
    if (password !== undefined) this.password = this.hashPassword(password)
    if (this.options.mode !== config.mode) {
      this.phase = 'lobby'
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
        this.endMark(member)
        member.score = 0
        member.guessed = false
      }
    }
    this.clearVote('wordbank')
    this.options = config
    this.broadcastStates()
    return this.config()
  }

  private hashPassword(password: string) {
    return password ? scryptSync(password, this.salt, 32, { N: 1024 }) : null
  }

  summary(): RoomSummary {
    return { id: this.id, title: this.options.title, mode: this.options.mode, count: this.members.size,
      capacity: this.options.capacity, locked: this.password !== null, visibility: this.options.visibility }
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

  join(user: User, password: string, socket: WebSocket) {
    const failure = this.verifyJoin(user.id, password)
    if (failure) throw new Error(failure.error)
    this.lastActivityAt = Date.now()
    let member = this.members.get(user.id)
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
      this.endMark(member)
      voiceRemoved = this.voice.delete(user.id)
      member.socket.close(4001, 'replaced')
    }
    member.socket = socket
    member.online = true
    member.disconnectedAt = undefined
    send(socket, { type: 'board', marks: [...this.marks.values()] })
    for (const line of this.messages) send(socket, { type: 'message', line })
    if (this.waitingForReconnect) this.advance(Date.now())
    else this.broadcastStates()
    if (voiceRemoved) this.broadcastVoiceState()
  }

  disconnect(id: string, socket: WebSocket) {
    const member = this.members.get(id)
    if (member?.socket !== socket) return
    this.endMark(member)
    member.socket = undefined
    member.online = false
    member.disconnectedAt = Date.now()
    const voiceChanged = this.voice.delete(id)
    for (const entry of this.votes.values()) entry.voters.delete(id)
    this.reconcileVotes()
    this.broadcastStates()
    if (voiceChanged) this.broadcastVoiceState()
  }

  announce(message: string) { this.say(message) }

  close(message: string) {
    for (const member of this.members.values()) {
      if (!member.socket) continue
      send(member.socket, { type: 'closed', message })
      try { member.socket.close(4003, 'room closed') } catch {}
    }
    this.voice.clear()
    this.votes.clear()
    this.activeVoteKey = null
    this.marks.clear()
    this.messages.length = 0
    this.choices = []
    this.correctPlayers.clear()
    this.gameWords = []
    this.excludedChoiceWord = undefined
    this.playedWords.clear()
    this.flowers.clear()
    this.halfGuessed.clear()
    this.members.clear()
    this.pointCount = 0
  }

  remove(id: string, message: string) {
    const member = this.members.get(id)
    if (!member) return
    this.endMark(member)
    this.members.delete(id)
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
    if (this.artist === id && this.phase === 'drawing') {
      this.reveal(Date.now(), 'advance', member.name)
    } else if (this.artist === id && this.phase === 'choosing') {
      this.round--
      this.advance(Date.now())
    } else if (this.waitingForReconnect) {
      this.advance(Date.now())
    } else {
      const executed = this.reconcileVotes()
      if (!executed) this.broadcastStates()
    }
    if (voiceChanged) this.broadcastVoiceState()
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
    if (command.type === 'choose') {
      if (this.phase !== 'choosing' || id !== this.artist || !this.choices[command.index]) throw new Error('当前无法选择该题目')
      if (choicesExpired || (command.choiceSetId !== undefined && command.choiceSetId !== this.choiceSetId)) {
        throw new Error('题目已刷新，请重新选择')
      }
      return this.beginDrawing(command.index, now)
    }
    if (command.type === 'chat') return this.chat(member, command.text)
    if (command.type === 'vote') {
      const kind = command.action ?? command.kind
      if (!kind) throw new Error('请指定投票类型')
      return this.vote(member, kind, command.target ?? command.targetId)
    }
    if (command.type === 'host-mute') return this.hostMute(member, command.target, command.muted)
    if (command.type === 'host-kick') return this.hostKick(member, command.target)
    if (command.type === 'host-round-action') {
      if (!this.canModerate(member)) throw new Error('只有房主或管理员可以直接调整对局')
      this.requireRoundAction(command.action)
      this.clearVote(command.action)
      return this.applyRoundAction(command.action, member.id === this.host ? '房主' : '管理员')
    }
    if (command.type === 'wordbank') {
      const { category, wordSource, privateWords } = command
      return this.proposeWordbank(member, { category, wordSource, privateWords })
    }
    if (command.type === 'hint') {
      if (this.phase === 'drawing' && this.options.hints !== 'off' && this.hintLevel < 2) {
        const maximum = this.options.hints === 'manual' ? 2 : 1
        if (this.hintLevel < maximum) this.hint(this.hintLevel + 1)
      }
      return
    }
    if (command.type === 'toggle-host-draw') {
      if (id !== this.host || this.options.mode === 'guess') throw new Error('只有自由画室的房主可以切换权限')
      const mode = this.options.mode === 'host' ? 'together' : 'host'
      for (const participant of this.members.values()) this.endMark(participant)
      this.options = { ...this.options, mode }
      this.broadcastStates()
      return
    }
    if (command.type === 'flower') {
      if (this.artist && this.artist !== id && this.phase === 'drawing' && !this.flowers.has(id)) {
        this.flowers.add(id)
        this.recordRanking(this.artist, 0, 1)
        this.say(`${member.name} 送出一朵小红花 🌸`)
      }
      return
    }
    if (command.type === 'start') {
      if (id !== this.host || this.options.mode !== 'guess' || !['lobby', 'finished'].includes(this.phase)) {
        throw new Error('当前无法开始游戏')
      }
      this.start()
      return
    }
    if (command.type === 'voice-join') {
      if (!this.voice.has(id)) {
        this.voice.set(id, { id, name: member.name, muted: Boolean(member.muted), speaking: false })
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
      if (!this.voice.has(id)) throw new Error('请先加入语音频道')
      if (command.to === id || !this.voice.has(command.to)) return
      const target = this.members.get(command.to)
      if (target?.socket) send(target.socket, { type: 'voice-signal', from: id, signal: command.signal })
      return
    }
    if (!this.canDraw(id)) throw new Error('当前轮到其他人作画')
    if (command.type === 'begin') {
      if (member.active || this.marks.has(command.id)) throw new Error('笔画已存在')
      if (this.marks.size >= maxMarks || this.pointCount >= maxBoardPoints) throw new Error('画布已满，可撤销或清空')
      const mark: Mark = { id: command.id, owner: id, pen: command.pen, points: [command.point], complete: false }
      member.redo = []
      this.marks.set(mark.id, mark)
      this.pointCount++
      member.active = mark.id
      this.broadcast({ type: 'mark', mark })
    } else if (command.type === 'points') {
      const mark = this.marks.get(command.id)
      if (!mark || member.active !== mark.id || mark.pen.brush === 'fill') return
      const points = command.points.slice(0, Math.min(2048 - mark.points.length, maxBoardPoints - this.pointCount))
      if (points.length) {
        mark.points.push(...points)
        this.pointCount += points.length
        this.broadcast({ type: 'points', id: mark.id, points })
      }
    } else if (command.type === 'end' || command.type === 'cancel') {
      if (member.active === command.id) {
        if (command.type === 'end') this.endMark(member)
        else {
          member.active = undefined
          this.removeMark(command.id)
        }
      }
    } else if (command.type === 'undo') {
      if (member.active) return
      let latest: Mark | undefined
      for (const mark of this.marks.values()) {
        if (mark.owner === id && mark.complete) latest = mark
      }
      if (latest) {
        member.redo.push(latest)
        this.removeMark(latest.id)
      }
    } else if (command.type === 'redo') {
      const mark = member.redo.at(-1)
      if (mark && this.marks.size < maxMarks && this.pointCount + mark.points.length <= maxBoardPoints) {
        member.redo.pop()
        this.marks.set(mark.id, mark)
        this.pointCount += mark.points.length
        this.broadcast({ type: 'mark', mark })
      }
    } else if (command.type === 'save') {
      if (this.options.mode === 'guess') throw new Error('猜画回合结束后自动保存')
      if (this.archive()) this.say(`${member.name} 保存了画板复盘。`)
      else throw new Error('暂无新的已完成笔画')
    } else if (command.type === 'clear') {
      if (id !== this.host && id !== this.artist) throw new Error('只有房主或当前画师可以清空画布')
      this.archive()
      this.resetBoard()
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
      redo: [],
      avatarEmoji: user.avatarEmoji ?? '🐱',
      avatarColor: user.avatarColor ?? '#3b82f6',
      showOnline: user.showOnline ?? true,
    }
  }

  private canDraw(id: string) {
    if (this.options.mode === 'together') return true
    if (this.options.mode === 'host') return id === this.host
    return this.phase === 'drawing' && id === this.artist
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
    const ephemeral = event.type === 'points' || event.type === 'guess-feedback'
    for (const member of this.members.values()) {
      if (member.socket) sendRaw(member.socket, payload, ephemeral)
    }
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
      const cacheKey = `${isArtist ? 1 : 0}:${canDraw ? 1 : 0}:${canModerate ? 1 : 0}`
      let payload = serialized.get(cacheKey)
      if (!payload) {
        const prompt = this.phase === 'drawing' && !isArtist ? null : this.word?.word ?? null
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
          rounds: this.options.rounds,
          artistOrder: this.options.artistOrder,
          hints: this.options.hints,
          deadline: this.deadline,
          prompt,
          canDraw,
          canModerate,
          voice,
          vote,
        }
        payload = JSON.stringify({ type: 'state', state })
        serialized.set(cacheKey, payload)
      }
      sendRaw(member.socket, payload, false)
    }
  }

  private say(text: string, member?: Member) {
    const line = { id: ++this.chatId, from: member?.id ?? null, name: member?.name ?? '喵朵朵', text }
    this.messages.push(line)
    if (this.messages.length > 40) this.messages.shift()
    this.broadcast({ type: 'message', line })
  }

  private recordRanking(id: string, score: number, flowers: number) {
    try { this.store.recordRanking(id, score, flowers) }
    catch (error) { console.error('保存全站积分失败', error) }
  }

  private isSpectator(id: string) {
    return this.options.mode === 'guess' && this.phase !== 'lobby' && !this.roundPlayers.includes(id)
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
        this.say(`${member.name} 猜中了！+${points} 分${alreadyHalf ? '（补全满分 5 分）' : ''}（画师 +${artistPoints} 分）`)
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
    if (kind === 'skip') return this.options.mode === 'guess' && this.phase === 'drawing'
    if (kind === 'restart') return this.options.mode === 'guess' && this.phase !== 'lobby'
    if (kind === 'reroll') return this.options.mode === 'guess' && ['choosing', 'drawing'].includes(this.phase)
    if (kind === 'end') return this.options.mode === 'guess' && ['choosing', 'drawing', 'reveal'].includes(this.phase)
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
    return this.options.mode === 'guess'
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
    this.resetBoard()
    this.offerChoices(now, previous)
  }

  private reroll(now: number) {
    const previous = this.word ? [this.word] : this.choices
    this.prepareChoices(now, previous, this.word?.word)
  }

  private applyRoundAction(action: RoundAction, source: '房主' | '管理员' | '投票') {
    const label = { skip: '跳过本轮', reroll: '更换本轮题目', restart: '重开对局', end: '提前结束对局' }[action]
    this.say(source === '投票' ? `${label}的投票已通过。` : `${source}已选择${label}。`)
    if (action === 'skip') this.reveal()
    else this.requestTransition(action === 'end' ? 'finish' : action)
  }

  private requestTransition(transition: Exclude<RevealTransition, 'advance'>) {
    const now = Date.now()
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
    try {
      this.store.logMatch(this.options.title, this.roundPlayers.length, this.completedRounds, this.id, winner)
      this.store.incrementGamesPlayed(this.roundPlayers)
    } catch (error) {
      console.error('保存对局日志失败', error)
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
    this.lastActivityAt = Date.now()
    const online = [...this.members.values()].filter(member => member.online)
    if (online.length < 2) throw new Error('至少需要两位玩家')
    const fixedArtist = reuseQuestions ? this.fixedArtist : this.options.artistOrder === 'host' ? this.host : null
    if (fixedArtist && !this.members.get(fixedArtist)?.online) throw new Error('固定画师需要在线作画')
    const gameWords = reuseQuestions ? this.gameWords : questions(this.options, this.store)
    if (!gameWords.length) throw new Error('题库为空')
    this.gameWords = gameWords
    this.fixedArtist = fixedArtist
    this.roundPlayers = online.map(member => member.id)
    this.nextArtistIndex = 0
    this.playedWords.clear()
    this.round = 0
    this.completedRounds = 0
    for (const member of this.members.values()) member.score = 0
    this.advance(Date.now())
  }

  private advance(now: number) {
    this.lastActivityAt = now
    const artists = this.roundPlayers.filter(id => this.members.get(id)?.online)
    const fixedArtist = this.fixedArtist
    const enoughPlayers = artists.length >= 2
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
    const reserved = this.roundPlayers.filter(id => this.members.get(id)?.disconnectedAt !== undefined)
    return online.length + reserved.length >= 2 &&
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
      `线索：${letters.length} 个字${this.word.category ? '，分类为' + this.word.category : ''}。`)
  }

  private reveal(now = Date.now(), transition: RevealTransition = 'advance', authorName?: string) {
    if (this.phase !== 'drawing' || !this.word) return
    this.lastActivityAt = now
    this.phase = 'reveal'
    this.afterReveal = transition
    this.completedRounds = Math.max(this.completedRounds, this.round)
    this.deadline = now + revealDuration
    for (const key of ['skip', 'reroll']) this.clearVote(key)
    for (const member of this.members.values()) this.endMark(member)
    this.archive(this.word.word, authorName)
    this.say(`答案是「${this.word.word}」。`)
    if (!this.reconcileVotes()) this.broadcastStates()
  }

  private archive(answer: string | null = null, authorName?: string) {
    try {
      const completed = [...this.marks.values()].filter(mark => mark.complete)
      const signature = completed.map(mark => mark.id).join(',')
      if (!signature || signature === this.lastArchived) return false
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

  private resetBoard() {
    this.marks.clear()
    this.pointCount = 0
    for (const member of this.members.values()) {
      member.active = undefined
      member.redo = []
    }
    this.broadcast({ type: 'board', marks: [] })
  }

  private removeMark(id: string) {
    const mark = this.marks.get(id)
    if (!mark) return
    this.pointCount -= mark.points.length
    this.marks.delete(id)
    this.broadcast({ type: 'remove', id })
  }

  private endMark(member: Member) {
    if (!member.active) return
    const mark = this.marks.get(member.active)
    member.active = undefined
    if (!mark) return
    mark.complete = true
    this.broadcast({ type: 'end', id: mark.id })
  }
}

export class Rooms {
  readonly active = new Map<string, Room>()
  private readonly idleTimeoutMs: number

  constructor(private readonly store: Store, options: { idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000
  }

  create(options: RoomOptions, user: User) {
    if (this.active.size >= this.store.serviceSettings().maxRooms) throw new Error('服务器画室已满')
    if (options.mode === 'guess') questions(options, this.store)
    else validatePrivateWords(options)
    let id: string
    do {
      id = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
    } while (this.active.has(id))
    const room = new Room(id, options, user, this.store, this.idleTimeoutMs)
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

  tick(now: number) {
    for (const [id, room] of this.active) if (!room.tick(now)) this.active.delete(id)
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
  }
}
