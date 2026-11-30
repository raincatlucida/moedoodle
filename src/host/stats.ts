import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { beijingDay, statsSince, type DrawingStroke, type PublicStats, type StatsRange, type StatsReport, type UsageCount } from '../shared/stats.js'
import { DrawingStatsStore } from './drawing-stats.js'
import { GameStatsStore } from './game-stats.js'

interface PendingDrawing { account: string; at: number; strokes: DrawingStroke[] }
const maxPendingStrokes = 4096
const publicMinimumPlayers = 3

export class StatsStore {
  readonly drawing: DrawingStatsStore
  readonly games: GameStatsStore
  private readonly findActor: (account: string) => string | undefined
  private readonly pending = new Map<string, PendingDrawing>()
  private pendingCount = 0
  private flushTimer?: ReturnType<typeof setTimeout>
  private lastFlushError?: number

  constructor(db: DatabaseSync) {
    // 账号被清理或删除时解除关联，已累计的全站汇总仍保留。
    db.exec(`
      CREATE TABLE IF NOT EXISTS stats_actors (
        id TEXT NOT NULL PRIMARY KEY, account TEXT UNIQUE REFERENCES accounts(id) ON DELETE SET NULL
      )
    `)
    const actor = db.prepare('SELECT id FROM stats_actors WHERE account = ?')
    const createActor = db.prepare(`
      INSERT INTO stats_actors(id, account) SELECT ?, id FROM accounts WHERE id = ?
      ON CONFLICT(account) DO NOTHING RETURNING id
    `)
    this.findActor = account => actor.get(account)?.id as string | undefined
    const resolveActor = (account: string) =>
      this.findActor(account) ?? (createActor.get(randomUUID(), account)?.id as string | undefined)
    this.drawing = new DrawingStatsStore(db, resolveActor)
    this.games = new GameStatsStore(db, resolveActor)
    this.games.backfill()
  }

  recordOnline(account: string, stroke: DrawingStroke, at = Date.now()) {
    if (this.pendingCount >= maxPendingStrokes) {
      this.reportFlushError(new Error('笔画统计队列已满'))
      return
    }
    const key = account + ':' + beijingDay(at)
    let group = this.pending.get(key)
    if (!group) {
      group = { account, at, strokes: [] }
      this.pending.set(key, group)
    }
    group.strokes.push(stroke)
    this.pendingCount++
    this.scheduleFlush(500)
  }

  private scheduleFlush(delay: number) {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => this.flushOnline(), delay)
    this.flushTimer.unref()
  }

  private reportFlushError(error: unknown) {
    const now = Date.now()
    if (this.lastFlushError === undefined || now - this.lastFlushError >= 10_000) {
      this.lastFlushError = now
      console.error('笔画统计写入失败', error)
    }
  }

  flushOnline(retry = true) {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    for (const [key, group] of this.pending) {
      try {
        this.drawing.record(group.account, 'online', group.strokes, group.at)
        this.pending.delete(key)
        this.pendingCount -= group.strokes.length
      } catch (error) {
        this.reportFlushError(error)
      }
    }
    if (retry && this.pending.size) this.scheduleFlush(2500)
  }

  flushForBackup() {
    this.flushOnline()
    if (this.pending.size) throw new Error('笔画统计尚未写入，无法生成完整备份')
  }

  report(range: StatsRange, account?: string, now = Date.now()): StatsReport {
    this.flushOnline()
    const since = statsSince(range, now)
    const fromDay = since === undefined ? null : beijingDay(since)
    const toDay = beijingDay(now)
    const actor = account === undefined ? undefined : this.findActor(account)
    // 个人没有统计身份时不能落到全站查询。
    if (account !== undefined && actor === undefined) {
      return { range, fromDay, toDay, drawing: { strokes: 0, brushes: [], colors: [] }, games: [] }
    }
    this.games.expireSolo(now)
    const gamePlugins = this.games.pluginReport(since, actor)
    const bundledReplays = account !== undefined && actor !== undefined ? this.games.recentBundledReplays(account, actor, since) : []
    const recentBundledGames = account === undefined ? this.games.recentBundledGames(since) : []
    return {
      range, fromDay, toDay, drawing: this.drawing.summary(fromDay ?? undefined, actor), games: this.games.summary(since, actor),
      ...(gamePlugins.rows.length || gamePlugins.legacyCompleted ? { gamePlugins } : {}),
      ...(bundledReplays.length ? { bundledReplays } : {}),
      ...(recentBundledGames.length ? { recentBundledGames } : {}),
    }
  }

  pluginMatch(id: string, account?: string, now = Date.now()) {
    const actor = account === undefined ? undefined : this.findActor(account)
    if (account !== undefined && actor === undefined) return
    this.games.expireSolo(now)
    return this.games.pluginMatch(id, actor)
  }

  publicReport(now = Date.now()): PublicStats {
    this.flushOnline()
    const since = statsSince('7d', now)!
    const fromDay = beijingDay(since)
    const toDay = beijingDay(now)
    const drawing = this.drawing.summary(fromDay)
    const games = this.games.summary(since)
    const top = <K extends string>(items: UsageCount<K>[]) => items
      .filter(item => item.players >= publicMinimumPlayers)
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, 3).map(({ key, count }) => ({ key, count }))
    return {
      range: '7d', fromDay: fromDay!, toDay, brushes: top(drawing.brushes), colors: top(drawing.colors),
      games: games.filter(game => game.players >= publicMinimumPlayers)
        .sort((a, b) => b.starts - a.starts || a.mode.localeCompare(b.mode))
        .slice(0, 3).map(({ mode, starts }) => ({ mode, starts })),
    }
  }
}
