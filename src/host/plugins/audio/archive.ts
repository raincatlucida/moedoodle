import { crc32 } from 'node:zlib'
import { fromBufferPromise } from 'yauzl'
import { z } from 'zod'
import { audioArchiveLimit, audioCues, audioEffectLimit, audioPluginIdPattern, audioTrackLimit, type AudioPluginManifest } from '../../../shared/audio.js'

export class AudioPluginError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

export interface AudioAsset {
  id: string
  mime: 'audio/wav' | 'audio/mpeg'
  bytes: Buffer
}

const manifestLimit = 32 * 1024
const maxTracks = 12
const mediaPath = /^audio\/[a-z0-9][a-z0-9_-]{0,59}\.(wav|mp3)$/
const file = z.string().regex(mediaPath)
const localId = z.string().regex(audioPluginIdPattern)
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: localId.refine(id => id !== 'builtin'),
  name: z.string().trim().min(1).max(80),
  version: z.string().max(40).regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/),
  tracks: z.array(z.strictObject({ id: localId, title: z.string().trim().min(1).max(80), file })).max(maxTracks).optional(),
  effects: z.partialRecord(z.enum(audioCues), file.regex(/\.wav$/)).optional(),
})

const invalidArchive = (message = '无法读取插件 ZIP 文件') => new AudioPluginError(400, 'audio_archive_invalid', message)
const archiveTooLarge = () => new AudioPluginError(413, 'audio_archive_limit', '插件 ZIP 或解压内容超过大小限制')

export function audioAssetId(path: string) { return path.slice('audio/'.length) }

function readManifest(bytes: Buffer | undefined): AudioPluginManifest {
  try {
    if (bytes) {
      const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const result = manifestSchema.safeParse(json)
      if (result.success) return result.data
    }
  } catch { /* 损坏的文本和 JSON 共用清单错误。 */ }
  throw new AudioPluginError(400, 'audio_manifest_invalid', 'manifest.json 缺失或内容格式不正确')
}

function waveDuration(bytes: Buffer) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE' ||
      bytes.readUInt32LE(4) !== bytes.length - 8) return
  let byteRate = 0
  let alignment = 0
  let sampleBytes = 0
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const name = bytes.toString('ascii', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + (length % 2)
    if (offset > bytes.length) return
    if (name === 'fmt ') {
      if (length < 16 || byteRate || bytes.readUInt16LE(start) !== 1) return
      const channels = bytes.readUInt16LE(start + 2)
      const sampleRate = bytes.readUInt32LE(start + 4)
      const bits = bytes.readUInt16LE(start + 14)
      alignment = bytes.readUInt16LE(start + 12)
      byteRate = bytes.readUInt32LE(start + 8)
      if (channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 192000 ||
          ![8, 16, 24, 32].includes(bits) || alignment !== channels * bits / 8 || byteRate !== sampleRate * alignment) return
    } else if (name === 'data') {
      if (!byteRate || sampleBytes || !length || length % alignment) return
      sampleBytes = length
    }
  }
  if (offset === bytes.length && sampleBytes && byteRate) return sampleBytes / byteRate
}

const mpeg1Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const mpeg2Bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const mpegSampleRates = [44100, 48000, 32000]

function isMp3(bytes: Buffer) {
  let offset = 0
  let end = bytes.length
  if (end >= 10 && bytes.toString('ascii', 0, 3) === 'ID3') {
    const version = bytes[3]
    const tags = bytes.subarray(6, 10)
    if (version < 2 || version > 4 || tags.some(byte => byte > 127)) return false
    const size = tags.reduce((value, byte) => value * 128 + byte, 0)
    offset = 10 + size + (version === 4 && (bytes[5] & 0x10) ? 10 : 0)
  }
  if (end >= 128 && bytes.toString('ascii', end - 128, end - 125) === 'TAG') end -= 128
  let frames = 0
  while (offset + 4 <= end) {
    const header = bytes.readUInt32BE(offset)
    const version = (header >>> 19) & 3
    const layer = (header >>> 17) & 3
    const bitrateIndex = (header >>> 12) & 15
    const sampleIndex = (header >>> 10) & 3
    if ((header >>> 21) !== 0x7ff || version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) return false
    const bitrate = (version === 3 ? mpeg1Bitrates : mpeg2Bitrates)[bitrateIndex]
    const sampleRate = mpegSampleRates[sampleIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4)
    const frameBytes = Math.floor((version === 3 ? 144000 : 72000) * bitrate / sampleRate) + ((header >>> 9) & 1)
    offset += frameBytes
    frames++
  }
  return frames >= 2 && offset === end
}

export async function readAudioArchive(buffer: Buffer, signal?: AbortSignal): Promise<{ manifest: AudioPluginManifest; assets: AudioAsset[] }> {
  if (buffer.length > audioArchiveLimit) throw archiveTooLarge()
  const files = new Map<string, Buffer>()
  try {
    const archive = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true })
    try {
      const maxEntries = maxTracks + audioCues.length + 2
      if (archive.entryCount > maxEntries) throw invalidArchive('ZIP 文件包含过多条目')
      let total = 0
      const names = new Set<string>()
      for await (const entry of archive.eachEntry()) {
        signal?.throwIfAborted()
        const name = entry.fileName
        const type = (entry.externalFileAttributes >>> 16) & 0o170000
        const directory = name === 'audio/'
        if (names.has(name) || !entry.canDecodeFileData() || (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) ||
            (!directory && name !== 'manifest.json' && !mediaPath.test(name))) throw invalidArchive('ZIP 文件包含无效或重复条目')
        names.add(name)
        if (directory) {
          if (entry.uncompressedSize !== 0) throw invalidArchive('音频目录条目无效')
          continue
        }
        const limit = name === 'manifest.json' ? manifestLimit : audioTrackLimit
        total += entry.uncompressedSize
        if (total > audioArchiveLimit || entry.uncompressedSize > limit) throw archiveTooLarge()
        const stream = await archive.openReadStreamPromise(entry)
        const chunks: Buffer[] = []
        let size = 0
        for await (const value of stream) {
          signal?.throwIfAborted()
          const chunk = value as Buffer
          size += chunk.length
          if (size > entry.uncompressedSize || size > limit) throw archiveTooLarge()
          chunks.push(chunk)
        }
        const bytes = Buffer.concat(chunks, size)
        if (crc32(bytes) !== entry.crc32) throw invalidArchive('ZIP 文件校验失败')
        files.set(name, bytes)
      }
    } finally {
      archive.close()
    }
  } catch (error) {
    if (error instanceof AudioPluginError || signal?.aborted) throw error
    throw invalidArchive()
  }

  const manifest = readManifest(files.get('manifest.json'))
  const tracks = manifest.tracks ?? []
  const effects = new Set(Object.values(manifest.effects ?? {}))
  const declared = new Set([...tracks.map(track => track.file), ...effects])
  if (!declared.size || new Set(tracks.map(track => track.id)).size !== tracks.length || declared.size !== files.size - 1 ||
      [...declared].some(path => !files.has(path))) {
    throw new AudioPluginError(400, 'audio_manifest_invalid', '清单必须声明所有音频，且曲目 ID 不能重复')
  }

  const assets = [...declared].map((path): AudioAsset => {
    const bytes = files.get(path)!
    if (effects.has(path) && bytes.length > audioEffectLimit) throw archiveTooLarge()
    const wave = path.endsWith('.wav')
    const duration = wave ? waveDuration(bytes) : undefined
    if ((wave ? duration === undefined : !isMp3(bytes)) || (effects.has(path) && (duration ?? Infinity) > 5)) {
      throw new AudioPluginError(400, 'audio_media_invalid', `音频格式或音效时长不正确：${audioAssetId(path)}`)
    }
    return { id: audioAssetId(path), mime: wave ? 'audio/wav' : 'audio/mpeg', bytes }
  })
  return { manifest, assets }
}
