import type { NeteaseMusicSettings } from './audio.js'

export const pluginCenterKinds = ['game', 'audio', 'tool', 'appearance', 'ai'] as const
export const pluginCenterAccountHeader = 'X-Moew-Plugin-Account'
export type PluginCenterKind = (typeof pluginCenterKinds)[number]
export type PluginCenterOrigin = 'bundled' | 'installed'

export interface PluginReleaseSource {
  repository: string
  assetName: string
  tag: string
}

export interface PluginCenterEntry {
  id: string
  kind: PluginCenterKind
  origin: PluginCenterOrigin
  name: string
  version: string
  description?: string
  enabled: boolean
  capabilities: string[]
  releaseSource?: PluginReleaseSource
}

export interface PluginCenterActivity {
  id: number
  kind: PluginCenterKind
  origin: PluginCenterOrigin
  pluginId: string
  action: 'install' | 'upgrade' | 'enable' | 'disable' | 'remove'
  at: number
  actorId: string
  actorName: string | null
}

export interface PluginCenterCatalog {
  plugins: PluginCenterEntry[]
  audio: { defaultTrackId: string; tracks: { id: string; title: string }[]; netease?: NeteaseMusicSettings }
  appearance: { defaultPluginId: string | null }
  activity: PluginCenterActivity[]
}
