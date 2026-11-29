import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { minigameModes, type MinigameMode } from '../shared/minigames.js'
import type { GameStatsRow } from '../shared/stats.js'

export class GameStatsStore {
  // 保留进行中局的席位关联，以便账号注销后仍能记录这一局的离场。
  private readonly activeSeats = new Map<string, Map<string, string>>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly resolveActor: (account: string) => string | undefined,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS stats_games (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        startedAt INTEGER NOT NULL,
        settledAt INTEGER,
        status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'endedEarly', 'interrupted')),
        backfilled INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS stats_games_started ON stats_games(startedAt);
      CREATE TABLE IF NOT EXISTS stats_game_members (
        gameId TEXT NOT NULL REFERENCES stats_games(id) ON DELETE CASCADE,
        actorId TEXT NOT NULL REFERENCES stats_actors(id),
        departed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (gameId, actorId)
      );
      CREATE INDEX IF NOT EXISTS stats_game_members_actor ON stats_game_members(actorId, gameId);
    `)
  }

  start(id: string, mode: MinigameMode, accounts: string[], at: number) {
    const seats = this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO stats_games(id, mode, startedAt, status) VALUES (?, ?, ?, 'active')
        ON CONFLICT(id) DO NOTHING
      `).run(id, mode, at)
      if (!inserted.changes) return
      return this.enroll(id, accounts)
    })
    if (seats) this.activeSeats.set(id, seats)
  }

  leave(id: string, account: string) {
    const seats = this.activeSeats.get(id)
    const actor = seats ? seats.get(account) : this.db.prepare('SELECT id FROM stats_actors WHERE account = ?').get(account)?.id
    if (typeof actor !== 'string') return
    this.db.prepare(`
      UPDATE stats_game_members SET departed = 1
      WHERE gameId = ? AND actorId = ? AND departed = 0
        AND gameId IN (SELECT id FROM stats_games WHERE id = ? AND status = 'active')
    `).run(id, actor, id)
  }

  finish(id: string, endedEarly: boolean, at: number) {
    try {
      this.db.prepare(`
        UPDATE stats_games
        SET status = ?, settledAt = CASE WHEN ? >= startedAt THEN ? END
        WHERE id = ? AND status = 'active'
      `).run(endedEarly ? 'endedEarly' : 'completed', at, at, id)
    } finally {
      this.activeSeats.delete(id)
    }
  }

  interruptOpen() {
    this.db.prepare("UPDATE stats_games SET status = 'interrupted' WHERE status = 'active'").run()
    this.activeSeats.clear()
  }

  backfill() {
    this.transaction(() => {
      // 回放已落盘时可补齐单独失败的统计结算，避免启动时误记为中断。
      this.db.exec(`
        UPDATE stats_games
        SET status = CASE WHEN replay.endedEarly THEN 'endedEarly' ELSE 'completed' END,
          settledAt = CASE WHEN replay.createdAt >= stats_games.startedAt THEN replay.createdAt END
        FROM minigame_replays replay
        WHERE stats_games.id = replay.id AND stats_games.status = 'active'
      `)
      const replays = this.db.prepare(`
        SELECT id, mode, createdAt, endedEarly
        FROM minigame_replays
        WHERE NOT EXISTS (SELECT 1 FROM stats_games WHERE stats_games.id = minigame_replays.id)
      `).all()
      const insert = this.db.prepare(`
        INSERT INTO stats_games(id, mode, startedAt, status, backfilled)
        VALUES (?, ?, ?, ?, 1)
      `)
      const participants = this.db.prepare('SELECT account FROM minigame_replay_access WHERE replay = ?')
      for (const replay of replays) {
        const id = String(replay.id)
        // 旧回放只有归档时间和整局状态，无法推导开局时间或个人结局。
        insert.run(id, replay.mode, replay.createdAt, replay.endedEarly ? 'endedEarly' : 'completed')
        this.enroll(id, participants.all(id).map(row => String(row.account)))
      }
    })
  }

  summary(since: number | undefined, actor?: string): GameStatsRow[] {
    const personal = actor !== undefined
    const join = personal ? 'JOIN stats_game_members seat ON seat.gameId = game.id AND seat.actorId = ?' : ''
    const conditions = since === undefined ? '' : 'WHERE game.startedAt >= ?'
    const params: SQLInputValue[] = []
    if (personal) params.push(actor)
    if (since !== undefined) params.push(since)
    if (personal) params.push(actor)
    const rows = this.db.prepare(`
      WITH selected AS (
        SELECT game.*, ${personal ? 'seat.departed' : '0 AS departed'}
        FROM stats_games game ${join} ${conditions}
      ), outcomes AS (
        SELECT mode, count(*) AS starts,
          sum(CASE WHEN status = 'completed' ${personal ? 'AND departed = 0 AND backfilled = 0' : ''} THEN 1 ELSE 0 END) AS completed,
          sum(status = 'endedEarly') AS endedEarly,
          sum(status = 'interrupted') AS interrupted,
          sum(status = 'active') AS active,
          avg((settledAt - startedAt) / 1000.0) AS averageSeconds,
          count(settledAt) AS durationSamples,
          sum(backfilled) AS backfilled
        FROM selected GROUP BY mode
      ), seats AS (
        SELECT game.mode, count(*) AS participations, count(DISTINCT seat.actorId) AS players, sum(seat.departed) AS left
        FROM selected game JOIN stats_game_members seat ON game.id = seat.gameId
        ${personal ? 'WHERE seat.actorId = ?' : ''}
        GROUP BY game.mode
      )
      SELECT outcomes.*, seats.participations, seats.players, seats.left
      FROM outcomes LEFT JOIN seats USING (mode)
    `).all(...params)
    const byMode = new Map(rows.map(row => [row.mode, row]))
    return minigameModes.map(mode => {
      const row = byMode.get(mode)
      const backfilled = Number(row?.backfilled ?? 0)
      return {
        mode,
        starts: Number(row?.starts ?? 0),
        participations: Number(row?.participations ?? 0),
        players: Number(row?.players ?? 0),
        completed: Number(row?.completed ?? 0),
        endedEarly: Number(row?.endedEarly ?? 0),
        interrupted: Number(row?.interrupted ?? 0),
        active: Number(row?.active ?? 0),
        averageSeconds: row?.averageSeconds == null ? null : Number(row.averageSeconds),
        durationSamples: Number(row?.durationSamples ?? 0),
        backfilled,
        unknownCompletions: personal ? backfilled : 0,
        left: Number(row?.left ?? 0),
      }
    })
  }

  private enroll(id: string, accounts: string[]) {
    const seats = new Map<string, string>()
    const insert = this.db.prepare('INSERT INTO stats_game_members(gameId, actorId) VALUES (?, ?) ON CONFLICT DO NOTHING')
    for (const account of new Set(accounts)) {
      const actor = this.resolveActor(account)
      if (!actor) continue
      insert.run(id, actor)
      seats.set(account, actor)
    }
    return seats
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
