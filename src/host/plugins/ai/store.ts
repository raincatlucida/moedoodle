import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { AiPluginConfig, AiPluginManifest, AiPluginSummary } from '../../../shared/ai-plugins.js'
import { PluginError } from '../../plugin-archive.js'

const installedLimit = 24

function summary(row: Record<string, SQLOutputValue>): AiPluginSummary {
  const { id, name, version, description } = JSON.parse(String(row.manifest)) as AiPluginManifest
  return {
    id, name, version,
    ...(description === undefined ? {} : { description }),
    enabled: Boolean(row.enabled),
    provider: row.provider as AiPluginConfig['provider'],
    style: row.style as AiPluginConfig['style'],
  }
}

export class AiPluginStore {
  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string) => void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_plugins (
        id TEXT PRIMARY KEY,
        manifest TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('local', 'openai')),
        style TEXT NOT NULL CHECK (style IN ('brief', 'coach')),
        revision TEXT,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))
      );
    `)
    if (!db.prepare('PRAGMA table_info(ai_plugins)').all().some(column => column.name === 'revision')) {
      db.exec('ALTER TABLE ai_plugins ADD COLUMN revision TEXT')
    }
  }

  catalog(enabledOnly = true): AiPluginSummary[] {
    return this.db.prepare(`
      SELECT manifest, provider, style, enabled FROM ai_plugins
      ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id
    `).all().map(summary)
  }

  get(id: string): (AiPluginSummary & { revision: string | null }) | undefined {
    const row = this.db.prepare('SELECT manifest, provider, style, enabled, revision FROM ai_plugins WHERE id = ? AND enabled = 1').get(id)
    return row && { ...summary(row), revision: row.revision === null ? null : String(row.revision) }
  }

  install(actor: string, manifest: AiPluginManifest, { provider, style }: AiPluginConfig, replace = false, onInstalled?: () => void): AiPluginSummary[] {
    this.transact(() => {
      const existing = this.db.prepare('SELECT manifest FROM ai_plugins WHERE id = ?').get(manifest.id)
      if (replace && !existing) throw new PluginError(404, 'plugin_missing', '没有可升级的同 ID AI 插件')
      if (!replace && existing) throw new PluginError(409, 'plugin_exists', '已有同 ID 的 AI 插件，请选择升级')
      if (existing && (JSON.parse(String(existing.manifest)) as AiPluginManifest).version === manifest.version) {
        throw new PluginError(409, 'plugin_version_unchanged', '升级包须使用不同的版本号')
      }
      if (!existing && Number(this.db.prepare('SELECT count(*) AS count FROM ai_plugins').get()?.count) >= installedLimit) {
        throw new PluginError(409, 'plugin_library_limit', 'AI 插件安装数量已达上限')
      }
      // 更换提供方可能改变数据去向，升级后需要管理员重新启用。
      this.db.prepare(`
        INSERT INTO ai_plugins (id, manifest, provider, style, revision) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          manifest = excluded.manifest, provider = excluded.provider, style = excluded.style,
          revision = excluded.revision,
          enabled = CASE WHEN ai_plugins.provider = excluded.provider THEN ai_plugins.enabled ELSE 0 END
      `).run(manifest.id, JSON.stringify(manifest), provider, style, randomUUID())
      this.audit(actor, replace ? 'ai-plugin-upgrade' : 'ai-plugin-install', manifest.id)
      onInstalled?.()
    })
    return this.catalog(false)
  }

  setEnabled(actor: string, id: string, enabled: boolean): AiPluginSummary[] {
    this.transact(() => {
      const plugin = this.db.prepare('SELECT enabled FROM ai_plugins WHERE id = ?').get(id)
      if (!plugin) throw new PluginError(404, 'plugin_missing', 'AI 插件不存在')
      if (Boolean(plugin.enabled) === enabled) return
      this.db.prepare('UPDATE ai_plugins SET enabled = ?, revision = ? WHERE id = ?').run(Number(enabled), randomUUID(), id)
      this.audit(actor, enabled ? 'ai-plugin-enable' : 'ai-plugin-disable', id)
    })
    return this.catalog(false)
  }

  remove(actor: string, id: string): AiPluginSummary[] {
    this.transact(() => {
      if (!this.db.prepare('DELETE FROM ai_plugins WHERE id = ?').run(id).changes) {
        throw new PluginError(404, 'plugin_missing', 'AI 插件不存在')
      }
      this.audit(actor, 'ai-plugin-remove', id)
    })
    return this.catalog(false)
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
