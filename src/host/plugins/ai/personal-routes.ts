import { randomUUID } from 'node:crypto'
import type { Express, Request } from 'express'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { defaultPersonalAiBaseUrl, personalAiKinds, personalAiSizes } from '../../../shared/ai-plugins.js'
import { pluginCenterAccountHeader } from '../../../shared/plugin-center.js'
import type { Mark } from '../../../shared/protocol.js'
import { roomId } from '../../../shared/validation.js'
import { PluginError } from '../../plugin-archive.js'
import type { PluginUploadAccess } from '../../plugin-upload.js'
import type { AiDrawingContext, Room } from '../../rooms.js'
import { generatePersonalDrawing, normalizeAiBaseUrl } from './personal-drawing.js'
import { defaultPersonalAiSettings, type PersonalAiStore } from './personal-store.js'

const baseUrlInput = z.string().trim().min(1).max(300).transform((value, ctx) => {
  const url = normalizeAiBaseUrl(value)
  if (url) return url
  ctx.issues.push({ code: 'custom', input: value, message: '请输入有效的 HTTPS 服务地址' })
  return z.NEVER
})
const credentialInput = {
  baseUrl: baseUrlInput,
  model: z.string().trim().max(120),
  key: z.string().trim().min(1).max(1024).regex(/^[!-~]+$/).nullable().optional(),
}
const settingsInput = z.strictObject({
  ...credentialInput,
  kind: z.enum(personalAiKinds),
  size: z.enum(personalAiSizes),
})
const sharedSettingsInput = z.strictObject({
  ...credentialInput, enabled: z.boolean(), dailyLimit: z.number().int().min(1).max(1000),
})
const generationSource = z.enum(['personal', 'shared'])
const generationInput = z.strictObject({
  baseUrl: baseUrlInput,
  source: generationSource.default('personal'),
  kind: z.enum(personalAiKinds),
  prompt: z.string().trim().max(120).optional(),
  hint: z.string().trim().max(500).optional(),
  roomId: roomId.optional(),
  roundKey: z.string().min(1).max(300).optional(),
  consent: z.literal(true),
}).refine(input => Boolean(input.roomId) === Boolean(input.roundKey))
const providerInput = z.strictObject({ baseUrls: z.array(baseUrlInput).max(30) })

type RoomSession = { room: Room; socket: WebSocket }
type GenerationSource = z.infer<typeof generationSource>
type RoomPreview = RoomSession & {
  id: string; context: AiDrawingContext; marks: Mark[]; source: GenerationSource; revision: string; expires: number
}

function requireSecureKey(request: Request, key: string | null | undefined) {
  if (key && !request.secure && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(request.get('origin') ?? '')) {
    throw new PluginError(403, 'ai_key_https_required', '请使用 HTTPS 打开站点后再保存 API Key')
  }
}

export function registerPersonalAiRoutes(app: Express, options: {
  store: PersonalAiStore
  account: (request: Request) => string | undefined
  personalAccount: (request: Request) => string | undefined
  admin: (request: Request) => string | undefined
  roomSession: (request: Request, id: string, roomId: string) => RoomSession | undefined
  allow: (actor: string, operation: 'generate' | 'settings') => boolean
  asyncRoute: PluginUploadAccess['asyncRoute']
  generate?: typeof generatePersonalDrawing
}) {
  const { store, account, personalAccount, admin, roomSession, allow, asyncRoute, generate = generatePersonalDrawing } = options
  const previews = new Map<string, RoomPreview>()
  const generating = new Set<string>()

  function authenticated(request: Request, getAccount = account) {
    const actor = getAccount(request)
    if (!actor) throw new PluginError(403, 'ai_member_required', '请使用有权限的账号')
    const expected = request.get(pluginCenterAccountHeader)
    if (expected !== undefined && expected !== actor) throw new PluginError(409, 'ai_identity_changed', '登录账号已变化')
    return actor
  }

  const allowedBaseUrls = () => [defaultPersonalAiBaseUrl, ...store.providers()]
  const settingsResponse = (actor: string, canConfigure: boolean) => ({
    settings: canConfigure ? store.settings(actor) : defaultPersonalAiSettings,
    allowedBaseUrls: allowedBaseUrls(),
    encryptionReady: store.encryptionReady,
    revision: canConfigure ? store.revision(actor) : null,
    canConfigure,
    shared: store.sharedService(),
  })
  const sharedSettingsResponse = () => ({
    ...store.sharedSettings(), encryptionReady: store.encryptionReady, allowedBaseUrls: allowedBaseUrls(),
  })

  function revisionValid(actor: string, source: GenerationSource, revision: string) {
    return source === 'shared' ? store.sharedService()?.revision === revision : store.valid(actor, revision)
  }

  app.get('/api/ai-plugins/personal', (request, response) => {
    const actor = authenticated(request)
    response.json(settingsResponse(actor, personalAccount(request) === actor))
  })
  app.put('/api/ai-plugins/personal', (request, response) => {
    const actor = authenticated(request, personalAccount)
    if (!allow(actor, 'settings')) throw new PluginError(429, 'ai_busy', '设置保存过于频繁，请稍后重试')
    const settings = settingsInput.parse(request.body)
    requireSecureKey(request, settings.key)
    const previous = store.settings(actor)
    if (!store.hasProvider(settings.baseUrl) && (settings.key !== null || previous.baseUrl !== settings.baseUrl)) {
      throw new PluginError(400, 'ai_provider_unavailable', '请选择管理员允许的 AI 服务地址')
    }
    if (previous.hasKey && previous.baseUrl !== settings.baseUrl && !settings.key) {
      throw new PluginError(400, 'ai_provider_key_required', '更换服务地址时请填写该服务的 API Key')
    }
    store.save(actor, settings)
    if (previews.get(actor)?.source === 'personal') previews.delete(actor)
    response.json(settingsResponse(actor, true))
  })
  app.get('/api/admin/ai-providers', (request, response) => {
    authenticated(request, admin)
    response.json({ baseUrls: store.providers() })
  })
  app.put('/api/admin/ai-providers', (request, response) => {
    const actor = authenticated(request, admin)
    const { baseUrls } = providerInput.parse(request.body)
    store.setProviders(actor, [...new Set(baseUrls)].filter(url => url !== defaultPersonalAiBaseUrl))
    response.json({ baseUrls: store.providers() })
  })
  app.get('/api/admin/ai-shared', (request, response) => {
    authenticated(request, admin)
    response.json(sharedSettingsResponse())
  })
  app.put('/api/admin/ai-shared', (request, response) => {
    const actor = authenticated(request, admin)
    if (!allow(actor, 'settings')) throw new PluginError(429, 'ai_busy', '设置保存过于频繁，请稍后重试')
    const settings = sharedSettingsInput.parse(request.body)
    requireSecureKey(request, settings.key)
    store.saveShared(actor, settings)
    response.json(sharedSettingsResponse())
  })

  app.post('/api/ai-plugins/personal/generate', asyncRoute(async (request, response) => {
    const input = generationInput.parse(request.body)
    const owner = input.source === 'shared' ? account : personalAccount
    const actor = authenticated(request, owner)
    const session = input.roomId && roomSession(request, actor, input.roomId)
    const context = session ? session.room.aiDrawingContext(actor, session.socket) : undefined
    if (input.roomId && (!context || context.roundKey !== input.roundKey)) {
      throw new PluginError(409, 'ai_round_changed', '当前回合已变化或你没有作画权限')
    }
    const prompt = context?.prompt ?? input.prompt
    if (!prompt) throw new PluginError(400, 'ai_subject_required', '请输入绘画主题')
    if (generating.size >= 4 || generating.has(actor) || !allow(actor, 'generate')) {
      throw new PluginError(429, 'ai_busy', '生成请求较多，请稍后重试')
    }
    const credentials = input.source === 'shared'
      ? store.sharedCredentials(input.baseUrl)
      : store.credentials(actor, input.baseUrl)
    const controller = new AbortController()
    const abort = () => controller.abort()
    response.once('close', abort)
    generating.add(actor)
    previews.delete(actor)
    try {
      const marks = await generate({ ...credentials, owner: actor, kind: input.kind, prompt, hint: input.hint, signal: controller.signal })
      if (controller.signal.aborted) return
      if (owner(request) !== actor || !revisionValid(actor, input.source, credentials.revision)) {
        throw new PluginError(409, 'ai_settings_changed', '账号或 AI 设置已变化，请重新生成')
      }
      if (context && session) {
        const current = session.room.aiDrawingContext(actor, session.socket)
        if (!current || current.roundKey !== context.roundKey || current.board !== context.board || current.prompt !== context.prompt) {
          throw new PluginError(409, 'ai_round_changed', '当前回合已变化，请重新生成')
        }
        const now = Date.now()
        for (const [owner, preview] of previews) if (preview.expires <= now) previews.delete(owner)
        if (previews.size >= 256) {
          const oldest = previews.keys().next()
          if (!oldest.done) previews.delete(oldest.value)
        }
        const previewId = randomUUID()
        previews.set(actor, {
          ...session, id: previewId, context, marks, source: input.source, revision: credentials.revision, expires: now + 120_000,
        })
        response.json({ marks, previewId, revision: credentials.revision })
      } else response.json({ marks, revision: credentials.revision })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      generating.delete(actor)
      response.off('close', abort)
    }
  }))

  return {
    apply(actor: string, room: Room, socket: WebSocket, previewId: string) {
      const preview = previews.get(actor)
      if (!preview || preview.id !== previewId || preview.room !== room || preview.socket !== socket
        || Date.now() >= preview.expires || !revisionValid(actor, preview.source, preview.revision)) {
        throw new Error('预览已失效，请重新生成')
      }
      room.applyAiDrawing(actor, socket, preview.context, preview.marks)
      previews.delete(actor)
    },
    disconnect(actor: string, socket: WebSocket) {
      if (previews.get(actor)?.socket === socket) previews.delete(actor)
    },
  }
}
