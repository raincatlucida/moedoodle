import type { DatabaseSync } from 'node:sqlite'
import type { PluginCenterKind, PluginReleaseSource } from '../../shared/plugin-center.js'

export class PluginReleaseSources {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_release_sources (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        repository TEXT NOT NULL,
        assetName TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      );
    `)
  }

  get(kind: PluginCenterKind, id: string) {
    return this.db.prepare('SELECT repository, assetName, tag FROM plugin_release_sources WHERE kind = ? AND id = ?')
      .get(kind, id) as PluginReleaseSource | undefined
  }

  save(kind: PluginCenterKind, id: string, { repository, assetName, tag }: PluginReleaseSource) {
    this.db.prepare(`
      INSERT INTO plugin_release_sources (kind, id, repository, assetName, tag) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET repository=excluded.repository, assetName=excluded.assetName, tag=excluded.tag
    `).run(kind, id, repository, assetName, tag)
  }

  attach(actor: string, kind: PluginCenterKind, id: string, source: PluginReleaseSource) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.save(kind, id, source)
      this.db.prepare('INSERT INTO admin_audit (actor, action, target, createdAt) VALUES (?, ?, ?, ?)')
        .run(actor, 'plugin-release-source', `${kind}/${id}`, Date.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  remove(kind: PluginCenterKind, id: string) {
    this.db.prepare('DELETE FROM plugin_release_sources WHERE kind = ? AND id = ?').run(kind, id)
  }
}
