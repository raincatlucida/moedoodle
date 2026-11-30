import type { DatabaseSync } from 'node:sqlite'
import type { GamePluginRun, GamePluginRunStore } from './play.js'

export class SqliteGamePluginRunStore implements GamePluginRunStore {
  private readonly select
  private readonly upsert
  private readonly removeExpired
  private readonly countRows

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS game_plugin_runs (
        account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(json_valid(state))
      );
      CREATE INDEX IF NOT EXISTS game_plugin_runs_expiry ON game_plugin_runs(expires_at);
    `)
    this.select = db.prepare('SELECT state FROM game_plugin_runs WHERE account_id = ? AND expires_at > ?')
    this.upsert = db.prepare(`
      INSERT INTO game_plugin_runs (account_id, expires_at, state) VALUES (?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET expires_at = excluded.expires_at, state = excluded.state
    `)
    this.removeExpired = db.prepare('DELETE FROM game_plugin_runs WHERE expires_at <= ?')
    this.countRows = db.prepare('SELECT count(*) AS count FROM game_plugin_runs')
  }

  transaction<T>(action: () => T): T {
    // 对局进度和成绩使用同一 SQLite 连接，一起提交或一起回滚。
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = action()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  find(accountId: string, now: number): GamePluginRun | undefined {
    const row = this.select.get(accountId, now)
    if (row) return JSON.parse(String(row.state)) as GamePluginRun
  }

  save(accountId: string, run: GamePluginRun) {
    this.upsert.run(accountId, run.expiresAt, JSON.stringify(run))
  }

  purgeExpired(now: number) {
    this.removeExpired.run(now)
  }

  count() {
    return Number(this.countRows.get()?.count ?? 0)
  }
}
