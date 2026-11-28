import { createHash, randomInt, timingSafeEqual } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { User } from '../shared/protocol.js'
import { commandSchema, completedMarks, editRoomConfig, galleryTagSchema, normalizeWord, presetInput, profileUpdateSchema, roomId, roomOptions, validatePrivateWords, wordEntry } from '../shared/validation.js'
import { Rooms, send, type Room } from './rooms.js'
import { Store } from './store.js'

interface HostOptions {
  database: string
  site: string
  publicOrigin?: string
  trustProxyHops?: number
  setupToken?: string
  deliverVerification?: (email: string, token: string) => Promise<void>
}
const credentials = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.-]{3,30}$/),
  password: z.string().min(8).max(128),
})
const loginCredentials = z.object({
  username: z.string().trim().min(2).max(1024),
  password: z.string().min(4).max(4096),
})
const nickname = z.string().trim().min(1).max(24)
const cookieName = 'moew_session'
const numericId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER)

function sessionToken(request: Pick<Request, 'headers'>) {
  return request.headers.cookie?.match(/(?:^|;\s*)moew_session=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1]
}

class RateLimit {
  private readonly windows = new Map<string, { count: number; until: number }>()

  allow(key: string, limit: number) {
    const now = Date.now()
    const window = this.windows.get(key)
    if (window && window.until > now) return ++window.count <= limit
    if (this.windows.size >= 10_000 && !window) this.clean()
    if (this.windows.size >= 10_000 && !window) return false
    this.windows.set(key, { count: 1, until: now + 60_000 })
    return true
  }

  clean() {
    const now = Date.now()
    for (const [key, window] of this.windows) if (window.until <= now) this.windows.delete(key)
  }
}

export function createHost(options: HostOptions) {
  const startedAt = Date.now()
  const publicUrl = options.publicOrigin ? new URL(options.publicOrigin) : undefined
  if (publicUrl && (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.href !== publicUrl.origin + '/')) {
    throw new Error('PUBLIC_ORIGIN 必须是一个 HTTP(S) 源，例如 https://draw.example.com')
  }
  const store = new Store(options.database)
  const rooms = new Rooms(store)
  const app = express()
  const server = createServer(app)
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 16_384, perMessageDeflate: false })
  const limit = new RateLimit()
  const clients = new Map<WebSocket, { token: string; user: User; alive: boolean; room?: Room }>()
  const expectedOrigin = (headers: Request['headers']) => publicUrl?.origin ?? `http://${headers.host}`
  const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, path: '/', secure: publicUrl?.protocol === 'https:' }

  app.disable('x-powered-by')
  if (options.trustProxyHops) app.set('trust proxy', options.trustProxyHops)
  app.use((_, response, next) => {
    response.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'",
    })
    next()
  })
  app.use('/api', (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== expectedOrigin(request.headers)) {
      response.status(403).json({ error: '请求来源不匹配' })
      return
    }
    next()
  })
  const basicJson = express.json({ limit: '16kb' })
  const roomJson = express.json({ limit: '192kb' })
  const reviewJson = express.json({ limit: '2mb' })
  app.use('/api', (request, response, next) => {
    if (request.method === 'POST' && request.path === '/reviews') {
      const author = user(request)
      if (!author) { response.status(401).json({ error: '请先登录再上传复盘' }); return }
      if (!limit.allow('review:' + author.id, 20)) { response.status(429).json({ error: '上传过于频繁' }); return }
      reviewJson(request, response, next)
      return
    }
    const acceptsWordBank =
      (request.method === 'POST' && ['/rooms', '/presets'].includes(request.path)) ||
      (request.method === 'PATCH' && /^\/rooms\/[A-Z2-9]{6}\/config$/.test(request.path)) ||
      (request.method === 'PUT' && /^\/presets\/[a-f0-9-]{36}$/i.test(request.path))
    const parseJson = acceptsWordBank ? roomJson : basicJson
    parseJson(request, response, next)
  })

  function user(request: Request) { return store.authenticate(sessionToken(request)) }
  function setSession(response: Response, account: User) {
    const session = store.session(account.id)
    response.cookie(cookieName, session.token, { ...cookieOptions, maxAge: session.maxAge })
    response.json({ user: account })
  }

  function revoke(token?: string) {
    store.logout(token)
    for (const [socket, client] of clients) if (token && client.token === token) socket.close(4003, 'session ended')
  }

  app.get('/healthz', (_, response) => {
    response.json({ status: 'ok', uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000), activeRooms: rooms.active.size })
  })
  app.get(['/api/me', '/api/auth/me'], (request, response) => { response.json({ user: user(request) ?? null }) })
  app.use('/api/auth', (request, response, next) => {
    if (!limit.allow(`auth:${request.ip}`, 12)) {
      response.status(429).json({ error: '操作过于频繁，请稍后再试' })
      return
    }
    next()
  })
  app.get('/api/auth/setup-status', (_, response) => {
    const initialized = store.hasAdmin()
    response.json({ initialized, available: Boolean(options.setupToken && options.setupToken.length >= 24 && !initialized) })
  })
  app.post('/api/auth/setup-admin', async (request, response) => {
    const input = credentials.extend({ token: z.string().max(256), name: nickname }).parse(request.body)
    const hash = (value: string) => createHash('sha256').update(value).digest()
    if (!options.setupToken || options.setupToken.length < 24 || store.hasAdmin() ||
      !timingSafeEqual(hash(input.token), hash(options.setupToken))) {
      response.status(403).json({ error: '无法初始化管理员，请检查初始化配置' }); return
    }
    try {
      const account = await store.createUser(input.name, input.username, input.password, 'admin', true)
      revoke(sessionToken(request))
      setSession(response, account)
    } catch (error) {
      if (!store.hasAdmin() && !store.accountExists(input.username)) throw error
      response.status(409).json({ error: '管理员已初始化或用户名已被使用' })
    }
  })

  app.post('/api/auth/guest', async (request, response) => {
    const existing = user(request)
    if (existing) { response.json({ user: existing }); return }
    const name = nickname.parse(request.body?.name)
    setSession(response, await store.createUser(name, undefined, undefined, 'guest'))
  })
  app.post('/api/auth/register', async (request, response) => {
    const input = credentials.extend({ name: nickname }).parse(request.body)
    if (store.accountExists(input.username)) { response.status(409).json({ error: '用户名已使用' }); return }
    try {
      const account = await store.createUser(input.name, input.username, input.password)
      revoke(sessionToken(request))
      setSession(response, account)
    } catch (error) {
      if (!store.accountExists(input.username)) throw error
      response.status(409).json({ error: '用户名已使用' })
    }
  })
  app.post('/api/auth/login', async (request, response) => {
    const input = loginCredentials.parse(request.body)
    const account = await store.login(input.username, input.password)
    if (!account) { response.status(401).json({ error: '账号或密码无效' }); return }
    revoke(sessionToken(request))
    setSession(response, account)
  })
  app.post('/api/auth/logout', (request, response) => {
    revoke(sessionToken(request))
    response.clearCookie(cookieName, cookieOptions).json({ ok: true })
  })

  app.get('/api/user/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    response.json(store.profile(account.id))
  })
  app.post('/api/user/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const name = nickname.parse(request.body?.name)
    store.rename(account.id, name)
    for (const room of rooms.active.values()) room.rename(account.id, name)
    response.json({ user: { ...account, name } })
  })
  app.post('/api/user/bind-email', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    const email = z.email().max(254).parse(String(request.body?.email ?? '').trim().toLowerCase())
    if (!store.bindEmail(account.id, email)) { response.status(409).json({ error: '无法绑定该邮箱' }); return }
    response.json(store.profile(account.id))
  })
  app.post('/api/user/request-email-verification', async (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('email-request:' + account.id, 3)) { response.status(429).json({ error: '请求过于频繁' }); return }
    const { email, verified } = store.profile(account.id)
    if (typeof email !== 'string') { response.status(400).json({ error: '请先绑定邮箱' }); return }
    if (verified) { response.status(409).json({ error: '邮箱已经验证' }); return }
    if (!options.deliverVerification) { response.status(503).json({ error: '邮件发送尚未配置，请联系管理员手动验证' }); return }
    const token = store.startEmailVerification(account.id, email)
    if (!token) { response.status(409).json({ error: '邮箱状态已经更改，请重试' }); return }
    try {
      await options.deliverVerification(email, token)
    } catch {
      store.discardEmailVerification(account.id, token)
      console.error('邮箱验证码发送失败')
      response.status(502).json({ error: '验证码发送失败，请稍后重试' }); return
    }
    response.json({ ok: true })
  })
  app.post('/api/user/verify-email', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('email-verify:' + account.id, 10)) { response.status(429).json({ error: '验证过于频繁' }); return }
    const token = z.string().trim().regex(/^[a-zA-Z0-9_-]{32}$/).parse(request.body?.token)
    if (!store.verifyEmail(account.id, token)) { response.status(400).json({ error: '验证码无效或已过期' }); return }
    response.json(store.profile(account.id))
  })
  app.post('/api/user/change-password', async (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('password:' + account.id, 5)) { response.status(429).json({ error: '操作过于频繁' }); return }
    const { current, replacement } = z.object({
      current: loginCredentials.shape.password, replacement: credentials.shape.password,
    }).parse(request.body)
    if (!await store.changePassword(account.id, current, replacement)) {
      response.status(403).json({ error: '无法更换密码，请核对当前密码' })
      return
    }
    for (const [socket, client] of clients) if (client.user.id === account.id) socket.close(4003, 'session ended')
    setSession(response, account)
  })

  app.get('/api/rooms', (_, response) => {
    response.json({ rooms: store.serviceSettings().showRooms ? [...rooms.active.values()].map(room => room.summary()).filter(room => room.visibility === 'public') : [] })
  })
  app.post('/api/rooms/verify', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再验证画室' }); return }
    if (!limit.allow('room-verify:' + account.id, 20)) { response.status(429).json({ error: '验证过于频繁' }); return }
    const { code, password } = z.object({
      code: z.string().trim().toUpperCase().pipe(roomId),
      password: z.string().max(64).default(''),
    }).parse(request.body)
    const room = rooms.active.get(code)
    if (!room) { response.status(404).json({ error: '画室不存在或已解散' }); return }
    const failure = room.verifyJoin(account.id, password)
    if (failure) { response.status(failure.status).json({ error: failure.error }); return }
    response.json({ room: room.summary() })
  })
  app.post('/api/rooms', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录或选择游客进入' }); return }
    if (!limit.allow(`create:${account.id}`, 8)) {
      response.status(429).json({ error: '创建过于频繁，请稍后再试' })
      return
    }
    const input = roomOptions.parse(request.body)
    try {
      response.status(201).json({ room: rooms.create(input, account) })
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : '无法创建画室' })
    }
  })
  function editableRoom(request: Request, response: Response) {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先进入画室' }); return }
    const room = rooms.active.get(roomId.parse(request.params.id))
    if (!room || !room.isHost(account.id)) {
      response.status(404).json({ error: '画室不存在或你无权编辑' })
      return
    }
    return room
  }

  app.get('/api/rooms/:id/config', (request, response) => {
    const room = editableRoom(request, response)
    if (room) response.json({ config: room.config() })
  })

  app.patch('/api/rooms/:id/config', (request, response) => {
    const room = editableRoom(request, response)
    if (!room) return
    const input = editRoomConfig.parse(request.body)
    try {
      response.json({ config: room.updateConfig(input) })
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : '无法修改画室' })
    }
  })

  function presetOwner(request: Request, response: Response) {
    const account = user(request)
    if (!account || account.role === 'guest') {
      response.status(403).json({ error: '请登录注册账号后使用预设' })
      return
    }
    return account.id
  }

  app.get('/api/presets', (request, response) => {
    const owner = presetOwner(request, response)
    if (owner) response.json({ presets: store.presets(owner) })
  })
  app.post('/api/presets', (request, response) => {
    const owner = presetOwner(request, response)
    if (!owner) return
    const { name, config } = presetInput.parse(request.body)
    try { validatePrivateWords(config) } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : '词库无效' }); return
    }
    const preset = store.addPreset(owner, name, config)
    if (!preset) { response.status(409).json({ error: '最多保存 20 个预设' }); return }
    response.status(201).json({ preset })
  })
  app.put('/api/presets/:id', (request, response) => {
    const owner = presetOwner(request, response)
    if (!owner) return
    const id = z.uuid().parse(request.params.id)
    const { name, config } = presetInput.parse(request.body)
    try { validatePrivateWords(config) } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : '词库无效' }); return
    }
    const preset = store.updatePreset(owner, id, name, config)
    if (!preset) { response.status(404).json({ error: '预设不存在' }); return }
    response.json({ preset })
  })
  app.delete('/api/presets/:id', (request, response) => {
    const owner = presetOwner(request, response)
    if (!owner) return
    if (!store.removePreset(owner, z.uuid().parse(request.params.id))) {
      response.status(404).json({ error: '预设不存在' }); return
    }
    response.json({ ok: true })
  })
  app.post('/api/words/suggest', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    if (!limit.allow('suggest:' + account.id, 5)) { response.status(429).json({ error: '提交过于频繁' }); return }
    const { answer, alias, hint } = z.object({
      answer: z.string().trim().min(1).max(30), alias: z.string().trim().max(30),
      hint: z.string().trim().max(100),
    }).refine(input => Boolean(input.alias || input.hint)).parse(request.body)
    store.suggestWord(answer, alias, hint)
    response.status(201).json({ ok: true })
  })

  app.get('/api/leaderboard', (_, response) => { response.json(store.leaderboard()) })

  app.get('/api/practice', (request, response) => {
    const { category, rounds } = z.object({
      category: z.string().trim().min(1).max(20),
      rounds: z.coerce.number().int().min(1).max(12),
    }).parse(request.query)
    const pool = store.words(category).map(entry => entry.word)
    if (!pool.length) { response.status(404).json({ error: '该分类暂无可用题目' }); return }
    const words: string[] = []
    const remaining = pool.slice()
    while (words.length < rounds) {
      if (!remaining.length) remaining.push(...pool)
      words.push(remaining.splice(randomInt(remaining.length), 1)[0])
    }
    response.json({ words })
  })

  app.get('/api/home', (_, response) => {
    const { showRooms, showFeatured, maxLocalReviews } = store.serviceSettings()
    response.json({
      announcement: store.announcement(), categories: ['全部', ...new Set(store.words('全部').map(word => word.category))],
      rooms: showRooms ? [...rooms.active.values()].map(room => room.summary()).filter(room => room.visibility === 'public') : [],
      featured: showFeatured ? store.reviews(undefined, Number.MAX_SAFE_INTEGER, true) : [],
      maxLocalReviews,
    })
  })
  app.get('/api/reviews', (request, response) => {
    const before = numericId.default(Number.MAX_SAFE_INTEGER).parse(request.query.before)
    const account = user(request)?.id
    const featured = request.query.featured === '1'
    const sort = z.enum(['latest', 'likes', 'views']).default('latest').parse(request.query.sort)
    const tag = typeof request.query.tag === 'string' ? request.query.tag : undefined
    response.json({
      reviews: store.reviews(account, before, featured, { sort, tag, viewerId: account }),
      total: store.reviewCount(account, featured),
    })
  })
  app.post('/api/reviews', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再上传复盘' }); return }
    const { title, answer, marks } = z.object({
      title: z.string().trim().min(1).max(40),
      answer: z.string().trim().min(1).max(30).nullable().default(null),
      marks: completedMarks.refine(items => new Set(items.map(item => item.id)).size === items.length),
    }).parse(request.body)
    const review = store.saveReview(title, answer, marks.map(mark => ({ ...mark, owner: account.id })), [account.id], {
      mode: 'solo', author: account.name,
    })
    response.status(201).json({ review })
  })
  app.post('/api/reviews/submit', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再投稿' }); return }
    const { title, reason, answer, marks, tags } = z.object({
      title: z.string().trim().min(1).max(40),
      reason: z.string().trim().min(1).max(200),
      answer: z.string().trim().min(1).max(30).nullable().default(null),
      marks: completedMarks.refine(items => new Set(items.map(item => item.id)).size === items.length),
      tags: z.array(galleryTagSchema).max(5).default([]),
    }).parse(request.body)
    const review = store.saveReview(title, answer, marks.map(mark => ({ ...mark, owner: account.id })), [account.id], {
      mode: 'solo', author: account.name, submissionReason: reason, submitted: 1, tags: [...new Set(tags)],
    })
    response.status(201).json({ review })
  })
  app.get('/api/reviews/:id', (request, response) => {
    const id = numericId.parse(request.params.id)
    const review = store.review(id, user(request))
    if (!review) { response.status(404).json({ error: '复盘不存在' }); return }
    if (request.query.view === '1') store.incrementReviewViews(id)
    response.json({ review })
  })
  app.post('/api/reviews/:id/like', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录后再点赞' }); return }
    const id = numericId.parse(request.params.id)
    if (!store.review(id, account)) { response.status(404).json({ error: '画作不存在' }); return }
    response.json(store.toggleReviewLike(id, account.id))
  })
  app.get('/api/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const profile = store.getProfile(account.id)
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    response.json({ profile })
  })
  app.get('/api/profile/:id', (request, response) => {
    const profile = store.getProfile(z.uuid().parse(request.params.id))
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    response.json({ profile })
  })
  app.post('/api/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const patch = profileUpdateSchema.parse(request.body)
    const profile = store.updateProfile(account.id, patch)
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    response.json({ profile })
  })

  app.use('/api/admin', (request, response, next) => {
    if (user(request)?.role !== 'admin') {
      response.status(403).json({ error: '需要管理员权限' })
      return
    }
    next()
  })
  app.get('/api/admin', (_, response) => {
    response.json({ ...store.adminOverview(), rooms: [...rooms.active.values()].map(room => room.summary()) })
  })
  app.get('/api/admin/overview', (_, response) => {
    const { bytes, counts } = store.dataStats()
    const active = [...rooms.active.values()]
    response.json({
      totalUsers: counts.accounts, activeRooms: active.length,
      onlinePlayers: active.reduce((count, room) => count + room.onlineCount(), 0),
      totalWords: counts.custom_words, totalMatches: counts.match_logs, totalReviews: counts.web_reviews,
      soloReviews: counts.solo_reviews, multiReviews: counts.multi_reviews, featuredReviews: counts.featured_reviews,
      dbSizeBytes: bytes, uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      rooms: active.map(room => room.summary()),
    })
  })
  app.get('/api/admin/suggestions', (request, response) => {
    const before = numericId.default(Number.MAX_SAFE_INTEGER).parse(request.query.before)
    response.json({ suggestions: store.suggestions(before) })
  })
  app.delete('/api/admin/suggestions/:id', (request, response) => {
    const id = numericId.parse(request.params.id)
    store.audit(user(request)!.id, 'suggestion-remove', String(id))
    if (!store.deleteSuggestion(id)) { response.status(404).json({ error: '建议不存在' }); return }
    response.json({ ok: true })
  })
  app.get('/api/admin/settings', (_, response) => { response.json(store.serviceSettings()) })
  app.post('/api/admin/settings', (request, response) => {
    const settings = z.object({
      maxRooms: z.number().int().min(1).max(200),
      maxCloudReviews: z.number().int().min(1).max(1000),
      maxSoloCloudReviews: z.number().int().min(1).max(500).default(store.serviceSettings().maxSoloCloudReviews),
      maxLocalReviews: z.number().int().min(1).max(50),
      showRooms: z.boolean(), showFeatured: z.boolean(),
    }).parse(request.body)
    store.audit(user(request)!.id, 'service-settings', null)
    store.saveServiceSettings(settings)
    response.json(settings)
  })
  app.get('/api/admin/data', (_, response) => { response.json(store.dataStats()) })
  app.get('/api/admin/data/export', (_, response) => {
    response.attachment('moewdoodle-data-snapshot.json').json(store.dataSnapshot())
  })
  app.post('/api/admin/data/cleanup', (request, response) => {
    const { scope } = z.object({ scope: z.enum(['unfeatured', 'all', 'logs']), confirmed: z.literal(true) }).parse(request.body)
    store.audit(user(request)!.id, 'cleanup-reviews', scope)
    response.json({ deleted: scope === 'logs' ? store.cleanupMatchLogs() : store.cleanupReviews(scope === 'all') })
  })
  app.post('/api/admin/action', (request, response) => {
    const category = z.string().trim().min(1).max(20).refine(value => value !== '全部')
    const action = z.discriminatedUnion('type', [
      z.object({ type: z.literal('announcement'), value: z.string().trim().max(2000) }),
      z.object({ type: z.literal('broadcast'), value: z.string().trim().min(1).max(240) }),
      z.object({ type: z.literal('account-role'), id: z.uuid(), role: z.enum(['member', 'admin']) }),
      z.object({ type: z.literal('account-remove'), id: z.uuid() }),
      z.object({ type: z.literal('email-verify'), id: z.uuid(), enabled: z.boolean() }),
      z.object({ type: z.literal('ban'), id: z.uuid(), enabled: z.boolean() }),
      z.object({ type: z.literal('user-batch-ban'), ids: z.array(z.uuid()).min(1).max(200), enabled: z.boolean() }),
      z.object({ type: z.literal('review-remove'), id: numericId }),
      z.object({ type: z.literal('feature'), id: numericId, enabled: z.boolean() }),
      wordEntry.extend({ type: z.literal('word-add'), category }),
      wordEntry.extend({ type: z.literal('word-update'), id: numericId, category }),
      z.object({ type: z.literal('word-remove'), id: numericId }),
      z.object({ type: z.literal('word-batch-remove'), ids: z.array(numericId).min(1).max(500) }),
      z.object({ type: z.literal('word-batch-add'), entries: z.array(wordEntry.extend({ category })).min(1).max(500) }),
      z.object({ type: z.literal('review-batch-remove'), ids: z.array(numericId).min(1).max(500) }),
      z.object({ type: z.literal('review-batch-feature'), ids: z.array(numericId).min(1).max(500), enabled: z.boolean() }),
      z.object({ type: z.literal('room-close'), id: z.string().regex(/^[A-Z2-9]{6}$/) }),
    ]).parse(request.body)
    if (action.type === 'word-add' || action.type === 'word-update') {
      const answers = [action.word, ...action.aliases].map(normalizeWord)
      if (answers.includes('') || new Set(answers).size !== answers.length) {
        response.status(400).json({ error: '题目有重复答案或同义答案' }); return
      }
    }
    store.audit(user(request)!.id, action.type, 'id' in action ? String(action.id) : null)
    switch (action.type) {
      case 'announcement': store.setAnnouncement(action.value); break
      case 'broadcast': for (const room of rooms.active.values()) room.announce(action.value); break
      case 'review-remove': store.deleteReview(action.id); break
      case 'feature': store.featureReview(action.id, action.enabled); break
      case 'word-add':
        if (!store.addWord(action.word, action.category, action.aliases)) {
          response.status(409).json({ error: '默认题库最多保存 3000 个题目' }); return
        }
        break
      case 'word-update':
        try {
          if (!store.updateWord(action.id, action.word, action.category, action.aliases)) {
            response.status(404).json({ error: '题目不存在' }); return
          }
        } catch (error) {
          if (!(error instanceof Error) || !('errcode' in error) || error.errcode !== 2067) throw error
          response.status(409).json({ error: '题目已存在' }); return
        }
        break
      case 'word-remove': store.removeWord(action.id); break
      case 'word-batch-remove': store.batchRemoveWords(action.ids); break
      case 'word-batch-add': store.batchAddWords(action.entries); break
      case 'review-batch-remove': store.batchRemoveReviews(action.ids); break
      case 'review-batch-feature': store.batchFeatureReviews(action.ids, action.enabled); break
      case 'room-close': rooms.close(action.id); break
      case 'email-verify': store.setEmailVerification(action.id, action.enabled); break
      case 'account-role':
        if (action.id === user(request)!.id || !store.changeRole(action.id, action.role)) {
          response.status(409).json({ error: '无法更改此用户的角色' }); return
        }
        break
      case 'account-remove':
        if (!store.removeAccount(action.id)) { response.status(409).json({ error: '无法删除此用户' }); return }
        for (const room of rooms.active.values()) room.remove(action.id, '账号已注销')
        for (const [socket, client] of clients) if (client.user.id === action.id) socket.close(4003, 'session ended')
        break
      case 'ban':
        store.setBan(action.id, action.enabled)
        if (action.enabled) {
          for (const [socket, client] of clients) {
            if (client.user.id === action.id && !store.authenticate(client.token)) {
              client.room?.remove(action.id, '账号已封禁')
              socket.close(4003, 'session ended')
            }
          }
        }
        break
      case 'user-batch-ban':
        for (const id of action.ids) {
          store.setBan(id, action.enabled)
          if (action.enabled) {
            for (const [socket, client] of clients) {
              if (client.user.id === id && !store.authenticate(client.token)) {
                client.room?.remove(id, '账号已封禁')
                socket.close(4003, 'session ended')
              }
            }
          }
        }
        break
    }
    response.json({ ok: true })
  })

  app.use('/api', (_, response) => { response.status(404).json({ error: '接口不存在' }) })
  app.use(express.static(resolve(options.site), {
    dotfiles: 'deny',
    setHeaders(response, path) {
      if (path.endsWith('.html')) response.setHeader('Cache-Control', 'no-cache')
      else if (/[\\/]assets[\\/]/.test(path)) response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    },
  }))
  app.use((_, response) => { response.status(404).type('text').send('页面不存在') })
  app.use((error: unknown, _request: Request, response: Response, _next: express.NextFunction) => {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      response.status(400).json({ error: '输入格式不正确' })
    } else if (typeof error === 'object' && error && 'status' in error && error.status === 413) {
      response.status(413).json({ error: '请求太大' })
    } else {
      console.error('HTTP 请求处理失败', error)
      response.status(500).json({ error: '服务器暂时无法处理请求' })
    }
  })

  server.on('upgrade', (request, socket, head) => {
    const token = sessionToken(request)
    const account = store.authenticate(token)
    if (request.url !== '/ws' || request.headers.origin !== expectedOrigin(request.headers) ||
      !token || !account || clients.size >= 800 || !limit.allow(`ws:${account.id}`, 20)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    websocket.handleUpgrade(request, socket, head, connection => {
      const client: { token: string; user: User; alive: boolean; room?: Room } = { token, user: account, alive: true }
      clients.set(connection, client)
      let messageCount = 0
      let windowEnd = Date.now() + 1000
      connection.on('error', () => connection.terminate())
      connection.on('pong', () => { client.alive = true })
      connection.on('close', () => {
        client.room?.disconnect(account.id, connection)
        clients.delete(connection)
      })
      connection.on('message', (raw, binary) => {
        if (connection.readyState !== WebSocket.OPEN) return
        const now = Date.now()
        if (now >= windowEnd) { windowEnd = now + 1000; messageCount = 0 }
        if (++messageCount > 90 || binary) { connection.close(1008, 'message limit'); return }
        try {
          const command = commandSchema.parse(JSON.parse(raw.toString()))
          if (command.type === 'join') {
            if (client.room) throw new Error('连接已加入房间')
            if (!limit.allow(`join:${account.id}`, 15)) throw new Error('请稍候再加入房间')
            const room = rooms.active.get(command.room)
            if (!room) throw new Error('画室不存在或已经关闭')
            room.join(account, command.password, connection)
            client.room = room
          } else {
            if (!client.room) throw new Error('请先加入画室')
            client.room.command(account.id, connection, command)
          }
        } catch (error) {
          const message = error instanceof z.ZodError || error instanceof SyntaxError
            ? '联机消息格式不正确' : error instanceof Error ? error.message : '操作失败'
          send(connection, { type: 'error', message })
        }
      })
    })
  })

  const clock = setInterval(() => rooms.tick(Date.now()), 500).unref()
  const heartbeat = setInterval(() => {
    limit.clean()
    for (const [socket, client] of clients) {
      if (!client.alive) socket.terminate()
      else if (!store.authenticate(client.token)) socket.close(4003, 'session ended')
      else { client.alive = false; socket.ping() }
    }
  }, 20_000).unref()

  return {
    server,
    async close() {
      clearInterval(clock)
      clearInterval(heartbeat)
      for (const connection of clients.keys()) connection.terminate()
      await Promise.all([
        new Promise<void>(resolve => server.close(() => resolve())),
        new Promise<void>(resolve => websocket.close(() => resolve())),
      ])
      store.close()
    },
  }
}

export async function provisionAdmin(database: string, username: string, password: string) {
  const input = credentials.parse({ username, password })
  const store = new Store(database)
  try {
    if (store.accountExists(input.username)) throw new Error('该用户名已存在')
    await store.createUser('管理员', input.username, input.password, 'admin')
  } finally {
    store.close()
  }
}
