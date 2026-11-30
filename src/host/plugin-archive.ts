import { crc32 } from 'node:zlib'
import { fromBufferPromise } from 'yauzl'
import { z } from 'zod'
import { toolPluginIdPattern } from '../shared/plugins.js'

export class PluginError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

export const pluginManifestFields = {
  id: z.string().regex(toolPluginIdPattern).refine(id => id !== 'builtin'),
  name: z.string().trim().min(1).max(80),
  version: z.string().max(40).regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/),
  description: z.string().trim().min(1).max(300).optional(),
}

interface PluginArchiveOptions {
  entry: string
  archiveLimit: number
  entryLimit: number
  sizeError: string
}

const manifestLimit = 8 * 1024

export async function readPluginArchive(buffer: Buffer, signal: AbortSignal, options: PluginArchiveOptions) {
  const invalid = () => new PluginError(400, 'plugin_archive_invalid', `插件 ZIP 必须仅包含 manifest.json 和 ${options.entry}`)
  const tooLarge = () => new PluginError(413, 'plugin_archive_limit', options.sizeError)
  signal.throwIfAborted()
  if (buffer.length > options.archiveLimit) throw tooLarge()
  const files = new Map<string, Buffer>()
  try {
    const archive = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true })
    try {
      if (archive.entryCount !== 2) throw invalid()
      for await (const entry of archive.eachEntry()) {
        signal.throwIfAborted()
        const name = entry.fileName
        const fileType = (entry.externalFileAttributes >>> 16) & 0o170000
        if ((name !== 'manifest.json' && name !== options.entry) || files.has(name) || !entry.canDecodeFileData() ||
            (fileType !== 0 && fileType !== 0o100000)) throw invalid()
        const limit = name === 'manifest.json' ? manifestLimit : options.entryLimit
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
        if (size !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) throw invalid()
        files.set(name, bytes)
      }
    } finally { archive.close() }
  } catch (error) {
    if (error instanceof PluginError || signal.aborted) throw error
    throw invalid()
  }

  signal.throwIfAborted()
  const manifest = files.get('manifest.json')
  const entry = files.get(options.entry)
  if (!manifest || !entry) throw invalid()
  return { manifest, entry }
}
