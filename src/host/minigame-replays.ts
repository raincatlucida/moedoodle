import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { MinigameMode, MinigameReplay, MinigameReplaySummary, MinigameResult } from '../shared/minigames.js'

const summaryColumns = 'replay.id, replay.title, replay.mode, replay.createdAt, replay.stepCount, replay.endedEarly, access.favorite'

function summary(row: Record<string, unknown>): MinigameReplaySummary {
  return {
    id: String(row.id), title: String(row.title), mode: row.mode as MinigameMode,
    createdAt: Number(row.createdAt), stepCount: Number(row.stepCount), endedEarly: Boolean(row.endedEarly), favorite: Boolean(row.favorite),
  }
}

export class MinigameReplayStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS minigame_replays (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, title TEXT NOT NULL, createdAt INTEGER NOT NULL,
        stepCount INTEGER NOT NULL, endedEarly INTEGER NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS minigame_replays_recent ON minigame_replays(createdAt DESC, id DESC);
      CREATE TABLE IF NOT EXISTS minigame_replay_access (
        replay TEXT NOT NULL REFERENCES minigame_replays(id) ON DELETE CASCADE,
        account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
        PRIMARY KEY (account, replay)
      );
      CREATE INDEX IF NOT EXISTS minigame_replay_access_replay ON minigame_replay_access(replay);
    `)
    if (!db.prepare('PRAGMA table_info(minigame_replay_access)').all().some(column => column.name === 'favorite')) {
      db.exec('ALTER TABLE minigame_replay_access ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1))')
    }
  }

  save(id: string, mode: MinigameMode, title: string, participants: string[], result: MinigameResult, createdAt: number) {
    const payload = JSON.stringify(result)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const inserted = this.db.prepare(`
        INSERT INTO minigame_replays(id, mode, title, createdAt, stepCount, endedEarly, result)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
      `).run(id, mode, title, createdAt, result.steps.length, Number(result.endedEarly), payload)
      if (inserted.changes) {
        const access = this.db.prepare(`
          INSERT INTO minigame_replay_access(replay, account) SELECT ?, id FROM accounts WHERE id = ?
          ON CONFLICT(account, replay) DO NOTHING
        `)
        for (const participant of participants) access.run(id, participant)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  prune(createdBefore: number) {
    // 回放可用于补记历史结算，统计成功落盘后再清理原始回放。
    return Number(this.db.prepare(`
      DELETE FROM minigame_replays WHERE id IN (
        SELECT replay.id FROM minigame_replays replay
        JOIN stats_games game ON game.id = replay.id AND game.mode = replay.mode
        WHERE replay.createdAt <= ? AND game.source = 'bundled' AND game.status <> 'active'
          AND NOT EXISTS (SELECT 1 FROM minigame_replay_access pinned WHERE pinned.replay = replay.id AND pinned.favorite = 1)
        ORDER BY replay.createdAt, replay.id LIMIT 500
      )
    `).run(createdBefore).changes)
  }

  list(account: string, { mode, q, favoriteOnly, createdSince, offset, limit }: {
    mode?: MinigameMode; q?: string; favoriteOnly?: boolean; createdSince?: number; offset: number; limit: number
  }) {
    const where = ['access.account = ?']
    const params: SQLInputValue[] = [account]
    if (mode) { where.push('replay.mode = ?'); params.push(mode) }
    if (q) { where.push("replay.title LIKE ? ESCAPE '\\'"); params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`) }
    if (favoriteOnly) where.push('access.favorite = 1')
    if (createdSince !== undefined) { where.push('replay.createdAt >= ?'); params.push(createdSince) }
    const source = `FROM minigame_replay_access access JOIN minigame_replays replay ON replay.id = access.replay WHERE ${where.join(' AND ')}`
    const total = Number(this.db.prepare('SELECT count(*) AS count ' + source).get(...params)?.count)
    const replays = this.db.prepare(`
      SELECT ${summaryColumns} ${source}
      ORDER BY access.favorite DESC, replay.createdAt DESC, replay.rowid DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset).map(summary)
    return { replays, total, hasMore: offset + replays.length < total }
  }

  get(account: string, id: string): MinigameReplay | undefined {
    const row = this.db.prepare(`
      SELECT ${summaryColumns}, replay.result
      FROM minigame_replay_access access JOIN minigame_replays replay ON replay.id = access.replay
      WHERE access.account = ? AND replay.id = ?
    `).get(account, id)
    if (!row) return
    return { ...(JSON.parse(String(row.result)) as MinigameResult), ...summary(row) }
  }

  setFavorite(account: string, id: string, favorite: boolean) {
    const result = this.db.prepare('UPDATE minigame_replay_access SET favorite = ? WHERE account = ? AND replay = ?')
      .run(Number(favorite), account, id)
    if (result.changes) return favorite
  }
}
