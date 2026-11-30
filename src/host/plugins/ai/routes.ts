import { randomUUID } from 'node:crypto'
import type { Express, Request } from 'express'
import { z } from 'zod'
import { pluginCenterAccountHeader } from '../../../shared/plugin-center.js'
import { toolPluginIdPattern } from '../../../shared/plugins.js'
import type { Mark } from '../../../shared/protocol.js'
import { PluginError } from '../../plugin-archive.js'
import type { PluginUploadAccess } from '../../plugin-upload.js'
import { sketchDrawing } from './sketch.js'
import type { AiPluginStore } from './store.js'

const requestInput = z.strictObject({
  pluginId: z.string().regex(toolPluginIdPattern),
  prompt: z.string().trim().min(1).max(120),
  allowHosted: z.boolean().optional(),
})

export function registerAiRoutes(app: Express, options: {
  plugins: AiPluginStore
  account: (request: Request) => string | undefined
  asyncRoute: PluginUploadAccess['asyncRoute']
  allow: (actor: string) => boolean
}) {
  const { plugins, account, asyncRoute, allow } = options
  const key = process.env.MOEW_AI_OPENAI_KEY?.trim()
  const model = process.env.MOEW_AI_OPENAI_MODEL?.trim()
  const config = key && model ? { key, model } : undefined
  let active = 0
  app.get('/api/ai-plugins', (_, response) => response.json({ plugins: plugins.catalog() }))
  app.post('/api/ai-plugins/sketch', asyncRoute(async (request, response) => {
    const actor = account(request)
    if (!actor) throw new PluginError(401, 'ai_sign_in', '请先登录或创建游客身份')
    const expected = request.get(pluginCenterAccountHeader)
    if (expected !== undefined && actor !== expected) throw new PluginError(409, 'ai_identity_changed', '登录账号已变化')
    const { pluginId, prompt, allowHosted } = requestInput.parse(request.body)
    const plugin = plugins.get(pluginId)
    if (!plugin) throw new PluginError(404, 'ai_plugin_disabled', '草图插件已停用或移除')
    if (plugin.provider === 'openai' && !allowHosted) {
      throw new PluginError(403, 'ai_hosted_consent', '请先确认同意将主题发送到 OpenAI')
    }
    if (active >= 4 || !allow(actor)) throw new PluginError(429, 'ai_busy', '草图生成请求较多，请稍后重试')
    const controller = new AbortController()
    const abort = () => controller.abort()
    response.once('close', abort)
    active++
    try {
      const result = await sketchDrawing(plugin, prompt, config, controller.signal)
      if (controller.signal.aborted) return
      const current = plugins.get(pluginId)
      if (!current || current.revision !== plugin.revision) {
        throw new PluginError(409, 'ai_plugin_changed', '草图插件已更新或停用，请刷新后再试')
      }
      if (account(request) !== actor) throw new PluginError(409, 'ai_identity_changed', '登录账号已变化')
      const marks: Mark[] = result.strokes.map(stroke => ({
        id: randomUUID(), owner: actor, complete: true,
        pen: { brush: 'round', color: '#292738', width: 3 },
        points: stroke.map(([x, y]) => [x, y, 0.65]),
      }))
      response.json({ marks, mode: result.mode })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      active--
      response.off('close', abort)
    }
  }))
}
