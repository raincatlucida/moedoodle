export const audioCues = ['round-start', 'reveal', 'countdown', 'correct', 'hint', 'popup', 'touch'] as const
export type AudioCue = (typeof audioCues)[number]

export const audioPluginIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/
export const audioArchiveLimit = 20 * 1024 * 1024
export const audioTrackLimit = 8 * 1024 * 1024
export const audioEffectLimit = 1024 * 1024
export const neteasePluginId = 'netease-player'
export const neteaseRecommendedTrackId = `${neteasePluginId}:recommended`
export const neteasePersonalTrackId = `${neteasePluginId}:personal`

export interface NeteaseMusicSettings { enabled: boolean; songId: string; title: string }

export function neteaseSongId(value: string) {
  const validId = (id: string | null) => id !== null && /^[1-9]\d{0,17}$/.test(id) ? id : undefined
  const input = value.trim()
  if (validId(input)) return input
  try {
    const url = new URL(input)
    if (!['music.163.com', 'y.music.163.com'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)
      || url.port || url.username || url.password) return undefined
    const page = url.hash.startsWith('#/') ? new URL(url.hash.slice(1), url.origin) : url
    if (page.origin !== url.origin) return undefined
    if (page.pathname === '/song' || page.pathname === '/m/song') return validId(page.searchParams.get('id'))
    if (page.pathname === '/outchain/player' && page.searchParams.get('type') === '2') {
      return validId(page.searchParams.get('id'))
    }
  } catch { /* A song ID or a recognized NetEase URL is required. */ }
}

export function neteasePlayerUrl(songId: string) {
  return `https://music.163.com/outchain/player?type=2&id=${encodeURIComponent(songId)}&auto=0&height=66`
}

export interface AudioPluginManifest {
  schemaVersion: 1
  id: string
  name: string
  version: string
  tracks?: { id: string; title: string; file: string }[]
  effects?: Partial<Record<AudioCue, string>>
}

export interface AudioTrack {
  id: string
  title: string
  pluginId: string | null
  url: string
  neteaseSongId?: string
}

export interface AudioEffectPack {
  id: string
  name: string
  effects: Partial<Record<AudioCue, string>>
}

export const builtInTrack: AudioTrack = {
  id: 'builtin:lounge', title: '窗边小憩', pluginId: null, url: '/audio/lounge.wav',
}

export interface AudioCatalog {
  defaultTrackId: string
  tracks: AudioTrack[]
  effectPacks: AudioEffectPack[]
  neteaseEnabled?: boolean
}

export interface InstalledAudioPlugin {
  id: string
  name: string
  version: string
  enabled: boolean
  bytes: number
  tracks: { id: string; title: string }[]
  effects: AudioCue[]
}

export interface AdminAudioCatalog {
  defaultTrackId: string
  plugins: InstalledAudioPlugin[]
}
