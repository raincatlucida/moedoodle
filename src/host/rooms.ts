import { randomInt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WebSocket } from 'ws'
import type { ChatLine, Command, Mark, Player, RoomConfig, RoomEditableConfig, RoomEvent, RoomOptions, RoomState, RoomSummary, User } from '../shared/protocol.js'
import { normalizeWord, validatePrivateWords } from '../shared/validation.js'
import type { Store } from './store.js'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const maxBoardPoints = 16_000
const maxMarks = 600
const gracePeriod = 45_000

type RoomCommand = Exclude<Command, { type: 'join' }>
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

interface Member extends Player {
  socket?: WebSocket
  disconnectedAt?: number
  active?: string
  redo: Mark[]
}

export function send(socket: WebSocket, event: RoomEvent) {
  if (socket.readyState !== socket.OPEN) return
  if (socket.bufferedAmount > 2_000_000) {
    socket.terminate()
    return
  }
  socket.send(JSON.stringify(event))
}

export class Room {
  private readonly members = new Map<string, Member>()
  private readonly marks = new Map<string, Mark>()
  private readonly messages: ChatLine[] = []
  private readonly votes = new Map<string, Set<string>>()
  private readonly playedWords = new Set<string>()
  private readonly removed = new Set<string>()
  private roundPlayers: string[] = []
  private nextArtistIndex = 0
  private phase: RoomState['phase'] = 'lobby'
  private deadline: number | null = null
  private round = 0
  private waitingForReconnect = false
  private artist: string | null = null
  private word: Question | null = null
  private choices: Question[] = []
  private flowers = new Set<string>()
  private halfGuessed = new Set<string>()
  private gameWords: Question[] = []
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

  constructor(readonly id: string, { password, ...options }: RoomOptions, host: User, private readonly store: Store) {
    this.host = host.id
    this.options = options
    this.password = this.hashPassword(password)
    this.members.set(host.id, this.newMember(host))
  }

  rename(id: string, name: string) {
    const member = this.members.get(id)
    if (!member) return
    member.name = name
    this.broadcastStates()
  }

  isHost(user: string) { return this.host === user }

  config(): RoomEditableConfig {
    return { ...this.options, hasPassword: this.password !== null }
  }

  updateConfig({ password, ...config }: RoomConfig & { password?: string }): RoomEditableConfig {
    if (!['lobby', 'finished'].includes(this.phase)) throw new Error('对局进行中，暂不能修改规则')
    if (config.capacity < this.members.size) throw new Error('人数上限不能低于已占用名额')
    if (config.mode === 'guess') questions(config, this.store)
    else validatePrivateWords(config)
    if (password !== undefined) this.password = this.hashPassword(password)
    if (this.options.mode !== config.mode) {
      this.phase = 'lobby'
      this.artist = null
      this.word = null
      this.round = 0
      this.votes.clear()
      for (const member of this.members.values()) {
        this.endMark(member)
        member.score = 0
        member.guessed = false
      }
    }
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
    return [...this.members.values()].filter(member => member.online).length
  }

  verifyJoin(user: string, password: string) {
    if (this.removed.has(user)) return { status: 403, error: '你已被投票移出房间' }
    if (this.members.has(user)) return
    if (this.password && !timingSafeEqual(this.password, scryptSync(password, this.salt, 32, { N: 1024 }))) {
      return { status: 403, error: '画室密码不正确' }
    }
    if (this.members.size >= this.options.capacity) return { status: 409, error: '画室已满' }
  }

  join(user: User, password: string, socket: WebSocket) {
    const failure = this.verifyJoin(user.id, password)
    if (failure) throw new Error(failure.error)
    let member = this.members.get(user.id)
    if (!member) {
      member = this.newMember(user)
      this.members.set(user.id, member)
      if (!this.members.has(this.host)) this.host = user.id
    }
    if (member.socket && member.socket !== socket) {
      this.endMark(member)
      member.socket.close(4001, 'replaced')
    }
    member.socket = socket
    member.online = true
    member.disconnectedAt = undefined
    send(socket, { type: 'board', marks: [...this.marks.values()] })
    for (const line of this.messages) send(socket, { type: 'message', line })
    this.broadcastStates()
  }

  disconnect(id: string, socket: WebSocket) {
    const member = this.members.get(id)
    if (member?.socket !== socket) return
    this.endMark(member)
    member.socket = undefined
    member.online = false
    member.disconnectedAt = Date.now()
    this.broadcastStates()
  }

  announce(message: string) { this.say(message) }

  close(message: string) {
    for (const member of this.members.values()) {
      if (!member.socket) continue
      send(member.socket, { type: 'closed', message })
      member.socket.close(4003, 'room closed')
    }
  }

  remove(id: string, message: string) {
    const member = this.members.get(id)
    if (!member) return
    this.endMark(member)
    this.members.delete(id)
    if (member.socket) {
      send(member.socket, { type: 'closed', message })
      member.socket.close(4003, 'removed')
    }
    this.votes.clear()
    if (this.host === id && this.members.size) {
      const successor = [...this.members.values()].find(player => player.online)
      this.host = successor?.id ?? this.members.keys().next().value!
    }
    if (this.artist === id && ['drawing', 'choosing'].includes(this.phase)) {
      if (this.phase === 'choosing') this.beginDrawing(0, Date.now())
      this.reveal()
    }
    else this.broadcastStates()
  }

  tick(now: number) {
    for (const member of this.members.values()) {
      if (member.disconnectedAt !== undefined && now - member.disconnectedAt >= gracePeriod) {
        this.remove(member.id, '重连窗口已结束')
      }
    }
    if (!this.members.size || (now - this.createdAt > gracePeriod &&
      [...this.members.values()].every(member => !member.online && member.disconnectedAt === undefined))) return false
    if (this.deadline !== null && now >= this.deadline) {
      if (this.phase === 'choosing') this.beginDrawing(0, now)
      else if (this.phase === 'drawing') this.reveal(now)
      else if (this.phase === 'reveal') this.advance(now)
    } else if (this.phase === 'drawing' && this.deadline !== null && this.options.hints === 'automatic') {
      if (now >= this.wordHintAt && this.hintLevel === 0) this.hint(1)
      else if (this.deadline - now <= 15_000 && this.hintLevel === 1) this.hint(2)
    }
    return true
  }

  command(id: string, socket: WebSocket, command: RoomCommand) {
    const member = this.members.get(id)
    if (member?.socket !== socket) throw new Error('请重新加入房间')
    if (this.deadline !== null && Date.now() >= this.deadline) this.tick(Date.now())
    if (command.type === 'leave') return this.remove(id, '已离开画室')
    if (command.type === 'choose') {
      if (this.phase !== 'choosing' || id !== this.artist || !this.choices[command.index]) throw new Error('当前无法选择该题目')
      return this.beginDrawing(command.index, Date.now())
    }
    if (command.type === 'chat') return this.chat(member, command.text)
    if (command.type === 'vote') return this.vote(member, command.action, command.target)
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
      const latest = Array.from(this.marks.values()).reverse().find(mark => mark.owner === id && mark.complete)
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
    return { id: user.id, name: user.name, online: false, score: 0, guessed: false, redo: [] }
  }

  private canDraw(id: string) {
    if (this.options.mode === 'together') return true
    if (this.options.mode === 'host') return id === this.host
    return this.phase === 'drawing' && id === this.artist
  }

  private broadcast(event: RoomEvent) {
    for (const member of this.members.values()) if (member.socket) send(member.socket, event)
  }

  private broadcastStates() {
    const players = [...this.members.values()].map(({ id, name, online, score, guessed }) => ({
      id, name, online, score, guessed, spectator: this.isSpectator(id),
    }))
    for (const member of this.members.values()) {
      if (!member.socket) continue
      const prompt = this.phase === 'drawing' && this.artist !== member.id ? null : this.word?.word ?? null
      send(member.socket, { type: 'state', state: {
        room: this.summary(), host: this.host, players, artist: this.artist, phase: this.phase, round: this.round,
        drawSeconds: this.options.seconds,
        ...(this.phase === 'choosing' && member.id === this.artist ? { choices: this.choices.map(entry => entry.word) } : {}),
        rounds: this.options.rounds, artistOrder: this.options.artistOrder, hints: this.options.hints, deadline: this.deadline, prompt, canDraw: this.canDraw(member.id),
      } })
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
        member.score += points
        const artist = this.artist && this.members.get(this.artist)
        if (artist) {
          artist.score += artistPoints
          this.recordRanking(artist.id, artistPoints, 0)
        }
        this.recordRanking(member.id, points, 0)
        this.say(`${member.name} 猜中了！+${points} 分${alreadyHalf ? '（补全满分 5 分）' : ''}（画师 +${artistPoints} 分）`)
        if ([...this.members.values()].filter(player => player.online && player.id !== this.artist && !this.isSpectator(player.id))
          .every(player => player.guessed)) {
          this.reveal()
        } else this.broadcastStates()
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

  private vote(member: Member, action: 'skip' | 'restart' | 'kick', target?: string) {
    if (action === 'skip' && this.phase !== 'drawing') throw new Error('当前没有进行中的回合')
    if (action === 'restart' && (this.options.mode !== 'guess' || this.phase === 'lobby')) throw new Error('当前无法重开')
    if (action === 'kick' && (!target || target === this.host || target === member.id || !this.members.has(target))) {
      throw new Error('无法发起该投票')
    }
    const key = action === 'kick' ? `kick:${target}` : action
    const votes = this.votes.get(key) ?? new Set<string>()
    if (votes.has(member.id)) return
    const excluded = action === 'skip' ? this.artist : action === 'kick' ? target : null
    const eligible = [...this.members.values()].filter(player => player.online && player.id !== excluded &&
      (action !== 'skip' || !this.isSpectator(player.id)))
    if (!eligible.some(player => player.id === member.id)) throw new Error('当前不能参与该投票')
    const threshold = Math.max(1, action === 'kick' ? Math.ceil(eligible.length * 0.7) :
      action === 'skip' ? Math.ceil(eligible.length / 2) : Math.floor(eligible.length / 2) + 1)
    votes.add(member.id)
    this.votes.set(key, votes)
    const count = eligible.filter(player => votes.has(player.id)).length
    this.say(`${{ skip: '跳过', restart: '重开', kick: '移出玩家' }[action]}投票 ${count}/${threshold}`)
    if (count < threshold) return
    this.votes.delete(key)
    if (action === 'kick' && target) {
      if (this.removed.size >= 100) throw new Error('该画室已达到移出记录上限')
      this.removed.add(target)
      this.remove(target, '你已被投票移出房间')
    }
    else if (action === 'skip') this.reveal()
    else if (action === 'restart') {
      this.start(['choosing', 'drawing', 'reveal'].includes(this.phase))
    }
  }

  private start(reuseQuestions = false) {
    const online = [...this.members.values()].filter(member => member.online)
    if (online.length < 2) throw new Error('至少需要两位玩家')
    const fixedArtist = reuseQuestions ? this.fixedArtist : this.options.artistOrder === 'host' ? this.host : null
    if (fixedArtist && !this.members.get(fixedArtist)?.online) throw new Error('固定画师需要在线作画')
    const gameWords = reuseQuestions ? this.gameWords : questions(this.options, this.store)
    if (!gameWords.length) throw new Error('题库为空')
    if (this.phase === 'drawing') this.reveal()
    this.gameWords = gameWords
    this.fixedArtist = fixedArtist
    this.roundPlayers = online.map(member => member.id)
    this.nextArtistIndex = 0
    this.playedWords.clear()
    this.round = 0
    for (const member of this.members.values()) member.score = 0
    this.advance(Date.now())
  }

  private advance(now: number) {
    const artists = this.roundPlayers.filter(id => this.members.get(id)?.online)
    const fixedArtist = this.fixedArtist
    const enoughPlayers = artists.length >= 2
    const artistAvailable = !fixedArtist || artists.includes(fixedArtist)
    if (this.round >= this.options.rounds || !enoughPlayers || !artistAvailable) {
      if (this.round < this.options.rounds && this.canResumeAfterReconnect(artists, fixedArtist)) {
        if (!this.waitingForReconnect) this.say('正在等待玩家重连，返回后继续下一轮。')
        this.waitingForReconnect = true
        return
      }
      this.waitingForReconnect = false
      const winner = [...this.members.values()].sort((left, right) => right.score - left.score)[0]?.name ?? null
      try {
        this.store.logMatch(this.options.title, this.roundPlayers.length, this.round, this.id, winner)
        this.store.incrementGamesPlayed(this.roundPlayers)
      }
      catch (error) { console.error('保存对局日志失败', error) }
      this.phase = 'finished'
      this.artist = null
      this.deadline = null
      this.broadcastStates()
      return
    }
    this.waitingForReconnect = false
    this.artist = fixedArtist ?? this.nextArtist(artists)
    this.round++
    const all = this.gameWords
    const unused = all.filter(word => !this.playedWords.has(word.word))
    const pool = unused.length ? unused : all
    this.word = null
    this.choices = []
    const remaining = pool.slice()
    while (remaining.length && this.choices.length < (this.options.chooseWord ? 3 : 1)) {
      this.choices.push(remaining.splice(randomInt(remaining.length), 1)[0])
    }
    this.hintLevel = 0
    this.votes.clear()
    this.flowers.clear()
    this.halfGuessed.clear()
    for (const member of this.members.values()) member.guessed = false
    this.resetBoard()
    if (this.choices.length < 2) { this.beginDrawing(0, now); return }
    this.phase = 'choosing'
    this.deadline = now + 10_000
    this.broadcastStates()
  }

  private beginDrawing(index: number, now: number) {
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

  private reveal(now = Date.now()) {
    if (this.phase !== 'drawing') return
    this.phase = 'reveal'
    this.deadline = now + 5000
    for (const member of this.members.values()) this.endMark(member)
    this.archive(this.word?.word)
    this.say(`答案是「${this.word?.word ?? ''}」。`)
    this.broadcastStates()
  }

  private archive(answer: string | null = null) {
    try {
      const completed = [...this.marks.values()].filter(mark => mark.complete)
      const signature = completed.map(mark => mark.id).join(',')
      if (!signature || signature === this.lastArchived) return false
      const author = this.members.get(this.artist ?? this.host)?.name
      this.store.saveReview(this.options.title, answer, completed, this.members.keys(), { author, roomCode: this.id })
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

  constructor(private readonly store: Store) {}

  create(options: RoomOptions, user: User) {
    if (this.active.size >= this.store.serviceSettings().maxRooms) throw new Error('服务器画室已满')
    if (options.mode === 'guess') questions(options, this.store)
    else validatePrivateWords(options)
    let id: string
    do {
      id = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
    } while (this.active.has(id))
    const room = new Room(id, options, user, this.store)
    this.active.set(id, room)
    return room.summary()
  }

  tick(now: number) {
    for (const [id, room] of this.active) if (!room.tick(now)) this.active.delete(id)
  }

  close(id: string) {
    const room = this.active.get(id)
    room?.close('房间已被管理员关闭')
    this.active.delete(id)
    return Boolean(room)
  }
}
