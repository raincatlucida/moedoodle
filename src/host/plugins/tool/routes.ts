import type { Express } from 'express'
import { z } from 'zod'
import { toolPluginArchiveLimit, toolPluginIdPattern } from '../../../shared/plugins.js'
import { pluginAdmin, pluginZipUpload, type PluginUploadAccess } from '../../plugin-upload.js'
import { readToolPluginArchive, ToolPluginError } from './archive.js'
import type { ToolPluginStore } from './store.js'

const pluginId = z.string().regex(toolPluginIdPattern)
const setStatus = z.strictObject({ enabled: z.boolean() })
const replaceInput = z.enum(['true', 'false']).optional()

interface ToolPluginRoutes extends PluginUploadAccess { plugins: ToolPluginStore }

export function registerToolPluginRoutes(app: Express, { plugins, ...access }: ToolPluginRoutes) {
  app.get('/api/plugins', (_, response) => { response.json(plugins.catalog()) })
  app.get('/api/plugins/:id', (request, response) => {
    const bundle = plugins.bundle(pluginId.parse(request.params.id))
    if (!bundle) throw new ToolPluginError(404, 'plugin_missing', '工具插件不存在')
    response.json(bundle)
  })
  app.get('/api/admin/plugins', (request, response) => {
    pluginAdmin(request, access.owner)
    response.json(plugins.catalog(false))
  })
  app.post('/api/admin/plugins', pluginZipUpload(access, toolPluginArchiveLimit, readToolPluginArchive,
    (actor, { manifest, source }, request) => plugins.install(actor, manifest, source, replaceInput.parse(request.query.replace) === 'true')))
  app.patch('/api/admin/plugins/:id', (request, response) => {
    response.json(plugins.setEnabled(pluginAdmin(request, access.owner), pluginId.parse(request.params.id), setStatus.parse(request.body).enabled))
  })
  app.delete('/api/admin/plugins/:id', (request, response) => {
    response.json(plugins.remove(pluginAdmin(request, access.owner), pluginId.parse(request.params.id)))
  })
}
