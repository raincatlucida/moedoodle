import express, { type Express, type Request, type Response } from 'express'
import { z } from 'zod'
import { toolPluginArchiveLimit, toolPluginIdPattern } from '../shared/plugins.js'
import { readToolPluginArchive, ToolPluginError } from './tool-plugin-archive.js'
import type { ToolPluginStore } from './tool-plugin-store.js'

const rawZip = express.raw({ type: 'application/zip', limit: toolPluginArchiveLimit, inflate: false })
const pluginId = z.string().regex(toolPluginIdPattern)
const setStatus = z.strictObject({ enabled: z.boolean() })

interface ToolPluginRoutes {
  plugins: ToolPluginStore
  owner: (request: Request) => string | undefined
  canUpload: (id: string) => boolean
  asyncRoute: (handler: (request: Request, response: Response) => Promise<void>) => express.RequestHandler
}

export function registerToolPluginRoutes(app: Express, { plugins, owner, canUpload, asyncRoute }: ToolPluginRoutes) {
  let uploading = false

  function admin(request: Request) {
    const actor = owner(request)
    if (!actor) throw new ToolPluginError(403, 'plugin_admin_required', '需要管理员权限')
    return actor
  }

  app.get('/api/plugins', (_, response) => { response.json(plugins.catalog()) })
  app.get('/api/plugins/:id', (request, response) => {
    const bundle = plugins.bundle(pluginId.parse(request.params.id))
    if (!bundle) throw new ToolPluginError(404, 'plugin_missing', '工具插件不存在')
    response.json(bundle)
  })
  app.get('/api/admin/plugins', (request, response) => {
    admin(request)
    response.json(plugins.catalog(false))
  })
  app.post('/api/admin/plugins', asyncRoute(async (request, response) => {
    const actor = admin(request)
    const encoding = request.header('Content-Encoding')?.toLowerCase()
    if (!request.is('application/zip') || (encoding !== undefined && encoding !== 'identity')) {
      throw new ToolPluginError(415, 'plugin_upload_type', '请直接上传 ZIP 文件')
    }
    if (uploading || !canUpload(actor)) {
      response.set('Retry-After', '3')
      throw new ToolPluginError(429, 'plugin_upload_busy', '已有工具插件正在上传，或上传太频繁，请稍后重试')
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
        throw new ToolPluginError(400, 'plugin_archive_invalid', '请选择有效的 ZIP 文件')
      }
      const { manifest, source } = await readToolPluginArchive(request.body, closed.signal)
      if (closed.signal.aborted) return
      if (admin(request) !== actor) throw new ToolPluginError(403, 'plugin_admin_required', '需要管理员权限')
      response.status(201).json(plugins.install(actor, manifest, source))
    } catch (error) {
      if (closed.signal.aborted) return
      if (typeof error === 'object' && error && 'type' in error && error.type === 'entity.too.large') {
        throw new ToolPluginError(413, 'plugin_archive_limit', '工具插件 ZIP 文件超过大小限制')
      }
      throw error
    } finally {
      uploading = false
      response.off('close', abort)
    }
  }))
  app.patch('/api/admin/plugins/:id', (request, response) => {
    response.json(plugins.setEnabled(admin(request), pluginId.parse(request.params.id), setStatus.parse(request.body).enabled))
  })
  app.delete('/api/admin/plugins/:id', (request, response) => {
    response.json(plugins.remove(admin(request), pluginId.parse(request.params.id)))
  })
}
