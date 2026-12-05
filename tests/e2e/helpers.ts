import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { createHost, provisionAdmin } from '../../src/host/app.js'

export { provisionAdmin }

export const E2E_SETUP_TOKEN = 'e2e-setup-token-at-least-24-chars-long'
export const DEFAULT_SITE_DIR = resolve('dist/site')

export type BrushKind =
  | 'round'
  | 'pencil'
  | 'marker'
  | 'watercolor'
  | 'spray'
  | 'glow'
  | 'fine'
  | 'crayon'
  | 'calligraphy'
  | 'pixel'
  | 'eraser'
  | 'fill'

export type PointDto = [number, number, number]

export interface PenDto {
  brush: BrushKind
  color: string
  width: number
  opacity?: number
  pressure?: boolean
  smoothing?: number
}

export interface MarkDto {
  id: string
  owner: string
  pen: PenDto
  points: PointDto[]
  complete: true
}

export interface UserSummaryDto {
  id: string
  name: string
  username?: string | null
  role: 'guest' | 'member' | 'admin'
  email?: string | null
  emailVerified?: boolean
  avatarEmoji?: string
  avatarColor?: string
  favoriteBrush?: string
  showOnline?: boolean
}

export interface ReviewSummaryDto {
  id: number
  title: string
  answer: string | null
  createdAt: number
  featured: number
  mode: string
  author: string | null
  authorId?: string | null
  roomCode?: string | null
  markCount?: number
  likes?: number
  views?: number
  tags?: string[]
  liked?: boolean
  submitted?: number
  submissionReason?: string | null
}

export interface ReviewDetailDto extends ReviewSummaryDto {
  marks: MarkDto[]
}

export interface PublicProfileDto {
  id: string
  name: string
  role?: 'guest' | 'member' | 'admin'
  bio: string
  avatarEmoji: string
  avatarColor: string
  favoriteBrush: string
  website: string
  showOnline: boolean
  gamesPlayed: number
  score: number
  flowers: number
  featuredCount: number
  createdAt?: number | null
  featuredWorks?: ReviewSummaryDto[]
}

export interface RoomPlayerDto {
  id: string
  name: string
  online?: boolean
  connected?: boolean
  score: number
  flowers?: number
  guessed: boolean
  spectator?: boolean
  muted?: boolean
  avatarEmoji?: string
  avatarColor?: string
  showOnline?: boolean
}

export interface RoomVoteDto {
  kind?: string
  action?: string
  target?: string
  targetId?: string
  targetName?: string
  initiatorId?: string
  voters: string[]
  needed: number
}

export interface VoiceMemberDto {
  id: string
  name: string
  muted: boolean
  speaking: boolean
}

export interface RoomStateDto {
  room: {
    id: string
    title: string
    mode: 'guess' | 'together' | 'host'
    count: number
    capacity: number
    locked: boolean
    visibility: 'public' | 'invite'
  }
  host: string
  players: RoomPlayerDto[]
  artist: string | null
  phase: 'lobby' | 'choosing' | 'drawing' | 'reveal' | 'finished'
  round: number
  rounds: number
  choices?: string[]
  choiceSetId?: number
  deadline: number | null
  prompt: string | null
  canDraw: boolean
  voice?: VoiceMemberDto[]
  vote?: RoomVoteDto | null
}

export interface RoomEventDto {
  type: string
  state?: RoomStateDto
  line?: { id: number; from: string | null; name: string; text: string }
  mark?: MarkDto
  marks?: MarkDto[]
  id?: string
  message?: string
  members?: VoiceMemberDto[]
  from?: string
  to?: string
  signal?: unknown
  [key: string]: unknown
}

export interface AdminAuditEntryDto {
  id: number
  actor: string
  action: string
  target: string | null
  createdAt: number
}

export interface MatchLogEntryDto {
  id: number
  title: string
  players: number
  completedRounds: number
  createdAt: number
  winner: string | null
  roomCode: string | null
}

export interface E2EHost {
  origin: string
  dbPath: string
  dir: string
  host: ReturnType<typeof createHost>
  close: () => Promise<void>
  reopen: () => Promise<void>
}

export interface StartHostOptions {
  dir?: string
  dbPath?: string
  site?: string
  setupToken?: string
  publicOrigin?: string
}

export async function startE2EHost(options: StartHostOptions = {}, t?: TestContext): Promise<E2EHost> {
  const ownsDir = !options.dir
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'moewdoodle-e2e-'))
  const dbPath = options.dbPath ?? join(dir, 'e2e.sqlite')
  const site = options.site ?? DEFAULT_SITE_DIR
  const setupToken = options.setupToken ?? E2E_SETUP_TOKEN

  let currentHost = createHost({
    database: dbPath,
    site,
    setupToken,
    publicOrigin: options.publicOrigin,
  })
  currentHost.server.listen(0, '127.0.0.1')
  await once(currentHost.server, 'listening')
  const address = currentHost.server.address()
  assert(address && typeof address === 'object')
  let origin = `http://127.0.0.1:${address.port}`
  let closed = false

  const wrapClose = (h: ReturnType<typeof createHost>) => {
    const rawClose = h.close.bind(h)
    h.close = async () => {
      if (!closed) {
        closed = true
        await rawClose()
      }
    }
    return h
  }
  currentHost = wrapClose(currentHost)

  const handle: E2EHost = {
    get origin() {
      return origin
    },
    dbPath,
    dir,
    get host() {
      return currentHost
    },
    async close() {
      if (!closed) {
        await currentHost.close()
      }
      if (ownsDir) rmSync(dir, { recursive: true, force: true })
    },
    async reopen() {
      if (!closed) {
        await currentHost.close()
      }
      currentHost = wrapClose(createHost({
        database: dbPath,
        site,
        setupToken,
        publicOrigin: options.publicOrigin,
      }))
      currentHost.server.listen(0, '127.0.0.1')
      await once(currentHost.server, 'listening')
      const nextAddr = currentHost.server.address()
      assert(nextAddr && typeof nextAddr === 'object')
      origin = `http://127.0.0.1:${nextAddr.port}`
      closed = false
    },
  }

  if (t) {
    t.after(async () => {
      await handle.close()
    })
  }
  return handle
}

export interface HttpResponse<T = unknown> {
  status: number
  ok: boolean
  headers: Headers
  data: T
  text: string
}

export class HttpClient {
  cookie = ''

  constructor(public origin: string) {}

  private captureCookies(headers: Headers) {
    const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie
    const rawList = typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])
    for (const raw of rawList) {
      const pair = raw.split(';')[0]?.trim()
      if (!pair) continue
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      const name = pair.slice(0, eq)
      const value = pair.slice(eq + 1)
      if (name === 'moew_session') {
        if (!value || /max-age=0/i.test(raw)) {
          this.cookie = ''
        } else {
          this.cookie = pair
        }
      }
    }
  }

  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: { body?: unknown; rawBody?: string; headers?: Record<string, string>; originOverride?: string } = {},
  ): Promise<HttpResponse<T>> {
    const headers: Record<string, string> = {
      Origin: options.originOverride ?? this.origin,
      ...(options.headers ?? {}),
    }
    if (this.cookie && !headers.Cookie) headers.Cookie = this.cookie
    let payload: string | undefined
    if (options.rawBody !== undefined) {
      payload = options.rawBody
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    } else if (options.body !== undefined) {
      payload = JSON.stringify(options.body)
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    }
    const response = await fetch(this.origin + path, {
      method,
      headers,
      body: payload,
    })
    this.captureCookies(response.headers)
    const text = await response.text()
    let data: unknown = undefined
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      data: data as T,
      text,
    }
  }

  get<T = Record<string, unknown>>(path: string, headers?: Record<string, string>) {
    return this.request<T>('GET', path, { headers })
  }

  post<T = Record<string, unknown>>(
    path: string,
    body?: unknown,
    options?: { headers?: Record<string, string>; originOverride?: string },
  ) {
    return this.request<T>('POST', path, { body, ...(options ?? {}) })
  }

  patch<T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) {
    return this.request<T>('PATCH', path, { body, headers })
  }

  put<T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) {
    return this.request<T>('PUT', path, { body, headers })
  }

  del<T = Record<string, unknown>>(path: string, headers?: Record<string, string>) {
    return this.request<T>('DELETE', path, { headers })
  }

  async asGuest(name = '游客测试'): Promise<UserSummaryDto> {
    const res = await this.post<{ user: UserSummaryDto }>('/api/auth/guest', { name })
    assert.equal(res.status, 200, `guest login failed: ${res.status} ${res.text}`)
    return res.data.user
  }

  async register(username: string, password: string, name = username): Promise<UserSummaryDto> {
    const res = await this.post<{ user: UserSummaryDto }>('/api/auth/register', { username, password, name })
    assert.equal(res.status, 200, `register failed: ${res.status} ${res.text}`)
    return res.data.user
  }

  async login(username: string, password: string): Promise<UserSummaryDto> {
    const res = await this.post<{ user: UserSummaryDto }>('/api/auth/login', { username, password })
    assert.equal(res.status, 200, `login failed: ${res.status} ${res.text}`)
    return res.data.user
  }

  async logout(): Promise<void> {
    const res = await this.post('/api/auth/logout', {})
    assert.equal(res.status, 200, `logout failed: ${res.status} ${res.text}`)
    this.cookie = ''
  }

  async setupAdmin(
    username = 'e2e_admin',
    password = 'AdminPassword123!',
    name = '管理员',
    token = E2E_SETUP_TOKEN,
  ): Promise<UserSummaryDto> {
    const res = await this.post<{ user: UserSummaryDto }>('/api/auth/setup-admin', {
      username,
      password,
      name,
      token,
    })
    assert.equal(res.status, 200, `setupAdmin failed: ${res.status} ${res.text}`)
    return res.data.user
  }
}

export function createClient(origin: string) {
  return new HttpClient(origin)
}

export interface WsClient {
  ws: WebSocket
  send: (command: Record<string, unknown>) => void
  selectWord: (round?: number, timeoutMs?: number) => Promise<void>
  waitFor(
    type: 'state',
    predicate?: (event: RoomEventDto & { state: RoomStateDto }) => boolean,
    timeoutMs?: number,
  ): Promise<RoomEventDto & { state: RoomStateDto }>
  waitFor<T extends RoomEventDto = RoomEventDto>(
    type: string,
    predicate?: (event: T) => boolean,
    timeoutMs?: number,
  ): Promise<T>
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>
}

export async function openWs(t: TestContext, origin: string, cookie: string): Promise<WsClient> {
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/ws', {
    origin,
    headers: { Cookie: cookie },
  })
  const events: RoomEventDto[] = []
  const signal = new EventEmitter()
  let closedInfo: { code: number; reason: string } | undefined

  ws.on('message', raw => {
    events.push(JSON.parse(raw.toString()) as RoomEventDto)
    signal.emit('message')
  })
  ws.on('close', (code, reason) => {
    closedInfo = { code, reason: reason.toString() }
    signal.emit('close', closedInfo)
  })
  t.after(() => ws.terminate())
  await once(ws, 'open')

  return {
    ws,
    send(command: Record<string, unknown>) {
      ws.send(JSON.stringify(command))
    },
    async selectWord(round = 1, timeoutMs = 4000) {
      const { state } = await this.waitFor('state', event => event.state.phase === 'choosing' &&
        event.state.round === round && Boolean(event.state.choices?.length), timeoutMs)
      this.send({ type: 'choose', index: 0, choiceSetId: state.choiceSetId })
    },
    async waitFor<T extends RoomEventDto = RoomEventDto>(
      type: string,
      predicate?: (event: T) => boolean,
      timeoutMs = 4000,
    ): Promise<T> {
      const abort = AbortSignal.timeout(timeoutMs)
      for (;;) {
        const idx = events.findIndex(
          event => event.type === type && (!predicate || predicate(event as T)),
        )
        if (idx >= 0) return events.splice(idx, 1)[0] as T
        await once(signal, 'message', { signal: abort })
      }
    },
    async waitForClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
      if (closedInfo) return closedInfo
      const abort = AbortSignal.timeout(timeoutMs)
      const [info] = (await once(signal, 'close', { signal: abort })) as [{ code: number; reason: string }]
      return info
    },
  }
}

export function makeMarks(
  count = 2,
  options: {
    owner?: string
    brush?: BrushKind
    color?: string
    width?: number
    includeFill?: boolean
    includeCrayon?: boolean
    pointsPerMark?: number
  } = {},
): MarkDto[] {
  const owner = options.owner ?? 'e2e-user'
  const ptsPerMark = Math.max(2, options.pointsPerMark ?? 6)
  const marks: MarkDto[] = []

  for (let i = 0; i < count; i++) {
    const brush: BrushKind =
      options.includeCrayon && i === 0
        ? 'crayon'
        : options.includeFill && i === count - 1
          ? 'fill'
          : options.brush ?? 'round'
    const points: PointDto[] = []
    if (brush === 'fill') {
      points.push([0.5, 0.5, 1])
    } else {
      for (let p = 0; p < ptsPerMark; p++) {
        const ratio = p / Math.max(1, ptsPerMark - 1)
        const x = Number((0.1 + 0.7 * ratio).toFixed(4))
        const y = Number((0.15 + ((i % 7) * 0.1) + Math.sin(ratio * Math.PI) * 0.05).toFixed(4))
        points.push([Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y)), 0.75])
      }
    }
    marks.push({
      id: randomUUID(),
      owner,
      pen: {
        brush,
        color: options.color ?? '#152633',
        width: options.width ?? 7,
        opacity: 1,
        pressure: true,
        smoothing: 0.8,
      },
      points,
      complete: true,
    })
  }
  return marks
}

export async function expireHistory(host: E2EHost, admin: HttpClient, ids: number[]) {
  const db = new DatabaseSync(host.dbPath)
  try {
    const age = db.prepare('UPDATE web_reviews SET createdAt = ? WHERE id = ?')
    const twoDaysAgo = Date.now() - 2 * 86_400_000
    for (const id of ids) age.run(twoDaysAgo, id)
  } finally {
    db.close()
  }
  const result = await admin.post('/api/admin/settings', {
    maxRooms: 50, maxLocalReviews: 10, showRooms: true, showFeatured: true, historyRetentionDays: 1,
  })
  assert.equal(result.status, 200, result.text)
}

export function makeLargeMarks(
  minBytes = 24_000,
  options: { owner?: string; includeFill?: boolean; includeCrayon?: boolean } = {},
): MarkDto[] {
  const owner = options.owner ?? 'e2e-user'
  const marks: MarkDto[] = []
  let totalPoints = 0

  if (options.includeCrayon) {
    const crayonMark = makeMarks(1, { owner, brush: 'crayon', pointsPerMark: 40, color: '#d84543' })[0]
    marks.push(crayonMark)
    totalPoints += crayonMark.points.length
  }

  while (Buffer.byteLength(JSON.stringify(marks), 'utf8') < minBytes) {
    assert(marks.length < 590, 'exceeded maxMarks while generating large marks')
    assert(totalPoints + 120 <= 15_990, 'exceeded maxBoardPoints while generating large marks')
    const idx = marks.length
    const points: PointDto[] = []
    for (let p = 0; p < 120; p++) {
      const x = Number((0.05 + (p / 120) * 0.88).toFixed(4))
      const y = Number((0.08 + ((idx % 12) * 0.065) + Math.cos(p * 0.2) * 0.02).toFixed(4))
      points.push([x, Math.min(0.99, Math.max(0.01, y)), 0.8])
    }
    marks.push({
      id: randomUUID(),
      owner,
      pen: { brush: 'round', color: '#152633', width: 6, opacity: 1, pressure: true },
      points,
      complete: true,
    })
    totalPoints += points.length
  }

  if (options.includeFill) {
    marks.push({
      id: randomUUID(),
      owner,
      pen: { brush: 'fill', color: '#3b82f6', width: 1, opacity: 1, pressure: false },
      points: [[0.5, 0.5, 1]],
      complete: true,
    })
  }

  assert(Buffer.byteLength(JSON.stringify(marks), 'utf8') >= minBytes)
  assert(marks.length <= 600)
  assert(marks.reduce((acc, m) => acc + m.points.length, 0) <= 16_000)
  return marks
}

export function seedLegacyDatabase(
  dbPath: string,
  rows: Array<{
    title: string
    answer: string | null
    marks?: MarkDto[]
    createdAt?: number
    featured?: number
    mode?: string
    author?: string | null
    submitted?: number
    submissionReason?: string | null
    tags?: string[]
  }> = [
    {
      title: '旧版迁移作品',
      answer: '猫咪',
      featured: 1,
      mode: 'solo',
      author: '老画师',
      submitted: 1,
      tags: ['萌宠'],
    },
  ],
) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS web_reviews (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        answer TEXT,
        marks TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        featured INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'multiplayer',
        author TEXT,
        roomCode TEXT,
        submissionReason TEXT,
        submitted INTEGER NOT NULL DEFAULT 0,
        likes INTEGER NOT NULL DEFAULT 0,
        views INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]'
      );
    `)
    const stmt = db.prepare(`
      INSERT INTO web_reviews(title, answer, marks, createdAt, featured, mode, author, submissionReason, submitted, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const row of rows) {
      stmt.run(
        row.title,
        row.answer,
        JSON.stringify(row.marks ?? makeMarks(2)),
        row.createdAt ?? Date.now(),
        row.featured ?? 0,
        row.mode ?? 'solo',
        row.author ?? null,
        row.submissionReason ?? null,
        row.submitted ?? 0,
        JSON.stringify(row.tags ?? []),
      )
    }
  } finally {
    db.close()
  }
}

export interface ServedSiteBundle {
  html: string
  css: string
  js: string
  chunks: string[]
  allJs: string
  headers: Headers
  assetHeaders: Map<string, Headers>
}

export function rawHttpGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', reject)
  })
}

export async function fetchServedSite(origin: string): Promise<ServedSiteBundle> {
  const indexRes = await fetch(origin + '/')
  assert.equal(indexRes.status, 200, `GET / returned ${indexRes.status}`)
  const html = await indexRes.text()

  const scriptMatches = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map(m => m[1])
  const cssMatches = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/g)].map(m => m[1])
  assert(scriptMatches.length > 0, 'No module <script src="...js"> found in served index.html')
  assert(cssMatches.length > 0, 'No <link rel="stylesheet" href="...css"> found in served index.html')

  const assetHeaders = new Map<string, Headers>()
  const cssParts: string[] = []
  for (const href of cssMatches) {
    const res = await fetch(origin + href)
    assert.equal(res.status, 200, `CSS asset ${href} returned ${res.status}`)
    assetHeaders.set(href, res.headers)
    cssParts.push(await res.text())
  }

  const jsParts: string[] = []
  const chunks: string[] = []
  const entrySet = new Set(scriptMatches)
  const visited = new Set<string>()
  const queue: string[] = [...scriptMatches]

  const extractChunkImports = (code: string, currentUrl: string): string[] => {
    const discovered: string[] = []
    for (const match of code.matchAll(/[`"'](\.\.?\/[A-Za-z0-9_./-]+\.js)[`"']/g)) {
      discovered.push(new URL(match[1], origin + currentUrl).pathname)
    }
    for (const match of code.matchAll(/[`"'](\/?assets\/[A-Za-z0-9_.-]+\.js)[`"']/g)) {
      discovered.push(match[1].startsWith('/') ? match[1] : '/' + match[1])
    }
    return discovered
  }

  while (queue.length > 0) {
    const assetPath = queue.shift()!
    if (visited.has(assetPath)) continue
    visited.add(assetPath)
    const isEntry = entrySet.has(assetPath)
    const res = await fetch(origin + assetPath)
    if (isEntry) {
      assert.equal(res.status, 200, `JS entry ${assetPath} returned ${res.status}`)
    } else if (!res.ok) {
      continue
    }
    assetHeaders.set(assetPath, res.headers)
    const code = await res.text()
    if (isEntry) jsParts.push(code)
    else chunks.push(code)

    for (const nextUrl of extractChunkImports(code, assetPath)) {
      if (!visited.has(nextUrl)) queue.push(nextUrl)
    }
  }

  const js = jsParts.join('\n')
  return {
    html,
    css: cssParts.join('\n'),
    js,
    chunks,
    allJs: [js, ...chunks].join('\n'),
    headers: indexRes.headers,
    assetHeaders,
  }
}

export interface CanvasDrawMetrics {
  fillRects: number
  clearRects: number
  fills: number
  strokes: number
  drawImages: number
  getImageDataCalls: number
  putImageDataCalls: number
  pathOps: number
  paintFrames: number
  createdCanvases: ShimCanvas[]
  exportedBlobs: Array<{ blob: Blob; filename: string }>
  contextRequests: Array<{ canvas: ShimCanvas; options: unknown }>
}

export interface ShimCanvas {
  tagName: string
  width: number
  height: number
  style: Record<string, string>
  dataset: Record<string, string>
  classList: {
    add: (...names: string[]) => void
    remove: (...names: string[]) => void
    toggle: (name: string, force?: boolean) => boolean
    contains: (name: string) => boolean
  }
  pixels: Uint8ClampedArray
  ctx: ShimContext2D | null
  listeners: Map<string, Array<(event: unknown) => void>>
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  addEventListener: (type: string, fn: (event: unknown) => void) => void
  dispatchEvent: (event: { type: string; detail?: unknown }) => boolean
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number; right: number; bottom: number }
  setPointerCapture: (id: number) => void
  hasPointerCapture: (id: number) => boolean
  releasePointerCapture: (id: number) => void
  focus: (_opts?: unknown) => void
  getContext: (type: string, opts?: unknown) => ShimContext2D | null
  toBlob: (cb: (blob: Blob | null) => void, type?: string) => void
  capturedPointers: Set<number>
}

export interface ShimContext2D {
  canvas: ShimCanvas
  fillStyle: string
  strokeStyle: string
  globalAlpha: number
  globalCompositeOperation: string
  lineWidth: number
  lineCap: string
  lineJoin: string
  miterLimit: number
  shadowBlur: number
  shadowColor: string
  save: () => void
  restore: () => void
  translate: (_x: number, _y: number) => void
  scale: (_x: number, _y: number) => void
  rotate: (_a: number) => void
  transform: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => void
  setTransform: (..._args: unknown[]) => void
  resetTransform: () => void
  beginPath: () => void
  closePath: () => void
  moveTo: (_x: number, _y: number) => void
  lineTo: (_x: number, _y: number) => void
  arc: (_x: number, _y: number, _r: number, _s: number, _e: number, _ccw?: boolean) => void
  ellipse: (_x: number, _y: number, _rx: number, _ry: number, _rot: number, _s: number, _e: number) => void
  roundRect: (_x: number, _y: number, _w: number, _h: number, _r?: number) => void
  setLineDash: (_d: number[]) => void
  fill: (_path?: unknown) => void
  stroke: (_path?: unknown) => void
  fillRect: (x: number, y: number, w: number, h: number) => void
  clearRect: (x: number, y: number, w: number, h: number) => void
  drawImage: (_img: unknown, _x: number, _y: number, _w?: number, _h?: number) => void
  getImageData: (x: number, y: number, w: number, h: number) => { data: Uint8ClampedArray; width: number; height: number }
  putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, dx: number, dy: number) => void
}

function parseHexRgba(color: string, alpha = 1): [number, number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return [0, 0, 0, Math.round(alpha * 255)]
  const n = Number.parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, Math.round(alpha * 255)]
}

export interface CanvasShimEnv {
  metrics: CanvasDrawMetrics
  resetMetrics: () => void
  flushRaf: (maxFrames?: number) => number
  createCanvasElement: (width?: number, height?: number) => ShimCanvas
  createPointerEvent: (
    type: string,
    opts?: {
      pointerId?: number
      pointerType?: string
      button?: number
      clientX?: number
      clientY?: number
      pressure?: number
      shiftKey?: boolean
      coalesced?: Array<{ clientX: number; clientY: number; pressure?: number }>
    },
  ) => { type: string; detail?: unknown; [key: string]: unknown }
  createWheelEvent: (opts?: { deltaX?: number; deltaY?: number; deltaMode?: number; ctrlKey?: boolean; metaKey?: boolean; clientX?: number; clientY?: number }) => { type: string; detail?: unknown; [key: string]: unknown }
  createKeyboardEvent: (type: string, opts: { key?: string; code?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean }) => { type: string; detail?: unknown; [key: string]: unknown }
  setDrawingToolsElements: () => Map<string, Record<string, unknown>>
  scheduledTimers: Array<{ delay: number; cleared: boolean }>
  afterSiblings: Array<Record<string, unknown>>
}

export async function withCanvasDomShims<T>(fn: (env: CanvasShimEnv) => Promise<T> | T): Promise<T> {
  const savedKeys = [
    'document',
    'window',
    'localStorage',
    'Path2D',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'CustomEvent',
    'URL',
  ] as const
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const k of savedKeys) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
  }

  const metrics: CanvasDrawMetrics = {
    fillRects: 0,
    clearRects: 0,
    fills: 0,
    strokes: 0,
    drawImages: 0,
    getImageDataCalls: 0,
    putImageDataCalls: 0,
    pathOps: 0,
    paintFrames: 0,
    createdCanvases: [],
    exportedBlobs: [],
    contextRequests: [],
  }

  const scheduledTimers: Array<{ delay: number; cleared: boolean }> = []
  const timerHandleMap = new Map<ReturnType<typeof setTimeout>, { delay: number; cleared: boolean }>()

  class MockPath2D {
    moveTo(_x: number, _y: number) { metrics.pathOps++ }
    lineTo(_x: number, _y: number) { metrics.pathOps++ }
    arc(_x: number, _y: number, _r: number, _s: number, _e: number, _ccw?: boolean) { metrics.pathOps++ }
    rect(_x: number, _y: number, _w: number, _h: number) { metrics.pathOps++ }
    closePath() { metrics.pathOps++ }
  }

  const afterSiblings: Array<Record<string, unknown>> = []

  function makeElementBase(tagName: string) {
    const attrs = new Map<string, string>()
    const classes = new Set<string>()
    const children: Array<Record<string, unknown>> = []
    const listeners = new Map<string, Array<(e: unknown) => void>>()
    const subQueryCache = new Map<string, Record<string, unknown>>()
    const elem: Record<string, unknown> = {
      tagName: tagName.toUpperCase(),
      value: '',
      checked: false,
      disabled: false,
      open: false,
      hidden: false,
      textContent: '',
      innerHTML: '',
      href: '',
      download: '',
      style: {} as Record<string, string>,
      dataset: {} as Record<string, string>,
      children,
      listeners,
      classList: {
        add: (...names: string[]) => names.forEach(n => classes.add(n)),
        remove: (...names: string[]) => names.forEach(n => classes.delete(n)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) { classes.delete(name); return false }
            classes.add(name); return true
          }
          if (force) classes.add(name)
          else classes.delete(name)
          return force
        },
        contains: (name: string) => classes.has(name),
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: (type: string, cb: (e: unknown) => void) => {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      },
      dispatchEvent: (event: { type: string; detail?: unknown }) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event)
        return true
      },
      append: (...nodes: Array<Record<string, unknown>>) => children.push(...nodes),
      after: (...nodes: unknown[]) => afterSiblings.push(...(nodes as Array<Record<string, unknown>>)),
      replaceChildren: (...nodes: Array<Record<string, unknown>>) => {
        children.length = 0
        children.push(...nodes)
      },
      remove: () => undefined,
      click: () => {
        if (elem.disabled) return
        if (tagName.toLowerCase() === 'a' && typeof elem.href === 'string' && elem.href.startsWith('blob:')) {
          const blob = blobRegistry.get(elem.href)
          if (blob) metrics.exportedBlobs.push({ blob, filename: String(elem.download || '') })
        }
        for (const cb of listeners.get('click') ?? []) cb({ type: 'click', preventDefault() {} })
      },
      closest: (_sel: string) => makeElementBase('div'),
      querySelectorAll: (sel: string) => {
        if (sel === 'button') return children.filter(c => c.tagName === 'BUTTON')
        return children
      },
      querySelector: (sel: string) => {
        if (!subQueryCache.has(sel)) {
          const sub = sel.includes('canvas')
            ? (createCanvasElement(480, 84) as unknown as Record<string, unknown>)
            : makeElementBase(sel.includes('save-color') || sel.includes('remove-color') || sel.includes('reset-brush') ? 'button' : 'input')
          if (sel.includes('opacity') && !sel.includes('value')) sub.value = '100'
          if (sel.includes('smoothing')) sub.value = '100'
          if (sel.includes('pressure')) sub.checked = true
          subQueryCache.set(sel, sub)
        }
        return subQueryCache.get(sel)
      },
    }
    return elem
  }

  function createCanvasElement(width = 1600, height = 1200): ShimCanvas {
    let w = width
    let h = height
    let pixels = new Uint8ClampedArray(w * h * 4)
    const attrs = new Map<string, string>()
    const classes = new Set<string>()
    const listeners = new Map<string, Array<(e: unknown) => void>>()
    const capturedPointers = new Set<number>()
    let ctx: ShimContext2D | null = null

    const ensurePixels = () => {
      if (pixels.length !== w * h * 4) pixels = new Uint8ClampedArray(w * h * 4)
    }

    const canvas: ShimCanvas = {
      tagName: 'CANVAS',
      get width() { return w },
      set width(val: number) { w = val; ensurePixels() },
      get height() { return h },
      set height(val: number) { h = val; ensurePixels() },
      style: {},
      dataset: {},
      classList: {
        add: (...names: string[]) => names.forEach(n => classes.add(n)),
        remove: (...names: string[]) => names.forEach(n => classes.delete(n)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) { classes.delete(name); return false }
            classes.add(name); return true
          }
          if (force) classes.add(name)
          else classes.delete(name)
          return force
        },
        contains: (name: string) => classes.has(name),
      },
      get pixels() { return pixels },
      get ctx() { return ctx },
      listeners,
      capturedPointers,
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: (type: string, cb: (e: unknown) => void) => {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      },
      dispatchEvent: (event: { type: string; detail?: unknown }) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event)
        return true
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
      setPointerCapture: (id: number) => capturedPointers.add(id),
      hasPointerCapture: (id: number) => capturedPointers.has(id),
      releasePointerCapture: (id: number) => capturedPointers.delete(id),
      focus: () => { mockDocument.activeElement = canvas },
      getContext: (type: string, opts?: unknown) => {
        if (type !== '2d') return null
        metrics.contextRequests.push({ canvas, options: opts })
        if (!ctx) {
          const c2d: ShimContext2D = {
            canvas,
            fillStyle: '#000000',
            strokeStyle: '#000000',
            globalAlpha: 1,
            globalCompositeOperation: 'source-over',
            lineWidth: 1,
            lineCap: 'round',
            lineJoin: 'round',
            miterLimit: 10,
            shadowBlur: 0,
            shadowColor: 'transparent',
            save: () => undefined,
            restore: () => undefined,
            translate: () => undefined,
            scale: () => undefined,
            rotate: () => undefined,
            transform: () => undefined,
            setTransform: () => undefined,
            resetTransform: () => undefined,
            beginPath: () => { metrics.pathOps++ },
            closePath: () => { metrics.pathOps++ },
            moveTo: () => { metrics.pathOps++ },
            lineTo: () => { metrics.pathOps++ },
            arc: () => { metrics.pathOps++ },
            ellipse: () => { metrics.pathOps++ },
            roundRect: () => { metrics.pathOps++ },
            setLineDash: () => undefined,
            fill: () => { metrics.fills++ },
            stroke: () => { metrics.strokes++ },
            fillRect: (rx: number, ry: number, rw: number, rh: number) => {
              metrics.fillRects++
              ensurePixels()
              const [r, g, b, a] = parseHexRgba(c2d.fillStyle, c2d.globalAlpha)
              const x0 = Math.max(0, Math.floor(rx))
              const y0 = Math.max(0, Math.floor(ry))
              const x1 = Math.min(w, Math.ceil(rx + rw))
              const y1 = Math.min(h, Math.ceil(ry + rh))
              const destOver = c2d.globalCompositeOperation === 'destination-over'
              for (let py = y0; py < y1; py++) {
                for (let px = x0; px < x1; px++) {
                  const off = (py * w + px) * 4
                  if (destOver && pixels[off + 3] >= 255) continue
                  if (destOver && pixels[off + 3] > 0) {
                    const dstA = pixels[off + 3] / 255
                    const inv = 1 - dstA
                    pixels[off] = Math.round(pixels[off] * dstA + r * inv)
                    pixels[off + 1] = Math.round(pixels[off + 1] * dstA + g * inv)
                    pixels[off + 2] = Math.round(pixels[off + 2] * dstA + b * inv)
                    pixels[off + 3] = Math.min(255, Math.round(pixels[off + 3] + a * inv))
                    continue
                  }
                  pixels[off] = r
                  pixels[off + 1] = g
                  pixels[off + 2] = b
                  pixels[off + 3] = a
                }
              }
            },
            clearRect: (rx: number, ry: number, rw: number, rh: number) => {
              metrics.clearRects++
              ensurePixels()
              const x0 = Math.max(0, Math.floor(rx))
              const y0 = Math.max(0, Math.floor(ry))
              const x1 = Math.min(w, Math.ceil(rx + rw))
              const y1 = Math.min(h, Math.ceil(ry + rh))
              for (let py = y0; py < y1; py++) {
                for (let px = x0; px < x1; px++) {
                  const off = (py * w + px) * 4
                  pixels[off] = 0
                  pixels[off + 1] = 0
                  pixels[off + 2] = 0
                  pixels[off + 3] = 0
                }
              }
            },
            drawImage: () => { metrics.drawImages++ },
            getImageData: (rx: number, ry: number, rw: number, rh: number) => {
              metrics.getImageDataCalls++
              ensurePixels()
              const data = new Uint8ClampedArray(rw * rh * 4)
              for (let py = 0; py < rh; py++) {
                for (let px = 0; px < rw; px++) {
                  const sx = rx + px
                  const sy = ry + py
                  if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
                    const src = (sy * w + sx) * 4
                    const dst = (py * rw + px) * 4
                    data[dst] = pixels[src]
                    data[dst + 1] = pixels[src + 1]
                    data[dst + 2] = pixels[src + 2]
                    data[dst + 3] = pixels[src + 3]
                  }
                }
              }
              return { data, width: rw, height: rh }
            },
            putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, dx: number, dy: number) => {
              metrics.putImageDataCalls++
              ensurePixels()
              for (let py = 0; py < image.height; py++) {
                for (let px = 0; px < image.width; px++) {
                  const tx = dx + px
                  const ty = dy + py
                  if (tx >= 0 && tx < w && ty >= 0 && ty < h) {
                    const src = (py * image.width + px) * 4
                    const dst = (ty * w + tx) * 4
                    pixels[dst] = image.data[src]
                    pixels[dst + 1] = image.data[src + 1]
                    pixels[dst + 2] = image.data[src + 2]
                    pixels[dst + 3] = image.data[src + 3]
                  }
                }
              }
            },
          }
          ctx = c2d
        }
        return ctx
      },
      toBlob: (cb: (blob: Blob | null) => void, type = 'image/png') => {
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type }))
      },
    }
    metrics.createdCanvases.push(canvas)
    return canvas
  }

  const domById = new Map<string, unknown>()
  const blobRegistry = new Map<string, Blob>()
  let blobSeq = 0
  let rafSeq = 0
  const rafQueue = new Map<number, (ts: number) => void>()
  const storageMap = new Map<string, string>()

  const mockDocument = {
    activeElement: null as unknown,
    documentElement: { dataset: {} as Record<string, string>, classList: { toggle: () => false } },
    body: { append: () => undefined },
    createElement: (tag: string) => (tag.toLowerCase() === 'canvas' ? createCanvasElement() : makeElementBase(tag)),
    getElementById: (id: string) => domById.get(id) ?? null,
  }

  const mockWindow = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (cb: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      const entry = { delay, cleared: false }
      scheduledTimers.push(entry)
      const h = setTimeout(cb, delay, ...args)
      timerHandleMap.set(h, entry)
      return h
    },
    clearTimeout: (h: ReturnType<typeof setTimeout>) => {
      const entry = timerHandleMap.get(h)
      if (entry) entry.cleared = true
      clearTimeout(h)
    },
  }

  const OriginalURL = globalThis.URL
  class MockURL extends OriginalURL {
    static createObjectURL = (blob: Blob) => {
      const url = `blob:e2e-${++blobSeq}`
      blobRegistry.set(url, blob)
      return url
    }
    static revokeObjectURL = (url: string) => {
      blobRegistry.delete(url)
    }
  }

  class MockCustomEvent<D = unknown> {
    type: string
    detail: D | undefined
    constructor(type: string, init?: { detail?: D }) {
      this.type = type
      this.detail = init?.detail
    }
  }

  Object.defineProperty(globalThis, 'document', { value: mockDocument, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'window', { value: mockWindow, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
      clear: () => storageMap.clear(),
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'Path2D', { value: MockPath2D, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: (ts: number) => void) => {
      const id = ++rafSeq
      rafQueue.set(id, cb)
      return id
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    value: (id: number) => { rafQueue.delete(id) },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'CustomEvent', { value: MockCustomEvent, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'URL', { value: MockURL, configurable: true, writable: true })

  const env: CanvasShimEnv = {
    metrics,
    scheduledTimers,
    afterSiblings,
    resetMetrics() {
      metrics.fillRects = 0
      metrics.clearRects = 0
      metrics.fills = 0
      metrics.strokes = 0
      metrics.drawImages = 0
      metrics.getImageDataCalls = 0
      metrics.putImageDataCalls = 0
      metrics.pathOps = 0
      metrics.paintFrames = 0
      metrics.exportedBlobs.length = 0
    },
    flushRaf(maxFrames = 10) {
      let ran = 0
      while (rafQueue.size > 0 && ran < maxFrames) {
        const batch = [...rafQueue.entries()]
        rafQueue.clear()
        for (const [, cb] of batch) {
          metrics.paintFrames++
          cb(performance.now())
          ran++
        }
      }
      return ran
    },
    createCanvasElement,
    createPointerEvent(type, opts = {}) {
      const coalesced = (opts.coalesced ?? []).map(sample => ({
        type,
        pointerId: opts.pointerId ?? 1,
        pointerType: opts.pointerType ?? 'mouse',
        button: opts.button ?? 0,
        clientX: sample.clientX,
        clientY: sample.clientY,
        pressure: sample.pressure ?? 0.7,
        shiftKey: opts.shiftKey ?? false,
        preventDefault() {},
      }))
      return {
        type,
        pointerId: opts.pointerId ?? 1,
        pointerType: opts.pointerType ?? 'mouse',
        button: opts.button ?? 0,
        clientX: opts.clientX ?? 100,
        clientY: opts.clientY ?? 100,
        pressure: opts.pressure ?? 0.7,
        shiftKey: opts.shiftKey ?? false,
        preventDefault() {},
        getCoalescedEvents: () => coalesced,
      }
    },
    createWheelEvent(opts = {}) {
      return {
        type: 'wheel',
        deltaX: opts.deltaX ?? 0,
        deltaY: opts.deltaY ?? -40,
        deltaMode: opts.deltaMode ?? 0,
        ctrlKey: opts.ctrlKey ?? false,
        metaKey: opts.metaKey ?? false,
        clientX: opts.clientX ?? 400,
        clientY: opts.clientY ?? 300,
        preventDefault() {},
      }
    },
    createKeyboardEvent(type, opts) {
      return {
        type,
        key: opts.key ?? '',
        code: opts.code ?? '',
        ctrlKey: opts.ctrlKey ?? false,
        metaKey: opts.metaKey ?? false,
        shiftKey: opts.shiftKey ?? false,
        altKey: opts.altKey ?? false,
        isComposing: false,
        repeat: false,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
      }
    },
    setDrawingToolsElements() {
      const ids = [
        'pen-color',
        'pen-width',
        'pen-width-value',
        'pick',
        'undo',
        'redo',
        'quick-palette',
        'brush-icons',
        'more-brushes',
        'more-brush-icons',
      ]
      const map = new Map<string, Record<string, unknown>>()
      for (const id of ids) {
        const elem = makeElementBase(id === 'more-brushes' ? 'details' : 'div')
        if (id === 'pen-color') elem.value = '#152633'
        if (id === 'pen-width') elem.value = '7'
        domById.set(id, elem)
        map.set(id, elem)
      }
      return map
    },
  }

  try {
    return await fn(env)
  } finally {
    for (const h of timerHandleMap.keys()) clearTimeout(h)
    for (const k of savedKeys) {
      const desc = originals.get(k)
      if (desc) Object.defineProperty(globalThis, k, desc)
      else Reflect.deleteProperty(globalThis, k)
    }
  }
}
