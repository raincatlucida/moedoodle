import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import express, { type Request, type Response } from 'express'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { cleanupScopes, reviewBatchOperations } from '../shared/admin-data.js'
import { gameControlMcpPath } from '../shared/game-control.js'
import { minigameModes } from '../shared/minigames.js'
import { drawingStatsBatchLimit, localDrawingSources, statsAccountHeader, statsRanges } from '../shared/stats.js'
import { galleryPeriods, type AccountBannedResponse, type User } from '../shared/protocol.js'
import { minimumReviewMarks, reviewAccountHeader, reviewImageLimit, reviewPeriodStart } from '../shared/review-posts.js'
import { adminActionSchema, adminCategory, commandSchema, completedMarks, editRoomConfig, normalizeWord, penSchema, presetInput, profileUpdateSchema, reviewPostFields, reviewSubmitSchema, roomId, roomOptions, validatePrivateWords, wordEntry } from '../shared/validation.js'
import { AudioPluginError } from './plugins/audio/archive.js'
import { registerAudioRoutes } from './plugins/audio/routes.js'
import { categoryFilter, createDraftRoutes } from './draft-routes.js'
import { DraftStoreError } from './draft-store.js'
import { registerGamePluginRoutes } from './plugins/games/installed/routes.js'
import { pluginSandboxCsp, pluginSandboxHtml } from './plugins/tool/sandbox.js'
import { registerPluginCenter } from './plugins/admin-center.js'
import { registerAiRoutes } from './plugins/ai/routes.js'
import { registerPersonalAiRoutes } from './plugins/ai/personal-routes.js'
import { PluginError } from './plugin-archive.js'
import { registerGameControl } from './plugins/games/control.js'
import { registerGameMcp } from './plugins/games/mcp.js'
import { isRoomGamePluginCommand, Rooms, send, type Room } from './rooms.js'
import { createReleaseCheck } from './release-update.js'
import { normalizeReviewImage } from './review-images.js'
import { AccountBannedError, FavoriteReviewError, InactiveActivityError, Store } from './store.js'
import { ToolPluginError } from './plugins/tool/archive.js'
import { registerToolPluginRoutes } from './plugins/tool/routes.js'

interface HostOptions {
  database: string
  personalAiMasterKey?: string
  site: string
  publicOrigin?: string
  allowAllOrigins?: boolean
  trustProxyHops?: number
  setupToken?: string
  releasePlatform?: 'docker' | 'windows' | 'source'
  updatePending?: () => boolean
  localAdminSetup?: 'loopback' | { gateway: string }
  deliverVerification?: (email: string, token: string) => Promise<void>
  deliverPasswordReset?: (email: string, token: string) => Promise<void>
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
const accountEmail = z.string().trim().toLowerCase().pipe(z.email().max(254))
const emailToken = z.string().trim().regex(/^[a-zA-Z0-9_-]{32}$/)
const adminSetupInput = credentials.extend({ token: z.string().max(256).optional(), name: nickname.default('管理员') })
const cookieName = 'moew_session'
const numericId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const nonEmptyQuery = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
const datePeriod = z.enum(galleryPeriods).default('all')
const adminOffset = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0)
const reviewBatchInput = z.object({
  operation: z.enum(reviewBatchOperations),
  ids: z.array(z.number().int().positive()).min(1).max(500).refine(ids => ids.length === new Set(ids).size),
})
const drawingActivitySchema = z.object({
  title: z.string().trim().min(1).max(30),
  description: z.string().trim().max(300).default(''),
  active: z.boolean().default(true),
})

function sessionToken(request: Pick<Request, 'headers'>) {
  return request.headers.cookie?.match(/(?:^|;\s*)moew_session=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1]
}

function isLoopbackAddress(address: string) {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
}

function isLoopbackAuthority(authority: string | undefined) {
  const match = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::(\d{1,5}))?$/i.exec(authority ?? '')
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65_535))) return false
  return match[1].toLowerCase() === 'localhost' || match[1] === '[::1]' || isLoopbackAddress(match[1])
}

class RateLimit {
  private readonly windows = new Map<string, { count: number; until: number }>()
  private lastClean = Date.now()

  allow(key: string, limit: number) {
    const now = Date.now()
    if (this.windows.size > 1000 && now - this.lastClean >= 30_000) this.clean(now)
    const window = this.windows.get(key)
    if (window && window.until > now) return ++window.count <= limit
    if (this.windows.size >= 10_000 && !window) this.clean(now)
    if (this.windows.size >= 10_000 && !window) return false
    this.windows.set(key, { count: 1, until: now + 60_000 })
    return true
  }

  clean(now = Date.now()) {
    this.lastClean = now
    for (const [key, window] of this.windows) if (window.until <= now) this.windows.delete(key)
  }

  clear() {
    this.windows.clear()
  }
}

const compressibleMimePattern = /^text\/|^application\/(?:json|javascript|ecmascript|xml|wasm|manifest\+json)|[+/]json$|[+/]xml$|\+svg$/i

function isCompressibleType(contentType: string | number | string[] | undefined) {
  if (!contentType) return false
  const mime = String(Array.isArray(contentType) ? contentType[0] : contentType).split(';')[0].trim().toLowerCase()
  return compressibleMimePattern.test(mime)
}

function negotiateEncoding(header: string | string[] | undefined): 'br' | 'gzip' | null {
  if (!header) return null
  const raw = Array.isArray(header) ? header.join(',') : header
  let brQ: number | undefined
  let gzipQ: number | undefined
  let starQ: number | undefined
  for (const part of raw.split(',')) {
    const segments = part.split(';')
    const name = segments[0]?.trim().toLowerCase()
    if (!name) continue
    let q = 1
    for (let i = 1; i < segments.length; i++) {
      const [k, v] = segments[i].split('=')
      if (k?.trim().toLowerCase() === 'q' && v !== undefined) {
        const parsed = Number(v.trim())
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed
        else q = 0
      }
    }
    if (name === 'br') brQ = q
    else if (name === 'gzip') gzipQ = q
    else if (name === '*') starQ = q
  }
  const br = brQ ?? starQ ?? 0
  const gzip = gzipQ ?? starQ ?? 0
  if (br > 0 && br >= gzip) return 'br'
  if (gzip > 0) return 'gzip'
  return null
}

function appendVaryAcceptEncoding(response: Response) {
  const existing = response.getHeader('vary')
  if (!existing) {
    response.setHeader('vary', 'Accept-Encoding')
    return
  }
  const list = Array.isArray(existing) ? existing.join(',') : String(existing)
  if (list.trim() === '*') return
  const tokens = list.split(',').map(v => v.trim().toLowerCase())
  if (!tokens.includes('accept-encoding')) {
    response.append('Vary', 'Accept-Encoding')
  }
}

export function compressionMiddleware(request: Request, response: Response, next: express.NextFunction) {
  if (request.method === 'HEAD' || request.method === 'OPTIONS') {
    next()
    return
  }
  const encoding = negotiateEncoding(request.headers['accept-encoding'])
  const origWriteHead = response.writeHead.bind(response)
  const origWrite = response.write.bind(response)
  const origEnd = response.end.bind(response)
  let decided = false
  let stream: ReturnType<typeof createBrotliCompress> | ReturnType<typeof createGzip> | null = null
  let pendingWriteHead: { statusCode: number; statusMessage?: string } | null = null
  let onDrain: (() => void) | null = null
  let onClose: (() => void) | null = null

  function cleanupCompressor() {
    if (onDrain) {
      response.off('drain', onDrain)
      onDrain = null
    }
    if (onClose) {
      response.off('close', onClose)
      onClose = null
    }
    if (stream && !stream.destroyed) {
      stream.destroy()
    }
  }

  function decide(singleChunkLength?: number) {
    if (decided) return
    decided = true
    if (response.destroyed) {
      pendingWriteHead = null
      return
    }
    if (response.statusCode < 200 || response.statusCode === 204 || response.statusCode === 206 || response.statusCode === 304 ||
      response.hasHeader('content-encoding') || response.hasHeader('content-range')) {
      if (pendingWriteHead) {
        const head = pendingWriteHead
        pendingWriteHead = null
        if (head.statusMessage !== undefined) origWriteHead(head.statusCode, head.statusMessage)
        else origWriteHead(head.statusCode)
      }
      return
    }
    const cc = String(response.getHeader('cache-control') ?? '')
    if (/\bno-transform\b/i.test(cc) || !isCompressibleType(response.getHeader('content-type'))) {
      if (pendingWriteHead) {
        const head = pendingWriteHead
        pendingWriteHead = null
        if (head.statusMessage !== undefined) origWriteHead(head.statusCode, head.statusMessage)
        else origWriteHead(head.statusCode)
      }
      return
    }
    appendVaryAcceptEncoding(response)
    const rawLen = response.getHeader('content-length')
    const knownLen = rawLen !== undefined ? Number(rawLen) : singleChunkLength
    if (!encoding || (knownLen !== undefined && (!Number.isFinite(knownLen) || knownLen < 1024))) {
      if (pendingWriteHead) {
        const head = pendingWriteHead
        pendingWriteHead = null
        if (head.statusMessage !== undefined) origWriteHead(head.statusCode, head.statusMessage)
        else origWriteHead(head.statusCode)
      }
      return
    }

    response.removeHeader('content-length')
    response.setHeader('content-encoding', encoding)
    const etag = response.getHeader('etag')
    if (typeof etag === 'string' && !etag.startsWith('W/')) {
      response.setHeader('etag', 'W/' + etag)
    }
    if (pendingWriteHead) {
      const head = pendingWriteHead
      pendingWriteHead = null
      if (head.statusMessage !== undefined) origWriteHead(head.statusCode, head.statusMessage)
      else origWriteHead(head.statusCode)
    }

    const compressor = encoding === 'br'
      ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
      : createGzip({ level: 6 })
    stream = compressor
    let downstreamPaused = false
    compressor.on('data', (chunk: Buffer) => {
      if (response.destroyed) {
        cleanupCompressor()
        return
      }
      if (!origWrite(chunk)) {
        downstreamPaused = true
        compressor.pause()
      }
    })
    onDrain = () => {
      if (downstreamPaused) {
        downstreamPaused = false
        compressor.resume()
      }
    }
    compressor.on('drain', () => {
      if (!downstreamPaused && !response.destroyed) response.emit('drain')
    })
    response.on('drain', onDrain)
    compressor.on('end', () => {
      if (onDrain) {
        response.off('drain', onDrain)
        onDrain = null
      }
      if (onClose) {
        response.off('close', onClose)
        onClose = null
      }
      if (!response.destroyed) origEnd()
    })
    compressor.on('error', () => {
      cleanupCompressor()
      if (!response.destroyed) response.destroy()
    })
    onClose = () => {
      cleanupCompressor()
    }
    response.on('close', onClose)
  }

  response.writeHead = ((statusCode: number, reasonOrHeaders?: unknown, maybeHeaders?: unknown) => {
    if (decided) {
      return origWriteHead(statusCode, reasonOrHeaders as never, maybeHeaders as never)
    }
    response.statusCode = statusCode
    let statusMessage: string | undefined
    let headersArg: unknown = maybeHeaders
    if (typeof reasonOrHeaders === 'string') {
      statusMessage = reasonOrHeaders
      response.statusMessage = reasonOrHeaders
    } else if (reasonOrHeaders && typeof reasonOrHeaders === 'object') {
      headersArg = reasonOrHeaders
    }
    if (headersArg && typeof headersArg === 'object') {
      if (Array.isArray(headersArg)) {
        for (let i = 0; i + 1 < headersArg.length; i += 2) {
          response.setHeader(String(headersArg[i]), headersArg[i + 1] as string | number | readonly string[])
        }
      } else {
        for (const [k, v] of Object.entries(headersArg as Record<string, unknown>)) {
          if (v !== undefined) response.setHeader(k, v as string | number | readonly string[])
        }
      }
    }
    if (response.statusCode === 204 || response.statusCode === 304 || response.statusCode < 200 || response.hasHeader('content-length')) {
      decide(undefined)
      return statusMessage !== undefined ? origWriteHead(statusCode, statusMessage) : origWriteHead(statusCode)
    }
    pendingWriteHead = { statusCode, statusMessage }
    return response
  }) as typeof response.writeHead

  response.write = ((chunk: unknown, encodingArg?: unknown, cbArg?: unknown) => {
    let enc = encodingArg as BufferEncoding | undefined
    let cb = cbArg as ((error?: Error | null) => void) | undefined
    if (typeof encodingArg === 'function') {
      cb = encodingArg as (error?: Error | null) => void
      enc = undefined
    }
    if (response.destroyed || stream?.destroyed) {
      cleanupCompressor()
      if (cb) cb(new Error('Response stream destroyed'))
      return false
    }
    if (!decided) decide(undefined)
    if (!stream) {
      return enc !== undefined
        ? origWrite(chunk as string | Buffer, enc, cb)
        : origWrite(chunk as string | Buffer, cb)
    }
    return enc !== undefined
      ? stream.write(chunk as string | Buffer, enc, cb)
      : stream.write(chunk as string | Buffer, cb)
  }) as typeof response.write

  response.end = ((chunk?: unknown, encodingArg?: unknown, cbArg?: unknown) => {
    let data = chunk
    let enc = encodingArg as BufferEncoding | undefined
    let cb = cbArg as (() => void) | undefined
    if (typeof chunk === 'function') {
      cb = chunk as () => void
      data = undefined
      enc = undefined
    } else if (typeof encodingArg === 'function') {
      cb = encodingArg as () => void
      enc = undefined
    }
    if (response.destroyed || stream?.destroyed) {
      cleanupCompressor()
      if (cb) cb()
      return response
    }
    if (!decided) {
      const chunkLen = data === undefined || data === null
        ? 0
        : Buffer.isBuffer(data) || data instanceof Uint8Array
          ? data.byteLength
          : Buffer.byteLength(String(data), enc)
      decide(chunkLen)
    }
    if (!stream) {
      if (data === undefined) return origEnd(cb)
      return enc !== undefined
        ? origEnd(data as string | Buffer, enc, cb)
        : origEnd(data as string | Buffer, cb)
    }
    if (cb) response.once('finish', cb)
    if (data !== undefined && data !== null) {
      if (enc !== undefined) stream.write(data as string | Buffer, enc)
      else stream.write(data as string | Buffer)
    }
    stream.end()
    return response
  }) as typeof response.end

  next()
}

export function createHost(options: HostOptions) {
  const checkRelease = createReleaseCheck(fetch, undefined, Date.now, options.releasePlatform)
  const startedAt = Date.now()
  const publicUrl = options.publicOrigin ? new URL(options.publicOrigin) : undefined
  if (publicUrl && (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.href !== publicUrl.origin + '/')) {
    throw new Error('PUBLIC_ORIGIN 必须是一个 HTTP(S) 源，例如 https://draw.example.com')
  }
  const store = new Store(options.database, options.personalAiMasterKey)
  try { store.stats.games.interruptOpen() }
  catch (error) { store.close(); throw error }
  try { store.pruneExpired() }
  catch (error) { console.error('清理过期会话和游客失败', error) }
  const rooms = new Rooms(store)
  const app = express()
  const server = createServer(app)
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 65_536, perMessageDeflate: false })
  const limit = new RateLimit()
  const clients = new Map<WebSocket, { token: string; user: User; alive: boolean; room?: Room }>()
  const pendingRequests = new Set<Promise<void>>()
  let shuttingDown = false
  let backupRunning = false
  const secureOrigin = (headers: Request['headers']) => publicUrl
    ? publicUrl.protocol === 'https:'
    : Boolean(options.trustProxyHops && headers['x-forwarded-proto'] === 'https')
  // 代理应保留 Host。改写 Host 的部署须显式配置 PUBLIC_ORIGIN。
  const expectedOrigin = (headers: Request['headers']) => publicUrl?.origin
    ?? `${secureOrigin(headers) ? 'https' : 'http'}://${headers.host}`
  function browserOrigin(headers: Request['headers']) {
    if (!options.allowAllOrigins || headers['sec-fetch-site'] !== 'same-origin' ||
      typeof headers.origin !== 'string') return
    const url = URL.parse(headers.origin)
    if (url?.origin === headers.origin && (url.protocol === 'http:' || url.protocol === 'https:')) return url
  }
  const allowsOrigin = (headers: Request['headers']) =>
    headers.origin === expectedOrigin(headers) || Boolean(browserOrigin(headers))
  const socketProofKey = randomBytes(32)
  const socketProof = (origin: string, session: string, expires: string) =>
    createHmac('sha256', socketProofKey).update(JSON.stringify([origin, session, expires])).digest('hex')
  function validSocketProof(headers: Request['headers'], session: string) {
    if (!options.allowAllOrigins || !headers.origin) return false
    const protocol = headers['sec-websocket-protocol']
    const match = typeof protocol === 'string' && /^moew\.(\d{13})\.([0-9a-f]{64})$/.exec(protocol)
    if (!match || Number(match[1]) < Date.now()) return false
    return timingSafeEqual(Buffer.from(match[2]), Buffer.from(socketProof(headers.origin, session, match[1])))
  }
  const cookieOptions = (headers: Request['headers']) => ({
    httpOnly: true, sameSite: 'lax' as const, path: '/',
    secure: secureOrigin(headers) || browserOrigin(headers)?.protocol === 'https:',
  })
  const setupToken = options.setupToken
  const hash = (value: string) => createHash('sha256').update(value).digest()
  const setupTokenDigest = setupToken && setupToken.length >= 24 && setupToken.length <= 256 ? hash(setupToken) : undefined

  function adminSetupMode(request: Request): 'token' | 'local' | undefined {
    // 一旦配置令牌，首次设置始终走令牌校验。
    if (setupToken) return setupTokenDigest ? 'token' : undefined
    const local = options.localAdminSetup
    if (!local || publicUrl || options.trustProxyHops || !isLoopbackAuthority(request.headers.host)) return
    if (request.headers.origin !== undefined && request.headers.origin !== expectedOrigin(request.headers)) return
    if (Object.keys(request.headers).some(name =>
      name === 'forwarded' || name === 'via' || name === 'x-real-ip' || name.startsWith('x-forwarded-'),
    )) return
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/i, '') ?? ''
    if (isLoopbackAddress(peer) || (local !== 'loopback' && peer && peer === local.gateway)) return 'local'
  }

  function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
    return (request: Request, response: Response) => {
      // 客户端可能在密码计算或邮件发送完成前断开，数据库仍需等待处理器退出。
      const pending = handler(request, response)
      pendingRequests.add(pending)
      return pending.finally(() => { pendingRequests.delete(pending) })
    }
  }

  app.disable('x-powered-by')
  if (options.trustProxyHops) app.set('trust proxy', options.trustProxyHops)
  app.use((_, response, next) => {
    response.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; frame-src 'self' https://music.163.com; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'",
    })
    next()
  })
  app.use(compressionMiddleware)
  app.get('/healthz', (_, response) => {
    response.set('Cache-Control', 'no-store')
    const healthy = !shuttingDown && store.isReady()
    response.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unavailable',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      activeRooms: rooms.active.size,
    })
  })
  app.use((_, response, next) => {
    if (shuttingDown || options.updatePending?.()) {
      response.set({ 'Cache-Control': 'no-store', Connection: 'close' }).status(503)
        .json({ error: shuttingDown ? '服务器正在关闭' : '新版本正在验证，服务即将恢复' })
      return
    }
    next()
  })
  app.get('/plugin-runtime/v1', (_, response) => {
    response.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': pluginSandboxCsp,
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()',
    }).type('html').send(pluginSandboxHtml)
  })
  app.use('/api', (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const nativeGameControl = request.method === 'POST' && request.headers.origin === undefined
      && (request.path === gameControlMcpPath.slice('/api'.length) || request.path === '/game-control/answer')
    if (!['GET', 'HEAD'].includes(request.method) && !nativeGameControl && !allowsOrigin(request.headers)) {
      response.status(403).json({ error: '请求来源不匹配' })
      return
    }
    next()
  })
  const basicJson = express.json({ limit: '16kb' })
  const roomJson = express.json({ limit: '192kb' })
  const reviewJson = express.json({ limit: '2mb' })
  const reviewImageJson = express.json({ limit: '7mb' })
  app.use('/api', (request, response, next) => {
    if (request.method === 'POST' && /^\/admin\/(?:audio\/plugins|game-plugins|plugin-center|plugins)\/?$/i.test(request.path)) {
      next()
      return
    }
    if ((request.method === 'POST' && /^\/drafts\/?$/i.test(request.path)) ||
      (request.method === 'PATCH' && /^\/drafts\/[a-f0-9-]{36}\/?$/i.test(request.path))) {
      const author = user(request)
      if (!author || author.role === 'guest') { response.status(author ? 403 : 401).json({ error: '请先登录正式账号' }); return }
      if (!limit.allow('draft:' + author.id, 120)) { response.status(429).json({ error: '草稿保存过于频繁，请稍后重试' }); return }
      reviewJson(request, response, next)
      return
    }
    if (request.method === 'POST' && request.path === '/reviews') {
      const author = user(request)
      if (!author) { response.status(401).json({ error: '请先登录再上传复盘' }); return }
      if (!limit.allow('review:' + author.id, 20)) { response.status(429).json({ error: '上传过于频繁' }); return }
      reviewJson(request, response, next)
      return
    }
    const reviewSubmission = request.method === 'POST' && /^\/reviews\/submit(-image)?\/?$/i.exec(request.path)
    if (reviewSubmission) {
      const author = user(request)
      if (!author) { response.status(401).json({ error: '请先登录再投稿' }); return }
      const expected = request.get(reviewAccountHeader)
      if (expected !== undefined && expected !== author.id) { response.status(409).json({ error: '登录账号已变化，请重新打开投稿' }); return }
      if (!limit.allow('review-submit:' + author.id, 15)) { response.status(429).json({ error: '投稿过于频繁' }); return }
      const parse = reviewSubmission[1] ? reviewImageJson : reviewJson
      parse(request, response, next)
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
  // 浏览器的 WebSocket 握手可能不带 Fetch Metadata，先通过同源 POST 验证会话和公开来源。
  app.post('/api/ws-proof', (request, response) => {
    const session = sessionToken(request)
    if (!session || !store.isSessionActive(session)) {
      response.status(401).json({ error: '请先登录' })
      return
    }
    const origin = browserOrigin(request.headers)?.origin
    if (!origin || origin === expectedOrigin(request.headers)) {
      response.json({ proof: null })
      return
    }
    const expires = String(Date.now() + 15_000)
    response.json({ proof: `moew.${expires}.${socketProof(origin, session, expires)}` })
  })
  const gameControl = registerGameControl(app, {
    account: user,
    findConnection(request, account, roomId) {
      const token = sessionToken(request)
      for (const [socket, client] of clients) {
        if (client.token === token && client.user.id === account.id && client.room?.id === roomId && rooms.active.get(roomId) === client.room) {
          return { actor: account.id, socket, room: client.room }
        }
      }
    },
    active({ socket, actor, room }) {
      const client = clients.get(socket)
      return Boolean(client && client.user.id === actor && client.room === room && rooms.active.get(room.id) === room
        && socket.readyState === WebSocket.OPEN && store.isSessionActive(client.token))
    },
    origin: request => browserOrigin(request.headers)?.origin ?? expectedOrigin(request.headers),
    allow: (key, max) => limit.allow(key, max),
  })
  registerGameMcp(app, gameControl)
  app.use('/api', createDraftRoutes(store, user))
  const statsRange = z.enum(statsRanges).default('7d')
  function matchesStatsAccount(request: Request, response: Response, account: User) {
    const expected = request.get(statsAccountHeader)
    if (expected === undefined || expected === account.id) return true
    response.status(409).json({ error: '登录账号已变化', code: 'stats_identity_changed' })
    return false
  }
  app.get('/api/stats/public', (_, response) => response.json(store.stats.publicReport()))
  app.get('/api/stats/me', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') {
      response.status(account ? 403 : 401).json({ error: '请登录正式账号查看个人统计' })
      return
    }
    if (!matchesStatsAccount(request, response, account)) return
    response.json(store.stats.report(statsRange.parse(nonEmptyQuery(request.query.range)), account.id))
  })
  app.get('/api/stats/me/games/:id', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') {
      response.status(account ? 403 : 401).json({ error: '请登录正式账号查看个人统计' })
      return
    }
    if (!matchesStatsAccount(request, response, account)) return
    sendGameMatch(request, response, account.id)
  })
  function sendGameMatch(request: Request, response: Response, account?: string) {
    const match = store.stats.pluginMatch(z.uuid().parse(request.params.id), account)
    if (match) response.json(match)
    else response.status(404).json({ error: '找不到这场插件对局' })
  }
  const localDrawingInput = z.object({
    accountId: z.string().min(1).max(120),
    strokes: z.array(z.object({
      id: z.uuid().transform(id => id.toLowerCase()),
      brush: penSchema.shape.brush,
      color: penSchema.shape.color,
      source: z.enum(localDrawingSources),
    })).min(1).max(drawingStatsBatchLimit),
  })
  app.post('/api/stats/drawing', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') {
      response.status(account ? 403 : 401).json({ error: '请登录正式账号上报本机笔画' })
      return
    }
    const batch = localDrawingInput.parse(request.body)
    if (batch.accountId !== account.id) {
      response.status(409).json({ error: '登录账号已变化', code: 'stats_identity_changed' })
      return
    }
    if (!limit.allow('drawing-stats:' + account.id, 120)) {
      response.status(429).json({ error: '统计补报过于频繁，请稍后重试' })
      return
    }
    response.json({ accepted: store.stats.drawing.recordLocal(account.id, batch.strokes) })
  })
  function setSession(response: Response, account: User) {
    const session = store.session(account.id)
    if (!session) { response.status(401).json({ error: '账号状态已变化，请重新登录' }); return }
    response.cookie(cookieName, session.token, { ...cookieOptions(response.req.headers), maxAge: session.maxAge })
    response.json({ user: account })
  }

  function revoke(token?: string) {
    store.logout(token)
    for (const [socket, client] of clients) if (token && client.token === token) socket.close(4003, 'session ended')
  }

  app.get(['/api/me', '/api/auth/me'], (request, response) => { response.json({ user: user(request) ?? null }) })
  app.use('/api/auth', (request, response, next) => {
    if (!limit.allow(`auth:${request.ip}`, 12)) {
      response.status(429).json({ error: '操作过于频繁，请稍后再试' })
      return
    }
    next()
  })
  app.get('/api/auth/setup-status', (request, response) => {
    const initialized = store.hasAdmin()
    const mode = initialized ? undefined : adminSetupMode(request)
    response.json({ initialized, available: mode !== undefined, requiresToken: mode === 'token' })
  })
  app.post('/api/auth/setup-admin', asyncRoute(async (request, response) => {
    const mode = adminSetupMode(request)
    if (!mode) {
      response.status(403).json({ error: '当前访问无法设置管理员' }); return
    }
    const input = adminSetupInput.parse(request.body)
    if (mode === 'token' && (!setupTokenDigest || !timingSafeEqual(hash(input.token ?? ''), setupTokenDigest))) {
      response.status(403).json({ error: '管理员设置令牌无效' }); return
    }
    if (store.hasAdmin()) {
      response.status(409).json({ error: '管理员已设置，请登录' }); return
    }
    try {
      const account = await store.createUser(input.name, input.username, input.password, 'admin', true)
      revoke(sessionToken(request))
      setSession(response, account)
    } catch (error) {
      if (!store.hasAdmin() && !store.accountExists(input.username)) throw error
      response.status(409).json({ error: '管理员已初始化或用户名已被使用' })
    }
  }))

  app.post('/api/auth/guest', asyncRoute(async (request, response) => {
    const existing = user(request)
    if (existing) { response.json({ user: existing }); return }
    const name = nickname.parse(request.body?.name)
    setSession(response, await store.createUser(name, undefined, undefined, 'guest'))
  }))
  app.post('/api/auth/register', asyncRoute(async (request, response) => {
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
  }))
  app.post('/api/auth/login', asyncRoute(async (request, response) => {
    const input = loginCredentials.parse(request.body)
    let account: User | null
    try {
      account = await store.login(input.username, input.password)
    } catch (error) {
      if (!(error instanceof AccountBannedError)) throw error
      response.status(403).json({
        error: error.message, code: 'account_banned', ban: error.ban,
      } satisfies AccountBannedResponse)
      return
    }
    if (!account) { response.status(401).json({ error: '账号或密码无效' }); return }
    revoke(sessionToken(request))
    setSession(response, account)
  }))
  app.post('/api/auth/logout', (request, response) => {
    revoke(sessionToken(request))
    response.clearCookie(cookieName, cookieOptions(request.headers)).json({ ok: true })
  })

  let resetDeliveries = 0
  app.post('/api/auth/request-password-reset', asyncRoute(async (request, response) => {
    const email = accountEmail.parse(request.body?.email)
    const deliver = options.deliverPasswordReset
    if (!deliver) { response.status(503).json({ error: '找回密码邮件尚未配置，请联系管理员' }); return }
    const emailKey = hash(email).toString('hex')
    if (resetDeliveries >= 8 || !limit.allow('password-reset-request:' + emailKey, 3)) {
      response.status(429).json({ error: '请求过于频繁，请稍后再试' }); return
    }
    const reset = store.startPasswordReset(email)
    // 所有已受理地址共用响应，邮件发送结果不用于判断账号是否存在。
    response.json({ ok: true })
    if (!reset) return
    resetDeliveries++
    try {
      await deliver(email, reset.token)
    } catch {
      store.discardPasswordReset(reset.id, reset.token)
      console.error('找回密码邮件发送失败')
    } finally {
      resetDeliveries--
    }
  }))
  app.post('/api/auth/reset-password', asyncRoute(async (request, response) => {
    const { email, token, replacement } = z.object({
      email: accountEmail, token: emailToken, replacement: credentials.shape.password,
    }).parse(request.body)
    const id = await store.resetPassword(email, token, replacement)
    if (!id) { response.status(400).json({ error: '验证码无效或已过期' }); return }
    for (const [socket, client] of clients) if (client.user.id === id) socket.close(4003, 'session ended')
    response.json({ ok: true })
  }))

  app.get('/api/user/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    response.json({ ...store.profile(account.id), username: store.username(account.id) })
  })
  app.post('/api/user/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const name = nickname.parse(request.body?.name)
    store.rename(account.id, name)
    rooms.rename(account.id, name)
    const updatedUser = { ...account, name }
    for (const client of clients.values()) if (client.user.id === account.id) client.user = updatedUser
    response.json({ user: updatedUser })
  })
  app.post('/api/user/bind-email', asyncRoute(async (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('email-bind:' + account.id, 5)) { response.status(429).json({ error: '操作过于频繁' }); return }
    const { email, current } = z.object({ email: accountEmail, current: loginCredentials.shape.password }).parse(request.body)
    const result = await store.bindRecoveryEmail(account.id, email, current)
    if (result === 'denied') { response.status(403).json({ error: '无法绑定邮箱，请核对当前密码' }); return }
    if (result === 'duplicate') { response.status(409).json({ error: '无法绑定该邮箱' }); return }
    response.json(store.profile(account.id))
  }))
  app.post('/api/user/request-email-verification', asyncRoute(async (request, response) => {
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
  }))
  app.post('/api/user/verify-email', (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('email-verify:' + account.id, 10)) { response.status(429).json({ error: '验证过于频繁' }); return }
    const token = emailToken.parse(request.body?.token)
    if (!store.verifyEmail(account.id, token)) { response.status(400).json({ error: '验证码无效或已过期' }); return }
    response.json(store.profile(account.id))
  })
  app.post('/api/user/change-password', asyncRoute(async (request, response) => {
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
  }))

  app.post('/api/user/change-username', asyncRoute(async (request, response) => {
    const account = user(request)
    if (!account || account.role === 'guest') { response.status(403).json({ error: '请使用正式账号' }); return }
    if (!limit.allow('username:' + account.id, 5)) { response.status(429).json({ error: '操作过于频繁' }); return }
    const { username, current } = z.object({
      username: credentials.shape.username, current: loginCredentials.shape.password,
    }).parse(request.body)
    const result = await store.changeUsername(account.id, current, username)
    if (result === 'duplicate') { response.status(409).json({ error: '用户名已使用' }); return }
    if (result === 'denied') { response.status(403).json({ error: '无法更换用户名，请核对当前密码' }); return }
    response.json({ username })
  }))

  app.get('/api/rooms', (_, response) => {
    response.json({ rooms: store.serviceSettings().showRooms ? rooms.publicSummaries() : [] })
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
      if (error instanceof ToolPluginError) throw error
      response.status(409).json({ error: error instanceof Error ? error.message : '无法创建画室' })
    }
  })
  function editableRoom(request: Request, response: Response) {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先进入画室' }); return }
    const room = rooms.active.get(roomId.parse(request.params.id))
    if (!room || !room.canModerate(account)) {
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
      if (error instanceof ToolPluginError) throw error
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
    const { category, rounds, choices } = z.object({
      category: z.string().trim().min(1).max(20),
      rounds: z.coerce.number().int().min(1).max(12),
      choices: z.literal('1').optional(),
    }).parse(request.query)
    const pool = store.words(category).map(entry => entry.word)
    if (!pool.length) { response.status(404).json({ error: '该分类暂无可用题目' }); return }
    const words: string[] = []
    let remaining = pool.slice()
    let fallback = pool
    if (choices) {
      const rawExclude = request.query.exclude
      const excluded = new Set(z.array(z.string().trim().min(1).max(30)).max(12).default([])
        .parse(typeof rawExclude === 'string' ? [rawExclude] : rawExclude).map(normalizeWord))
      const distinct = [...new Map(pool.map(word => [normalizeWord(word), word])).values()]
      remaining = distinct.filter(word => !excluded.has(normalizeWord(word)))
      fallback = distinct.filter(word => excluded.has(normalizeWord(word)))
    }
    while (words.length < rounds) {
      if (!remaining.length) {
        if (!fallback.length) break
        remaining.push(...fallback)
        if (choices) fallback = []
      }
      words.push(remaining.splice(randomInt(remaining.length), 1)[0])
    }
    response.json({ words })
  })

  app.get('/api/home', (_, response) => {
    const { showRooms, showFeatured, maxLocalReviews, historyRetentionDays } = store.serviceSettings()
    response.json({
      announcement: store.announcement(), categories: store.categories(),
      rooms: showRooms ? rooms.publicSummaries() : [],
      featured: showFeatured ? store.reviews(undefined, Number.MAX_SAFE_INTEGER, true) : [],
      activities: store.homeActivities(),
      maxLocalReviews, historyRetentionDays,
    })
  })
  app.get('/api/activities', (_, response) => { response.json({ activities: store.activities(true) }) })
  app.get('/api/minigame-replays', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录查看小游戏历史' }); return }
    const mode = z.enum(['all', ...minigameModes]).optional().parse(nonEmptyQuery(request.query.mode))
    const q = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.q))
    const offset = z.coerce.number().int().min(0).max(10_000).default(0).parse(nonEmptyQuery(request.query.offset))
    const limitCount = z.coerce.number().int().min(1).max(60).default(24).parse(nonEmptyQuery(request.query.limit))
    const favorite = z.enum(['all', 'only']).default('all').parse(nonEmptyQuery(request.query.favorite))
    const period = datePeriod.parse(nonEmptyQuery(request.query.period))
    response.json(store.minigameReplays.list(account.id, {
      mode: mode === 'all' ? undefined : mode, q, offset, limit: limitCount,
      favoriteOnly: favorite === 'only', createdSince: reviewPeriodStart(period),
    }))
  })
  app.get('/api/minigame-replays/:id', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录查看小游戏历史' }); return }
    const replay = store.minigameReplays.get(account.id, z.uuid().parse(request.params.id))
    if (!replay) { response.status(404).json({ error: '回放不存在或已清理' }); return }
    response.json({ replay })
  })
  app.patch('/api/minigame-replays/:id/favorite', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再收藏历史' }); return }
    const expected = request.get(reviewAccountHeader)
    if (expected !== undefined && expected !== account.id) { response.status(409).json({ error: '登录账号已变化' }); return }
    if (!limit.allow('review-favorite:' + account.id, 60)) { response.status(429).json({ error: '收藏操作过于频繁' }); return }
    const id = z.uuid().parse(request.params.id)
    const { favorite } = z.strictObject({ favorite: z.boolean() }).parse(request.body)
    const updated = store.minigameReplays.setFavorite(account.id, id, favorite)
    if (updated === undefined) { response.status(404).json({ error: '未找到可收藏的小游戏回放' }); return }
    response.json({ favorite: updated })
  })
  app.get('/api/reviews', (request, response) => {
    const before = numericId.default(Number.MAX_SAFE_INTEGER).parse(nonEmptyQuery(request.query.before))
    const offset = z.coerce.number().int().min(0).max(10_000).default(0).parse(nonEmptyQuery(request.query.offset))
    const limitCount = z.coerce.number().int().min(1).max(60).default(24).parse(nonEmptyQuery(request.query.limit))
    const viewer = user(request)
    const history = request.query.history === '1'
    const featured = !history && request.query.featured === '1'
    const mine = !history && request.query.mine === '1'
    if ((history || mine) && !viewer) { response.status(401).json({ error: '请先登录' }); return }
    const sort = z.enum(['latest', 'likes', 'views', 'published', 'recommended']).default('latest').parse(nonEmptyQuery(request.query.sort))
    const tag = nonEmptyQuery(request.query.tag)
    const q = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.q))
    const searchFields = z.literal('title-answer').optional().parse(nonEmptyQuery(request.query.searchFields))
    const mineStatus = mine
      ? z.enum(['all', 'saved', 'pending', 'featured']).optional().parse(nonEmptyQuery(request.query.status))
      : undefined
    const categoryId = mine ? categoryFilter.parse(nonEmptyQuery(request.query.categoryId)) : undefined
    const authorId = z.uuid().optional().parse(nonEmptyQuery(request.query.authorId))
    const activityId = numericId.optional().parse(nonEmptyQuery(request.query.activityId))
    const period = datePeriod.parse(nonEmptyQuery(request.query.period))
    const usePublicationDate = featured && request.query.periodBasis === 'published'
    const since = reviewPeriodStart(period)
    response.json(store.reviewsPage(viewer?.id, before, featured, {
      sort,
      tag,
      q,
      searchFields,
      authorId,
      activityId,
      ...(usePublicationDate ? { publishedSince: since } : { createdSince: since }),
      mine,
      history,
      favoriteOnly: history && z.enum(['all', 'only']).default('all').parse(nonEmptyQuery(request.query.favorite)) === 'only',
      mode: history ? reviewSubmitSchema.shape.mode.unwrap().optional().parse(nonEmptyQuery(request.query.mode)) : undefined,
      mineStatus,
      categoryId,
      viewerId: viewer?.id,
      offset,
      limit: limitCount,
    }))
  })
  app.post('/api/reviews', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再上传复盘' }); return }
    const { title, answer, marks, automatic } = z.object({
      title: z.string().trim().min(1).max(40),
      answer: z.string().trim().min(1).max(30).nullable().default(null),
      marks: completedMarks.refine(items => new Set(items.map(item => item.id)).size === items.length),
      automatic: z.boolean().default(false),
    }).parse(request.body)
    if (marks.length < minimumReviewMarks) {
      if (automatic) response.json({ review: null })
      else response.status(400).json({ error: `至少完成 ${minimumReviewMarks} 笔后才能保存复盘` })
      return
    }
    const review = store.saveReview(title, answer, marks.map(mark => ({ ...mark, owner: account.id })), [account.id], {
      mode: 'solo', author: account.name, authorId: account.id,
    })
    response.status(201).json({ review })
  })
  app.post('/api/reviews/submit', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再投稿' }); return }
    const expected = request.get(reviewAccountHeader)
    if (expected !== undefined && expected !== account.id) { response.status(409).json({ error: '登录账号已变化，请重新打开投稿' }); return }
    const { title, reason, answer, marks, tags, mode, activityId, body } = reviewSubmitSchema.parse(request.body)
    if (marks.length < minimumReviewMarks) {
      response.status(400).json({ error: `至少完成 ${minimumReviewMarks} 笔后才能投稿` })
      return
    }
    try {
      const review = store.saveReview(title, answer, marks.map(mark => ({ ...mark, owner: account.id })), [account.id], {
        mode, author: account.name, authorId: account.id, submissionReason: reason, submitted: 1, tags: [...new Set(tags)], activityId, body,
      })
      response.status(201).json({ review })
    } catch (error) {
      if (!(error instanceof InactiveActivityError)) throw error
      response.status(409).json({ error: error.message })
    }
  })
  const reviewImageSubmit = reviewPostFields.extend({
    image: z.string().min(4).max(Math.ceil(reviewImageLimit / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict()
  let activeReviewUploads = 0
  app.post('/api/reviews/submit-image', asyncRoute(async (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再投稿' }); return }
    const expected = request.get(reviewAccountHeader)
    if (expected !== undefined && expected !== account.id) { response.status(409).json({ error: '登录账号已变化，请重新打开投稿' }); return }
    const { title, reason, answer, tags, activityId, body, image } = reviewImageSubmit.parse(request.body)
    if (activeReviewUploads >= 2) { response.status(429).json({ error: '图片投稿较多，请稍后重试' }); return }
    activeReviewUploads++
    try {
      const decoded = await normalizeReviewImage(Buffer.from(image, 'base64')).catch((error: Error) => {
        response.status(400).json({ error: error.message })
      })
      if (!decoded || response.destroyed) return
      if (user(request)?.id !== account.id) { response.status(401).json({ error: '请重新登录后投稿' }); return }
      const review = store.saveReview(title, answer, [], [account.id], {
        mode: 'solo', author: account.name, authorId: account.id, submissionReason: reason, submitted: 1,
        tags: [...new Set(tags)], activityId, body, image: decoded,
      })
      response.status(201).json({ review })
    } catch (error) {
      if (!(error instanceof InactiveActivityError)) throw error
      response.status(409).json({ error: error.message })
    } finally {
      activeReviewUploads--
    }
  }))
  app.delete('/api/reviews/:id', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const id = numericId.parse(request.params.id)
    const outcome = store.withdrawReview(id, account)
    if (!outcome.ok) { response.status(outcome.status).json({ error: outcome.error }); return }
    response.json({ ok: true })
  })
  app.get('/api/reviews/:id', (request, response) => {
    response.set('Cache-Control', 'no-store')
    const id = numericId.parse(request.params.id)
    const review = store.review(id, user(request))
    if (!review) { response.status(404).json({ error: '复盘不存在' }); return }
    if (request.query.view === '1') {
      store.incrementReviewViews(id)
      review.views += 1
    }
    response.json({ review })
  })
  app.get('/api/reviews/:id/image', (request, response) => {
    response.set('Cache-Control', 'no-store')
    const id = numericId.parse(request.params.id)
    const image = store.reviewImage(id, request.query.size === 'thumbnail', user(request))
    if (!image) { response.status(404).json({ error: '图片不存在' }); return }
    response.type('image/webp').send(Buffer.from(image))
  })
  app.patch('/api/reviews/:id/favorite', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录再收藏历史' }); return }
    const expected = request.get(reviewAccountHeader)
    if (expected !== undefined && expected !== account.id) { response.status(409).json({ error: '登录账号已变化' }); return }
    if (!limit.allow('review-favorite:' + account.id, 60)) { response.status(429).json({ error: '收藏操作过于频繁' }); return }
    const id = numericId.parse(request.params.id)
    const { favorite } = z.strictObject({ favorite: z.boolean() }).parse(request.body)
    const updated = store.setReviewFavorite(id, account.id, favorite)
    if (updated === undefined) { response.status(404).json({ error: '未找到可收藏的历史' }); return }
    response.json({ favorite: updated })
  })
  app.post('/api/reviews/:id/like', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录后再点赞' }); return }
    const id = numericId.parse(request.params.id)
    if (!store.review(id, account)) { response.status(404).json({ error: '画作不存在' }); return }
    response.json(store.toggleReviewLike(id, account.id))
  })
  app.post('/api/reviews/:id/download', (request, response) => {
    const viewer = user(request)
    const id = numericId.parse(request.params.id)
    const { format } = z.object({ format: z.enum(['png', 'pdf']) }).parse(request.body)
    if (!limit.allow('review-download:' + (viewer?.id ?? request.ip), 60)) {
      response.status(429).json({ error: '下载记录过于频繁' }); return
    }
    const counts = store.recordReviewDownload(id, format, viewer)
    if (!counts) { response.status(404).json({ error: '画作不存在' }); return }
    response.json(counts)
  })
  app.get('/api/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const profile = store.getProfile(account.id, account.id)
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    response.json({ profile })
  })
  app.get('/api/profile/:id', (request, response) => {
    const profile = store.getProfile(z.uuid().parse(request.params.id), user(request)?.id ?? '')
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    response.json({ profile })
  })
  app.post('/api/profile', (request, response) => {
    const account = user(request)
    if (!account) { response.status(401).json({ error: '请先登录' }); return }
    const patch = profileUpdateSchema.parse(request.body)
    const profile = store.updateProfile(account.id, patch)
    if (!profile) { response.status(404).json({ error: '用户不存在' }); return }
    const updatedUser: User = {
      id: account.id,
      name: profile.name,
      role: account.role,
      avatarEmoji: profile.avatarEmoji,
      avatarColor: profile.avatarColor,
      favoriteBrush: profile.favoriteBrush,
      showOnline: profile.showOnline,
    }
    rooms.syncUser(updatedUser)
    for (const client of clients.values()) if (client.user.id === account.id) client.user = updatedUser
    response.json({ user: updatedUser, profile })
  })

  app.use('/api/admin', (request, response, next) => {
    if (user(request)?.role !== 'admin') {
      response.status(403).json({ error: '需要管理员权限' })
      return
    }
    next()
  })
  function adminOwner(request: Request) {
    const account = user(request)
    return account?.role === 'admin' ? account.id : undefined
  }
  app.get('/api/admin/update', asyncRoute(async (request, response) => {
    const actor = adminOwner(request)
    const result = await checkRelease().catch(() => undefined)
    if (response.destroyed) return
    if (!actor || adminOwner(request) !== actor) {
      response.status(403).json({ error: '需要管理员权限' })
    } else if (!result) {
      response.status(503).json({ error: '暂时无法检查更新' })
    } else response.json(result)
  }))
  app.get('/api/appearance-plugins', (_, response) => {
    response.json(store.appearancePlugins.catalog())
  })
  const canUploadPlugin = (id: string) => limit.allow('plugin-upload:' + id, 20)
  registerAiRoutes(app, {
    plugins: store.aiPlugins, account: request => user(request)?.id, asyncRoute,
    allow: actor => limit.allow('ai-sketch:' + actor, 8),
  })
  const personalAi = registerPersonalAiRoutes(app, {
    store: store.personalAi,
    account: request => user(request)?.id,
    personalAccount: request => {
      const account = user(request)
      return account?.role !== 'guest' ? account?.id : undefined
    },
    admin: adminOwner,
    roomSession: (request, actor, id) => {
      const room = rooms.active.get(id)
      if (!room) return
      const token = sessionToken(request)
      for (const [socket, client] of clients) {
        if (client.room === room && client.user.id === actor && client.token === token && room.aiDrawingContext(actor, socket)) {
          return { room, socket }
        }
      }
    },
    allow: (actor, operation) => limit.allow('ai-personal:' + operation + ':' + actor, operation === 'generate' ? 8 : 20),
    asyncRoute,
  })
  registerPluginCenter(app, {
    store,
    owner: adminOwner,
    activity: () => store.pluginActivity(),
    canUpload: canUploadPlugin,
    onBundledAvailabilityChange: () => rooms.refreshBundledGameAvailability(),
    asyncRoute,
  })
  registerAudioRoutes(app, {
    audio: store.audio,
    owner: adminOwner,
    canUpload: canUploadPlugin,
    asyncRoute,
  })
  registerToolPluginRoutes(app, {
    plugins: store.toolPlugins,
    owner: adminOwner,
    canUpload: canUploadPlugin,
    asyncRoute,
  })
  registerGamePluginRoutes(app, {
    bundled: store.bundledGames,
    onBundledAvailabilityChange: () => rooms.refreshBundledGameAvailability(),
    library: store.gamePlugins,
    runs: store.gamePluginRuns,
    stats: store.stats.games,
    account: request => user(request)?.id,
    owner: adminOwner,
    canUpload: canUploadPlugin,
    allowAction: (id, action) => limit.allow(`game-plugin-${action}:${id}`, action === 'start' ? 30 : 180),
    asyncRoute,
  })
  app.get('/api/admin', (_, response) => {
    response.json({ ...store.adminOverview(), rooms: [...rooms.active.values()].map(room => room.summary()) })
  })
  app.get('/api/admin/users', (request, response) => {
    const q = z.string().trim().max(254).optional().parse(nonEmptyQuery(request.query.q))
    const role = z.enum(['all', 'admin', 'member', 'guest']).optional().parse(nonEmptyQuery(request.query.role))
    const ban = z.enum(['all', 'active', 'normal']).optional().parse(nonEmptyQuery(request.query.ban))
    const sort = z.enum(['registered', 'login']).optional().parse(nonEmptyQuery(request.query.sort))
    const limit = z.coerce.number().int().min(1).max(100).default(25).parse(nonEmptyQuery(request.query.limit))
    const offset = adminOffset.parse(nonEmptyQuery(request.query.offset))
    response.json(store.adminUsers({ q, role, ban, sort, limit, offset }))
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
    const current = store.serviceSettings()
    const settings = z.object({
      maxRooms: z.number().int().min(1).max(200),
      maxCloudReviews: z.number().int().min(1).max(1000).default(current.maxCloudReviews),
      maxSoloCloudReviews: z.number().int().min(1).max(500).default(current.maxSoloCloudReviews),
      maxLocalReviews: z.number().int().min(1).max(50).default(current.maxLocalReviews),
      historyRetentionDays: z.number().int().min(1).max(3650).default(current.historyRetentionDays),
      guestCleanupEnabled: z.boolean().default(current.guestCleanupEnabled),
      guestRetentionDays: z.number().int().min(1).max(3650).default(current.guestRetentionDays),
      showRooms: z.boolean(), showFeatured: z.boolean(),
    }).parse(request.body)
    store.audit(user(request)!.id, 'service-settings', null)
    store.saveServiceSettings(settings)
    response.json(settings)
  })
  app.get('/api/admin/data', (_, response) => { response.json(store.dataStats()) })
  app.get('/api/admin/stats', (request, response) => {
    const account = user(request)
    if (account?.role !== 'admin') { response.status(403).json({ error: '需要管理员权限' }); return }
    if (!matchesStatsAccount(request, response, account)) return
    response.json(store.stats.report(statsRange.parse(nonEmptyQuery(request.query.range))))
  })
  app.get('/api/admin/stats/games/:id', (request, response) => {
    const account = user(request)
    if (account?.role !== 'admin') { response.status(403).json({ error: '需要管理员权限' }); return }
    if (!matchesStatsAccount(request, response, account)) return
    sendGameMatch(request, response)
  })
  app.get('/api/admin/data/export', (_, response) => {
    response.attachment('moewdoodle-data-snapshot.json').json(store.dataSnapshot())
  })
  app.get('/api/admin/data/backup', asyncRoute(async (request, response) => {
    if (backupRunning) {
      response.status(409).json({ error: '正在准备或下载另一份备份，请稍后重试' })
      return
    }
    backupRunning = true
    let directory: string | undefined
    try {
      directory = await mkdtemp(join(tmpdir(), 'moewdoodle-backup-'))
      const date = new Date().toISOString().replace(/[:.]/g, '-')
      const filename = `moewdoodle-backup-${date}.sqlite`
      const path = join(directory, filename)
      await store.backupDatabase(path)
      if (response.destroyed) return
      const account = user(request)
      if (account?.role !== 'admin') {
        response.status(403).json({ error: '需要管理员权限' })
        return
      }
      store.audit(account.id, 'data-backup', filename)
      response.set('Cache-Control', 'private, no-store').type('application/vnd.sqlite3')
      await new Promise<void>((resolveTransfer, rejectTransfer) => {
        response.download(path, filename, { acceptRanges: false }, error => {
          if (error) rejectTransfer(error)
          else resolveTransfer()
        })
      })
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) response.destroy()
      else throw error
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 })
      } catch (error) {
        console.error('无法删除备份临时目录', error)
      } finally {
        backupRunning = false
      }
    }
  }))
  const cleanupScopeInput = z.enum(cleanupScopes)
  app.get('/api/admin/data/cleanup-preview', (request, response) => {
    response.set('Cache-Control', 'no-store').json(store.cleanupPreview(cleanupScopeInput.parse(request.query.scope)))
  })
  app.post('/api/admin/data/cleanup', (request, response) => {
    const { scope, revision } = z.object({
      scope: cleanupScopeInput, revision: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true),
    }).parse(request.body)
    const deleted = store.runCleanup(scope, revision, user(request)!.id)
    if (deleted === null) {
      response.status(409).json({ error: '清理范围内的数据已变化，请重新预览' })
      return
    }
    response.json({ deleted })
  })
  app.get('/api/admin/audit', (request, response) => {
    const limitCount = z.coerce.number().int().min(1).max(100).default(50).parse(nonEmptyQuery(request.query.limit))
    const offset = adminOffset.parse(nonEmptyQuery(request.query.offset))
    const q = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.q))
    const action = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.action))
    const memberId = z.string().trim().max(120).regex(/^[^,]+$/).optional().parse(nonEmptyQuery(request.query.memberId))
    const period = datePeriod.parse(nonEmptyQuery(request.query.period))
    response.json(store.adminAudit({
      limit: limitCount, offset, q, memberId, action: action === 'all' ? undefined : action, createdSince: reviewPeriodStart(period),
    }))
  })
  app.get('/api/admin/matches', (request, response) => {
    const limitCount = z.coerce.number().int().min(1).max(100).default(50).parse(nonEmptyQuery(request.query.limit))
    const offset = adminOffset.parse(nonEmptyQuery(request.query.offset))
    const q = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.q))
    const period = datePeriod.parse(nonEmptyQuery(request.query.period))
    response.json(store.matchLogs({ limit: limitCount, offset, q, createdSince: reviewPeriodStart(period) }))
  })
  app.get('/api/admin/reviews', (request, response) => {
    const status = z.enum(['all', 'pending', 'featured']).default('all').parse(nonEmptyQuery(request.query.status))
    const q = z.string().trim().max(60).optional().parse(nonEmptyQuery(request.query.q))
    const limitCount = z.coerce.number().int().min(1).max(200).default(100).parse(nonEmptyQuery(request.query.limit))
    const offset = adminOffset.parse(nonEmptyQuery(request.query.offset))
    const activityId = numericId.optional().parse(nonEmptyQuery(request.query.activityId))
    const modeFilter = nonEmptyQuery(request.query.mode)
    const mode = reviewSubmitSchema.shape.mode.unwrap().optional().parse(modeFilter === 'all' ? undefined : modeFilter)
    const period = datePeriod.parse(nonEmptyQuery(request.query.period))
    response.json(store.adminReviews({
      status, q, activityId, mode, createdSince: reviewPeriodStart(period), limit: limitCount, offset,
    }))
  })
  app.post('/api/admin/reviews/batch-preview', (request, response) => {
    const batch = reviewBatchInput.parse(request.body)
    response.json(store.reviewBatchPreview(user(request)!.id, batch))
  })
  app.post('/api/admin/reviews/batch', (request, response) => {
    const { revision, operation, ids } = reviewBatchInput.extend({
      revision: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true),
    }).parse(request.body)
    const affected = store.confirmReviewBatch(user(request)!.id, { operation, ids }, revision)
    if (affected === null) {
      response.status(409).json({ code: 'review_batch_changed', error: '所选作品已变化，请重新预览后确认' })
      return
    }
    response.json({ affected })
  })
  app.put('/api/admin/reviews/:id/award', (request, response) => {
    const id = numericId.parse(request.params.id)
    const { award } = z.object({ award: z.string().trim().min(1).max(40).nullable() }).parse(request.body)
    if (!store.setActivityAward(id, award)) {
      response.status(409).json({ error: '请先将活动作品设为精选' }); return
    }
    store.audit(user(request)!.id, 'activity-award', String(id))
    response.json({ ok: true })
  })
  app.get('/api/admin/activities', (_, response) => { response.json({ activities: store.activities() }) })
  app.post('/api/admin/activities', (request, response) => {
    const activity = store.saveActivity(drawingActivitySchema.parse(request.body))
    if (!activity) throw new Error('无法创建主题活动')
    store.audit(user(request)!.id, 'activity-create', String(activity.id))
    response.status(201).json({ activity })
  })
  app.put('/api/admin/activities/:id', (request, response) => {
    const id = numericId.parse(request.params.id)
    const activity = store.saveActivity(drawingActivitySchema.parse(request.body), id)
    if (!activity) { response.status(404).json({ error: '活动不存在' }); return }
    store.audit(user(request)!.id, 'activity-update', String(id))
    response.json({ activity })
  })
  app.post('/api/admin/words/category', (request, response) => {
    const { source, target, mode } = z.object({
      source: adminCategory, target: adminCategory, mode: z.enum(['rename', 'merge']),
    }).refine(value => value.source !== value.target).parse(request.body)
    const result = store.moveWordCategory(user(request)!.id, source, target, mode)
    if (result.status !== 200) { response.status(result.status).json({ error: result.error }); return }
    let changedRooms = 0
    for (const room of rooms.active.values()) {
      if (room.remapWordCategory(source, target)) changedRooms++
    }
    response.json({ words: result.words, presets: result.presets, rooms: changedRooms })
  })
  app.post('/api/admin/action', (request, response) => {
    const rawBody = request.body && typeof request.body === 'object' && !Array.isArray(request.body) &&
      !('type' in request.body) && 'action' in request.body
      ? { ...request.body, type: (request.body as Record<string, unknown>).action }
      : request.body
    const action = adminActionSchema.parse(rawBody)
    if (action.type === 'word-add' || action.type === 'word-update') {
      const answers = [action.word, ...action.aliases].map(normalizeWord)
      if (answers.includes('') || new Set(answers).size !== answers.length) {
        response.status(400).json({ error: '题目有重复答案或同义答案' }); return
      }
    }
    const rejectIds = action.type === 'review-reject' ? (action.ids ?? [action.id!]) : null
    const target = rejectIds
      ? rejectIds.join(',')
      : 'id' in action && action.id !== undefined
        ? String(action.id)
        : 'ids' in action && action.ids?.length
          ? action.ids.join(',')
          : null
    store.audit(user(request)!.id, action.type, target)
    switch (action.type) {
      case 'announcement': store.setAnnouncement(action.value); break
      case 'broadcast': for (const room of rooms.active.values()) room.announce(action.value); break
      case 'review-remove':
        try { store.deleteReview(action.id) } catch (error) {
          if (!(error instanceof FavoriteReviewError)) throw error
          response.status(409).json({ error: error.message })
          return
        }
        break
      case 'feature': store.featureReview(action.id, action.enabled); break
      case 'review-reject': store.rejectReviews(rejectIds!); break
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
        for (const [socket, client] of clients) {
          if (client.user.id === action.id && !store.isSessionActive(client.token)) socket.close(4003, 'session ended')
        }
        break
      case 'account-remove':
        if (!store.removeAccount(action.id)) { response.status(409).json({ error: '无法删除此用户' }); return }
        for (const room of rooms.active.values()) room.remove(action.id, '账号已注销')
        for (const [socket, client] of clients) if (client.user.id === action.id) socket.close(4003, 'session ended')
        break
      case 'ban':
      case 'user-batch-ban': {
        const changed = store.setBans(action.type === 'ban' ? [action.id] : action.ids, action.enabled ? {
          reason: action.reason ?? '',
          expiresAt: action.durationMinutes == null ? null : Date.now() + action.durationMinutes * 60_000,
        } : null)
        if (action.type === 'ban' && !changed.size) {
          response.status(409).json({ error: '无法修改此用户的封禁状态' }); return
        }
        if (action.enabled) {
          for (const [socket, client] of clients) {
            if (!changed.has(client.user.id)) continue
            client.room?.remove(client.user.id, '账号已封禁')
            socket.close(4003, 'session ended')
          }
        }
        break
      }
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
    if (error instanceof DraftStoreError || error instanceof AudioPluginError || error instanceof ToolPluginError || error instanceof PluginError) {
      response.status(error.status).json({ error: error.message, code: error.code })
      return
    }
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
    if (shuttingDown || options.updatePending?.()) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    const token = sessionToken(request)
    const account = store.authenticate(token)
    if (request.url !== '/ws' || !token || !account ||
      (request.headers.origin !== expectedOrigin(request.headers) && !validSocketProof(request.headers, token)) ||
      clients.size >= 800 || !limit.allow(`ws:${account.id}`, 20)) {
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
        personalAi.disconnect(account.id, connection)
        client.room?.disconnect(account.id, connection)
        clients.delete(connection)
      })
      connection.on('message', (raw, binary) => {
        if (connection.readyState !== WebSocket.OPEN) return
        client.alive = true
        const now = Date.now()
        if (now >= windowEnd) { windowEnd = now + 1000; messageCount = 0 }
        if (++messageCount > 90 || binary) { connection.close(1008, 'message limit'); return }
        let gamePluginCommand = false
        let aiCommand = false
        try {
          const command = commandSchema.parse(JSON.parse(raw.toString()))
          if (command.type === 'join') {
            if (client.room) throw new Error('连接已加入房间')
            if (!store.isSessionActive(client.token)) throw new Error('登录状态已失效，请重新进入画室')
            if (command.resume && command.resume !== account.id) throw new Error('账号已切换，请重新加入画室')
            if (!limit.allow(`join:${account.id}`, 15)) throw new Error('请稍候再加入房间')
            const room = rooms.active.get(command.room)
            if (!room) throw new Error('画室不存在或已经关闭')
            room.join(client.user, command.password, connection, Boolean(command.resume))
            client.room = room
          } else {
            gamePluginCommand = isRoomGamePluginCommand(command)
            aiCommand = command.type === 'ai-apply'
            if (!client.room) throw new Error('请先加入画室')
            if ((gamePluginCommand || aiCommand || command.type === 'host-mute' || command.type === 'host-kick' || command.type === 'host-round-action' ||
              command.type === 'wordbank') && !store.isSessionActive(client.token)) {
              throw new Error('登录状态已失效，请重新进入画室')
            }
            if (gamePluginCommand && !limit.allow(`room-game-plugin:${account.id}`, 180)) {
              throw new Error('小游戏操作过于频繁，请稍后再试')
            }
            if (command.type === 'room-game-plugin-invite' && !limit.allow(`room-game-plugin-invite:${account.id}`, 12)) {
              throw new Error('小游戏邀请过于频繁，请稍后再试')
            }
            if (command.type === 'ai-apply') {
              personalAi.apply(account.id, client.room, connection, command.previewId)
              send(connection, { type: 'ai-applied', previewId: command.previewId })
            } else client.room.command(account.id, connection, command)
          }
        } catch (error) {
          const message = error instanceof z.ZodError || error instanceof SyntaxError
            ? '联机消息格式不正确' : error instanceof Error ? error.message : '操作失败'
          send(connection, { type: 'error', message, scope: aiCommand ? 'ai' : gamePluginCommand ? 'room-game-plugin' : undefined })
        }
      })
    })
  })

  const clock = setInterval(() => rooms.tick(Date.now()), 500).unref()
  const heartbeat = setInterval(() => {
    limit.clean()
    for (const [socket, client] of clients) {
      if (!client.alive) socket.terminate()
      else if (!store.isSessionActive(client.token)) socket.close(4003, 'session ended')
      else { client.alive = false; socket.ping() }
    }
  }, 20_000).unref()
  const sessionCleanup = setInterval(() => {
    const now = Date.now()
    store.stats.flushOnline()
    const protectedGuests = new Set(rooms.guestAccountIds())
    for (const [socket, client] of clients) {
      if (client.user.role === 'guest' && socket.readyState === WebSocket.OPEN) protectedGuests.add(client.user.id)
    }
    try { store.pruneExpired(now, 500, protectedGuests) }
    catch (error) { console.error('清理过期会话和游客失败', error) }
    try { store.pruneReviewHistory(now) }
    catch (error) { console.error('清理过期复盘失败', error) }
    try { store.stats.drawing.pruneReceipts(now) }
    catch (error) { console.error('清理过期笔画统计回执失败', error) }
    try { store.stats.games.expireSolo(now) }
    catch (error) { console.error('更新过期插件游戏状态失败', error) }
    try { store.stats.games.recoverRoomSettlements() }
    catch (error) { console.error('恢复待结算插件游戏失败', error) }
  }, 10 * 60_000).unref()
  const cleanupTimers = () => {
    clearInterval(clock)
    clearInterval(heartbeat)
    clearInterval(sessionCleanup)
  }
  server.once('close', cleanupTimers)
  let closePromise: Promise<void> | undefined

  return {
    server,
    close() {
      if (closePromise) return closePromise
      shuttingDown = true
      closePromise = (async () => {
        cleanupTimers()
        rooms.closeAll('服务器正在关闭')
        for (const connection of clients.keys()) connection.close(1012, 'service restart')
        const forceSockets = setTimeout(() => {
          for (const connection of clients.keys()) connection.terminate()
        }, 1500).unref()
        try {
          await Promise.all([
            new Promise<void>((resolve, reject) => {
              if (!server.listening) { resolve(); return }
              server.close(error => error ? reject(error) : resolve())
            }),
            new Promise<void>(resolve => websocket.close(() => resolve())),
          ])
          await Promise.allSettled(pendingRequests)
        } finally {
          clearTimeout(forceSockets)
          limit.clear()
          store.close()
        }
      })()
      return closePromise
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
