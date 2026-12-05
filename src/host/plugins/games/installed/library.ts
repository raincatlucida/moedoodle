import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import type {
  GamePluginBundle, GamePluginCatalog, GamePluginDefinition, GamePluginManifest, GamePluginStats, GamePluginSummary,
} from '../../../../shared/game-plugins.js'
import { toolPluginArchiveLimit } from '../../../../shared/plugins.js'
import { PluginError, pluginManifestFields, readPluginArchive } from '../../../plugin-archive.js'

const installedLimit = 24
const gameJsonLimit = 128 * 1024
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(1),
  kind: z.literal('game'),
  ...pluginManifestFields,
  entry: z.literal('game.json'),
})
const gameText = (limit: number) => z.string().trim().normalize().min(1).max(limit)
const round = z.strictObject({
  prompt: gameText(240),
  options: z.array(gameText(80)).min(2).max(6),
  correct: z.number().int().nonnegative(),
  explanation: gameText(240).optional(),
  swatch: z.string().regex(/^#[0-9a-fA-F]{6}$/).toLowerCase().optional(),
}).refine(question => question.correct < question.options.length && new Set(question.options).size === question.options.length)
const gameSchema = z.strictObject({
  secondsPerQuestion: z.union([z.literal(0), z.number().int().min(5).max(120)]),
  rounds: z.array(round).min(1).max(30),
})

export async function readGamePluginArchive(buffer: Buffer, signal: AbortSignal): Promise<{
  manifest: GamePluginManifest
  game: GamePluginDefinition
}> {
  const files = await readPluginArchive(buffer, signal, {
    entry: 'game.json',
    archiveLimit: toolPluginArchiveLimit,
    entryLimit: gameJsonLimit,
    sizeError: '游戏插件 ZIP、清单或题目数据超过大小限制',
  })
  const decode = new TextDecoder('utf-8', { fatal: true })
  let manifest: GamePluginManifest
  try {
    manifest = manifestSchema.parse(JSON.parse(decode.decode(files.manifest)))
  } catch {
    throw new PluginError(400, 'plugin_manifest_invalid', '游戏插件清单无效或接口版本不受支持')
  }
  try {
    return { manifest, game: gameSchema.parse(JSON.parse(decode.decode(files.entry))) }
  } catch {
    throw new PluginError(400, 'plugin_game_invalid', '游戏插件题目数据无效')
  }
}

const pluginColumns = 'manifest, enabled, revision, round_count, seconds_per_question'

function summary(row: Record<string, SQLOutputValue>): GamePluginSummary {
  const manifest = JSON.parse(String(row.manifest)) as GamePluginManifest
  return {
    ...manifest, enabled: Boolean(row.enabled), revision: String(row.revision),
    roundCount: Number(row.round_count), secondsPerQuestion: Number(row.seconds_per_question),
  }
}

function stats(row?: Record<string, SQLOutputValue>): GamePluginStats {
  return { plays: Number(row?.plays ?? 0), bestPercent: Number(row?.best_percent ?? 0) }
}

export class GamePluginLibrary {
  onInvitationInvalidated?: (pluginId: string) => void

  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string) => void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS game_plugins (
        id TEXT PRIMARY KEY,
        manifest TEXT NOT NULL,
        definition TEXT NOT NULL,
        revision TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        round_count INTEGER NOT NULL,
        seconds_per_question INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS game_plugin_stats (
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL,
        plays INTEGER NOT NULL CHECK(plays >= 1),
        best_percent INTEGER NOT NULL CHECK(best_percent BETWEEN 0 AND 100),
        PRIMARY KEY (account_id, plugin_id)
      );
    `)
  }

  catalog(enabledOnly = true): GamePluginCatalog {
    return { plugins: this.db.prepare(`SELECT ${pluginColumns} FROM game_plugins
      ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id`).all().map(summary) }
  }

  bundle(id: string): GamePluginBundle | undefined {
    const row = this.db.prepare(`SELECT ${pluginColumns}, definition FROM game_plugins WHERE id = ? AND enabled = 1`).get(id)
    if (row) return { plugin: summary(row), game: JSON.parse(String(row.definition)) as GamePluginDefinition }
  }

  install(actor: string, manifest: GamePluginManifest, game: GamePluginDefinition, replace = false, onInstalled?: () => void): GamePluginCatalog {
    this.transact(() => {
      const existing = this.db.prepare('SELECT manifest FROM game_plugins WHERE id = ?').get(manifest.id)
      if (replace && !existing) throw new PluginError(404, 'plugin_missing', '没有可升级的同 ID 游戏插件')
      if (!replace && existing) throw new PluginError(409, 'plugin_exists', '已有同 ID 的游戏插件，请选择升级')
      if (existing && (JSON.parse(String(existing.manifest)) as GamePluginManifest).version === manifest.version) {
        throw new PluginError(409, 'plugin_version_unchanged', '升级包须使用不同的版本号')
      }
      if (!existing && Number(this.db.prepare('SELECT count(*) AS count FROM game_plugins').get()?.count) >= installedLimit) {
        throw new PluginError(409, 'plugin_library_limit', '游戏插件安装数量已达上限')
      }

      const json = JSON.stringify(manifest)
      const definition = JSON.stringify(game)
      const revision = createHash('sha256').update(json).update('\0').update(definition).digest('hex')
      this.db.prepare(`
        INSERT INTO game_plugins (id, manifest, definition, revision, round_count, seconds_per_question)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, definition=excluded.definition,
          revision=excluded.revision, round_count=excluded.round_count, seconds_per_question=excluded.seconds_per_question
      `).run(manifest.id, json, definition, revision, game.rounds.length, game.secondsPerQuestion)
      this.audit(actor, replace ? 'game-plugin-upgrade' : 'game-plugin-install', manifest.id)
      onInstalled?.()
    })
    if (replace) this.onInvitationInvalidated?.(manifest.id)
    return this.catalog(false)
  }

  setEnabled(actor: string, id: string, enabled: boolean): GamePluginCatalog {
    this.transact(() => {
      const plugin = this.db.prepare('SELECT enabled FROM game_plugins WHERE id = ?').get(id)
      if (!plugin) throw new PluginError(404, 'plugin_missing', '游戏插件不存在')
      if (Boolean(plugin.enabled) === enabled) return
      this.db.prepare('UPDATE game_plugins SET enabled = ? WHERE id = ?').run(Number(enabled), id)
      this.audit(actor, enabled ? 'game-plugin-enable' : 'game-plugin-disable', id)
    })
    if (!enabled) this.onInvitationInvalidated?.(id)
    return this.catalog(false)
  }

  remove(actor: string, id: string): GamePluginCatalog {
    this.transact(() => {
      if (!this.db.prepare('DELETE FROM game_plugins WHERE id = ?').run(id).changes) {
        throw new PluginError(404, 'plugin_missing', '游戏插件不存在')
      }
      this.audit(actor, 'game-plugin-remove', id)
    })
    this.onInvitationInvalidated?.(id)
    return this.catalog(false)
  }

  recordResult(accountId: string, pluginId: string, percent: number): GamePluginStats {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new RangeError('Percent must be an integer between 0 and 100')
    // 同一条语句递增次数并返回结果，避免对局重试时重复记账。
    const updated = this.db.prepare(`
      INSERT INTO game_plugin_stats (account_id, plugin_id, plays, best_percent) VALUES (?, ?, 1, ?)
      ON CONFLICT(account_id, plugin_id) DO UPDATE SET plays=plays+1, best_percent=max(best_percent, excluded.best_percent)
      RETURNING plays, best_percent
    `).get(accountId, pluginId, percent)
    return stats(updated)
  }

  stats(accountId: string, pluginId: string): GamePluginStats {
    return stats(this.db.prepare('SELECT plays, best_percent FROM game_plugin_stats WHERE account_id = ? AND plugin_id = ?')
      .get(accountId, pluginId))
  }

  private transact(action: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      action()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
