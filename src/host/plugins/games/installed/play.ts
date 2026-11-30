import { randomUUID } from 'node:crypto'
import type { GamePluginAnswer, GamePluginBundle, GamePluginRound, GamePluginSession, GamePluginStats } from '../../../../shared/game-plugins.js'
import type { GamePluginPlayedRound } from '../../../../shared/stats.js'
import type { GamePluginLibrary } from './library.js'
import type { GameStatsStore } from '../../../game-stats.js'
import { PluginError } from '../../../plugin-archive.js'

const sessionLimit = 512
const activeLifetime = 2 * 60 * 60 * 1000
const completedLifetime = 10 * 60 * 1000

interface ScoredAnswer {
  answer: GamePluginAnswer
  score: number
}

export interface GamePluginRun {
  id: string
  bundle: GamePluginBundle
  step: number
  score: number
  expiresAt: number
  startedAt?: number
  deadline?: number
  previous?: GamePluginAnswer
  stats?: GamePluginStats
  settlement?: ScoredAnswer
  playedRounds?: GamePluginPlayedRound[]
}

export interface GamePluginRunStore {
  transaction<T>(action: () => T): T
  find(accountId: string, now: number): GamePluginRun | undefined
  save(accountId: string, run: GamePluginRun): void
  purgeExpired(now: number): void
  count(): number
}

function snapshot(run: GamePluginRun, now: number): GamePluginSession {
  const question = run.bundle.game.rounds[run.step]
  const session: GamePluginSession = {
    id: run.id,
    serverNow: now,
    plugin: { ...run.bundle.plugin },
    step: run.step,
    score: run.score,
    finished: question === undefined,
  }
  if (question) {
    session.question = { prompt: question.prompt, options: [...question.options] }
    if (question.swatch !== undefined) session.question.swatch = question.swatch
    if (run.deadline !== undefined) session.question.deadline = run.deadline
  }
  if (run.previous) session.previous = { ...run.previous }
  if (run.stats) session.stats = { ...run.stats }
  return session
}

function questionDeadline(bundle: GamePluginBundle, now: number) {
  const seconds = bundle.game.secondsPerQuestion
  return seconds > 0 ? now + seconds * 1000 : undefined
}

export class GamePluginPlay {
  constructor(
    private readonly library: Pick<GamePluginLibrary, 'bundle' | 'recordResult'>,
    private readonly runs: GamePluginRunStore,
    private readonly now: () => number = Date.now,
    private readonly gameStats?: Pick<GameStatsStore, 'startPlugin' | 'finishPlugin'>,
  ) {}

  start(accountId: string, pluginId: string): GamePluginSession {
    const now = this.now()
    return this.runs.transaction(() => {
      const current = this.runs.find(accountId, now)
      if (current?.bundle.plugin.id === pluginId && current.step < current.bundle.game.rounds.length) {
        if (current.startedAt === undefined) {
          const resumed = { ...current, startedAt: now }
          this.recordStart(accountId, resumed, now)
          this.runs.save(accountId, resumed)
          return snapshot(resumed, now)
        }
        return snapshot(current, now)
      }
      const bundle = this.library.bundle(pluginId)
      if (!bundle) throw new PluginError(404, 'game_plugin_missing', '小游戏未启用或已移除')
      if (current?.settlement) {
        throw new PluginError(409, 'game_plugin_settlement_pending', '上一局正在结算，请返回该局重试')
      }
      this.runs.purgeExpired(now)
      if (!current && this.runs.count() >= sessionLimit) {
        throw new PluginError(503, 'game_plugin_capacity', '当前小游戏对局太多，请稍后再试')
      }
      if (current && current.step < current.bundle.game.rounds.length) {
        if (current.startedAt === undefined) this.recordStart(accountId, current, now)
        this.gameStats?.finishPlugin(current.id, 'interrupted', now, [{ id: accountId, score: current.score }], current.playedRounds)
      }

      // 保存开局版本的完整题目，更新或移除插件后仍能继续原局。
      const run: GamePluginRun = {
        id: randomUUID(), bundle, step: 0, score: 0, startedAt: now,
        expiresAt: now + activeLifetime, deadline: questionDeadline(bundle, now),
      }
      this.recordStart(accountId, run, now)
      this.runs.save(accountId, run)
      return snapshot(run, now)
    })
  }

  active(accountId: string): GamePluginSession | null {
    const now = this.now()
    const run = this.runs.find(accountId, now)
    return run && run.step < run.bundle.game.rounds.length ? snapshot(run, now) : null
  }

  get(accountId: string, id: string): GamePluginSession {
    const now = this.now()
    return snapshot(this.find(accountId, id, now), now)
  }

  answer(accountId: string, id: string, step: number, option: number | null): GamePluginSession {
    const now = this.now()
    const response = this.runs.transaction(() => {
      const run = this.find(accountId, id, now)
      if (!Number.isSafeInteger(step) || step < 0) {
        throw new PluginError(400, 'game_plugin_answer_invalid', '题号无效')
      }
      if (step < run.step) return snapshot(run, now)
      const question = run.bundle.game.rounds[run.step]
      if (step > run.step || !question) {
        throw new PluginError(409, 'game_plugin_step_conflict', '当前题目已变化，请刷新对局')
      }

      const outcome = run.settlement ?? this.scoreAnswer(run, question, option, now)
      if (step + 1 === run.bundle.game.rounds.length) {
        // 先保存判定。即使结算失败或服务器重启，过了截止时间仍可用首次答案重试。
        if (!run.settlement) {
          const locked = {
            ...run, settlement: outcome, startedAt: run.startedAt ?? now,
            expiresAt: Math.max(run.expiresAt, now + completedLifetime),
          }
          this.recordStart(accountId, locked, now)
          this.runs.save(accountId, locked)
        }
        return undefined
      }
      const next = {
        ...run, step: step + 1, score: outcome.score, previous: outcome.answer, deadline: questionDeadline(run.bundle, now),
        playedRounds: summarizePlayedRound(run, question, outcome.answer),
      }
      this.runs.save(accountId, next)
      return snapshot(next, now)
    })
    if (response) return response

    // 成绩和完赛状态在同一 SQLite 事务写入，重复请求只读取已有结算。
    return this.runs.transaction(() => {
      const run = this.find(accountId, id, now)
      if (step < run.step) return snapshot(run, now)
      const outcome = run.settlement
      if (!outcome) throw new PluginError(409, 'game_plugin_step_conflict', '当前题目已变化，请刷新对局')
      const total = run.bundle.game.rounds.length
      // 升级前已锁定最后一题的对局在结算时建立明细。
      if (run.startedAt === undefined) this.recordStart(accountId, run, now)
      const stats = this.library.recordResult(accountId, run.bundle.plugin.id, Math.round(outcome.score * 100 / total))
      const playedRounds = summarizePlayedRound(run, run.bundle.game.rounds[run.step], outcome.answer)
      this.gameStats?.finishPlugin(run.id, 'completed', now, [{ id: accountId, score: outcome.score }], playedRounds)
      const completed = {
        ...run, step: total, score: outcome.score, previous: outcome.answer, stats,
        deadline: undefined, settlement: undefined, playedRounds: undefined, expiresAt: now + completedLifetime,
      }
      this.runs.save(accountId, completed)
      return snapshot(completed, now)
    })
  }

  private recordStart(accountId: string, run: GamePluginRun, observedAt: number) {
    // 旧对局只保存过期时间，使用首次纳入统计的时间。
    this.gameStats?.startPlugin(run.id, run.bundle.plugin, 'solo', [accountId], run.startedAt ?? observedAt, run.expiresAt)
  }

  private scoreAnswer(run: GamePluginRun, question: GamePluginRound, option: number | null, now: number): ScoredAnswer {
    const expired = run.deadline !== undefined && now >= run.deadline
    const valid = option === null ? expired : Number.isSafeInteger(option) && option >= 0 && option < question.options.length
    if (!valid) throw new PluginError(400, 'game_plugin_answer_invalid', '请选择有效答案，超时后可以跳过')

    const selectedOption = expired ? null : option
    const answer: GamePluginAnswer = { correctOption: question.correct, correctLabel: question.options[question.correct], selectedOption }
    if (question.explanation !== undefined) answer.explanation = question.explanation
    return { answer, score: run.score + Number(selectedOption === question.correct) }
  }

  private find(accountId: string, id: string, now: number): GamePluginRun {
    const run = this.runs.find(accountId, now)
    if (!run || run.id !== id) {
      throw new PluginError(404, 'game_plugin_session_missing', '找不到此小游戏对局，请重新开始')
    }
    return run
  }
}

function summarizePlayedRound(run: GamePluginRun, question: GamePluginRound, answer: GamePluginAnswer): GamePluginPlayedRound[] {
  return [...(run.playedRounds ?? []), {
    prompt: question.prompt,
    correctLabel: answer.correctLabel,
    answered: Number(answer.selectedOption !== null),
    correct: Number(answer.selectedOption === answer.correctOption),
  }]
}
