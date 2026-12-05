import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  AppearancePalette, AppearancePluginCatalog, AppearancePluginManifest, AppearancePluginSummary,
} from '../../../shared/appearance-plugins.js'
import { PluginError } from '../../plugin-archive.js'

const installedLimit = 24

function summary(row: Record<string, SQLOutputValue>): AppearancePluginSummary {
  const { id, name, version, description } = JSON.parse(String(row.manifest)) as AppearancePluginManifest
  return {
    id, name, version,
    ...(description === undefined ? {} : { description }),
    enabled: Boolean(row.enabled),
    palette: JSON.parse(String(row.palette)) as AppearancePalette,
  }
}

export class AppearancePluginStore {
  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string | null) => void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS appearance_plugins (
        id TEXT PRIMARY KEY,
        manifest TEXT NOT NULL,
        palette TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS appearance_plugin_default (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        plugin_id TEXT NOT NULL REFERENCES appearance_plugins(id) ON DELETE CASCADE
      );
    `)
  }

  catalog(enabledOnly = true): AppearancePluginCatalog {
    const plugins = this.db.prepare(`
      SELECT manifest, palette, enabled FROM appearance_plugins
      ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id
    `).all().map(summary)
    const selected = this.defaultId()
    const defaultPluginId = plugins.some(plugin => plugin.id === selected && plugin.enabled) ? selected : null
    return { plugins, defaultPluginId }
  }

  install(actor: string, manifest: AppearancePluginManifest, palette: AppearancePalette, replace = false, onInstalled?: () => void): AppearancePluginCatalog {
    this.transact(() => {
      const existing = this.db.prepare('SELECT manifest FROM appearance_plugins WHERE id = ?').get(manifest.id)
      if (replace && !existing) throw new PluginError(404, 'plugin_missing', '没有可升级的同 ID 外观插件')
      if (!replace && existing) throw new PluginError(409, 'plugin_exists', '已有同 ID 的外观插件，请选择升级')
      if (existing && (JSON.parse(String(existing.manifest)) as AppearancePluginManifest).version === manifest.version) {
        throw new PluginError(409, 'plugin_version_unchanged', '升级包须使用不同的版本号')
      }
      if (!existing && Number(this.db.prepare('SELECT count(*) AS count FROM appearance_plugins').get()?.count) >= installedLimit) {
        throw new PluginError(409, 'plugin_library_limit', '外观插件安装数量已达上限')
      }
      this.db.prepare(`
        INSERT INTO appearance_plugins (id, manifest, palette) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, palette=excluded.palette
      `).run(manifest.id, JSON.stringify(manifest), JSON.stringify(palette))
      this.audit(actor, replace ? 'appearance-plugin-upgrade' : 'appearance-plugin-install', manifest.id)
      onInstalled?.()
    })
    return this.catalog(false)
  }

  setEnabled(actor: string, id: string, enabled: boolean): AppearancePluginCatalog {
    this.transact(() => {
      const plugin = this.db.prepare('SELECT enabled FROM appearance_plugins WHERE id = ?').get(id)
      if (!plugin) throw new PluginError(404, 'plugin_missing', '外观插件不存在')
      if (Boolean(plugin.enabled) === enabled) return
      this.db.prepare('UPDATE appearance_plugins SET enabled = ? WHERE id = ?').run(Number(enabled), id)
      if (!enabled) this.db.prepare('DELETE FROM appearance_plugin_default WHERE plugin_id = ?').run(id)
      this.audit(actor, enabled ? 'appearance-plugin-enable' : 'appearance-plugin-disable', id)
    })
    return this.catalog(false)
  }

  remove(actor: string, id: string): AppearancePluginCatalog {
    this.transact(() => {
      // 同一事务内清除默认选择，确保禁用外键的旧维护连接也不会留下悬空记录。
      this.db.prepare('DELETE FROM appearance_plugin_default WHERE plugin_id = ?').run(id)
      if (!this.db.prepare('DELETE FROM appearance_plugins WHERE id = ?').run(id).changes) {
        throw new PluginError(404, 'plugin_missing', '外观插件不存在')
      }
      this.audit(actor, 'appearance-plugin-remove', id)
    })
    return this.catalog(false)
  }

  setDefault(actor: string, id: string | null): AppearancePluginCatalog {
    this.transact(() => {
      if (id === this.defaultId()) return
      if (id === null) this.db.exec('DELETE FROM appearance_plugin_default')
      else {
        const plugin = this.db.prepare('SELECT enabled FROM appearance_plugins WHERE id = ?').get(id)
        if (!plugin) throw new PluginError(404, 'plugin_missing', '外观插件不存在')
        if (!plugin.enabled) throw new PluginError(409, 'appearance_plugin_unavailable', '请先启用外观插件')
        this.db.prepare(`
          INSERT INTO appearance_plugin_default (singleton, plugin_id) VALUES (1, ?)
          ON CONFLICT(singleton) DO UPDATE SET plugin_id=excluded.plugin_id
        `).run(id)
      }
      this.audit(actor, 'appearance-default', id)
    })
    return this.catalog(false)
  }

  private defaultId(): string | null {
    const value = this.db.prepare('SELECT plugin_id FROM appearance_plugin_default WHERE singleton = 1').get()?.plugin_id
    return value === undefined ? null : String(value)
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
