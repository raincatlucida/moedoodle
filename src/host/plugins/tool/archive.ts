import { z } from 'zod'
import { toolPluginApiVersion, toolPluginArchiveLimit, toolPluginCapabilities, toolPluginSourceLimit, type ToolPluginManifest } from '../../../shared/plugins.js'
import { PluginError, pluginManifestFields, readPluginArchive } from '../../plugin-archive.js'

export { PluginError as ToolPluginError } from '../../plugin-archive.js'

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(toolPluginApiVersion),
  kind: z.literal('tool'),
  ...pluginManifestFields,
  entry: z.literal('plugin.js'),
  capabilities: z.array(z.enum(toolPluginCapabilities)).max(toolPluginCapabilities.length)
    .refine(capabilities => new Set(capabilities).size === capabilities.length),
})

export async function readToolPluginArchive(buffer: Buffer, signal: AbortSignal): Promise<{ manifest: ToolPluginManifest; source: string }> {
  const files = await readPluginArchive(buffer, signal, {
    entry: 'plugin.js',
    archiveLimit: toolPluginArchiveLimit,
    entryLimit: toolPluginSourceLimit,
    sizeError: '插件 ZIP、清单或脚本超过大小限制',
  })
  const decode = new TextDecoder('utf-8', { fatal: true })
  let manifest: ToolPluginManifest
  try {
    manifest = manifestSchema.parse(JSON.parse(decode.decode(files.manifest)))
  } catch {
    throw new PluginError(400, 'plugin_manifest_invalid', '插件清单无效或接口版本不受支持')
  }
  let source: string
  try {
    source = decode.decode(files.entry)
    if (!source.trim()) throw new Error('empty source')
  } catch {
    throw new PluginError(400, 'plugin_source_invalid', 'plugin.js 必须是非空 UTF-8 脚本')
  }
  return { manifest, source }
}
