import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { ToolPluginBundle, ToolPluginCatalog, ToolPluginManifest, ToolPluginSummary } from '../../../shared/plugins.js'
import { ToolPluginError } from './archive.js'

const installedLimit = 24

function summary(row: Record<string, SQLOutputValue>): ToolPluginSummary {
  const manifest = JSON.parse(String(row.manifest)) as ToolPluginManifest
  return { ...manifest, enabled: Boolean(row.enabled), revision: String(row.revision) }
}

export class ToolPluginStore {
  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_plugins (
      id TEXT PRIMARY KEY,
      manifest TEXT NOT NULL,
      source TEXT NOT NULL,
      revision TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0
    )`)
  }

  catalog(enabledOnly = true): ToolPluginCatalog {
    return { plugins: this.db.prepare(`SELECT manifest, enabled, revision FROM tool_plugins
      ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id`).all().map(summary) }
  }

  bundle(id: string): ToolPluginBundle | undefined {
    const row = this.db.prepare('SELECT manifest, enabled, revision, source FROM tool_plugins WHERE id = ? AND enabled = 1').get(id)
    if (row) return { plugin: summary(row), source: String(row.source) }
  }

  install(actor: string, manifest: ToolPluginManifest, source: string, replace = false, onInstalled?: () => void) {
    this.transact(() => {
      const existing = this.db.prepare('SELECT manifest, enabled FROM tool_plugins WHERE id = ?').get(manifest.id)
      if (replace && !existing) throw new ToolPluginError(404, 'plugin_missing', '没有可升级的同 ID 工具插件')
      if (!replace && existing) throw new ToolPluginError(409, 'plugin_exists', '已有同 ID 的工具插件，请选择升级')
      if (!existing && Number(this.db.prepare('SELECT count(*) AS count FROM tool_plugins').get()?.count) >= installedLimit) {
        throw new ToolPluginError(409, 'plugin_library_limit', '工具插件安装数量已达上限')
      }
      const previous = existing ? JSON.parse(String(existing.manifest)) as ToolPluginManifest : undefined
      if (previous?.version === manifest.version) {
        throw new ToolPluginError(409, 'plugin_version_unchanged', '升级包须使用不同的版本号')
      }
      // 新权限由管理员在升级后重新启用才可使用。
      const enabled = Boolean(existing?.enabled && manifest.capabilities.every(permission => previous?.capabilities.includes(permission)))
      const json = JSON.stringify(manifest)
      this.db.prepare(`
        INSERT INTO tool_plugins (id, manifest, source, revision, enabled) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, source=excluded.source,
          revision=excluded.revision, enabled=excluded.enabled
      `).run(manifest.id, json, source, randomUUID(), Number(enabled))
      this.audit(actor, replace ? 'tool-plugin-upgrade' : 'tool-plugin-install', manifest.id)
      onInstalled?.()
    })
    return this.catalog(false)
  }

  setEnabled(actor: string, id: string, enabled: boolean) {
    this.transact(() => {
      const plugin = this.db.prepare('SELECT enabled FROM tool_plugins WHERE id = ?').get(id)
      if (!plugin) throw new ToolPluginError(404, 'plugin_missing', '工具插件不存在')
      if (Boolean(plugin.enabled) === enabled) return
      this.db.prepare('UPDATE tool_plugins SET enabled = ?, revision = coalesce(?, revision) WHERE id = ?')
        .run(Number(enabled), enabled ? null : randomUUID(), id)
      this.audit(actor, enabled ? 'tool-plugin-enable' : 'tool-plugin-disable', id)
    })
    return this.catalog(false)
  }

  remove(actor: string, id: string) {
    this.transact(() => {
      if (!this.db.prepare('DELETE FROM tool_plugins WHERE id = ?').run(id).changes) {
        throw new ToolPluginError(404, 'plugin_missing', '工具插件不存在')
      }
      this.audit(actor, 'tool-plugin-remove', id)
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
