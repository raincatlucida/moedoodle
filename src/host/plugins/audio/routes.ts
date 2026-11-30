import express, { type Express, type Request, type Response } from 'express'
import { z } from 'zod'
import { audioArchiveLimit, audioPluginIdPattern } from '../../../shared/audio.js'
import { AudioPluginError, readAudioArchive } from './archive.js'
import type { AudioStore } from './store.js'

const pluginId = z.string().regex(audioPluginIdPattern)
const setStatus = z.strictObject({ enabled: z.boolean() })
const replaceInput = z.enum(['true', 'false']).optional()
const mediaRevision = z.string().min(1).max(40).optional()
const chooseTrack = z.strictObject({ trackId: z.string().max(81).regex(/^[a-z0-9-]+:[a-z0-9-]+$/) })
const rawZip = express.raw({ type: 'application/zip', limit: audioArchiveLimit, inflate: false })
const mediaLimit = 32 * 1024 * 1024

function parseRange(header: string, size: number) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!parts || (!parts[1] && !parts[2])) return
  const [first, last] = [Number(parts[1]), Number(parts[2])]
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return
  if (!parts[1]) return last > 0 ? { start: Math.max(0, size - last), end: size - 1 } : undefined
  const end = parts[2] ? Math.min(last, size - 1) : size - 1
  if (end >= first) return { start: first, end }
}

interface AudioRoutes {
  audio: AudioStore
  owner: (request: Request) => string | undefined
  canUpload: (id: string) => boolean
  asyncRoute: (handler: (request: Request, response: Response) => Promise<void>) => express.RequestHandler
}

export function registerAudioRoutes(app: Express, { audio, owner, canUpload, asyncRoute }: AudioRoutes) {
  let uploading = false
  let sendingBytes = 0

  app.get('/api/audio/catalog', (_, response) => { response.json(audio.catalog()) })
  app.get('/api/audio/media/:pluginId/:assetId', (request, response) => {
    const { pluginId: plugin, assetId } = request.params
    const parsedRevision = mediaRevision.safeParse(request.query.rev)
    const revision = parsedRevision.success ? parsedRevision.data : undefined
    const info = parsedRevision.success ? audio.media(plugin, assetId, revision) : undefined
    if (!info) { response.status(404).json({ error: '音频不存在', code: 'audio_media_missing' }); return }
    response.set({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store, no-transform' })
    // 音频使用最新启用状态，未提供可供 If-Range 校验的版本标记。
    const requested = request.header('If-Range') ? undefined : request.header('Range')
    const range = requested ? parseRange(requested, info.size) : { start: 0, end: info.size - 1 }
    if (!range) {
      response.status(416).set('Content-Range', `bytes */${info.size}`).end()
      return
    }
    const length = range.end - range.start + 1
    const head = request.method === 'HEAD'
    if (!head && sendingBytes + length > mediaLimit) {
      response.set('Retry-After', '2').status(503).json({ error: '音频服务繁忙，请稍后重试', code: 'audio_media_busy' })
      return
    }
    let bytes: Uint8Array | undefined
    if (!head) {
      bytes = audio.mediaBytes(plugin, assetId, range.start, length, revision)
      if (!bytes) { response.status(404).json({ error: '音频不存在', code: 'audio_media_missing' }); return }
      sendingBytes += length
      response.once('close', () => { sendingBytes -= length })
    }
    if (requested) response.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`)
    response.set({ 'Content-Type': info.mime, 'Content-Length': String(length) })
    response.end(bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  })

  app.get('/api/admin/audio/plugins', (_, response) => { response.json(audio.adminCatalog()) })
  app.post('/api/admin/audio/plugins', asyncRoute(async (request, response) => {
    const actor = owner(request)!
    if (!request.is('application/zip') || !['identity', undefined].includes(request.header('Content-Encoding'))) {
      throw new AudioPluginError(415, 'audio_upload_type', '请直接上传 ZIP 文件')
    }
    if (uploading || !canUpload(actor)) {
      response.set('Retry-After', '3')
      throw new AudioPluginError(429, 'audio_upload_busy', '已有插件正在上传，或上传过于频繁，请稍后重试')
    }

    uploading = true
    const closed = new AbortController()
    const abort = () => { closed.abort() }
    response.once('close', abort)
    try {
      await new Promise<void>((resolve, reject) => {
        rawZip(request, response, error => { if (error) reject(error); else resolve() })
      })
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        throw new AudioPluginError(400, 'audio_archive_invalid', '请选择一个有效的 ZIP 文件')
      }
      const { manifest, assets } = await readAudioArchive(request.body, closed.signal)
      if (closed.signal.aborted) return
      if (owner(request) !== actor) throw new AudioPluginError(403, 'audio_upload_forbidden', '需要管理员权限')
      response.status(201).json(audio.install(actor, manifest, assets, replaceInput.parse(request.query.replace) === 'true'))
    } catch (error) {
      if (closed.signal.aborted) return
      if (typeof error === 'object' && error && 'status' in error && error.status === 413 && !(error instanceof AudioPluginError)) {
        throw new AudioPluginError(413, 'audio_archive_limit', '插件 ZIP 文件超过大小限制')
      }
      throw error
    } finally {
      uploading = false
      response.off('close', abort)
    }
  }))

  app.patch('/api/admin/audio/plugins/:id', (request, response) => {
    response.json(audio.setEnabled(owner(request)!, pluginId.parse(request.params.id), setStatus.parse(request.body).enabled))
  })
  app.delete('/api/admin/audio/plugins/:id', (request, response) => {
    response.json(audio.remove(owner(request)!, pluginId.parse(request.params.id)))
  })
  app.patch('/api/admin/audio/default-track', (request, response) => {
    response.json(audio.setDefaultTrack(owner(request)!, chooseTrack.parse(request.body).trackId))
  })
}
