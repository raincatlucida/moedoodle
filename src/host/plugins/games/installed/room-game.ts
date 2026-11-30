import { randomUUID } from 'node:crypto'
import type { GamePluginBundle, GamePluginSummary, RoomGamePluginMember, RoomGamePluginView } from '../../../../shared/game-plugins.js'
import type { GamePluginPlayedRound } from '../../../../shared/stats.js'

const invitationLifetime = 5 * 60 * 1000
const revealLifetime = 7 * 1000
const defaultQuestionSeconds = 30
const minimumPlayers = 2

interface Player {
  id: string
  name: string
  score: number
  left: boolean
}

type Phase = RoomGamePluginView['phase']
type EndReason = RoomGamePluginView['endReason']

export interface RoomGamePluginSettlement {
  id: string
  status: 'completed' | 'endedEarly'
  at: number
  scores: { id: string; score: number; left: boolean }[]
  rounds: GamePluginPlayedRound[]
}

export class RoomGamePlugin {
  readonly id = randomUUID()
  private readonly bundle: GamePluginBundle
  private players = new Map<string, Player>()
  private readonly answers = new Map<string, number>()
  private readonly playedRounds: GamePluginPlayedRound[] = []
  private currentPhase: Phase = 'waiting'
  private currentDeadline: number | null
  private step = 0
  private endReason?: EndReason
  private settlement?: RoomGamePluginSettlement

  constructor(bundle: GamePluginBundle, host: RoomGamePluginMember, now: number) {
    this.bundle = structuredClone(bundle)
    this.players.set(host.id, { id: host.id, name: host.name, score: 0, left: false })
    this.currentDeadline = now + invitationLifetime
  }

  get pluginId(): string { return this.bundle.plugin.id }

  get phase(): Phase { return this.currentPhase }

  get deadline(): number | null { return this.currentDeadline }

  setJoined(member: RoomGamePluginMember, joined: boolean, now: number): boolean {
    this.requireWaiting(now)
    if (!joined) return this.players.delete(member.id)
    if (!member.online) throw new Error('请重新连接画室后准备')
    if (this.players.has(member.id)) return false
    this.players.set(member.id, { id: member.id, name: member.name, score: 0, left: false })
    return true
  }

  start(members: readonly RoomGamePluginMember[], now: number,
    recordStart?: (plugin: GamePluginSummary, accounts: string[]) => void): boolean {
    this.requireWaiting(now)
    const locked = new Map<string, Player>()
    for (const member of members) {
      if (member.online && this.players.has(member.id)) {
        locked.set(member.id, { id: member.id, name: member.name, score: 0, left: false })
      }
    }
    if (locked.size < minimumPlayers) throw new Error('至少需要两位在线玩家准备后才能开始')

    recordStart?.(this.bundle.plugin, [...locked.keys()])
    this.players = locked
    this.openQuestion(now)
    return true
  }

  answer(id: string, step: number, option: number, now: number): boolean {
    const player = this.players.get(id)
    if (!player || player.left) throw new Error('当前对局只能由已加入的玩家答题')
    this.requireStep(step)
    if (step < this.step || this.answers.has(id)) return false
    if (this.phase === 'reveal' || (this.phase === 'question' && this.deadline !== null && now >= this.deadline)) {
      throw new Error('本题答题时间已结束')
    }
    if (this.phase !== 'question') throw new Error('当前不在答题阶段')
    const question = this.bundle.game.rounds[this.step]
    if (!Number.isSafeInteger(option) || option < 0 || option >= question.options.length) {
      throw new Error('请选择有效的答案')
    }

    this.answers.set(id, option)
    if (this.allAnswered()) this.reveal(now)
    return true
  }

  next(step: number, now: number): boolean {
    this.requireStep(step)
    if (step < this.step || this.phase === 'finished') return false
    if (this.phase !== 'reveal') throw new Error('请等本题揭晓后再进入下一题')
    this.advance(now)
    return true
  }

  tick(now: number): boolean {
    if (this.deadline === null || now < this.deadline) return false
    if (this.phase === 'waiting') this.finish(now, 'expired')
    else if (this.phase === 'question') this.reveal(now)
    else if (this.phase === 'reveal') this.advance(now)
    return true
  }

  remove(id: string, now: number): boolean {
    if (this.phase === 'waiting') return this.players.delete(id)
    const player = this.players.get(id)
    if (!player || player.left || this.phase === 'finished') return false
    // 保留已提交答案与分数，同一账号退出后可旁观，座位不会重新开放。
    player.left = true
    const remaining = [...this.players.values()].filter(current => !current.left)
    if (remaining.length < minimumPlayers) {
      if (this.phase === 'question') this.scoreQuestion()
      this.finish(now, 'players-left')
    } else if (this.phase === 'question' && this.allAnswered()) {
      this.reveal(now)
    }
    return true
  }

  cancel(now: number) {
    if (this.phase === 'finished') return
    if (this.phase === 'question') this.scoreQuestion()
    this.finish(now, undefined, true)
  }

  takeSettlement() {
    const outcome = this.settlement
    this.settlement = undefined
    return outcome
  }

  view(viewerId: string, members: readonly RoomGamePluginMember[], now: number): RoomGamePluginView {
    const membersById = new Map(members.map(member => [member.id, member]))
    const viewer = this.players.get(viewerId)
    const joined = Boolean(viewer && !viewer.left)
    const result: RoomGamePluginView = {
      id: this.id,
      plugin: { ...this.bundle.plugin },
      phase: this.phase,
      deadline: this.deadline,
      step: this.step,
      serverNow: now,
      joined,
      players: [...this.players.values()].map(player => ({
        id: player.id,
        name: (player.left ? undefined : membersById.get(player.id)?.name) ?? player.name,
        online: !player.left && (membersById.get(player.id)?.online ?? false),
        score: player.score,
        answered: this.answers.has(player.id),
      })),
    }
    if (this.endReason) result.endReason = this.endReason
    if (joined && (this.phase === 'question' || this.phase === 'reveal')) {
      const question = this.bundle.game.rounds[this.step]
      result.question = { prompt: question.prompt, options: [...question.options], ...(question.swatch && { swatch: question.swatch }) }
      if (this.phase === 'reveal') {
        result.reveal = {
          correctOption: question.correct,
          correctLabel: question.options[question.correct],
          selectedOption: this.answers.get(viewerId) ?? null,
          ...(question.explanation && { explanation: question.explanation }),
        }
      }
    }
    return result
  }

  private requireWaiting(now: number) {
    if (this.endReason === 'expired' || (this.phase === 'waiting' && this.deadline !== null && now >= this.deadline)) {
      throw new Error('小游戏邀请已过期')
    }
    if (this.phase !== 'waiting') throw new Error('当前对局已结束等待报名')
  }

  private requireStep(step: number) {
    if (!Number.isSafeInteger(step) || step < 0 || step > this.step) throw new Error('当前题目已变化，请刷新对局')
  }

  private allAnswered() {
    return [...this.players.values()].every(player => player.left || this.answers.has(player.id))
  }

  private advance(now: number) {
    if (this.step + 1 === this.bundle.game.rounds.length) {
      this.finish(now)
    } else {
      this.step += 1
      this.openQuestion(now)
    }
  }

  private openQuestion(now: number) {
    const seconds = this.bundle.game.secondsPerQuestion || defaultQuestionSeconds
    this.currentPhase = 'question'
    this.currentDeadline = now + seconds * 1000
    this.answers.clear()
  }

  private scoreQuestion() {
    const correct = this.bundle.game.rounds[this.step].correct
    let count = 0
    for (const player of this.players.values()) {
      if (this.answers.get(player.id) !== correct) continue
      player.score += 1
      count++
    }
    return count
  }

  private reveal(now: number) {
    const question = this.bundle.game.rounds[this.step]
    this.playedRounds.push({
      prompt: question.prompt, correctLabel: question.options[question.correct],
      answered: this.answers.size, correct: this.scoreQuestion(),
    })
    this.currentPhase = 'reveal'
    this.currentDeadline = now + revealLifetime
  }

  private finish(now: number, reason?: EndReason, cancelled = false) {
    if (this.phase !== 'waiting') {
      this.settlement = {
        id: this.id, status: reason || cancelled ? 'endedEarly' : 'completed', at: now,
        scores: [...this.players.values()].map(({ id, score, left }) => ({ id, score, left })),
        // 提前结束时只保存已经揭晓的题目，避免通过历史读取未公开答案。
        rounds: this.playedRounds.slice(),
      }
    }
    this.currentPhase = 'finished'
    this.currentDeadline = null
    this.endReason = reason
  }
}
