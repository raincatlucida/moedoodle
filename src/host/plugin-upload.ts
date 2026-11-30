import express, { type Request, type Response } from 'express'
import { PluginError } from './plugin-archive.js'

export interface PluginUploadAccess {
  owner: (request: Request) => string | undefined
  canUpload: (id: string) => boolean
  asyncRoute: (handler: (request: Request, response: Response) => Promise<void>) => express.RequestHandler
}

export function pluginAdmin(request: Request, owner: PluginUploadAccess['owner']) {
  const actor = owner(request)
  if (!actor) throw new PluginError(403, 'plugin_admin_required', '需要管理员权限')
  return actor
}

export function pluginZipUpload<Package>(
  { owner, canUpload, asyncRoute }: PluginUploadAccess,
  limit: number,
  parse: (buffer: Buffer, signal: AbortSignal) => Promise<Package>,
  commit: (actor: string, archive: Package, request: Request) => unknown,
) {
  const rawZip = express.raw({ type: 'application/zip', limit, inflate: false })
  let uploading = false

  return asyncRoute(async (request, response) => {
    const actor = pluginAdmin(request, owner)
    const encoding = request.header('Content-Encoding')?.toLowerCase()
    if (!request.is('application/zip') || (encoding !== undefined && encoding !== 'identity')) {
      throw new PluginError(415, 'plugin_upload_type', '请直接上传 ZIP 文件')
    }
    if (uploading || !canUpload(actor)) {
      response.set('Retry-After', '3')
      throw new PluginError(429, 'plugin_upload_busy', '已有插件正在上传，或上传太频繁，请稍后重试')
    }

    uploading = true
    const closed = new AbortController()
    const abort = () => closed.abort()
    response.once('close', abort)
    try {
      await new Promise<void>((resolve, reject) => {
        rawZip(request, response, error => { if (error) reject(error); else resolve() })
      })
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        throw new PluginError(400, 'plugin_archive_invalid', '请选择有效的 ZIP 文件')
      }
      const archive = await parse(request.body, closed.signal)
      if (closed.signal.aborted) return
      if (pluginAdmin(request, owner) !== actor) throw new PluginError(403, 'plugin_admin_required', '需要管理员权限')
      response.status(201).json(commit(actor, archive, request))
    } catch (error) {
      if (closed.signal.aborted) return
      if (typeof error === 'object' && error && 'type' in error && error.type === 'entity.too.large') {
        throw new PluginError(413, 'plugin_archive_limit', '插件 ZIP 文件超过大小限制')
      }
      throw error
    } finally {
      uploading = false
      response.off('close', abort)
    }
  })
}
