import { z } from 'zod'
import {
  aiPluginArchiveLimit, aiPluginProviders, aiPluginStyles, type AiPluginConfig, type AiPluginManifest,
} from '../../../shared/ai-plugins.js'
import { PluginError, pluginManifestFields, readPluginArchive } from '../../plugin-archive.js'

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(1),
  kind: z.literal('ai'),
  ...pluginManifestFields,
  entry: z.literal('assistant.json'),
})
const configSchema = z.strictObject({ provider: z.enum(aiPluginProviders), style: z.enum(aiPluginStyles) })

export async function readAiPluginArchive(buffer: Buffer, signal: AbortSignal): Promise<{
  manifest: AiPluginManifest
  config: AiPluginConfig
}> {
  const files = await readPluginArchive(buffer, signal, {
    entry: 'assistant.json',
    archiveLimit: aiPluginArchiveLimit,
    entryLimit: 4 * 1024,
    sizeError: 'AI 插件 ZIP、清单或配置超过大小限制',
  })
  const decode = new TextDecoder('utf-8', { fatal: true })
  let manifest: AiPluginManifest
  try {
    manifest = manifestSchema.parse(JSON.parse(decode.decode(files.manifest)))
  } catch {
    throw new PluginError(400, 'plugin_manifest_invalid', 'AI 插件清单无效或接口版本不受支持')
  }
  try {
    return { manifest, config: configSchema.parse(JSON.parse(decode.decode(files.entry))) }
  } catch {
    throw new PluginError(400, 'ai_plugin_config_invalid', 'AI 插件配置只接受受支持的提供方和讲解风格')
  }
}
