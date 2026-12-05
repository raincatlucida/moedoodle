import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  audioCues, builtInTrack, neteasePlayerUrl, neteasePluginId, neteaseRecommendedTrackId,
  type AdminAudioCatalog, type AudioCatalog, type AudioEffectPack, type AudioPluginManifest, type AudioTrack, type NeteaseMusicSettings,
} from '../../../shared/audio.js'
import { audioAssetId, AudioPluginError, type AudioAsset } from './archive.js'

const installLimit = 24
const storageLimit = 100 * 1024 * 1024
const defaultTrackKey = 'audio.defaultTrack'
const neteaseSettingsKey = 'audio.netease'
const availableAsset = `
  FROM audio_assets JOIN audio_plugins ON audio_plugins.id = audio_assets.plugin
  WHERE audio_assets.plugin = ? AND audio_assets.id = ? AND audio_plugins.enabled = 1
    AND (? IS NULL OR coalesce(audio_plugins.revision, json_extract(audio_plugins.manifest, '$.version')) = ?)
`

function assetUrl(plugin: string, path: string, revision: string) {
  return `/api/audio/media/${plugin}/${audioAssetId(path)}?rev=${encodeURIComponent(revision)}`
}

export class AudioStore {
  constructor(private readonly db: DatabaseSync, private readonly audit: (actor: string, action: string, target: string) => void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audio_plugins (
        id TEXT PRIMARY KEY, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL, revision TEXT
      );
      CREATE TABLE IF NOT EXISTS audio_assets (
        plugin TEXT NOT NULL REFERENCES audio_plugins(id) ON DELETE CASCADE,
        id TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY (plugin, id)
      );
    `)
    if (!db.prepare('PRAGMA table_info(audio_plugins)').all().some(column => column.name === 'revision')) {
      db.exec('ALTER TABLE audio_plugins ADD COLUMN revision TEXT')
    }
  }

  private plugins(enabledOnly = false) {
    return this.db.prepare(`SELECT manifest, enabled, bytes, revision FROM audio_plugins ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id`)
      .all().map(row => {
        const manifest = JSON.parse(String(row.manifest)) as AudioPluginManifest
        return { manifest, enabled: Boolean(row.enabled), bytes: Number(row.bytes), revision: String(row.revision ?? manifest.version) }
      })
  }

  private configuredTrack() {
    return String(this.db.prepare('SELECT value FROM web_settings WHERE key = ?').get(defaultTrackKey)?.value ?? builtInTrack.id)
  }

  private defaultTrack(tracks: { id: string }[]) {
    const configured = this.configuredTrack()
    return tracks.some(track => track.id === configured) ? configured : builtInTrack.id
  }

  neteaseSettings(): NeteaseMusicSettings {
    const row = this.db.prepare('SELECT value FROM web_settings WHERE key = ?').get(neteaseSettingsKey)
    return row ? JSON.parse(String(row.value)) as NeteaseMusicSettings : { enabled: false, songId: '', title: '' }
  }

  configureNetease(actor: string, settings: NeteaseMusicSettings, recommend?: boolean) {
    this.transact(() => {
      if (recommend && (!settings.enabled || !settings.songId)) {
        throw new AudioPluginError(400, 'audio_track_unavailable', '请先启用并填写全站推荐的网易云歌曲')
      }
      this.db.prepare('INSERT INTO web_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(neteaseSettingsKey, JSON.stringify(settings))
      if (recommend) this.writeDefaultTrack(neteaseRecommendedTrackId)
      else if (recommend === false || !settings.enabled || !settings.songId) this.clearPluginDefault(neteasePluginId)
      this.audit(actor, 'audio-netease-settings', neteasePluginId)
    })
  }

  catalog(): AudioCatalog {
    const tracks: AudioTrack[] = [{ ...builtInTrack }]
    const effectPacks: AudioEffectPack[] = []
    for (const { manifest, revision } of this.plugins(true)) {
      for (const track of manifest.tracks ?? []) {
        tracks.push({ id: `${manifest.id}:${track.id}`, title: track.title, pluginId: manifest.id, url: assetUrl(manifest.id, track.file, revision) })
      }
      const effects: AudioEffectPack['effects'] = {}
      for (const cue of audioCues) {
        const file = manifest.effects?.[cue]
        if (file) effects[cue] = assetUrl(manifest.id, file, revision)
      }
      if (Object.keys(effects).length) effectPacks.push({ id: manifest.id, name: manifest.name, effects })
    }
    const { enabled, songId, title } = this.neteaseSettings()
    if (enabled && songId) tracks.push({
      id: neteaseRecommendedTrackId, title: title || '网易云音乐', pluginId: neteasePluginId,
      url: neteasePlayerUrl(songId), neteaseSongId: songId,
    })
    return { defaultTrackId: this.defaultTrack(tracks), tracks, effectPacks, ...(enabled ? { neteaseEnabled: true } : {}) }
  }

  adminCatalog(): AdminAudioCatalog {
    const plugins = this.plugins().map(({ manifest, enabled, bytes }) => ({
      id: manifest.id, name: manifest.name, version: manifest.version, enabled, bytes,
      tracks: (manifest.tracks ?? []).map(track => ({ id: `${manifest.id}:${track.id}`, title: track.title })),
      effects: audioCues.filter(cue => manifest.effects?.[cue] !== undefined),
    }))
    return { defaultTrackId: this.catalog().defaultTrackId, plugins }
  }

  install(actor: string, manifest: AudioPluginManifest, assets: AudioAsset[], replace = false, onInstalled?: () => void) {
    if (manifest.id === neteasePluginId) throw new AudioPluginError(409, 'audio_plugin_reserved', '此 ID 由内置网易云音乐插件使用')
    this.transact(() => {
      const existing = this.db.prepare('SELECT manifest, bytes FROM audio_plugins WHERE id = ?').get(manifest.id)
      if (replace && !existing) throw new AudioPluginError(404, 'audio_plugin_missing', '没有可升级的同 ID 音频插件')
      if (!replace && existing) throw new AudioPluginError(409, 'audio_plugin_exists', '已有同 ID 的音频插件，请选择升级')
      if (existing && (JSON.parse(String(existing.manifest)) as AudioPluginManifest).version === manifest.version) {
        throw new AudioPluginError(409, 'audio_plugin_version_unchanged', '升级包须使用不同的版本号')
      }
      const bytes = assets.reduce((sum, item) => sum + item.bytes.length, 0)
      const usage = this.db.prepare('SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM audio_plugins').get()!
      if ((!existing && Number(usage.count) >= installLimit) || Number(usage.bytes) - Number(existing?.bytes ?? 0) + bytes > storageLimit) {
        throw new AudioPluginError(413, 'audio_library_limit', '音频插件库已满，请移除不再使用的插件')
      }
      this.db.prepare(`
        INSERT INTO audio_plugins (id, manifest, bytes, revision) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, bytes=excluded.bytes, revision=excluded.revision
      `).run(manifest.id, JSON.stringify(manifest), bytes, randomUUID())
      if (existing) {
        this.db.prepare('DELETE FROM audio_assets WHERE plugin = ?').run(manifest.id)
        this.clearPluginDefault(manifest.id, manifest.tracks)
      }
      const insert = this.db.prepare('INSERT INTO audio_assets (plugin, id, mime, content) VALUES (?, ?, ?, ?)')
      for (const asset of assets) insert.run(manifest.id, asset.id, asset.mime, asset.bytes)
      this.audit(actor, replace ? 'audio-plugin-upgrade' : 'audio-plugin-install', manifest.id)
      onInstalled?.()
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
      this.writeDefaultTrack(id)
      this.audit(actor, 'audio-default-track', id)
    })
    return this.adminCatalog()
  }

  private writeDefaultTrack(id: string) {
    this.db.prepare('INSERT INTO web_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(defaultTrackKey, id)
  }

  private clearPluginDefault(id: string, keep: AudioPluginManifest['tracks'] = []) {
    const configured = this.configuredTrack()
    if (configured.startsWith(`${id}:`) && !keep.some(track => configured === `${id}:${track.id}`)) {
      this.db.prepare('DELETE FROM web_settings WHERE key = ?').run(defaultTrackKey)
    }
  }

  media(plugin: string, id: string, revision?: string) {
    const row = this.db.prepare(`SELECT mime, length(content) AS size ${availableAsset}`)
      .get(plugin, id, revision ?? null, revision ?? null)
    if (row) return { mime: String(row.mime), size: Number(row.size) }
  }

  mediaBytes(plugin: string, id: string, start: number, length: number, revision?: string) {
    return this.db.prepare(`SELECT substr(content, ?, ?) AS data ${availableAsset}`)
      .get(start + 1, length, plugin, id, revision ?? null, revision ?? null)?.data as Uint8Array | undefined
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
