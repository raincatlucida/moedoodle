export { toolPluginArchiveLimit as aiPluginArchiveLimit } from './plugins.js'

export const aiPluginProviders = ['local', 'openai'] as const
export const aiPluginStyles = ['brief', 'coach'] as const
export type AiPluginProvider = (typeof aiPluginProviders)[number]
export type AiPluginStyle = (typeof aiPluginStyles)[number]

export interface AiPluginManifest {
  schemaVersion: 1
  apiVersion: 1
  kind: 'ai'
  id: string
  name: string
  version: string
  description?: string
  entry: 'assistant.json'
}

export interface AiPluginConfig {
  provider: AiPluginProvider
  style: AiPluginStyle
}

export interface AiPluginSummary extends Pick<AiPluginManifest, 'id' | 'name' | 'version' | 'description'>, AiPluginConfig {
  enabled: boolean
}
