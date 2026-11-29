import { crc32 } from 'node:zlib'
import { fromBufferPromise } from 'yauzl'
import { z } from 'zod'
import { toolPluginApiVersion, toolPluginArchiveLimit, toolPluginCapabilities, toolPluginIdPattern, toolPluginSourceLimit, type ToolPluginManifest } from '../shared/plugins.js'

export class ToolPluginError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

const manifestLimit = 8 * 1024
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(toolPluginApiVersion),
  kind: z.literal('tool'),
  id: z.string().regex(toolPluginIdPattern).refine(id => id !== 'builtin'),
  name: z.string().trim().min(1).max(80),
  version: z.string().max(40).regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/),
  description: z.string().trim().min(1).max(300).optional(),
  entry: z.literal('plugin.js'),
  capabilities: z.array(z.enum(toolPluginCapabilities)).max(toolPluginCapabilities.length)
    .refine(capabilities => new Set(capabilities).size === capabilities.length),
})

const invalidArchive = () => new ToolPluginError(400, 'plugin_archive_invalid', '插件 ZIP 必须仅包含 manifest.json 和 plugin.js')
const tooLarge = () => new ToolPluginError(413, 'plugin_archive_limit', '插件 ZIP、清单或脚本超过大小限制')

export async function readToolPluginArchive(buffer: Buffer, signal: AbortSignal): Promise<{ manifest: ToolPluginManifest; source: string }> {
  if (buffer.length > toolPluginArchiveLimit) throw tooLarge()
  const files = new Map<string, Buffer>()
  try {
    const archive = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true })
    try {
      if (archive.entryCount !== 2) throw invalidArchive()
      for await (const entry of archive.eachEntry()) {
        signal.throwIfAborted()
        const name = entry.fileName
        const fileType = (entry.externalFileAttributes >>> 16) & 0o170000
        if ((name !== 'manifest.json' && name !== 'plugin.js') || files.has(name) || !entry.canDecodeFileData() ||
            (fileType !== 0 && fileType !== 0o100000)) throw invalidArchive()
        const limit = name === 'manifest.json' ? manifestLimit : toolPluginSourceLimit
        if (entry.uncompressedSize > limit) throw tooLarge()
        const stream = await archive.openReadStreamPromise(entry)
        const chunks: Buffer[] = []
        let size = 0
        for await (const value of stream) {
          signal.throwIfAborted()
          const chunk = value as Buffer
          size += chunk.length
          if (size > limit) throw tooLarge()
          chunks.push(chunk)
        }
        const bytes = Buffer.concat(chunks, size)
        if (size !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) throw invalidArchive()
        files.set(name, bytes)
      }
    } finally { archive.close() }
  } catch (error) {
    if (error instanceof ToolPluginError || signal.aborted) throw error
    throw invalidArchive()
  }

  if (files.size !== 2) throw invalidArchive()
  const decode = new TextDecoder('utf-8', { fatal: true })
  let manifest: ToolPluginManifest
  try {
    const data = JSON.parse(decode.decode(files.get('manifest.json')))
    manifest = manifestSchema.parse(data)
  } catch {
    throw new ToolPluginError(400, 'plugin_manifest_invalid', '插件清单无效或接口版本不受支持')
  }
  let source: string
  try {
    source = decode.decode(files.get('plugin.js'))
    if (!source.trim()) throw new Error('empty source')
  } catch {
    throw new ToolPluginError(400, 'plugin_source_invalid', 'plugin.js 必须是非空 UTF-8 脚本')
  }
  return { manifest, source }
}
