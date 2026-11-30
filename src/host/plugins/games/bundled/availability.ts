import type { DatabaseSync } from 'node:sqlite'
import { bundledGamePlugins, minigameModes, type BundledGamePluginCatalog, type MinigameMode } from '../../../../shared/minigames.js'

export class BundledGameAvailability {
  constructor(
    private readonly db: DatabaseSync,
    private readonly audit: (actor: string, action: string, target: string) => void,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bundled_game_plugin_settings (
        plugin_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      )
    `)
  }

  isEnabled(id: MinigameMode): boolean {
    return this.db.prepare('SELECT enabled FROM bundled_game_plugin_settings WHERE plugin_id = ?').get(id)?.enabled !== 0
  }

  catalog(): BundledGamePluginCatalog {
    const overrides = this.db.prepare('SELECT plugin_id, enabled FROM bundled_game_plugin_settings').all()
    const disabled = new Set(overrides.filter(plugin => plugin.enabled === 0).map(plugin => plugin.plugin_id))
    return { plugins: minigameModes.map(id => {
      const { name, description } = bundledGamePlugins[id]
      return { id, name, description, enabled: !disabled.has(id) }
    }) }
  }

  setEnabled(actor: string, id: MinigameMode, enabled: boolean) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.isEnabled(id) !== enabled
      if (changed) {
        this.db.prepare(`
          INSERT INTO bundled_game_plugin_settings (plugin_id, enabled) VALUES (?, ?)
          ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled
        `).run(id, Number(enabled))
        this.audit(actor, enabled ? 'bundled-game-plugin-enable' : 'bundled-game-plugin-disable', id)
      }
      const catalog = this.catalog()
      this.db.exec('COMMIT')
      return { changed, catalog }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
