import type { DatabaseSync } from 'node:sqlite'
import {
  audioCues, builtInTrack, type AdminAudioCatalog, type AudioCatalog, type AudioEffectPack, type AudioPluginManifest,
} from '../shared/audio.js'
import { audioAssetId, AudioPluginError, type AudioAsset } from './audio-archive.js'

const installLimit = 24
const storageLimit = 100 * 1024 * 1024
const defaultTrackKey = 'audio.defaultTrack'

function assetUrl(plugin: string, path: string) { return `/api/audio/media/${plugin}/${audioAssetId(path)}` }

export class AudioStore {
  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string) => void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audio_plugins (
        id TEXT PRIMARY KEY, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audio_assets (
        plugin TEXT NOT NULL REFERENCES audio_plugins(id) ON DELETE CASCADE,
        id TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY (plugin, id)
      );
    `)
  }

  private plugins(enabledOnly = false) {
    return this.db.prepare(`SELECT manifest, enabled, bytes FROM audio_plugins ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id`)
      .all().map(row => ({ manifest: JSON.parse(String(row.manifest)) as AudioPluginManifest, enabled: Boolean(row.enabled), bytes: Number(row.bytes) }))
  }

  private configuredTrack() {
    return String(this.db.prepare('SELECT value FROM web_settings WHERE key = ?').get(defaultTrackKey)?.value ?? builtInTrack.id)
  }

  private defaultTrack(tracks: { id: string }[]) {
    const configured = this.configuredTrack()
    return tracks.some(track => track.id === configured) ? configured : builtInTrack.id
  }

  catalog(): AudioCatalog {
    const tracks = [{ ...builtInTrack }]
    const effectPacks: AudioEffectPack[] = []
    for (const { manifest } of this.plugins(true)) {
      for (const track of manifest.tracks ?? []) {
        tracks.push({ id: `${manifest.id}:${track.id}`, title: track.title, pluginId: manifest.id, url: assetUrl(manifest.id, track.file) })
      }
      const effects: AudioEffectPack['effects'] = {}
      for (const cue of audioCues) {
        const file = manifest.effects?.[cue]
        if (file) effects[cue] = assetUrl(manifest.id, file)
      }
      if (Object.keys(effects).length) effectPacks.push({ id: manifest.id, name: manifest.name, effects })
    }
    return { defaultTrackId: this.defaultTrack(tracks), tracks, effectPacks }
  }

  adminCatalog(): AdminAudioCatalog {
    const plugins = this.plugins().map(({ manifest, enabled, bytes }) => ({
      id: manifest.id, name: manifest.name, version: manifest.version, enabled, bytes,
      tracks: (manifest.tracks ?? []).map(track => ({ id: `${manifest.id}:${track.id}`, title: track.title })),
      effects: audioCues.filter(cue => manifest.effects?.[cue] !== undefined),
    }))
    return { defaultTrackId: this.defaultTrack(plugins.filter(plugin => plugin.enabled).flatMap(plugin => plugin.tracks)), plugins }
  }

  install(actor: string, manifest: AudioPluginManifest, assets: AudioAsset[]) {
    this.transact(() => {
      if (this.db.prepare('SELECT 1 FROM audio_plugins WHERE id = ?').get(manifest.id)) {
        throw new AudioPluginError(409, 'audio_plugin_exists', '已有同 ID 的插件，请先移除旧版本')
      }
      const bytes = assets.reduce((sum, item) => sum + item.bytes.length, 0)
      const usage = this.db.prepare('SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM audio_plugins').get()!
      if (Number(usage.count) >= installLimit || Number(usage.bytes) + bytes > storageLimit) {
        throw new AudioPluginError(413, 'audio_library_limit', '音频插件库已满，请移除不再使用的插件')
      }
      this.db.prepare('INSERT INTO audio_plugins (id, manifest, bytes) VALUES (?, ?, ?)').run(manifest.id, JSON.stringify(manifest), bytes)
      const insert = this.db.prepare('INSERT INTO audio_assets (plugin, id, mime, content) VALUES (?, ?, ?, ?)')
      for (const asset of assets) insert.run(manifest.id, asset.id, asset.mime, asset.bytes)
      this.audit(actor, 'audio-plugin-install', manifest.id)
    })
    return this.adminCatalog()
  }

  setEnabled(actor: string, id: string, enabled: boolean) {
    this.transact(() => {
      const plugin = this.db.prepare('SELECT enabled FROM audio_plugins WHERE id = ?').get(id)
      if (!plugin) throw new AudioPluginError(404, 'audio_plugin_missing', '音频插件不存在')
      if (Boolean(plugin.enabled) === enabled) return
      this.db.prepare('UPDATE audio_plugins SET enabled = ? WHERE id = ?').run(Number(enabled), id)
      if (!enabled) this.clearPluginDefault(id)
      this.audit(actor, enabled ? 'audio-plugin-enable' : 'audio-plugin-disable', id)
    })
    return this.adminCatalog()
  }

  remove(actor: string, id: string) {
    this.transact(() => {
      if (!this.db.prepare('DELETE FROM audio_plugins WHERE id = ?').run(id).changes) {
        throw new AudioPluginError(404, 'audio_plugin_missing', '音频插件不存在')
      }
      this.clearPluginDefault(id)
      this.audit(actor, 'audio-plugin-remove', id)
    })
    return this.adminCatalog()
  }

  setDefaultTrack(actor: string, id: string) {
    this.transact(() => {
      if (!this.catalog().tracks.some(track => track.id === id)) {
        throw new AudioPluginError(409, 'audio_track_unavailable', '请选择一首已启用的曲目')
      }
      if (this.configuredTrack() === id) return
      this.db.prepare('INSERT INTO web_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(defaultTrackKey, id)
      this.audit(actor, 'audio-default-track', id)
    })
    return this.adminCatalog()
  }

  private clearPluginDefault(id: string) {
    if (this.configuredTrack().startsWith(`${id}:`)) {
      this.db.prepare('DELETE FROM web_settings WHERE key = ?').run(defaultTrackKey)
    }
  }

  media(plugin: string, id: string) {
    const row = this.db.prepare(`
      SELECT mime, length(content) AS size FROM audio_assets
      JOIN audio_plugins ON audio_plugins.id = audio_assets.plugin
      WHERE plugin = ? AND audio_assets.id = ? AND enabled = 1
    `).get(plugin, id)
    if (row) return { mime: String(row.mime), size: Number(row.size) }
  }

  mediaBytes(plugin: string, id: string, start: number, length: number) {
    return this.db.prepare('SELECT substr(content, ?, ?) AS data FROM audio_assets WHERE plugin = ? AND id = ?')
      .get(start + 1, length, plugin, id)?.data as Uint8Array | undefined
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
