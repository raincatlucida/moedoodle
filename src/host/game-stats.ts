import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { GamePluginSummary } from '../shared/game-plugins.js'
import { bundledGamePlugins, minigameModes, type MinigameMode } from '../shared/minigames.js'
import type { GamePluginMatch, GamePluginMatchDetail, GamePluginMatchStatus, GamePluginPlayedRound, GamePluginPlayMode, GamePluginReport, GameStatsRow, StatsReport } from '../shared/stats.js'
import type { RoomGamePluginSettlement } from './plugins/games/installed/room-game.js'

type PluginIdentity = Pick<GamePluginSummary, 'id' | 'name' | 'version' | 'revision' | 'roundCount'>
type PluginOutcome = Exclude<GamePluginMatchStatus, 'active'>
type PluginScore = { id: string; score: number; left?: boolean }
type StoredRoomSettlement = Omit<RoomGamePluginSettlement, 'id' | 'scores'> & { actorScores: PluginScore[] }
const pendingSettlement = 'EXISTS (SELECT 1 FROM stats_room_settlements waiting WHERE waiting.gameId = game.id)'

function pluginMatch(row: Record<string, SQLOutputValue>): GamePluginMatch {
  return {
    id: String(row.id), pluginId: String(row.mode), name: String(row.pluginName), version: String(row.pluginVersion),
    session: row.session === 'solo' ? 'solo' : 'room',
    startedAt: Number(row.startedAt), settledAt: row.settledAt === null ? null : Number(row.settledAt),
    status: row.status as GamePluginMatchStatus, score: row.score == null ? null : Number(row.score),
    totalRounds: Number(row.totalRounds),
    ...(row.settlementPending ? { settlementPending: true } : {}),
  }
}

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
      CREATE TABLE IF NOT EXISTS stats_room_settlements (
        gameId TEXT PRIMARY KEY REFERENCES stats_games(id) ON DELETE CASCADE,
        payload TEXT NOT NULL
      );
    `)
    this.migratePluginHistory()
  }

  private migratePluginHistory() {
    if (this.db.prepare('PRAGMA table_info(stats_games)').all().some(column => column.name === 'source')) return
    this.transaction(() => {
      this.db.exec(`
        ALTER TABLE stats_games ADD COLUMN source TEXT NOT NULL DEFAULT 'bundled';
        ALTER TABLE stats_games ADD COLUMN session TEXT NOT NULL DEFAULT 'room';
        ALTER TABLE stats_games ADD COLUMN pluginName TEXT;
        ALTER TABLE stats_games ADD COLUMN pluginVersion TEXT;
        ALTER TABLE stats_games ADD COLUMN pluginRevision TEXT;
        ALTER TABLE stats_games ADD COLUMN totalRounds INTEGER;
        ALTER TABLE stats_games ADD COLUMN expiresAt INTEGER;
        ALTER TABLE stats_games ADD COLUMN playedRounds TEXT;
        ALTER TABLE stats_game_members ADD COLUMN score INTEGER;
        CREATE INDEX stats_games_plugin_report ON stats_games(source, startedAt DESC);
        CREATE INDEX stats_games_solo_expiry ON stats_games(expiresAt) WHERE session = 'solo' AND status = 'active';
        CREATE TABLE stats_game_legacy_plugins (
          actorId TEXT NOT NULL REFERENCES stats_actors(id),
          pluginId TEXT NOT NULL,
          pluginName TEXT NOT NULL,
          completed INTEGER NOT NULL,
          PRIMARY KEY (actorId, pluginId)
        );
      `)
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'game_plugin_stats'").get()) return
      // 旧版只有累计成绩。保存迁移当时的基线，后续新局从真实席位结算。
      const old = this.db.prepare('SELECT account_id, plugin_id, plays FROM game_plugin_stats').iterate()
      const names = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'game_plugins'").get()
        ? this.db.prepare("SELECT json_extract(manifest, '$.name') AS name FROM game_plugins WHERE id = ? AND json_valid(manifest)")
        : undefined
      const insert = this.db.prepare('INSERT INTO stats_game_legacy_plugins(actorId, pluginId, pluginName, completed) VALUES (?, ?, ?, ?)')
      for (const row of old) {
        const actor = this.resolveActor(String(row.account_id))
        if (actor) insert.run(actor, row.plugin_id, names?.get(row.plugin_id)?.name ?? row.plugin_id, row.plays)
      }
    })
  }

  start(id: string, mode: MinigameMode, accounts: string[], at: number) {
    const plugin = bundledGamePlugins[mode]
    const seats = this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO stats_games(id, mode, startedAt, status, pluginName, pluginVersion)
        VALUES (?, ?, ?, 'active', ?, ?)
        ON CONFLICT(id) DO NOTHING
      `).run(id, mode, at, plugin.name, plugin.version)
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

  startPlugin(id: string, plugin: PluginIdentity, session: GamePluginPlayMode, accounts: string[], at: number, expiresAt?: number) {
    const seats = this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO stats_games(id, mode, startedAt, status, source, session, pluginName, pluginVersion, pluginRevision, totalRounds, expiresAt)
        VALUES (?, ?, ?, 'active', 'installed', ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
      `).run(id, plugin.id, at, session, plugin.name, plugin.version, plugin.revision, plugin.roundCount, expiresAt ?? null)
      if (inserted.changes) return this.enroll(id, accounts)
      if (session === 'solo' && expiresAt !== undefined) {
        this.db.prepare(`
          UPDATE stats_games SET expiresAt = max(coalesce(expiresAt, ?), ?)
          WHERE id = ? AND source = 'installed' AND mode = ? AND session = 'solo' AND status = 'active'
        `).run(expiresAt, expiresAt, id, plugin.id)
      }
    })
    if (seats && session === 'room') this.activeSeats.set(id, seats)
  }

  private resolvePluginScores(id: string, scores: PluginScore[]): PluginScore[] {
    if (!scores.length) return []
    const seats = this.activeSeats.get(id)
    const actorFor = this.db.prepare('SELECT id FROM stats_actors WHERE account = ?')
    return scores.flatMap(result => {
      const actor = seats?.get(result.id) ?? actorFor.get(result.id)?.id
      return typeof actor === 'string' ? [{ ...result, id: actor }] : []
    })
  }

  finishPlugin(id: string, status: PluginOutcome, at: number, scores: PluginScore[] = [], rounds: GamePluginPlayedRound[] = []) {
    this.finishPluginForActors(id, status, at, this.resolvePluginScores(id, scores), rounds)
  }

  private finishPluginForActors(id: string, status: PluginOutcome, at: number, scores: PluginScore[], rounds: GamePluginPlayedRound[]) {
    this.transaction(() => {
      const updated = this.db.prepare(`
        UPDATE stats_games SET status = ?, settledAt = max(startedAt, ?), playedRounds = ?
        WHERE id = ? AND source = 'installed' AND status = 'active'
      `).run(status, at, rounds.length ? JSON.stringify(rounds) : null, id)
      this.db.prepare('DELETE FROM stats_room_settlements WHERE gameId = ?').run(id)
      if (!updated.changes) return
      const update = this.db.prepare('UPDATE stats_game_members SET score = ?, departed = max(departed, ?) WHERE gameId = ? AND actorId = ?')
      for (const result of scores) {
        update.run(result.score, Number(result.left ?? false), id, result.id)
      }
    })
    this.activeSeats.delete(id)
  }

  rememberRoomSettlement(result: RoomGamePluginSettlement) {
    const { id, status, at, scores, rounds } = result
    const payload: StoredRoomSettlement = { status, at, rounds, actorScores: this.resolvePluginScores(id, scores) }
    this.db.prepare(`
      INSERT INTO stats_room_settlements(gameId, payload)
      SELECT id, ? FROM stats_games WHERE id = ? AND source = 'installed' AND session = 'room' AND status = 'active'
      ON CONFLICT(gameId) DO NOTHING
    `).run(JSON.stringify(payload), id)
  }

  recoverRoomSettlements() {
    const rows = this.db.prepare('SELECT gameId, payload FROM stats_room_settlements ORDER BY gameId').all()
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.payload)) as StoredRoomSettlement | RoomGamePluginSettlement
        const { status, at, rounds } = payload
        const id = String(row.gameId)
        if ('actorScores' in payload) this.finishPluginForActors(id, status, at, payload.actorScores, rounds)
        else this.finishPlugin(id, status, at, payload.scores, rounds)
      } catch (error) { console.error('恢复多人插件对局结算失败', error) }
    }
  }

  expireSolo(now: number) {
    this.db.prepare(`
      UPDATE stats_games SET status = 'interrupted', settledAt = expiresAt
      WHERE session = 'solo' AND status = 'active' AND expiresAt <= ?
    `).run(now)
  }

  finish(id: string, endedEarly: boolean, at: number) {
    try {
      const result = this.db.prepare(`
        UPDATE stats_games
        SET status = ?, settledAt = CASE WHEN ? >= startedAt THEN ? END
        WHERE id = ? AND source = 'bundled' AND status = 'active'
      `).run(endedEarly ? 'endedEarly' : 'completed', at, at, id)
      return result.changes > 0
    } finally {
      this.activeSeats.delete(id)
    }
  }

  interruptOpen() {
    this.recoverRoomSettlements()
    this.db.prepare(`
      UPDATE stats_games SET status = 'interrupted' WHERE status = 'active' AND session = 'room'
      AND NOT EXISTS (SELECT 1 FROM stats_room_settlements queue WHERE queue.gameId = stats_games.id)
    `).run()
    this.activeSeats.clear()
  }

  backfill(id?: string) {
    const byId = id === undefined ? [] : [id]
    this.transaction(() => {
      // 回放已落盘时可补齐单独失败的统计结算，避免启动时误记为中断。
      this.db.prepare(`
        UPDATE stats_games
        SET status = CASE WHEN replay.endedEarly THEN 'endedEarly' ELSE 'completed' END,
          settledAt = CASE WHEN replay.createdAt >= stats_games.startedAt THEN replay.createdAt END
        FROM minigame_replays replay
        WHERE stats_games.id = replay.id AND stats_games.mode = replay.mode
          AND stats_games.source = 'bundled' AND stats_games.status = 'active'
          ${id === undefined ? '' : 'AND replay.id = ?'}
      `).run(...byId)
      const replays = this.db.prepare(`
        SELECT id, mode, createdAt, endedEarly
        FROM minigame_replays
        WHERE NOT EXISTS (SELECT 1 FROM stats_games WHERE stats_games.id = minigame_replays.id)
          ${id === undefined ? '' : 'AND id = ?'}
      `).all(...byId)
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
    const conditions = "WHERE game.source = 'bundled'" + (since === undefined ? '' : ' AND game.startedAt >= ?')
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

  recentBundledGames(since: number | undefined): NonNullable<StatsReport['recentBundledGames']> {
    return this.db.prepare(`
      SELECT id, mode, startedAt, pluginVersion, status
      FROM stats_games WHERE source = 'bundled' ${since === undefined ? '' : 'AND startedAt >= ?'}
      ORDER BY startedAt DESC, id DESC LIMIT 10
    `).all(...(since === undefined ? [] : [since])).map(row => ({
      id: String(row.id), mode: row.mode as MinigameMode, startedAt: Number(row.startedAt),
      version: row.pluginVersion == null ? null : String(row.pluginVersion), status: row.status as GamePluginMatchStatus,
    }))
  }

  recentBundledReplays(account: string, actor: string, since: number | undefined): NonNullable<StatsReport['bundledReplays']> {
    return this.db.prepare(`
      SELECT game.id, replay.title, game.mode, game.startedAt, game.pluginVersion
      FROM stats_game_members seat JOIN stats_games game ON game.id = seat.gameId
      JOIN minigame_replay_access access ON access.replay = game.id AND access.account = ?
      JOIN minigame_replays replay ON replay.id = access.replay AND replay.mode = game.mode
      WHERE seat.actorId = ? AND game.source = 'bundled' ${since === undefined ? '' : 'AND game.startedAt >= ?'}
      ORDER BY game.startedAt DESC, game.id DESC LIMIT 10
    `).all(account, actor, ...(since === undefined ? [] : [since])).map(row => ({
      id: String(row.id), title: String(row.title), mode: row.mode as MinigameMode, startedAt: Number(row.startedAt),
      version: row.pluginVersion == null ? null : String(row.pluginVersion),
    }))
  }

  pluginReport(since: number | undefined, actor?: string): GamePluginReport {
    const personal = actor !== undefined
    const args: SQLInputValue[] = []
    if (personal) args.push(actor)
    if (since !== undefined) args.push(since)
    const scope = `FROM stats_games game
      ${personal ? 'JOIN stats_game_members own ON own.gameId = game.id AND own.actorId = ?' : ''}
      WHERE game.source = 'installed'${since === undefined ? '' : ' AND game.startedAt >= ?'}`
    const rows = this.db.prepare(`
      WITH selected AS (
        SELECT game.id, game.mode, game.session, game.startedAt, game.status, game.totalRounds, game.pluginName,
          ${pendingSettlement} AS settlementPending
          ${personal ? ', own.departed AS ownDeparted' : ''} ${scope}
      ), matches AS (
        SELECT mode, session, count(*) AS starts,
          sum(status = 'completed'${personal ? ' AND ownDeparted = 0' : ''}) AS completed,
          sum(status = 'endedEarly') AS endedEarly, sum(status = 'interrupted') AS interrupted,
          sum(status = 'active' AND NOT settlementPending) AS active, sum(settlementPending) AS settlementPending
        FROM selected GROUP BY mode, session
      ), players AS (
        SELECT game.mode, game.session, count(*) AS participations, count(DISTINCT seat.actorId) AS players,
          sum(seat.departed) AS left,
          max(CASE WHEN game.status = 'completed' AND seat.departed = 0
            THEN round(100.0 * seat.score / game.totalRounds) END) AS bestPercent
        FROM selected game JOIN stats_game_members seat ON seat.gameId = game.id
        ${personal ? 'WHERE seat.actorId = ?' : ''}
        GROUP BY game.mode, game.session
      )
      SELECT matches.*, players.participations, players.players, players.left, players.bestPercent,
        (SELECT game.pluginName FROM selected game WHERE game.mode = matches.mode AND game.session = matches.session
          ORDER BY game.startedAt DESC, game.id DESC LIMIT 1) AS name
      FROM matches LEFT JOIN players USING (mode, session)
      ORDER BY name, matches.mode, matches.session
    `).all(...(personal ? [...args, actor] : args))
    const recent = this.db.prepare(`
      SELECT game.id, game.mode, game.pluginName, game.pluginVersion, game.session,
        game.startedAt, game.settledAt, game.status, game.totalRounds,
        ${pendingSettlement} AS settlementPending, ${this.pluginScoreColumn(personal, 'own')}
      ${scope}
      ORDER BY game.startedAt DESC, game.id DESC LIMIT 20
    `).all(...args).map(pluginMatch)
    const legacy = since === undefined ? this.db.prepare(`
      SELECT pluginId, max(pluginName) AS name, sum(completed) AS total FROM stats_game_legacy_plugins
      ${personal ? 'WHERE actorId = ?' : ''}
      GROUP BY pluginId ORDER BY name, pluginId
    `).all(...(personal ? [actor] : [])).map(row => ({
      pluginId: String(row.pluginId), name: String(row.name), completed: Number(row.total),
    })) : []
    return {
      rows: rows.map(row => ({
        pluginId: String(row.mode), name: String(row.name), session: row.session === 'solo' ? 'solo' : 'room',
        starts: Number(row.starts), participations: Number(row.participations ?? 0), players: Number(row.players ?? 0),
        completed: Number(row.completed), endedEarly: Number(row.endedEarly), interrupted: Number(row.interrupted),
        active: Number(row.active), left: Number(row.left ?? 0), bestPercent: row.bestPercent == null ? null : Number(row.bestPercent),
        ...(row.settlementPending ? { settlementPending: Number(row.settlementPending) } : {}),
      })),
      recent, legacy, legacyCompleted: legacy.reduce((total, row) => total + row.completed, 0),
    }
  }

  pluginMatch(id: string, actor?: string): GamePluginMatchDetail | undefined {
    const personal = actor !== undefined
    const row = this.db.prepare(`
      SELECT game.*, ${pendingSettlement} AS settlementPending, ${this.pluginScoreColumn(personal, 'seat')} FROM stats_games game
      ${personal ? 'JOIN stats_game_members seat ON seat.gameId = game.id AND seat.actorId = ?' : ''}
      WHERE game.id = ? AND game.source = 'installed'
    `).get(...(personal ? [actor, id] : [id]))
    if (row) return { match: pluginMatch(row), rounds: row.playedRounds === null ? [] : JSON.parse(String(row.playedRounds)) as GamePluginPlayedRound[] }
  }

  private pluginScoreColumn(personal: boolean, seatAlias: 'own' | 'seat') {
    return personal ? `${seatAlias}.score` : `
      CASE WHEN game.session = 'solo' THEN (SELECT score FROM stats_game_members WHERE gameId = game.id) END AS score`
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
    if (this.db.isTransaction) return operation()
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
