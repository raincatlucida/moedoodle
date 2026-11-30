export const audioCues = ['round-start', 'reveal', 'countdown', 'correct', 'hint'] as const
export type AudioCue = (typeof audioCues)[number]

export const audioPluginIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/
export const audioArchiveLimit = 20 * 1024 * 1024
export const audioTrackLimit = 8 * 1024 * 1024
export const audioEffectLimit = 1024 * 1024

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
