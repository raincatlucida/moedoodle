export const toolPluginApiVersion = 1
export const toolPluginCapabilities = ['studio.pen', 'storage'] as const
export type ToolPluginCapability = (typeof toolPluginCapabilities)[number]
export const toolPluginIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/
export const toolPluginArchiveLimit = 256 * 1024
export const toolPluginSourceLimit = 128 * 1024

export interface ToolPluginManifest {
  schemaVersion: 1
  apiVersion: typeof toolPluginApiVersion
  kind: 'tool'
  id: string
  name: string
  version: string
  description?: string
  entry: 'plugin.js'
  capabilities: ToolPluginCapability[]
}

export interface ToolPluginSummary extends ToolPluginManifest {
  enabled: boolean
  revision: string
}

export interface ToolPluginCatalog { plugins: ToolPluginSummary[] }
export interface ToolPluginBundle { plugin: ToolPluginSummary; source: string }

export interface ToolPluginContext { scene: 'lobby' | 'studio'; canUsePen: boolean }

export interface ToolPluginPanel {
  text?: string
  actions?: { id: string; label: string; disabled?: boolean }[]
}

export type ToolPluginMessage =
  | { type: 'ready' }
  | { type: 'panel'; panel: ToolPluginPanel }
  | { type: 'request'; id: number; actionId?: number; method: 'storage.get' | 'storage.set' | 'studio.setPen'; payload?: unknown }
  | { type: 'action-done'; id: number }
  | { type: 'error' }

export type ToolPluginHostMessage =
  | { type: 'context'; value: ToolPluginContext }
  | { type: 'action'; action: string; id: number }
  | { type: 'response'; id: number; ok: boolean; value?: unknown; error?: string }
