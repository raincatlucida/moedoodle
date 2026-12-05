import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import express from 'express'
import { WebSocket } from 'ws'
import { compressionMiddleware, createHost, provisionAdmin } from '../src/host/app.js'
import { Rooms, send as sendRoomEvent, sendRaw } from '../src/host/rooms.js'
import { Store } from '../src/host/store.js'
import { RoomVoiceClient, type VoiceClientCommand } from '../src/browser/voice.js'
import { commandSchema, voiceSignalSchema, voteKindSchema } from '../src/shared/validation.js'
import type {
  AccountBannedResponse, AdminAuditEntry, Command, DrawingActivity, FeaturedActivity, LeaderboardEntry, Mark, MatchLogEntry,
  PublicProfile, Review, ReviewDetail, ReviewDownloads, ReviewSummary, RoomEvent, RoomSummary, User, VoiceMember, VoiceSignal, VoteKind,
} from '../src/shared/protocol.js'

async function startHost(database: string, site: string, options: Partial<Parameters<typeof createHost>[0]> = {}) {
  const host = createHost({ ...options, database, site })
  host.server.listen(0, '127.0.0.1')
  await once(host.server, 'listening')
  const address = host.server.address()
  assert(address && typeof address === 'object')
  return { ...host, origin: `http://127.0.0.1:${address.port}` }
}

async function request<T>(
  origin: string,
  path: string,
  options: { body?: object; cookie?: string; source?: string; method?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { Origin: options.source ?? origin, ...options.headers }
  if (options.cookie) headers.Cookie = options.cookie
  if (options.body) headers['Content-Type'] = 'application/json'
  const response = await fetch(origin + path, {
    method: options.method ?? (options.body ? 'POST' : 'GET'),
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  return { response, data: response.status === 204 ? undefined as T : await response.json() as T }
}

function sessionCookie(response: Response) {
  const header = response.headers.get('set-cookie')
  assert(header)
  assert.match(header, /; HttpOnly/)
  assert.match(header, /; SameSite=Lax/)
  return header.split(';')[0]
}

async function guest(origin: string, name: string) {
  const { response, data } = await request<{ user: User }>(origin, '/api/auth/guest', { body: { name } })
  assert.equal(response.status, 200)
  assert.equal(data.user.role, 'guest')
  return { user: data.user, cookie: sessionCookie(response) }
}

async function openSocket(t: TestContext, origin: string, cookie: string) {
  const ws = new WebSocket(origin.replace('http', 'ws') + '/ws', { origin, headers: { Cookie: cookie } })
  const events: RoomEvent[] = []
  const signal = new EventEmitter()
  ws.on('message', raw => {
    events.push(JSON.parse(raw.toString()) as RoomEvent)
    signal.emit('message')
  })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  return {
    ws,
    send(command: Command) { ws.send(JSON.stringify(command)) },
    async event<K extends RoomEvent['type']>(
      type: K,
      matches?: (event: RoomEvent & { type: K }) => boolean,
      timeout = 3000,
    ) {
      const abort = AbortSignal.timeout(timeout)
      for (;;) {
        const index = events.findIndex(event => event.type === type && (!matches || matches(event as RoomEvent & { type: K })))
        if (index >= 0) return events.splice(index, 1)[0] as RoomEvent & { type: K }
        await once(signal, 'message', { signal: abort })
      }
    },
  }
}

async function selectRoomWord(socket: Awaited<ReturnType<typeof openSocket>>, round = 1, timeout = 3000) {
  const { state } = await socket.event('state', event => event.state.phase === 'choosing' &&
    event.state.round === round && Boolean(event.state.choices?.length), timeout)
  socket.send({ type: 'choose', index: 0, choiceSetId: state.choiceSetId })
}

function reviewMarks<T extends { id: string }>(mark: T) {
  return Array.from({ length: 5 }, (_, index) => index === 0 ? mark : { ...mark, id: randomUUID() })
}

function expectGuessPoints(points: number | undefined) {
  assert.equal(points, 5)
}

const adminSetupStatus = '/api/auth/setup-status'
const setupAdminPath = '/api/auth/setup-admin'
const firstAdmin = { name: '初始管理员', username: 'first-admin', password: 'local-test-admin-password' }

test('uses the trusted proxy protocol for public HTTP and WebSocket origins and cookies', async t => {
  const trusted = await startHost(':memory:', 'dist/site', { trustProxyHops: 1 })
  const direct = await startHost(':memory:', 'dist/site')
  const fixed = await startHost(':memory:', 'dist/site', { trustProxyHops: 1, publicOrigin: 'https://fixed.example.test' })
  t.after(async () => { await Promise.all([trusted.close(), direct.close(), fixed.close()]) })
  const authority = 'drawing.example.test'
  const source = 'https://' + authority
  const headers = { Host: authority, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'untrusted.example.test' }
  const createGuest = (host: typeof trusted, origin: string, overrides = {}) => rawRequest(host.origin + '/api/auth/guest', {
    method: 'POST', headers: { ...headers, ...overrides, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '代理测试' }),
  })

  assert.equal((await createGuest(direct, source)).status, 403)
  assert.equal((await createGuest(trusted, 'https://untrusted.example.test')).status, 403)
  assert.equal((await createGuest(trusted, source, { 'X-Forwarded-Proto': 'https, http' })).status, 403)
  assert.equal((await createGuest(fixed, source)).status, 403)
  const configured = await createGuest(fixed, 'https://fixed.example.test', { Host: '127.0.0.1:8080' })
  assert.equal(configured.status, 200)
  const guest = await createGuest(trusted, source)
  assert.equal(guest.status, 200)
  const cookie = guest.headers['set-cookie']?.[0]
  assert(cookie)
  assert.match(cookie, /; Secure/)

  const connect = (origin: string) => new WebSocket(trusted.origin.replace('http', 'ws') + '/ws', {
    origin, headers: { ...headers, Cookie: cookie.split(';')[0] },
  })
  const rejected = connect('https://untrusted.example.test')
  const [error] = await once(rejected, 'error')
  assert.match((error as Error).message, /403/)
  const accepted = connect(source)
  t.after(() => accepted.terminate())
  await once(accepted, 'open')
  const logout = await rawRequest(trusted.origin + '/api/auth/logout', {
    method: 'POST', headers: { ...headers, Origin: source, Cookie: cookie.split(';')[0] },
  })
  assert.equal(logout.status, 200)
  assert.match(logout.headers['set-cookie']?.[0] ?? '', /; Secure/)
})

test('accepts any deployment domain with same-origin browser metadata after a proxy rewrites Host', async t => {
  const host = await startHost(':memory:', 'dist/site', { allowAllOrigins: true, localAdminSetup: 'loopback' })
  t.after(() => host.close())
  const origin = 'https://alternate.example.test'
  const post = (path: string, site: string, body: object) => rawRequest(host.origin + path, {
    method: 'POST',
    headers: { Origin: origin, 'Sec-Fetch-Site': site, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await post('/api/auth/guest', site, { name: '他站访客' })).status, 403)
  }
  assert.equal((await post(setupAdminPath, 'same-origin', firstAdmin)).status, 403)
  const guest = await post('/api/auth/guest', 'same-origin', { name: '代理访客' })
  assert.equal(guest.status, 200)
  const cookie = guest.headers['set-cookie']?.[0]
  assert(cookie)
  assert.match(cookie, /; Secure/)
  const session = cookie.split(';')[0]
  const proofRequest = (site: string) => rawRequest(host.origin + '/api/ws-proof', {
    method: 'POST', headers: { Origin: origin, Cookie: session, 'Sec-Fetch-Site': site },
  })
  assert.equal((await proofRequest('cross-site')).status, 403)
  const proofResponse = await proofRequest('same-origin')
  assert.equal(proofResponse.status, 200)
  const proof = JSON.parse(proofResponse.body).proof as string
  const connect = (source: string, protocol: string[] = []) =>
    new WebSocket(host.origin.replace('http', 'ws') + '/ws', protocol, { origin: source, headers: { Cookie: session } })
  const rejected = connect(origin)
  const [error] = await once(rejected, 'error')
  assert.match((error as Error).message, /403/)
  const otherOrigin = connect('https://other.example.test', [proof])
  assert.match(((await once(otherOrigin, 'error'))[0] as Error).message, /403/)
  const accepted = connect(origin, [proof])
  t.after(() => accepted.terminate())
  await once(accepted, 'open')
})

test('first-run admin setup creates just one administrator and stays closed on reopen', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-first-admin-'))
  const database = join(folder, 'web.sqlite')
  const options = { localAdminSetup: 'loopback' } as const
  let host = await startHost(database, folder, options)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })

  const member = { name: '原有成员', username: 'existing-member', password: 'existing-member-password' }
  assert.equal((await request(host.origin, '/api/auth/register', { body: member })).response.status, 200)
  const initial = await fetch(host.origin + adminSetupStatus)
  assert.equal(initial.status, 200)
  assert.equal(initial.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await initial.json(), { initialized: false, available: true, requiresToken: false })
  assert.equal((await request(host.origin, setupAdminPath, {
    source: 'https://drawing.example.test', body: firstAdmin,
  })).response.status, 403)

  const candidates = [firstAdmin, { ...firstAdmin, username: 'racing-admin' }]
  const attempts = await Promise.all(candidates.map(body => request<{ user: User }>(host.origin, setupAdminPath, { body })))
  assert.deepEqual(attempts.map(result => result.response.status).sort(), [200, 409])
  const winnerIndex = attempts.findIndex(result => result.response.ok)
  const winner = attempts[winnerIndex]
  assert.equal(winner.data.user.role, 'admin')
  assert.equal(Object.hasOwn(winner.data.user, 'password'), false)
  assert.equal(attempts[1 - winnerIndex].response.headers.get('set-cookie'), null)
  const cookie = sessionCookie(winner.response)
  assert.deepEqual((await request(host.origin, '/api/me', { cookie })).data, { user: winner.data.user })
  assert.equal((await request(host.origin, '/api/admin/overview', { cookie })).response.status, 200)

  await host.close()
  host = await startHost(database, folder, options)
  assert.deepEqual((await request(host.origin, adminSetupStatus)).data, {
    initialized: true, available: false, requiresToken: false,
  })
  assert.equal((await request(host.origin, setupAdminPath, { body: candidates[1 - winnerIndex] })).response.status, 409)
  assert.equal((await request(host.origin, '/api/auth/login', { body: candidates[1 - winnerIndex] })).response.status, 401)
  const persistedAdmin = await request<{ user: User }>(host.origin, '/api/auth/login', { body: candidates[winnerIndex] })
  assert.equal(persistedAdmin.response.status, 200)
  assert.equal(persistedAdmin.data.user.id, winner.data.user.id)
  const persistedMember = await request<{ user: User }>(host.origin, '/api/auth/login', { body: member })
  assert.equal(persistedMember.response.status, 200)
  assert.equal(persistedMember.data.user.role, 'member')
})

test('first-run admin setup is unavailable when the host or forwarding configuration is ineligible', async t => {
  const unavailable = { initialized: false, available: false, requiresToken: false }
  const cases: {
    label: string
    options?: Partial<Parameters<typeof createHost>[0]>
    source?: string
    headers?: Record<string, string>
  }[] = [
    { label: 'local setup disabled' },
    { label: 'public origin', options: { localAdminSetup: 'loopback', publicOrigin: 'https://drawing.example.test' }, source: 'https://drawing.example.test' },
    { label: 'trusted proxy', options: { localAdminSetup: 'loopback', trustProxyHops: 1 } },
    { label: 'forwarded local request', options: { localAdminSetup: 'loopback' }, headers: { Forwarded: 'for=192.0.2.10' } },
    { label: 'forwarded published loopback request', options: { localAdminSetup: { gateway: '127.0.0.1' } }, headers: { 'X-Forwarded-For': '192.0.2.10' } },
    { label: 'misconfigured setup token', options: { localAdminSetup: 'loopback', setupToken: 'too-short' } },
  ]
  for (const { label, options, source, headers } of cases) {
    await t.test(label, async sub => {
      const host = await startHost(':memory:', 'dist/site', options)
      sub.after(() => host.close())
      assert.deepEqual((await request(host.origin, adminSetupStatus, { headers, source })).data, unavailable)
      const rejected = await request(host.origin, setupAdminPath, { headers, source, body: firstAdmin })
      assert.equal(rejected.response.status, 403)
      assert.equal(rejected.response.headers.get('set-cookie'), null)
      assert.deepEqual((await request(host.origin, adminSetupStatus, { headers, source })).data, unavailable)
    })
  }
})

test('first-run admin setup checks the HTTP host even on a loopback connection', async t => {
  const host = await startHost(':memory:', 'dist/site', { localAdminSetup: 'loopback' })
  t.after(() => host.close())
  const headers = { Host: 'drawing.example.test', Origin: 'http://drawing.example.test' }
  const status = await rawGet(host.origin + adminSetupStatus, headers)
  assert.equal(status.status, 200)
  assert.deepEqual(JSON.parse(status.body.toString('utf8')), {
    initialized: false, available: false, requiresToken: false,
  })
  const rejected = await rawRequest(host.origin + setupAdminPath, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(firstAdmin),
  })
  assert.equal(rejected.status, 403)
  assert.equal(rejected.headers['set-cookie'], undefined)
})

test('first-run admin setup continues to require the configured token', async t => {
  const setupToken = 'test-only-first-run-admin-setup-token'
  const local = await startHost(':memory:', 'dist/site', { localAdminSetup: 'loopback', setupToken })
  const source = 'https://drawing.example.test'
  const publicHost = await startHost(':memory:', 'dist/site', { publicOrigin: source, setupToken })
  t.after(() => Promise.all([local.close(), publicHost.close()]))
  const available = { initialized: false, available: true, requiresToken: true }
  for (const host of [local, publicHost]) {
    const origin = host === publicHost ? source : host.origin
    assert.deepEqual((await request(host.origin, adminSetupStatus, { source: origin })).data, available)
    for (const body of [firstAdmin, { ...firstAdmin, token: 'invalid-test-token' }]) {
      const rejected = await request(host.origin, setupAdminPath, { source: origin, body })
      assert.equal(rejected.response.status, 403)
      assert.equal(rejected.response.headers.get('set-cookie'), null)
    }
  }
  const configured = await request<{ user: User }>(publicHost.origin, setupAdminPath, {
    source, body: { ...firstAdmin, token: setupToken },
  })
  assert.equal(configured.response.status, 200)
  assert.equal(configured.data.user.role, 'admin')
  assert.match(configured.response.headers.get('set-cookie') ?? '', /; Secure/)
  assert.equal(JSON.stringify(configured.data).includes(setupToken), false)
})

test('shutdown keeps SQLite available until an abandoned asynchronous request settles', { timeout: 6000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-shutdown-'))
  const database = join(folder, 'web.sqlite')
  const started = Promise.withResolvers<void>()
  const delivery = Promise.withResolvers<void>()
  const host = await startHost(database, folder, {
    deliverVerification: () => { started.resolve(); return delivery.promise },
  })
  t.after(async () => {
    delivery.resolve()
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })

  const health = await request<{ status: string }>(host.origin, '/healthz')
  assert.equal(health.response.status, 200)
  assert.equal(health.data.status, 'ok')
  assert.equal(health.response.headers.get('cache-control'), 'no-store')
  const registration = await request(host.origin, '/api/auth/register', {
    body: { username: 'shutdown.player', password: 'shutdown-password', name: '停机测试' },
  })
  const cookie = sessionCookie(registration.response)
  assert.equal((await request(host.origin, '/api/user/bind-email', {
    cookie, body: { email: 'shutdown@example.test', current: 'shutdown-password' },
  })).response.status, 200)

  const abort = new AbortController()
  const sending = fetch(host.origin + '/api/user/request-email-verification', {
    method: 'POST', headers: { Origin: host.origin, Cookie: cookie }, signal: abort.signal,
  })
  await started.promise
  abort.abort()
  await assert.rejects(sending, { name: 'AbortError' })

  let closed = false
  const serverClosed = once(host.server, 'close')
  const shutdown = host.close()
  assert.equal(host.close(), shutdown)
  void shutdown.then(() => { closed = true })
  await serverClosed
  // HTTP 已关闭，给关闭回调一次机会，剩下的工作只有异步邮件处理。
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  delivery.reject(new Error('模拟邮件发送失败'))
  await shutdown

  const db = new DatabaseSync(database, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS total FROM email_verifications').get()?.total, 0)
  } finally {
    db.close()
  }
})

test('serves the browser and authenticated HTTP from one host, and keeps accounts across restarts', { timeout: 7000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-test-'))
  const database = join(folder, 'web.sqlite')
  await writeFile(join(folder, 'index.html'), '<!doctype html><title>喵朵朵</title>')
  let host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })

  const home = await fetch(host.origin)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /喵朵朵/)
  assert.equal((await request(host.origin, '/healthz')).response.status, 200)
  assert.equal((await request(host.origin, '/api/auth/guest', {
    source: 'https://other.example', body: { name: '其他来源' },
  })).response.status, 403)
  assert.equal((await request(host.origin, '/api/rooms', {
    body: { title: '匿名房间', mode: 'together' },
  })).response.status, 401)

  const credentials = { username: 'persisted.user', password: 'my-test-password' }
  const registration = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { ...credentials, name: '长期玩家' },
  })
  assert.equal(registration.response.status, 200)
  const cookie = sessionCookie(registration.response)
  await host.close()
  host = await startHost(database, folder)
  const profile = await request<{ user: User | null }>(host.origin, '/api/me', { cookie })
  assert.deepEqual(profile.data, { user: registration.data.user })

  const socket = await openSocket(t, host.origin, cookie)
  const closed = once(socket.ws, 'close')
  assert.equal((await request(host.origin, '/api/auth/logout', { cookie, body: {} })).response.status, 200)
  assert.equal((await closed)[0], 4003)
  assert.deepEqual((await request(host.origin, '/api/me', { cookie })).data, { user: null })
  const login = await request<{ user: User }>(host.origin, '/api/auth/login', { body: credentials })
  assert.equal(login.response.status, 200)
  assert.deepEqual(login.data.user, registration.data.user)
})

test('credentialed guests survive pruning and role changes revoke sessions', { timeout: 7000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-account-roles-'))
  const database = join(folder, 'roles.sqlite')
  const adminCredentials = { username: 'role-admin', password: 'admin-test-password' }
  await provisionAdmin(database, adminCredentials.username, adminCredentials.password)
  let host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })
  const login = (body: { username: string; password: string }) => request<{ user: User }>(host.origin, '/api/auth/login', { body })
  const admin = await login(adminCredentials)
  const adminCookie = sessionCookie(admin.response)
  const changeRole = (id: string, role: User['role']) => request(host.origin, '/api/admin/action', {
    cookie: adminCookie, body: { type: 'account-role', id, role },
  })
  const memberCredentials = { username: 'role-member', password: 'member-test-password' }
  const member = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { ...memberCredentials, name: '变更身份的画师' },
  })
  const memberCookie = sessionCookie(member.response)
  const anonymous = await guest(host.origin, '未注册游客')
  assert.equal((await changeRole(anonymous.user.id, 'member')).response.status, 409)
  assert.equal((await changeRole(admin.data.user.id, 'guest')).response.status, 409)

  const socket = await openSocket(t, host.origin, memberCookie)
  const closed = once(socket.ws, 'close')
  const id = member.data.user.id
  assert.equal((await changeRole(id, 'guest')).response.status, 200)
  assert.equal((await closed)[0], 4003)
  assert.deepEqual((await request(host.origin, '/api/me', { cookie: memberCookie })).data, { user: null })

  await host.close()
  const store = new Store(database)
  try { store.pruneExpired(Date.now() + 61 * 60_000) } finally { store.close() }
  host = await startHost(database, folder)
  const downgraded = await login(memberCredentials)
  assert.equal(downgraded.response.status, 200)
  assert.equal(downgraded.data.user.role, 'guest')
  assert.equal(downgraded.data.user.id, id)
  assert.equal((await changeRole(id, 'admin')).response.status, 200)
  assert.deepEqual((await request(host.origin, '/api/me', { cookie: sessionCookie(downgraded.response) })).data, { user: null })
  assert.equal((await login(memberCredentials)).data.user.role, 'admin')
})

test('timed bans revoke sessions, show details only after password checks, and expire without a sweep', { timeout: 7000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-account-bans-'))
  const database = join(folder, 'bans.sqlite')
  const adminCredentials = { username: 'ban-admin', password: 'admin-test-password' }
  await provisionAdmin(database, adminCredentials.username, adminCredentials.password)
  const host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })
  const admin = await request<{ user: User }>(host.origin, '/api/auth/login', { body: adminCredentials })
  const adminCookie = sessionCookie(admin.response)
  const credentials = { username: 'ban-member', password: 'member-test-password' }
  const member = await request<{ user: User }>(host.origin, '/api/auth/register', { body: { ...credentials, name: '定时封禁测试' } })
  const id = member.data.user.id
  const memberCookie = sessionCookie(member.response)
  const ban = (options: object) => request(host.origin, '/api/admin/action', {
    cookie: adminCookie, body: { type: 'ban', id, enabled: true, ...options },
  })
  assert.equal((await ban({ durationMinutes: 0 })).response.status, 400)
  assert.equal((await ban({ id: admin.data.user.id })).response.status, 409)
  const socket = await openSocket(t, host.origin, memberCookie)
  const closed = once(socket.ws, 'close')
  const store = new Store(database)
  try { store.recordRanking(id, 10, 0) } finally { store.close() }
  const start = Date.now()
  assert.equal((await ban({ durationMinutes: 2, reason: '  违反画室规则  ' })).response.status, 200)
  assert.equal((await closed)[0], 4003)
  const badLogin = await request(host.origin, '/api/auth/login', { body: { ...credentials, password: 'wrong-password' } })
  assert.equal(badLogin.response.status, 401)
  assert.deepEqual(badLogin.data, { error: '账号或密码无效' })
  const blocked = await request<AccountBannedResponse>(host.origin, '/api/auth/login', { body: credentials })
  assert.equal(blocked.response.status, 403)
  assert.equal(blocked.response.headers.get('set-cookie'), null)
  assert.equal(blocked.data.code, 'account_banned')
  assert.equal(blocked.data.ban.reason, '违反画室规则')
  assert.ok(blocked.data.ban.expiresAt !== null && blocked.data.ban.expiresAt >= start + 120_000)
  type AdminUser = { id: string; banned: number; banReason: string | null; banExpiresAt: number | null }
  const inspect = async () => (await request<{ users: AdminUser[] }>(host.origin, '/api/admin', { cookie: adminCookie })).data.users.find(user => user.id === id)
  const leaderboard = () => request<{ score: LeaderboardEntry[] }>(host.origin, '/api/leaderboard')
  assert.equal((await inspect())?.banReason, '违反画室规则')
  assert.equal((await leaderboard()).data.score.some(user => user.id === id), false)

  const sqlite = new DatabaseSync(database)
  try { sqlite.prepare('UPDATE accounts SET banExpiresAt = ? WHERE id = ?').run(Date.now() - 1, id) } finally { sqlite.close() }
  assert.equal((await inspect())?.banned, 0)
  assert.equal((await inspect())?.banExpiresAt, null)
  assert.deepEqual((await request(host.origin, '/api/me', { cookie: memberCookie })).data, { user: null })
  assert.equal((await leaderboard()).data.score.some(user => user.id === id), true)
  assert.equal((await request(host.origin, '/api/auth/login', { body: credentials })).response.status, 200)
  assert.equal((await ban({})).response.status, 200)
  const permanent = await request<AccountBannedResponse>(host.origin, '/api/auth/login', { body: credentials })
  assert.equal(permanent.response.status, 403)
  assert.deepEqual(permanent.data.ban, { expiresAt: null, reason: '' })
  assert.equal((await ban({ enabled: false })).response.status, 200)
  assert.equal((await request(host.origin, '/api/auth/login', { body: credentials })).response.status, 200)
})

test('authoritative host enforces room and drawing permissions and replays the board on reconnect', { timeout: 7000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const alice = await guest(host.origin, '小雨')
  const bob = await guest(host.origin, '小猫')
  const roomResult = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie,
    body: { title: '房主作画', mode: 'host', password: '画室暗号' },
  })
  assert.equal(roomResult.response.status, 201)
  const room = roomResult.data.room.id
  const verifyRoom = '/api/rooms/verify'
  assert.equal((await request(host.origin, verifyRoom, { body: { code: room } })).response.status, 401)
  assert.equal((await request(host.origin, verifyRoom, {
    cookie: bob.cookie, body: { code: room, password: '不对' },
  })).response.status, 403)
  const verified = await request<{ room: RoomSummary }>(host.origin, verifyRoom, {
    cookie: bob.cookie, body: { code: room.toLowerCase(), password: '画室暗号' },
  })
  assert.equal(verified.response.status, 200)
  assert.equal(verified.data.room.id, room)
  assert.equal(verified.data.room.count, 1)

  const artist = await openSocket(t, host.origin, alice.cookie)
  const viewer = await openSocket(t, host.origin, bob.cookie)
  artist.send({ type: 'join', room, password: '' })
  assert.equal((await artist.event('state')).state.canDraw, true)
  viewer.send({ type: 'join', room, password: '不对' })
  assert.match((await viewer.event('error')).message, /密码/)
  viewer.send({ type: 'join', room, password: '画室暗号' })
  assert.equal((await viewer.event('state')).state.canDraw, false)

  const id = randomUUID()
  const point = [0.2, 0.4, 1] as const
  const pen = { brush: 'round', color: '#123abc', width: 7 } as const
  viewer.send({ type: 'begin', id, point: [...point], pen })
  assert.match((await viewer.event('error')).message, /其他人作画/)
  artist.send({ type: 'begin', id, point: [...point], pen })
  artist.send({ type: 'points', id, points: [[0.22, 0.42, 0.7]] })
  artist.send({ type: 'end', id })
  assert.equal((await viewer.event('mark')).mark.id, id)
  assert.deepEqual((await viewer.event('points')).points, [[0.22, 0.42, 0.7]])
  assert.equal((await viewer.event('end')).id, id)
  artist.send({ type: 'undo' })
  assert.equal((await viewer.event('remove')).id, id)
  artist.send({ type: 'redo' })
  assert.equal((await viewer.event('mark')).mark.complete, true)

  const closed = once(viewer.ws, 'close')
  viewer.ws.close()
  await closed
  await artist.event('state', event => event.state.players.some(player => player.id === bob.user.id && !player.online))
  const reconnected = await openSocket(t, host.origin, bob.cookie)
  reconnected.send({ type: 'join', room, password: '' })
  const snapshot = await reconnected.event('board')
  assert.deepEqual(snapshot.marks, [{
    id, owner: alice.user.id, pen, points: [[...point], [0.22, 0.42, 0.7]], complete: true,
  }])
  assert.equal((await reconnected.event('state')).state.canDraw, false)
})

test('keeps the answer with the artist until reveal and scopes reviews to participants', { timeout: 7000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-round-'))
  const database = join(folder, 'web.sqlite')
  await provisionAdmin(database, 'test-admin', 'test-admin-password')
  const host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })
  const alice = await guest(host.origin, '画师')
  const bob = await guest(host.origin, '猜手')
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie, body: { title: '第一局', mode: 'guess', rounds: 1, category: '动物' },
  })
  const room = created.data.room.id
  const artist = await openSocket(t, host.origin, alice.cookie)
  const guesser = await openSocket(t, host.origin, bob.cookie)
  artist.send({ type: 'join', room, password: '' })
  guesser.send({ type: 'join', room, password: '' })
  await artist.event('state', event => event.state.players.length === 2)
  artist.send({ type: 'start' })
  await selectRoomWord(artist)
  const drawing = await artist.event('state', event => event.state.phase === 'drawing')
  const answer = drawing.state.prompt
  assert(answer)
  assert.equal((await guesser.event('state', event => event.state.phase === 'drawing')).state.prompt, null)

  const id = randomUUID()
  artist.send({ type: 'begin', id, point: [0.5, 0.5, 1], pen: { brush: 'fine', color: '#000000', width: 1 } })
  artist.send({ type: 'end', id })
  assert.equal((await guesser.event('end')).id, id)
  const more = reviewMarks({ id }).slice(1)
  for (const mark of more) {
    artist.send({ type: 'begin', id: mark.id, point: [0.5, 0.5, 1], pen: { brush: 'fine', color: '#000000', width: 1 } })
    artist.send({ type: 'end', id: mark.id })
  }
  await guesser.event('end', event => event.id === more.at(-1)?.id)
  guesser.send({ type: 'chat', text: answer })
  const reveal = await guesser.event('state', event => event.state.phase === 'reveal')
  assert.equal(reveal.state.prompt, answer)
  expectGuessPoints(reveal.state.players.find(player => player.id === bob.user.id)?.score)
  assert.equal(reveal.state.players.find(player => player.id === alice.user.id)?.score, 3)

  const privateList = await request<{ reviews: Review[] }>(host.origin, '/api/reviews', { cookie: bob.cookie })
  assert.equal(privateList.data.reviews.length, 1)
  assert.equal(privateList.data.reviews[0].answer, answer)
  const reviewPath = `/api/reviews/${privateList.data.reviews[0].id}`
  const participant = await request<{ review: { marks: Mark[] } }>(host.origin, reviewPath, { cookie: alice.cookie })
  assert.equal(participant.data.review.marks[0].id, id)
  assert.equal((await request(host.origin, reviewPath)).response.status, 404)

  const feature = { type: 'feature', id: privateList.data.reviews[0].id, enabled: true }
  assert.equal((await request(host.origin, '/api/admin/action', { cookie: bob.cookie, body: feature })).response.status, 403)
  const admin = await request(host.origin, '/api/auth/login', { body: { username: 'test-admin', password: 'test-admin-password' } })
  const adminCookie = sessionCookie(admin.response)
  assert.equal((await request(host.origin, '/api/admin/action', { cookie: adminCookie, body: feature })).response.status, 200)
  assert.equal((await request(host.origin, reviewPath)).response.status, 200)
})

test('finalizes the previous tab’s stroke at takeover and saves a free-drawing review once', { timeout: 7000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const alice = await guest(host.origin, '画师')
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie, body: { title: '茶绘复盘', mode: 'together' },
  })
  assert.equal(created.response.status, 201)
  const room = created.data.room.id
  const first = await openSocket(t, host.origin, alice.cookie)
  first.send({ type: 'join', room, password: '' })
  await first.event('state')
  const firstId = randomUUID()
  const pen = { brush: 'round', color: '#1b4ddb', width: 5 } as const
  first.send({ type: 'begin', id: firstId, pen, point: [0.2, 0.3, 1] })
  assert.equal((await first.event('mark')).mark.complete, false)

  const previousClosed = once(first.ws, 'close')
  const replacement = await openSocket(t, host.origin, alice.cookie)
  replacement.send({ type: 'join', room, password: '' })
  assert.equal((await previousClosed)[0], 4001)
  const snapshot = await replacement.event('board')
  assert.equal(snapshot.marks.length, 1)
  assert.equal(snapshot.marks[0].id, firstId)
  assert.equal(snapshot.marks[0].complete, true)
  assert.equal((await replacement.event('state')).state.canDraw, true)

  const secondId = randomUUID()
  replacement.send({ type: 'begin', id: secondId, pen, point: [0.4, 0.5, 1] })
  replacement.send({ type: 'end', id: secondId })
  assert.equal((await replacement.event('end')).id, secondId)
  replacement.send({ type: 'save' })
  assert.match((await replacement.event('error')).message, /5/)
  const remainingIds = Array.from({ length: 3 }, () => randomUUID())
  for (const id of remainingIds) {
    replacement.send({ type: 'begin', id, pen, point: [0.4, 0.5, 1] })
    replacement.send({ type: 'end', id })
  }
  await replacement.event('end', event => event.id === remainingIds.at(-1))
  replacement.send({ type: 'save' })
  await replacement.event('message', event => event.line.text.includes('保存了画板复盘'))
  replacement.send({ type: 'save' })
  assert.match((await replacement.event('error')).message, /有新内容/)

  const list = await request<{ reviews: Review[] }>(host.origin, '/api/reviews', { cookie: alice.cookie })
  assert.equal(list.data.reviews.length, 1)
  assert.equal(list.data.reviews[0].answer, null)
  const details = await request<{ review: { marks: Mark[] } }>(
    host.origin, `/api/reviews/${list.data.reviews[0].id}`, { cookie: alice.cookie },
  )
  assert.deepEqual(details.data.review.marks.map(mark => mark.id), [firstId, secondId, ...remainingIds])
})

test('enforces a majority room removal and declines subsequent joins from the removed player', { timeout: 7000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const alice = await guest(host.origin, '房主')
  const bob = await guest(host.origin, '画友')
  const cara = await guest(host.origin, '第三位画友')
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie, body: { title: '三人茶绘', mode: 'together' },
  })
  assert.equal(created.response.status, 201)
  const room = created.data.room.id
  const owner = await openSocket(t, host.origin, alice.cookie)
  const target = await openSocket(t, host.origin, bob.cookie)
  const voter = await openSocket(t, host.origin, cara.cookie)
  for (const player of [owner, target, voter]) player.send({ type: 'join', room, password: '' })
  await owner.event('state', event => event.state.players.filter(player => player.online).length === 3)

  const vote = { type: 'vote', action: 'kick', target: bob.user.id } as const
  owner.send(vote)
  await owner.event('message', event => event.line.text.includes('1/2'))
  assert.equal(target.ws.readyState, WebSocket.OPEN)
  const removed = once(target.ws, 'close')
  voter.send(vote)
  assert.match((await target.event('closed')).message, /被投票移出/)
  assert.equal((await removed)[0], 4003)
  await owner.event('state', event => !event.state.players.some(player => player.id === bob.user.id))

  const returning = await openSocket(t, host.origin, bob.cookie)
  returning.send({ type: 'join', room, password: '' })
  assert.match((await returning.event('error')).message, /被投票移出/)
})

test('keeps invitation rooms and private words out of public responses and freezes active rules', { timeout: 9000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const owner = await guest(host.origin, '房主')
  const guesser = await guest(host.origin, '猜手')
  const config = {
    title: '邀请画室', mode: 'guess', visibility: 'invite', password: '秘密口令',
    capacity: 2, artistOrder: 'host', hints: 'off', wordSource: 'private', rounds: 2,
    privateWords: [{ word: '机密海螺', aliases: ['神奇海螺'] }],
  }
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', { body: config, cookie: owner.cookie })
  assert.equal(created.response.status, 201)
  const room = created.data.room.id
  const configPath = '/api/rooms/' + room + '/config'
  const publicList = await request<{ rooms: RoomSummary[] }>(host.origin, '/api/rooms')
  assert(!publicList.data.rooms.some(candidate => candidate.id === room))
  assert.doesNotMatch(JSON.stringify(created.data), /机密海螺|秘密口令/)
  const privateConfig = await request<{ config: { privateWords: unknown[]; hasPassword: boolean; password?: string } }>(
    host.origin, configPath, { cookie: owner.cookie },
  )
  assert.equal(privateConfig.response.status, 200)
  assert.deepEqual(privateConfig.data.config.privateWords, config.privateWords)
  assert.equal(privateConfig.data.config.hasPassword, true)
  assert.equal(privateConfig.data.config.password, undefined)
  for (const method of ['GET', 'PATCH']) {
    const denied = await request(host.origin, configPath, { method, cookie: guesser.cookie, body: method === 'PATCH' ? config : undefined })
    assert.equal(denied.response.status, 404)
    assert(!JSON.stringify(denied.data).includes('机密海螺'))
  }

  const first = await openSocket(t, host.origin, owner.cookie)
  const second = await openSocket(t, host.origin, guesser.cookie)
  first.send({ type: 'join', room, password: '' })
  await first.event('state')
  second.send({ type: 'join', room, password: '错误密码' })
  assert.match((await second.event('error')).message, /密码/)
  second.send({ type: 'join', room, password: config.password })
  await second.event('state')
  const { password: _password, ...rest } = config
  assert.equal((await request(host.origin, configPath, { method: 'PATCH', cookie: owner.cookie, body: { ...rest, title: '已修改画室' } })).response.status, 200)
  await first.event('state', event => event.state.room.title === '已修改画室')
  first.send({ type: 'start' })
  await selectRoomWord(first)
  const drawing = await first.event('state', event => event.state.phase === 'drawing')
  assert.equal(drawing.state.artist, owner.user.id)
  assert.equal(drawing.state.prompt, config.privateWords[0].word)
  const guessing = await second.event('state', event => event.state.phase === 'drawing')
  assert.equal(guessing.state.prompt, null)
  assert(!JSON.stringify(guessing).includes('神奇海螺'))
  assert.equal((await request(host.origin, configPath, { method: 'PATCH', cookie: owner.cookie, body: { ...rest, title: '不应生效' } })).response.status, 409)
  second.send({ type: 'chat', text: '神奇海螺' })
  const revealed = await second.event('state', event => event.state.phase === 'reveal')
  assert.equal(revealed.state.prompt, '机密海螺')
  expectGuessPoints(revealed.state.players.find(player => player.id === guesser.user.id)?.score)

  // The next round must keep the host as artist even though both players are still online.
  await selectRoomWord(first, 2, 6500)
  const nextRound = await first.event('state', event => event.state.round === 2 && event.state.phase === 'drawing')
  assert.equal(nextRound.state.artist, owner.user.id)
})

test('preset ownership and the migrated default word bank survive a restart', { timeout: 9000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-settings-'))
  const database = join(folder, 'web.sqlite')
  const legacy = new DatabaseSync(database)
  legacy.exec(`
    CREATE TABLE custom_words (id INTEGER PRIMARY KEY, word TEXT NOT NULL UNIQUE, category TEXT NOT NULL);
    INSERT INTO custom_words (word, category) VALUES ('旧分类题目', '旧分类');
  `)
  legacy.close()

  await provisionAdmin(database, 'bank-admin', 'my-bank-admin-pass')
  let host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })
  const admin = await request(host.origin, '/api/auth/login', { body: { username: 'bank-admin', password: 'my-bank-admin-pass' } })
  const adminCookie = sessionCookie(admin.response)
  const first = await request(host.origin, '/api/auth/register', { body: { username: 'first.owner', password: 'test-own-pass', name: '预设主人' } })
  const firstCookie = sessionCookie(first.response)
  const second = await request(host.origin, '/api/auth/register', { body: { username: 'second.owner', password: 'test-own-pass', name: '另一个主人' } })
  const secondCookie = sessionCookie(second.response)
  const visitor = await guest(host.origin, '访客')

  const initial = await request<{ words: { id: number; word: string; category: string; aliases: string[] }[] }>(
    host.origin, '/api/admin', { cookie: adminCookie },
  )
  assert(initial.data.words.some(word => word.word === '旧分类题目' && word.category === '旧分类'))
  const seed = initial.data.words.find(word => word.word !== '旧分类题目')
  assert(seed)
  assert(Array.isArray(seed.aliases))
  assert.equal((await request(host.origin, '/api/admin/action', { cookie: adminCookie, body: { type: 'word-remove', id: seed.id } })).response.status, 200)

  const payload = {
    name: '我的私有预设',
    config: {
      title: '预设画室', mode: 'guess', wordSource: 'private',
      privateWords: [{ word: '专用题目', aliases: ['同义题目'] }],
    },
  }
  const saved = await request<{ preset: { id: number | string } }>(host.origin, '/api/presets', { cookie: firstCookie, body: payload })
  assert(saved.response.ok)
  assert(saved.data.preset.id !== undefined)
  const presetPath = '/api/presets/' + saved.data.preset.id
  assert(!(await request(host.origin, '/api/presets', { cookie: visitor.cookie, body: payload })).response.ok)
  assert.deepEqual((await request<{ presets: unknown[] }>(host.origin, '/api/presets', { cookie: secondCookie })).data.presets, [])
  assert.equal((await request(host.origin, presetPath, { method: 'PUT', cookie: secondCookie, body: payload })).response.status, 404)
  assert.equal((await request(host.origin, presetPath, { method: 'DELETE', cookie: secondCookie })).response.status, 404)

  await host.close()
  host = await startHost(database, folder)
  const words = await request<typeof initial.data>(host.origin, '/api/admin', { cookie: adminCookie })
  assert(words.data.words.some(word => word.word === '旧分类题目'))
  assert(!words.data.words.some(word => word.word === seed.word))
  const restored = await request<{ presets: { id: number | string; config: { privateWords: unknown[] } }[] }>(
    host.origin, '/api/presets', { cookie: firstCookie },
  )
  assert.deepEqual(restored.data.presets[0].config.privateWords, payload.config.privateWords)
  assert.equal(restored.data.presets[0].id, saved.data.preset.id)
  assert((await request(host.origin, presetPath, { method: 'DELETE', cookie: firstCookie })).response.ok)
  assert.deepEqual((await request<{ presets: unknown[] }>(host.origin, '/api/presets', { cookie: firstCookie })).data.presets, [])
})

test('continues the original rotation after an earlier artist leaves', { timeout: 8000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const first = await guest(host.origin, '甲')
  const second = await guest(host.origin, '乙')
  const third = await guest(host.origin, '丙')
  const { data } = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: first.cookie, body: {
      title: '轮换', mode: 'guess', rounds: 2, wordSource: 'private', privateWords: [{ word: '小猫' }],
    },
  })
  const room = data.room.id
  const artist = await openSocket(t, host.origin, first.cookie)
  const next = await openSocket(t, host.origin, second.cookie)
  const last = await openSocket(t, host.origin, third.cookie)
  artist.send({ type: 'join', room, password: '' })
  await artist.event('state')
  next.send({ type: 'join', room, password: '' })
  await next.event('state')
  last.send({ type: 'join', room, password: '' })
  await last.event('state')
  artist.send({ type: 'start' })
  await selectRoomWord(artist)
  await next.event('state', event => event.state.phase === 'drawing')
  artist.send({ type: 'leave' })
  await next.event('state', event => event.state.phase === 'reveal')
  await selectRoomWord(next, 2, 6200)
  const nextRound = await next.event('state', event => event.state.phase === 'drawing' && event.state.round === 2)
  assert.equal(nextRound.state.artist, second.user.id)
  assert.equal(nextRound.state.canDraw, true)
})

test('transfers hosting to an online member before a reserved reconnect seat', { timeout: 7000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const first = await guest(host.origin, '房主')
  const offline = await guest(host.origin, '离线成员')
  const online = await guest(host.origin, '在线成员')
  const { data } = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: first.cookie, body: { title: '交接', mode: 'host' },
  })
  const room = data.room.id
  const original = await openSocket(t, host.origin, first.cookie)
  const reserved = await openSocket(t, host.origin, offline.cookie)
  const successor = await openSocket(t, host.origin, online.cookie)
  original.send({ type: 'join', room, password: '' })
  await original.event('state')
  reserved.send({ type: 'join', room, password: '' })
  await reserved.event('state')
  successor.send({ type: 'join', room, password: '' })
  await successor.event('state')
  reserved.ws.close()
  await successor.event('state', event => event.state.players.some(player => player.id === offline.user.id && !player.online))
  original.send({ type: 'leave' })
  const change = await successor.event('state', event => event.state.host !== first.user.id)
  assert.equal(change.state.host, online.user.id)
  assert.equal(change.state.canDraw, true)
})

test('resumes the next round when a reserved player rejoins after the reveal timer', { timeout: 8500 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const first = await guest(host.origin, '房主')
  const second = await guest(host.origin, '猜手')
  const { data } = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: first.cookie, body: {
      title: '恢复对局', mode: 'guess', rounds: 2, wordSource: 'private', privateWords: [{ word: '小猫' }],
    },
  })
  const room = data.room.id
  const artist = await openSocket(t, host.origin, first.cookie)
  const guesser = await openSocket(t, host.origin, second.cookie)
  artist.send({ type: 'join', room, password: '' })
  await artist.event('state')
  guesser.send({ type: 'join', room, password: '' })
  await guesser.event('state')
  artist.send({ type: 'start' })
  await selectRoomWord(artist)
  await guesser.event('state', event => event.state.phase === 'drawing')
  guesser.send({ type: 'chat', text: '小猫' })
  const reveal = await artist.event('state', event => event.state.phase === 'reveal')
  guesser.ws.close()
  await artist.event('state', event => event.state.players.some(player => player.id === second.user.id && !player.online))
  const timeout = reveal.state.deadline! - Date.now() + 600
  await new Promise(resolve => setTimeout(resolve, timeout))

  const returning = await openSocket(t, host.origin, second.cookie)
  returning.send({ type: 'join', room, password: '' })
  const snapshot = await returning.event('state')
  assert.notEqual(snapshot.state.phase, 'finished')
  assert.equal(snapshot.state.phase, 'choosing')
  returning.send({ type: 'choose', index: 0, choiceSetId: snapshot.state.choiceSetId })
  const next = await returning.event('state', event => event.state.phase === 'drawing')
  assert.equal(next.state.round, 2)
  assert.equal(next.state.artist, second.user.id)
  const scoreBefore = reveal.state.players.find(player => player.id === second.user.id)?.score
  expectGuessPoints(scoreBefore)
  assert.equal(next.state.players.find(player => player.id === second.user.id)?.score, scoreBefore)
})

test('room reload resumes an authenticated reserved seat and its board without a password', async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const artist = await guest(host.origin, '画手')
  const guesser = await guest(host.origin, '猜手')
  const stranger = await guest(host.origin, '陌生访客')
  const password = 'private-room'
  const { data } = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: artist.cookie, body: { title: '断线恢复', mode: 'guess', password, wordSource: 'private', privateWords: [{ word: '小猫' }] },
  })
  const room = data.room.id
  const painter = await openSocket(t, host.origin, artist.cookie)
  const watcher = await openSocket(t, host.origin, guesser.cookie)
  painter.send({ type: 'join', room, password })
  await painter.event('state')
  watcher.send({ type: 'join', room, password })
  await watcher.event('state')
  painter.send({ type: 'start' })
  await selectRoomWord(painter)
  const baseline = await painter.event('state', event => event.state.phase === 'drawing')
  const line = randomUUID()
  painter.send({ type: 'begin', id: line, point: [0.2, 0.4, 0.5], pen: { brush: 'round', color: '#123456', width: 4 } })
  painter.send({ type: 'points', id: line, points: [[0.4, 0.6, 0.5]] })
  painter.send({ type: 'end', id: line })
  await watcher.event('end', event => event.id === line)
  painter.ws.close()
  await watcher.event('state', event => event.state.players.some(player => player.id === artist.user.id && !player.online))

  const unrelated = await openSocket(t, host.origin, stranger.cookie)
  unrelated.send({ type: 'join', room, password, resume: artist.user.id })
  assert.match((await unrelated.event('error')).message, /账号已切换/)
  unrelated.send({ type: 'join', room, password, resume: stranger.user.id })
  assert.match((await unrelated.event('error')).message, /重连窗口/)
  const restored = await openSocket(t, host.origin, artist.cookie)
  restored.send({ type: 'join', room, password: '', resume: artist.user.id })
  const board = await restored.event('board')
  const { state } = await restored.event('state')
  assert.equal(state.phase, 'drawing')
  assert.equal(state.round, baseline.state.round)
  assert.equal(state.deadline, baseline.state.deadline)
  assert.equal(state.prompt, '小猫')
  assert.equal(state.canDraw, true)
  assert.deepEqual(board.marks.map(mark => ({ id: mark.id, complete: mark.complete, points: mark.points })), [
    { id: line, complete: true, points: [[0.2, 0.4, 0.5], [0.4, 0.6, 0.5]] },
  ])
})

test('keeps word choices private and persists scores and a single flower per round', { timeout: 8000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const registered = async (name: string) => {
    const { response, data } = await request<{ user: User }>(host.origin, '/api/auth/register', {
      body: { username: name, password: 'registered-test-password', name },
    })
    assert.equal(response.status, 200)
    return { cookie: sessionCookie(response), user: data.user }
  }
  const artist = await registered('artist')
  const viewer = await registered('viewer')
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: artist.cookie,
    body: { title: '选词', mode: 'guess', chooseWord: true, wordSource: 'private',
      privateWords: ['石头', '月亮', '树木', '星星'].map(word => ({ word })) },
  })
  const a = await openSocket(t, host.origin, artist.cookie)
  const b = await openSocket(t, host.origin, viewer.cookie)
  a.send({ type: 'join', room: created.data.room.id, password: '' })
  b.send({ type: 'join', room: created.data.room.id, password: '' })
  await a.event('state', event => event.state.players.filter(player => player.online).length === 2)
  a.send({ type: 'start' })
  const choose = (await a.event('state', event => event.state.phase === 'choosing')).state
  assert.equal(choose.choices?.length, 4)
  assert.equal((await b.event('state', event => event.state.phase === 'choosing')).state.choices, undefined)
  b.send({ type: 'choose', index: 0 })
  assert.match((await b.event('error')).message, /选择/)
  a.send({ type: 'choose', index: 1 })
  const answer = (await a.event('state', event => event.state.phase === 'drawing')).state.prompt
  assert.equal(answer, choose.choices?.[1])
  const spectator = await guest(host.origin, '旁观')
  const c = await openSocket(t, host.origin, spectator.cookie)
  c.send({ type: 'join', room: created.data.room.id, password: '' })
  const viewing = await c.event('state', event => event.state.phase === 'drawing')
  assert.equal(viewing.state.players.find(player => player.id === spectator.user.id)?.spectator, true)
  c.send({ type: 'chat', text: answer! })
  assert.match((await c.event('error')).message, /观战/)
  b.send({ type: 'chat', text: [...answer!][0] + '鱼' })
  const close = await b.event('guess-feedback')
  assert.deepEqual(close, { type: 'guess-feedback', feedback: 'close', matchedChars: 1, sameLength: true })
  await assert.rejects(a.event('guess-feedback', undefined, 100), { name: 'AbortError' })
  b.send({ type: 'flower' })
  b.send({ type: 'flower' })
  b.send({ type: 'chat', text: answer! })
  await b.event('state', event => event.state.phase === 'reveal')
  const ranking = (await request<{ score: { name: string; score: number }[]; flowers: { flowers: number }[] }>(
    host.origin, '/api/leaderboard',
  )).data
  assert.equal(ranking.score.length, 2)
  expectGuessPoints(ranking.score[0].score)
  assert.equal(ranking.score[1].score, 3)
  assert.equal(ranking.flowers[0].flowers, 1)
})

test('rotates four private choices, preserves seated reconnects, and reveals one shared result before resetting', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const painter = await guest(host.origin, '本轮画师')
  const first = await guest(host.origin, '先猜中')
  const second = await guest(host.origin, '后猜中')
  const privateWords = ['星星', '银河', '彩虹', '月亮', '风筝', '木船', '沙滩', '贝壳'].map(word => ({ word }))
  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: painter.cookie,
    body: { title: '候选刷新', mode: 'guess', rounds: 2, seconds: 30, wordSource: 'private', privateWords },
  })).data.room.id
  const connect = async (cookie: string) => {
    const socket = await openSocket(t, host.origin, cookie)
    socket.send({ type: 'join', room, password: '' })
    return socket
  }
  const artist = await connect(painter.cookie)
  await artist.event('state')
  const guesser = await connect(first.cookie)
  await guesser.event('state')
  const other = await connect(second.cookie)
  await artist.event('state', event => event.state.players.filter(player => player.online).length === 3)
  artist.send({ type: 'start' })
  const initial = (await artist.event('state', event => event.state.phase === 'choosing')).state
  const spectatorState = (await guesser.event('state', event => event.state.phase === 'choosing')).state
  assert(initial.choices && initial.choiceSetId && initial.deadline)
  assert.equal(new Set(initial.choices).size, 4)
  assert.equal(initial.deadline - Date.now(), 5000)
  assert.equal(initial.canDraw, false)
  assert.equal(spectatorState.choices, undefined)
  assert.equal(spectatorState.choiceSetId, undefined)
  assert.equal(spectatorState.prompt, null)
  guesser.send({ type: 'choose', index: 3, choiceSetId: initial.choiceSetId })
  assert.match((await guesser.event('error')).message, /选择/)

  t.mock.timers.setTime(initial.deadline)
  const rotated = (await artist.event('state', event => event.state.choiceSetId !== undefined &&
    event.state.choiceSetId !== initial.choiceSetId)).state
  assert(rotated.choices && rotated.choiceSetId)
  assert.equal(rotated.phase, 'choosing')
  assert.equal(rotated.deadline! - Date.now(), 5000)
  assert.equal(new Set([...initial.choices, ...rotated.choices]).size, 8)
  artist.ws.close()
  await other.event('state', event => event.state.players.some(player => player.id === painter.user.id && !player.online))
  const returningArtist = await connect(painter.cookie)
  const restored = (await returningArtist.event('state')).state
  assert.deepEqual(restored.choices, rotated.choices)
  assert.equal(restored.choiceSetId, rotated.choiceSetId)
  assert.equal(restored.deadline, rotated.deadline)
  await returningArtist.event('board')
  returningArtist.send({ type: 'choose', index: 3, choiceSetId: initial.choiceSetId })
  assert.match((await returningArtist.event('error')).message, /刷新/)
  returningArtist.send({ type: 'choose', index: 3, choiceSetId: rotated.choiceSetId })
  const drawing = (await returningArtist.event('state', event => event.state.phase === 'drawing')).state
  const answer = rotated.choices[3]
  assert.equal(drawing.prompt, answer)
  assert.equal(drawing.deadline! - Date.now(), 30_000)
  assert.equal((await guesser.event('state', event => event.state.phase === 'drawing')).state.prompt, null)

  const id = randomUUID()
  returningArtist.send({ type: 'begin', id, point: [0.5, 0.5, 1], pen: { brush: 'round', color: '#000000', width: 4 } })
  returningArtist.send({ type: 'end', id })
  await other.event('end', event => event.id === id)
  guesser.send({ type: 'chat', text: answer })
  await other.event('state', event => event.state.players.some(player => player.id === first.user.id && player.guessed))
  guesser.ws.close()
  await other.event('state', event => event.state.players.some(player => player.id === first.user.id && !player.online))
  const returningGuesser = await connect(first.cookie)
  const recovered = (await returningGuesser.event('state')).state
  assert.equal(recovered.phase, 'drawing')
  assert.equal(recovered.prompt, null)
  assert.equal(recovered.players.find(player => player.id === first.user.id)?.score, 5)
  returningGuesser.send({ type: 'chat', text: answer })
  assert.match((await returningGuesser.event('error')).message, /本轮已知/)
  other.send({ type: 'chat', text: answer })

  const result = {
    answer,
    correctPlayers: [{ id: first.user.id, name: first.user.name }, { id: second.user.id, name: second.user.name }],
  }
  const reveal = (await returningArtist.event('state', event => event.state.phase === 'reveal')).state
  assert.equal(reveal.deadline! - Date.now(), 5000)
  assert.deepEqual(reveal.reveal, result)
  for (const socket of [returningGuesser, other]) {
    const { state } = await socket.event('state', event => event.state.phase === 'reveal')
    assert.deepEqual(state.reveal, result)
    assert.equal(state.canDraw, false)
  }
  t.mock.timers.setTime(reveal.deadline! - 1)
  await assert.rejects(returningArtist.event('board', undefined, 100), { name: 'AbortError' })
  t.mock.timers.setTime(reveal.deadline!)
  assert.deepEqual((await returningArtist.event('board')).marks, [])
  const nextRound = (await returningGuesser.event('state', event => event.state.phase === 'choosing' && event.state.round === 2)).state
  assert.equal(nextRound.artist, first.user.id)
  assert.equal(nextRound.prompt, null)
  assert.equal(nextRound.reveal, undefined)
})

test('enforces direct room moderation and approves a validated room wordbank by quorum', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const setupToken = 'room-moderation-test-setup-token'
  const host = await startHost(':memory:', 'dist/site', { setupToken })
  t.after(() => host.close())
  const administrator = await request<{ user: User }>(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'room_admin', password: 'test-admin-password', token: setupToken },
  })
  const adminCookie = sessionCookie(administrator.response)
  const owner = await guest(host.origin, '房主')
  const proposer = await guest(host.origin, '发起人')
  const participant = await guest(host.origin, '参与者')
  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: owner.cookie, body: { title: '房间治理', mode: 'guess' },
  })).data.room.id
  const connect = async (cookie: string, count: number) => {
    const socket = await openSocket(t, host.origin, cookie)
    socket.send({ type: 'join', room, password: '' })
    const { state } = await socket.event('state', event => event.state.players.length === count)
    return { socket, state }
  }
  const ownerConnection = await connect(owner.cookie, 1)
  const proposerConnection = await connect(proposer.cookie, 2)
  const { socket: voter } = await connect(participant.cookie, 3)
  const adminConnection = await connect(adminCookie, 4)
  const lobby = ownerConnection.socket
  const member = proposerConnection.socket
  const admin = adminConnection.socket
  assert.equal(ownerConnection.state.canModerate, true)
  assert.equal(proposerConnection.state.canModerate, false)
  assert.equal(adminConnection.state.canModerate, true)
  assert.equal(adminConnection.state.players.find(player => player.id === administrator.data.user.id)?.moderationProtected, true)
  const configPath = `/api/rooms/${room}/config`
  assert.equal((await request(host.origin, configPath, { cookie: proposer.cookie })).response.status, 404)
  assert.equal((await request(host.origin, configPath, { cookie: adminCookie })).response.status, 200)

  member.send({ type: 'host-kick', target: participant.user.id })
  assert.match((await member.event('error')).message, /房主或管理员/)
  member.send({ type: 'host-mute', target: participant.user.id, muted: true })
  assert.match((await member.event('error')).message, /房主或管理员/)
  member.send({ type: 'host-round-action', action: 'skip' })
  assert.match((await member.event('error')).message, /房主或管理员/)
  admin.send({ type: 'host-round-action', action: 'skip' })
  assert.match((await admin.event('error')).message, /没有进行中的回合/)
  admin.send({ type: 'host-mute', target: participant.user.id, muted: true })
  await member.event('state', event => event.state.players.find(player => player.id === participant.user.id)?.muted === true)
  voter.send({ type: 'chat', text: '不会发送' })
  assert.match((await voter.event('error')).message, /禁言/)
  admin.send({ type: 'host-mute', target: participant.user.id, muted: false })
  await member.event('state', event => event.state.players.find(player => player.id === participant.user.id)?.muted === false)

  lobby.send({ type: 'wordbank', category: '动物', wordSource: 'default', privateWords: [] })
  await member.event('state', event => event.state.wordbank?.category === '动物')
  admin.send({ type: 'wordbank', category: '全部', wordSource: 'private', privateWords: [{ word: '原有词库', aliases: [] }] })
  await member.event('state', event => event.state.wordbank?.wordSource === 'private' && event.state.wordbank.privateWordCount === 1)

  member.send({ type: 'wordbank', category: '全部', wordSource: 'private', privateWords: [{ word: '重复', aliases: [' 重复 '] }] })
  assert.match((await member.event('error')).message, /重复/)
  member.send({ type: 'vote', action: 'wordbank' })
  assert.match((await member.event('error')).message, /词库投票/)
  const proposal = ['星星', '银河', '彩虹', '月亮'].map(word => ({ word, aliases: [] }))
  member.send({ type: 'wordbank', category: '全部', wordSource: 'private', privateWords: proposal })
  const pending = (await lobby.event('state', event => event.state.vote?.kind === 'wordbank')).state
  assert.deepEqual(pending.vote?.wordbank, { category: '全部', wordSource: 'private', privateWordCount: 4 })
  assert.equal(pending.vote?.needed, 3)
  assert.equal(pending.wordbank?.privateWordCount, 1)
  assert.doesNotMatch(JSON.stringify(pending), /星星|银河|原有词库/)
  member.send({ type: 'vote', kind: 'wordbank' })
  voter.send({ type: 'vote', action: 'wordbank' })
  const twoVotes = (await lobby.event('state', event => event.state.vote?.kind === 'wordbank' && event.state.vote.voters.length === 2)).state
  assert.equal(twoVotes.wordbank?.privateWordCount, 1)
  lobby.send({ type: 'vote', action: 'wordbank' })
  await member.event('state', event => event.state.wordbank?.privateWordCount === 4 && event.state.vote === null)
  const accepted = await request<{ config: { privateWords: typeof proposal } }>(host.origin, configPath, { cookie: adminCookie })
  assert.deepEqual(accepted.data.config.privateWords, proposal)

  lobby.send({ type: 'start' })
  const choosing = (await lobby.event('state', event => event.state.phase === 'choosing')).state
  const futureWords = ['蜻蜓', '鲤鱼', '丹顶鹤', '小熊猫'].map(word => ({ word, aliases: [] }))
  member.send({ type: 'wordbank', category: '自定义', wordSource: 'private', privateWords: futureWords })
  await voter.event('state', event => event.state.vote?.wordbank?.category === '自定义')
  voter.send({ type: 'vote', action: 'wordbank' })
  admin.send({ type: 'vote', action: 'wordbank' })
  const updated = (await lobby.event('state', event => event.state.wordbank?.category === '自定义')).state
  assert.deepEqual(updated.choices, choosing.choices)
  assert.equal(updated.choiceSetId, choosing.choiceSetId)
  assert.equal(updated.deadline, choosing.deadline)
  assert.equal(updated.vote, null)
  lobby.send({ type: 'choose', index: 3, choiceSetId: choosing.choiceSetId })
  const oldAnswer = (await lobby.event('state', event => event.state.phase === 'drawing')).state.prompt
  assert.equal(oldAnswer, choosing.choices?.[3])
  admin.send({ type: 'host-round-action', action: 'reroll' })
  const reveal = (await member.event('state', event => event.state.phase === 'reveal')).state
  assert.equal(reveal.reveal?.answer, oldAnswer)
  assert.equal(reveal.deadline! - Date.now(), 5000)
  t.mock.timers.setTime(reveal.deadline!)
  const newChoices = (await lobby.event('state', event => event.state.phase === 'choosing' &&
    event.state.choiceSetId! > choosing.choiceSetId!)).state
  assert.deepEqual(new Set(newChoices.choices), new Set(futureWords.map(word => word.word)))
  lobby.send({ type: 'host-round-action', action: 'end' })
  await admin.event('state', event => event.state.phase === 'finished')

  lobby.send({ type: 'host-kick', target: participant.user.id })
  assert.match((await voter.event('closed')).message, /房主移出/)
  const removed = await request(host.origin, '/api/rooms/verify', { cookie: participant.cookie, body: { code: room } })
  assert.equal(removed.response.status, 403)
  admin.send({ type: 'host-kick', target: owner.user.id })
  assert.match((await lobby.event('closed')).message, /管理员移出/)
  await member.event('state', event => event.state.host === proposer.user.id && event.state.canModerate === true)
})

test('solo practice choices prefer fresh words and reuse excluded entries only in a small bank', async t => {
  const setupToken = 'solo-practice-test-setup-token'
  const host = await startHost(':memory:', 'dist/site', { setupToken })
  t.after(() => host.close())
  const admin = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'practice_admin', password: 'test-admin-password', token: setupToken },
  })
  const category = '候选测试'
  const words = ['狸花猫', '橘猫', '三花猫', '虎斑猫', '黑猫', '白猫']
  const seeded = await request(host.origin, '/api/admin/action', {
    cookie: sessionCookie(admin.response),
    body: { type: 'word-batch-add', entries: words.map(word => ({ word, category })) },
  })
  assert.equal(seeded.response.status, 200)
  const choices = new URLSearchParams({ category, rounds: '4', choices: '1' })
  for (const word of words.slice(0, 4)) choices.append('exclude', word)
  const fresh = await request<{ words: string[] }>(host.origin, '/api/practice?' + choices)
  assert.equal(fresh.response.status, 200)
  assert.deepEqual(new Set(fresh.data.words.slice(0, 2)), new Set(words.slice(4)))
  assert.equal(new Set(fresh.data.words).size, 4)
  choices.set('rounds', '12')
  const distinct = await request<{ words: string[] }>(host.origin, '/api/practice?' + choices)
  assert.equal(distinct.data.words.length, 6)
  assert.deepEqual(new Set(distinct.data.words), new Set(words))
  choices.delete('choices')
  choices.delete('exclude')
  const legacy = await request<{ words: string[] }>(host.origin, '/api/practice?' + choices)
  assert.equal(legacy.data.words.length, 12)
})

test('logs into a case-sensitive Dart account and upgrades its password record', { timeout: 5000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-legacy-login-'))
  const database = join(folder, 'web.sqlite')
  await provisionAdmin(database, 'login-admin', 'test-admin-password')
  const legacyId = randomUUID()
  const lowerId = randomUUID()
  const salt = '0123456789abcdef0123456789abcdef'
  const record = (password: string) => 'dart-sha256:' + salt + ':' +
    createHash('sha256').update(salt + ':' + password).digest('hex')
  {
    const db = new DatabaseSync(database)
    try {
      const insert = db.prepare("INSERT INTO accounts(id, name, username, password, role) VALUES (?, ?, ?, ?, 'member')")
      insert.run(legacyId, '旧用户名', '雨猫Alpha', record('密碼AB'))
      insert.run(lowerId, '同名小写', '雨猫alpha', record('different'))
    } finally { db.close() }
  }

  const host = await startHost(database, folder)
  t.after(async () => {
    await host.close()
    await rm(folder, { recursive: true, force: true })
  })
  const legacy = { username: ' 雨猫Alpha ', password: '密碼AB' }
  const rejected = await request(host.origin, '/api/auth/login', { body: { ...legacy, password: 'different' } })
  assert.equal(rejected.response.status, 401)
  const accepted = await request<{ user: User }>(host.origin, '/api/auth/login', { body: legacy })
  assert.equal(accepted.response.status, 200)
  assert.equal(accepted.data.user.id, legacyId)
  {
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      assert.match(String(db.prepare('SELECT password FROM accounts WHERE id = ?').get(legacyId)?.password), /^[a-f0-9]{32}:[a-f0-9]{128}$/)
    } finally { db.close() }
  }
  const changed = await request(host.origin, '/api/user/change-password', {
    cookie: sessionCookie(accepted.response),
    body: { current: legacy.password, replacement: 'upgraded-password' },
  })
  assert.equal(changed.response.status, 200)
  assert.equal((await request(host.origin, '/api/auth/login', { body: legacy })).response.status, 401)
  assert.equal((await request(host.origin, '/api/auth/login', {
    body: { username: legacy.username, password: 'upgraded-password' },
  })).response.status, 200)
})

test('uploads private solo reviews, retains featured art, and exports only review metadata', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-solo-review-'))
  const database = join(dir, 'web.sqlite')
  await provisionAdmin(database, 'studio-admin', 'test-admin-password')
  const host = await startHost(database, dir)
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })
  const artist = await guest(host.origin, '画家')
  const stranger = await guest(host.origin, '访客')
  const admin = await request(host.origin, '/api/auth/login', {
    body: { username: 'studio-admin', password: 'test-admin-password' },
  })
  const adminCookie = sessionCookie(admin.response)
  const cap = { maxRooms: 100, maxCloudReviews: 50, maxSoloCloudReviews: 1, maxLocalReviews: 20,
    showRooms: true, showFeatured: true, historyRetentionDays: 1 }
  assert.equal((await request(host.origin, '/api/admin/settings', { cookie: adminCookie, body: cap })).response.status, 200)
  const mark = { id: randomUUID(), owner: stranger.user.id, pen: { brush: 'round', color: '#102030', width: 4 }, points: [[.2, .3, .4]], complete: true }
  const body = { title: '单人画', answer: '山峰', marks: reviewMarks(mark) }
  assert.equal((await request(host.origin, '/api/reviews', { body })).response.status, 401)
  assert.equal((await request(host.origin, '/api/reviews', {
    cookie: artist.cookie, body: { ...body, marks: [mark, mark, ...body.marks.slice(2)] },
  })).response.status, 400)
  const upload = () => request<{ review: Review }>(host.origin, '/api/reviews', { cookie: artist.cookie, body })
  const first = await upload()
  assert.equal(first.response.status, 201)
  assert.equal(first.data.review.mode, 'solo')
  const firstId = first.data.review.id
  const read = await request<{ review: Review & { marks: Mark[] } }>(host.origin, '/api/reviews/' + firstId, { cookie: artist.cookie })
  assert.equal(read.data.review.marks[0].owner, artist.user.id)
  assert.equal((await request(host.origin, '/api/reviews/' + firstId, { cookie: stranger.cookie })).response.status, 404)
  await request(host.origin, '/api/admin/action', { cookie: adminCookie, body: { type: 'feature', id: firstId, enabled: true } })
  const second = await upload()
  const third = await upload()
  const db = new DatabaseSync(database)
  try {
    db.prepare('UPDATE web_reviews SET createdAt = ? WHERE id IN (?, ?)')
      .run(Date.now() - 2 * 86_400_000, firstId, second.data.review.id)
  } finally { db.close() }
  assert.equal((await request(host.origin, '/api/admin/settings', { cookie: adminCookie, body: cap })).response.status, 200)
  assert.equal((await request(host.origin, '/api/reviews/' + firstId)).response.status, 200)
  assert.equal((await request(host.origin, '/api/reviews/' + second.data.review.id, { cookie: artist.cookie })).response.status, 404)
  assert.equal((await request(host.origin, '/api/reviews/' + third.data.review.id, { cookie: artist.cookie })).response.status, 200)
  const stats = await request<{ soloReviews: number }>(host.origin, '/api/admin/overview', { cookie: adminCookie })
  assert.equal(stats.data.soloReviews, 2)
  const snapshot = await request<{ reviews: Record<string, unknown>[]; settings: object }>(host.origin, '/api/admin/data/export', { cookie: adminCookie })
  assert.deepEqual(snapshot.data.settings, { ...cap, guestCleanupEnabled: true, guestRetentionDays: 30 })
  assert(snapshot.data.reviews.every(review => !('marks' in review) && !('answer' in review)))
})

test('verifies an email with a private, single-use code for the bound address', { timeout: 5000 }, async t => {
  const delivered: { email: string; token: string }[] = []
  const host = await startHost(':memory:', 'dist/site', {
    async deliverVerification(email, token) { delivered.push({ email, token }) },
  })
  t.after(() => host.close())
  const registered = await request(host.origin, '/api/auth/register', {
    body: { name: '邮件测试', username: 'verify-user', password: 'test-email-password' },
  })
  const cookie = sessionCookie(registered.response)
  const bindEmail = (email: string) => request(host.origin, '/api/user/bind-email', {
    cookie, body: { email, current: 'test-email-password' },
  })
  const sendCode = () => request(host.origin, '/api/user/request-email-verification', { cookie, body: {} })
  const verify = (token: string) => request<{ email: string; verified: boolean }>(host.origin, '/api/user/verify-email', { cookie, body: { token } })
  await bindEmail('old@example.test')
  const sent = await sendCode()
  assert.deepEqual(sent.data, { ok: true })
  assert.equal(delivered[0].email, 'old@example.test')
  await bindEmail('new@example.test')
  await bindEmail('old@example.test')
  assert.equal((await verify(delivered[0].token)).response.status, 400)
  await sendCode()
  assert.deepEqual((await verify(delivered[1].token)).data, { email: 'old@example.test', verified: true })
  assert.equal((await verify(delivered[1].token)).response.status, 400)
})

test('changes the login name and resets the password only through a verified inbox', { timeout: 10_000 }, async t => {
  const email = 'recovery@example.test'
  const current = 'fixture-password'
  const replacement = 'fixture-new-password'
  let verification: { email: string; token: string } | undefined
  const fixtureCode = Promise.withResolvers<{ email: string; token: string }>()
  const host = await startHost(':memory:', 'dist/site', {
    async deliverVerification(address, token) { verification = { email: address, token } },
    async deliverPasswordReset(address, token) { fixtureCode.resolve({ email: address, token }) },
  })
  t.after(() => host.close())
  const auth = <T>(action: string, body: object) => request<T>(host.origin, '/api/auth/' + action, { body })
  const created = await auth<{ user: User }>('register', { name: '猫咪', username: 'old-cat', password: current })
  const cookie = sessionCookie(created.response)
  const account = <T>(action: string, body?: object) => request<T>(host.origin, '/api/user/' + action, { cookie, body })
  const profile = () => account<{ username: string }>('profile')
  assert.equal((await profile()).data.username, 'old-cat')
  assert.equal((await account('change-username', { current: 'wrong', username: 'new-cat' })).response.status, 403)
  await auth('register', { name: '另一只猫', username: 'taken-cat', password: current })
  assert.equal((await account('change-username', { current, username: 'Taken-Cat' })).response.status, 409)
  assert.deepEqual((await account('change-username', { current, username: ' New-Cat ' })).data, { username: 'new-cat' })
  assert.equal((await profile()).data.username, 'new-cat')
  assert.equal((await auth('login', { username: 'old-cat', password: current })).response.status, 401)

  assert.equal((await account('bind-email', { email, current: 'wrong' })).response.status, 403)
  assert.equal((await account('bind-email', { email, current })).response.status, 200)
  const unknown = await auth('request-password-reset', { email: 'unknown@example.test' })
  assert.deepEqual(unknown.data, { ok: true })
  assert.deepEqual((await auth('request-password-reset', { email })).data, unknown.data)
  await account('request-email-verification', {})
  assert.equal(verification?.email, email)
  assert.equal((await account('verify-email', { token: verification?.token })).response.status, 200)

  const ws = await openSocket(t, host.origin, cookie)
  const disconnected = once(ws.ws, 'close')
  assert.deepEqual((await auth('request-password-reset', { email: ' RECOVERY@example.test ' })).data, unknown.data)
  const reset = await fixtureCode.promise
  assert.equal(reset.email, email)
  assert.notEqual(reset.token, verification?.token)
  const outcome = await Promise.all([
    auth('reset-password', { ...reset, replacement }),
    auth('reset-password', { ...reset, replacement }),
  ])
  assert.deepEqual(outcome.map(result => result.response.status).sort(), [200, 400])
  assert.equal((await disconnected)[0], 4003)
  assert.equal((await profile()).response.status, 401)
  assert.equal((await auth('login', { username: 'new-cat', password: current })).response.status, 401)
  const signedIn = await auth<{ user: User }>('login', { username: 'new-cat', password: replacement })
  assert.equal(signedIn.data.user.id, created.data.user.id)
  assert.equal(signedIn.data.user.name, '猫咪')
})

test('discards password reset codes after inbox rebinding, password change and expiry', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'moewdoodle-recovery-'))
  const database = join(folder, 'web.sqlite')
  const store = new Store(database)
  t.after(async () => {
    store.close()
    await rm(folder, { recursive: true, force: true })
  })
  const email = 'original@example.test'
  const initialPassword = 'fixture-password'
  const { id } = await store.createUser('猫咪', 'original-cat', initialPassword)
  assert(store.bindEmail(id, email))
  assert(store.setEmailVerification(id, true))
  const beforeRebind = store.startPasswordReset(email)
  assert(beforeRebind)
  assert(store.bindEmail(id, 'updated@example.test'))
  assert(store.bindEmail(id, email))
  assert(store.setEmailVerification(id, true))
  assert.equal(await store.resetPassword(email, beforeRebind.token, 'fixture-new-password'), undefined)

  const beforeChange = store.startPasswordReset(email)
  assert(beforeChange)
  assert(await store.changePassword(id, initialPassword, 'fixture-changed-password'))
  assert.equal(await store.resetPassword(email, beforeChange.token, 'fixture-new-password'), undefined)

  const expired = store.startPasswordReset(email)
  assert(expired)
  const db = new DatabaseSync(database)
  try {
    db.prepare('UPDATE password_resets SET expires = 0 WHERE account = ?').run(id)
  } finally {
    db.close()
  }
  assert.equal(await store.resetPassword(email, expired.token, 'fixture-new-password'), undefined)
  assert.equal((await store.login('original-cat', 'fixture-changed-password'))?.id, id)
})

test('awards 2 points for half-match and completes to 5 points for full or near-match', async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const artistUser = await guest(host.origin, '画手')
  const guesserUser = await guest(host.origin, '猜词人')
  const artist = await openSocket(t, host.origin, artistUser.cookie)
  const guesser = await openSocket(t, host.origin, guesserUser.cookie)

  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: artistUser.cookie,
    body: {
      title: '计分测试', mode: 'guess', capacity: 4, rounds: 1, seconds: 45,
      wordSource: 'private', privateWords: [{ word: '长颈鹿', aliases: ['麒麟鹿'] }],
    },
  })).data.room
  artist.send({ type: 'join', room: room.id, password: '' })
  guesser.send({ type: 'join', room: room.id, password: '' })
  await artist.event('state', event => event.state.players.filter(p => p.online).length === 2)
  artist.send({ type: 'start' })
  await selectRoomWord(artist)
  await Promise.all([
    artist.event('state', event => event.state.phase === 'drawing'),
    guesser.event('state', event => event.state.phase === 'drawing'),
  ])

  // 猜出“长颈”（命中 2/3 字 >= 一半），获得 2 分
  guesser.send({ type: 'chat', text: '长颈' })
  const halfState = await guesser.event('state', event => event.state.players.some(p => p.score === 2))
  assert.equal(halfState.state.players.find(p => p.id === guesserUser.user.id)?.score, 2)

  // 再次猜半对不重复加分
  guesser.send({ type: 'chat', text: '颈鹿' })
  await guesser.event('guess-feedback', event => event.feedback === 'close')

  // 补全猜对（或相近词），补 +3 分至满分 5 分，画师得 3 分
  guesser.send({ type: 'chat', text: '长颈鹿' })
  const reveal = await guesser.event('state', event => event.state.phase === 'reveal')
  assert.equal(reveal.state.players.find(p => p.id === guesserUser.user.id)?.score, 5)
  assert.equal(reveal.state.players.find(p => p.id === artistUser.user.id)?.score, 3)
})

test('keeps gallery submission reason private to admin and publishes when featured', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'admin1', password: 'admin-password', token },
  })
  assert.equal(adminRes.response.status, 200)
  const adminCookie = sessionCookie(adminRes.response)
  const authorRes = await request(host.origin, '/api/auth/register', {
    body: { name: '小画家', username: 'painter1', password: 'painter-password' },
  })
  const authorCookie = sessionCookie(authorRes.response)

  const submitRes = await request<{ review: Review }>(host.origin, '/api/reviews/submit', {
    cookie: authorCookie,
    body: {
      title: '星空下的猫',
      reason: '这是我的秘密投稿理由',
      answer: '小猫',
      marks: reviewMarks({ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.1, 0.2, 0.5]], complete: true }),
    },
  })
  assert.equal(submitRes.response.status, 201)
  const reviewId = submitRes.data.review.id

  // 未投稿且未精选的普通云端复盘不应出现在管理后台“历史与精选”列表中
  const ordinaryRes = await request<{ review: Review }>(host.origin, '/api/reviews', {
    cookie: authorCookie,
    body: {
      title: '普通本地同步复盘',
      answer: '苹果',
      marks: reviewMarks({ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.2, 0.3, 0.5]], complete: true }),
    },
  })
  assert.equal(ordinaryRes.response.status, 201)
  const ordinaryId = ordinaryRes.data.review.id

  // 公开画廊此时不应包含未精选投稿
  const beforeFeatured = await request<{ reviews: Review[] }>(host.origin, '/api/reviews?featured=1')
  assert.equal(beforeFeatured.data.reviews.length, 0)

  // 管理员可见投稿标记与原因，且不包含普通未投稿/未精选复盘
  const adminOverview = await request<{ reviews: (Review & { submissionReason?: string; submitted?: number })[] }>(
    host.origin, '/api/admin', { cookie: adminCookie },
  )
  const item = adminOverview.data.reviews.find(r => r.id === reviewId)
  assert.equal(item?.submitted, 1)
  assert.equal(item?.submissionReason, '这是我的秘密投稿理由')
  assert.equal(adminOverview.data.reviews.some(r => r.id === ordinaryId), false)

  // 批量同意精选与批量取消精选
  const batchFeatureRes = await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'review-batch-feature', ids: [reviewId], enabled: true },
  })
  assert.equal(batchFeatureRes.response.status, 200)

  // 设为精选后公开可见，且不泄露 submissionReason
  const afterFeatured = await request<{ reviews: (Review & { submissionReason?: string })[] }>(
    host.origin, '/api/reviews?featured=1',
  )
  assert.equal(afterFeatured.data.reviews.length, 1)
  assert.equal(afterFeatured.data.reviews[0].title, '星空下的猫')
  assert.equal(afterFeatured.data.reviews[0].submissionReason, undefined)

  // 批量词库增删接口
  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'word-batch-add', entries: [{ category: '测试类', word: '测试词一', aliases: ['同义一'] }] },
  })
  const afterAdd = await request<{ words: { id: number; word: string }[] }>(host.origin, '/api/admin', { cookie: adminCookie })
  const added = afterAdd.data.words.find(w => w.word === '测试词一')
  assert(added)
  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'word-batch-remove', ids: [added.id] },
  })
})

test('persists user profile settings and supports gallery tags, likes, views, and sorting', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'admin1', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)
  const userRes = await request(host.origin, '/api/auth/register', {
    body: { name: '画师甲', username: 'artist_a', password: 'artist-password' },
  })
  const userCookie = sessionCookie(userRes.response)

  // 更新用户 Profile
  const updateProfile = await request<{ profile: { name: string; bio: string; avatarEmoji: string; avatarColor: string; favoriteBrush: string; showOnline: boolean } }>(
    host.origin, '/api/profile',
    {
      cookie: userCookie,
      body: { name: '喵画师', bio: '喜欢动漫与素描', avatarEmoji: '🎨', avatarColor: '#ec4899', favoriteBrush: 'calligraphy', showOnline: false },
    },
  )
  assert.equal(updateProfile.response.status, 200)
  assert.equal(updateProfile.data.profile.name, '喵画师')
  assert.equal(updateProfile.data.profile.bio, '喜欢动漫与素描')
  assert.equal(updateProfile.data.profile.favoriteBrush, 'calligraphy')
  assert.equal(updateProfile.data.profile.showOnline, false)

  // 投稿两幅带不同标签的作品并设为精选
  const marks = reviewMarks({ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.1, 0.2, 0.5]], complete: true })
  const sub1 = await request<{ review: Review }>(host.origin, '/api/reviews/submit', {
    cookie: userCookie,
    body: { title: '动漫少女', reason: '练习', answer: '少女', marks, tags: ['动漫', '素描'] },
  })
  const sub2 = await request<{ review: Review }>(host.origin, '/api/reviews/submit', {
    cookie: userCookie,
    body: { title: '大西瓜', reason: '水果', answer: '西瓜', marks, tags: ['水果'] },
  })
  const id1 = sub1.data.review.id
  const id2 = sub2.data.review.id

  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'review-batch-feature', ids: [id1, id2], enabled: true },
  })

  // 点赞 id2 与增加 id1 浏览量
  const likeRes = await request<{ likes: number; liked: boolean }>(host.origin, `/api/reviews/${id2}/like`, { cookie: userCookie, body: {} })
  assert.equal(likeRes.response.status, 200)
  assert.equal(likeRes.data.likes, 1)
  assert.equal(likeRes.data.liked, true)

  await request(host.origin, `/api/reviews/${id1}?view=1`)
  await request(host.origin, `/api/reviews/${id1}?view=1`)

  // 按点赞最多排序
  const byLikes = await request<{ reviews: Review[] }>(host.origin, '/api/reviews?featured=1&sort=likes')
  assert.equal(byLikes.data.reviews[0].id, id2)

  // 按浏览最多排序
  const byViews = await request<{ reviews: Review[] }>(host.origin, '/api/reviews?featured=1&sort=views')
  assert.equal(byViews.data.reviews[0].id, id1)
  assert.equal(byViews.data.reviews[0].views, 2)

  // 按标签筛选
  const byTag = await request<{ reviews: Review[] }>(host.origin, `/api/reviews?featured=1&tag=${encodeURIComponent('动漫')}`)
  assert.equal(byTag.data.reviews.length, 1)
  assert.equal(byTag.data.reviews[0].id, id1)
})

test('supports >16KB review submissions, preserves mode, enforces rate limit, and keeps recent ordinary saves', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'admin_m1_1', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)
  assert.equal((await request(host.origin, '/api/admin/settings', {
    cookie: adminCookie,
    body: { maxRooms: 100, maxCloudReviews: 50, maxSoloCloudReviews: 1, maxLocalReviews: 20, showRooms: true, showFeatured: true },
  })).response.status, 200)

  const authorRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '长画师', username: 'large_artist', password: 'artist-password' },
  })
  assert.equal(authorRes.response.status, 200)
  const authorCookie = sessionCookie(authorRes.response)
  const authorId = authorRes.data.user.id

  // 构造超过 16 KB 的大画作载荷（30 条笔画 * 50 个点）
  const densePoints = Array.from({ length: 50 }, (_, index) => [Number((index / 50).toFixed(4)), 0.5, 0.7] as const)
  const largeMarks = Array.from({ length: 30 }, () => ({
    id: randomUUID(),
    pen: { brush: 'round', color: '#112233', width: 5 },
    points: densePoints,
    complete: true as const,
  }))
  const payload = {
    title: '超大画布投稿',
    reason: '测试超过16KB正文限制',
    answer: '星空',
    marks: largeMarks,
    tags: ['风景'],
    mode: 'guess',
  }
  assert(Buffer.byteLength(JSON.stringify(payload), 'utf8') > 16_384)
  assert.equal((await request(host.origin, '/api/reviews/submit', { body: payload })).response.status, 401)

  const multiSubmit = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: authorCookie,
    body: payload,
  })
  assert.equal(multiSubmit.response.status, 201)
  assert.equal(multiSubmit.data.review.mode, 'guess')
  assert.equal(multiSubmit.data.review.authorId, authorId)
  assert.equal(multiSubmit.data.review.markCount, 30)

  const soloSubmit = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: authorCookie,
    body: {
      title: '待审单人投稿',
      reason: '不应被自动裁剪',
      answer: '小猫',
      marks: largeMarks.slice(0, 5),
      tags: ['萌宠'],
    },
  })
  assert.equal(soloSubmit.response.status, 201)
  assert.equal(soloSubmit.data.review.mode, 'solo')

  // 旧保存数量设置不影响未过期的普通画作或待审投稿。
  for (let i = 0; i < 3; i++) {
    const saved = await request(host.origin, '/api/reviews', {
      cookie: authorCookie,
      body: { title: `草稿-${i}`, answer: null, marks: largeMarks.slice(0, 5) },
    })
    assert.equal(saved.response.status, 201)
  }
  const mine = await request<{ reviews: ReviewSummary[]; total: number }>(host.origin, '/api/reviews?mine=1', { cookie: authorCookie })
  assert.equal(mine.response.status, 200)
  assert(mine.data.reviews.some(r => r.id === soloSubmit.data.review.id && r.submitted === 1))
  const overview = await request<{ soloReviews: number; multiReviews: number }>(host.origin, '/api/admin/overview', { cookie: adminCookie })
  assert.equal(overview.data.multiReviews, 1)
  assert.equal(overview.data.soloReviews, 4)

  // 验证每用户 15 次/分钟投稿限流（已提交 2 次，再提交 13 次后第 16 次应返回 429）
  for (let i = 0; i < 13; i++) {
    const res = await request(host.origin, '/api/reviews/submit', {
      cookie: authorCookie,
      body: { title: `限流测试-${i}`, reason: 'ok', answer: null, marks: largeMarks.slice(0, 5) },
    })
    assert.equal(res.response.status, 201)
  }
  const rateLimited = await request(host.origin, '/api/reviews/submit', {
    cookie: authorCookie,
    body: { title: '超出限流', reason: 'too many', answer: null, marks: largeMarks.slice(0, 5) },
  })
  assert.equal(rateLimited.response.status, 429)
})

test('filters gallery in SQLite across >60 rows with escaped LIKE, authorId, and offset pagination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-gallery-sql-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))

  const seedStore = new Store(database)
  const alice = await seedStore.createUser('爱丽丝', 'alice_sql', 'alice-password')
  const bob = await seedStore.createUser('鲍勃', 'bob_sql', 'bob-password')
  const baseMark: Mark = { id: randomUUID(), owner: bob.id, pen: { brush: 'round', color: '#111111', width: 4 }, points: [[0.2, 0.2, 0.8]], complete: true }
  // 3 条较早的鲍勃动漫作品（包含 LIKE 通配符字符 _ 和 %）
  for (let i = 1; i <= 3; i++) {
    const saved = seedStore.saveReview(`星辰_100%#${i}`, '银河', [{ ...baseMark, id: randomUUID() }], [bob.id], {
      mode: 'solo', author: bob.name, authorId: bob.id, submitted: 1, tags: ['动漫'],
    })!
    seedStore.featureReview(saved.id, true)
    if (i === 2) seedStore.toggleReviewLike(saved.id, alice.id)
    if (i === 3) seedStore.incrementReviewViews(saved.id)
  }
  // 62 条较新的爱丽丝日常作品，使鲍勃作品落在第 60 行之后
  for (let i = 1; i <= 62; i++) {
    const saved = seedStore.saveReview(`日常画作-${i}`, '咖啡', [{ ...baseMark, id: randomUUID(), owner: alice.id }], [alice.id], {
      mode: 'solo', author: alice.name, authorId: alice.id, submitted: 1, tags: ['日常'],
    })!
    seedStore.featureReview(saved.id, true)
  }
  seedStore.close()

  const host = await startHost(database, dir)
  t.after(() => host.close())

  // 标签筛选应在 SQL 中先过滤再分页，不能被 60 行截断
  const byTag = await request<{ reviews: ReviewSummary[]; total: number; hasMore: boolean }>(
    host.origin, `/api/reviews?featured=1&tag=${encodeURIComponent('动漫')}`,
  )
  assert.equal(byTag.response.status, 200)
  assert.equal(byTag.data.total, 3)
  assert.equal(byTag.data.hasMore, false)
  assert.equal(byTag.data.reviews.length, 3)

  // 关键字 q 应对 % 和 _ 做字面量转义，不能把星辰_100% 匹配到日常画作
  const byEscapedQ = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, `/api/reviews?featured=1&q=${encodeURIComponent('星辰_100%')}`,
  )
  assert.equal(byEscapedQ.data.total, 3)
  assert.equal(byEscapedQ.data.reviews.length, 3)

  // authorId 精确筛选 + offset/limit 分页
  const byAuthor = await request<{ reviews: ReviewSummary[]; total: number; hasMore: boolean }>(
    host.origin, `/api/reviews?featured=1&authorId=${bob.id}&sort=likes`,
  )
  assert.equal(byAuthor.data.total, 3)
  assert.equal(byAuthor.data.reviews[0].title, '星辰_100%#2')

  const page1 = await request<{ reviews: ReviewSummary[]; total: number; hasMore: boolean }>(
    host.origin, '/api/reviews?featured=1&offset=0&limit=24&before=',
  )
  assert.equal(page1.response.status, 200)
  assert.equal(page1.data.total, 65)
  assert.equal(page1.data.hasMore, true)
  assert.equal(page1.data.reviews.length, 24)

  const page3 = await request<{ reviews: ReviewSummary[]; total: number; hasMore: boolean }>(
    host.origin, '/api/reviews?featured=1&offset=48&limit=24',
  )
  assert.equal(page3.data.total, 65)
  assert.equal(page3.data.hasMore, false)
  assert.equal(page3.data.reviews.length, 17)

  const invalidLimit = await request(host.origin, '/api/reviews?featured=1&limit=61')
  assert.equal(invalidLimit.response.status, 400)
})

test('filters all owned cloud works before pagination and scopes history search to title and answer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-mine-filters-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seed = new Store(database)
  const owner = await seed.createUser('作者词', 'owned_works', 'test-member-password')
  const other = await seed.createUser('另一位画师', 'other_works', 'test-member-password')
  const save = (title: string, answer: string | null, user: User, submitted: number) => {
    const marks: Mark[] = [{
      id: randomUUID(), owner: user.id, pen: { brush: 'round', color: '#111111', width: 4 },
      points: [[0.2, 0.2, 0.8]], complete: true,
    }]
    const review = seed.saveReview(title, answer, marks, [user.id], {
      mode: 'solo', author: user.name, authorId: user.id, submitted,
    })
    assert(review)
    return review.id
  }
  const savedId = save('保存的旧稿', '星辰_100%', owner, 0)
  const firstPendingId = save('星辰_100%', null, owner, 1)
  const featuredId = save('精选作品', null, owner, 1)
  seed.featureReview(featuredId, true)
  save('星辰_100%', null, other, 1)
  for (let i = 1; i <= 61; i++) {
    save(`星辰X100Y ${i}`, null, owner, 1)
  }
  seed.close()

  const host = await startHost(database, dir)
  t.after(() => host.close())
  const login = await request(host.origin, '/api/auth/login', {
    body: { username: 'owned_works', password: 'test-member-password' },
  })
  assert.equal(login.response.status, 200)
  const cookie = sessionCookie(login.response)
  const works = (query: string, authenticated = true) => request<{ reviews: ReviewSummary[]; total: number; hasMore: boolean }>(
    host.origin, '/api/reviews?' + query, authenticated ? { cookie } : {},
  )
  assert.equal((await works('mine=1&status=pending', false)).response.status, 401)
  assert.equal((await works('mine=1&status=invalid')).response.status, 400)
  assert.equal((await works('mine=1')).data.total, 64)
  const pending = (await works('mine=1&status=pending&limit=1&offset=61')).data
  assert.equal(pending.total, 62)
  assert.equal(pending.hasMore, false)
  assert.deepEqual(pending.reviews.map(review => review.id), [firstPendingId])
  const keyword = encodeURIComponent('星辰_100%')
  const saved = (await works(`mine=1&status=saved&limit=1&q=${keyword}`)).data
  assert.equal(saved.total, 1)
  assert.deepEqual(saved.reviews.map(review => review.id), [savedId])
  const exactPending = (await works(`mine=1&status=pending&limit=1&q=${keyword}`)).data
  assert.equal(exactPending.total, 1)
  assert.deepEqual(exactPending.reviews.map(review => review.id), [firstPendingId])
  const featured = (await works('mine=1&status=featured')).data
  assert.equal(featured.total, 1)
  assert.deepEqual(featured.reviews.map(review => review.id), [featuredId])
  const author = encodeURIComponent(owner.name)
  assert.equal((await works(`featured=1&q=${author}`, false)).data.total, 1)
  assert.equal((await works(`featured=1&q=${author}&searchFields=title-answer`, false)).data.total, 0)
  assert.equal((await works('featured=1&status=pending', false)).data.total, 1)
  assert.equal((await works(`mine=1&q=${keyword}&searchFields=title-answer`)).data.total, 2)
})

test('manages drawing activities, composes gallery periods, and persists explicit export counts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-13T12:00:00+08:00') })
  const directory = await mkdtemp(join(tmpdir(), 'moewdoodle-activities-'))
  const database = join(directory, 'web.sqlite')
  const setupToken = 'local-test-activity-setup-secret'
  let host = await startHost(database, directory, { setupToken })
  t.after(async () => {
    await host.close()
    await rm(directory, { recursive: true, force: true })
  })
  const admin = await request(host.origin, '/api/auth/setup-admin', {
    body: { token: setupToken, name: '管理员', username: 'activity_admin', password: 'test-admin-password' },
  })
  assert.equal(admin.response.status, 200)
  const cookie = sessionCookie(admin.response)
  const painter = await guest(host.origin, '活动画师')

  const create = (title: string, account = cookie) => request<{ activity: DrawingActivity }>(host.origin, '/api/admin/activities', {
    cookie: account, body: { title, description: '以此为主题创作' },
  })
  assert.equal((await create('普通玩家不能创建', painter.cookie)).response.status, 403)
  const first = await create('海边风景')
  const second = await create('街头猫咪')
  assert.equal(first.response.status, 201)
  assert.equal(second.response.status, 201)
  const activityId = first.data.activity.id
  const otherActivityId = second.data.activity.id
  const getHome = () => request<{ activities: FeaturedActivity[] }>(host.origin, '/api/home')
  assert.deepEqual((await getHome()).data.activities.map(activity => activity.id), [otherActivityId, activityId])

  const submitWork = (title: string, activity: number) => request<{ review: Review }>(host.origin, '/api/reviews/submit', {
    cookie: painter.cookie,
    body: {
      title, reason: '参赛', activityId: activity, tags: ['风景'],
      marks: reviewMarks({
        id: randomUUID(), owner: painter.user.id, pen: { brush: 'round', color: '#123456', width: 6 },
        points: [[0.3, 0.4, 1]], complete: true,
      }),
    },
  })
  assert.equal((await submitWork('未开放主题', 999_999)).response.status, 409)
  const today = await submitWork('今日画作', activityId)
  const yesterday = await submitWork('周内画作', activityId)
  const beforeWeek = await submitWork('月内画作', activityId)
  const beforeMonth = await submitWork('上个月画作', activityId)
  const other = await submitWork('另一个主题画作', otherActivityId)
  assert.equal(today.response.status, 201)
  assert.equal(today.data.review.activityTitle, '海边风景')

  const reviewId = today.data.review.id
  const record = (format: string, account?: string) => request<ReviewDownloads>(host.origin, `/api/reviews/${reviewId}/download`, {
    cookie: account, body: { format },
  })
  assert.equal((await record('png')).response.status, 404)
  const editAward = (award: string | null) => request(host.origin, `/api/admin/reviews/${reviewId}/award`, {
    cookie, method: 'PUT', body: { award },
  })
  assert.equal((await editAward('最佳作品')).response.status, 409)
  const pending = await request<{ reviews: Review[]; total: number }>(host.origin, `/api/admin/reviews?status=pending&activityId=${activityId}`, { cookie })
  assert.equal(pending.data.total, 4)
  assert(pending.data.reviews.every(review => review.activityId === activityId))

  const allIds = [today, yesterday, beforeWeek, beforeMonth, other].map(result => result.data.review.id)
  const featured = await request(host.origin, '/api/admin/action', { cookie, body: { type: 'review-batch-feature', enabled: true, ids: allIds } })
  assert.equal(featured.response.status, 200)
  const db = new DatabaseSync(database)
  try {
    const move = db.prepare('UPDATE web_reviews SET createdAt = ? WHERE id = ?')
    move.run(Date.parse('2026-08-13T00:00:00+08:00'), reviewId)
    move.run(Date.parse('2026-08-12T23:59:59+08:00'), yesterday.data.review.id)
    move.run(Date.parse('2026-08-09T23:59:59+08:00'), beforeWeek.data.review.id)
    move.run(Date.parse('2026-07-31T23:59:59+08:00'), beforeMonth.data.review.id)
  } finally {
    db.close()
  }
  for (const [period, total] of [['today', 1], ['week', 2], ['month', 3], ['all', 4]] as const) {
    const query = new URLSearchParams({ featured: '1', activityId: String(activityId), period, tag: '风景', limit: '1' })
    const filtered = await request<{ reviews: Review[]; total: number; hasMore: boolean }>(host.origin, '/api/reviews?' + query)
    assert.equal(filtered.response.status, 200)
    assert.equal(filtered.data.total, total)
    assert.equal(filtered.data.reviews[0].activityId, activityId)
    assert.equal(filtered.data.hasMore, total > 1)
  }
  assert.equal((await request(host.origin, '/api/reviews?featured=1&period=invalid')).response.status, 400)

  const detailPath = `/api/reviews/${reviewId}`
  const thumbnail = await request<{ review: ReviewDetail }>(host.origin, detailPath)
  const replay = await request<{ review: ReviewDetail }>(host.origin, detailPath + '?view=1')
  assert.equal(thumbnail.data.review.views, 0)
  assert.equal(replay.data.review.views, 1)
  assert.equal(replay.data.review.pngDownloads, 0)
  assert.equal(replay.data.review.pdfDownloads, 0)
  assert.equal((await record('svg')).response.status, 400)
  const downloads = await Promise.all([record('png'), record('png'), record('pdf')])
  assert(downloads.every(result => result.response.status === 200))
  assert.equal((await editAward('最佳作品')).response.status, 200)

  const archived = await request<{ activity: DrawingActivity }>(host.origin, `/api/admin/activities/${activityId}`, {
    cookie, method: 'PUT', body: { title: '海边风景', description: '已完成评选', active: false },
  })
  assert.equal(archived.data.activity.active, false)
  assert.equal((await submitWork('活动关闭后的投稿', activityId)).response.status, 409)
  await host.close()
  host = await startHost(database, directory)
  const restored = await request<{ review: ReviewDetail }>(host.origin, detailPath)
  assert.equal(restored.data.review.pngDownloads, 2)
  assert.equal(restored.data.review.pdfDownloads, 1)
  assert.equal(restored.data.review.activityAward, '最佳作品')
  const completed = (await getHome()).data.activities.find(activity => activity.id === activityId)
  assert.equal(completed?.active, false)
  assert.deepEqual(completed?.awards, [{
    id: reviewId, title: '今日画作', author: painter.user.name, authorId: painter.user.id, award: '最佳作品',
  }])
  assert.equal((await editAward(null)).response.status, 200)
  assert(!(await getHome()).data.activities.some(activity => activity.id === activityId))
  const catalog = await request<{ activities: DrawingActivity[] }>(host.origin, '/api/activities')
  assert(catalog.data.activities.some(activity => activity.id === activityId))
})

test('supports mine=1, enriched review detail with view increment, and owner-only unfeatured deletion', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'admin_m1_2', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)
  const aliceRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '原作者', username: 'alice_own', password: 'alice-password' },
  })
  const aliceCookie = sessionCookie(aliceRes.response)
  const bobRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '路人乙', username: 'bob_other', password: 'bob-password' },
  })
  const bobCookie = sessionCookie(bobRes.response)

  assert.equal((await request(host.origin, '/api/reviews?mine=1')).response.status, 401)

  const mkMark = (): Mark => ({ id: randomUUID(), owner: aliceRes.data.user.id, pen: { brush: 'pencil', color: '#223344', width: 5 }, points: [[0.3, 0.4, 0.6]], complete: true })
  const pending = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: aliceCookie,
    body: { title: '待撤回作品', reason: '私人投稿理由', answer: '月亮', marks: reviewMarks(mkMark()), tags: ['风景'] },
  })
  const featured = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: aliceCookie,
    body: { title: '已精选作品', reason: '另一条理由', answer: '太阳', marks: reviewMarks(mkMark()), tags: ['日常'] },
  })
  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'feature', id: featured.data.review.id, enabled: true },
  })

  // 改名后 mine=1 仍按 authorId 返回本人作品及投稿理由
  await request(host.origin, '/api/profile', { cookie: aliceCookie, body: { name: '改名后的作者' } })
  const mine = await request<{ reviews: ReviewSummary[]; total: number }>(host.origin, '/api/reviews?mine=1', { cookie: aliceCookie })
  assert.equal(mine.response.status, 200)
  assert.equal(mine.data.total, 2)
  assert.equal(mine.data.reviews.find(r => r.id === pending.data.review.id)?.submissionReason, '私人投稿理由')

  // 点赞并通过 GET /api/reviews/:id?view=1 验证立即递增 views 且对非作者隐藏 submissionReason
  await request(host.origin, `/api/reviews/${featured.data.review.id}/like`, { cookie: bobCookie, body: {} })
  const anonDetail = await request<{ review: ReviewDetail }>(host.origin, `/api/reviews/${featured.data.review.id}?view=1`)
  assert.equal(anonDetail.response.status, 200)
  assert.equal(anonDetail.data.review.views, 1)
  assert.equal(anonDetail.data.review.likes, 1)
  assert.deepEqual(anonDetail.data.review.tags, ['日常'])
  assert.equal(anonDetail.data.review.authorId, aliceRes.data.user.id)
  assert.equal(anonDetail.data.review.submitted, 1)
  assert.equal(anonDetail.data.review.submissionReason, undefined)

  const bobDetail = await request<{ review: ReviewDetail }>(host.origin, `/api/reviews/${featured.data.review.id}`, { cookie: bobCookie })
  assert.equal(bobDetail.data.review.liked, true)
  assert.equal(bobDetail.data.review.submissionReason, undefined)

  const ownerDetail = await request<{ review: ReviewDetail }>(host.origin, `/api/reviews/${featured.data.review.id}`, { cookie: aliceCookie })
  assert.equal(ownerDetail.data.review.submissionReason, '另一条理由')

  // DELETE /api/reviews/:id 权限与状态守卫
  assert.equal((await request(host.origin, `/api/reviews/${pending.data.review.id}`, { method: 'DELETE' })).response.status, 401)
  assert.equal((await request(host.origin, '/api/reviews/abc', { method: 'DELETE', cookie: aliceCookie })).response.status, 400)
  assert.equal((await request(host.origin, '/api/reviews/999999', { method: 'DELETE', cookie: aliceCookie })).response.status, 404)
  assert.equal((await request(host.origin, `/api/reviews/${pending.data.review.id}`, { method: 'DELETE', cookie: bobCookie })).response.status, 403)
  assert.equal((await request(host.origin, `/api/reviews/${featured.data.review.id}`, { method: 'DELETE', cookie: aliceCookie })).response.status, 403)

  // 给待撤回作品添加一条点赞后再撤回，确认级联清理且返回 200
  await request(host.origin, `/api/reviews/${pending.data.review.id}/like`, { cookie: aliceCookie, body: {} })
  const withdrawn = await request<{ ok: boolean }>(host.origin, `/api/reviews/${pending.data.review.id}`, {
    method: 'DELETE', cookie: aliceCookie,
  })
  assert.equal(withdrawn.response.status, 200)
  assert.equal(withdrawn.data.ok, true)
  assert.equal((await request(host.origin, `/api/reviews/${pending.data.review.id}`, { cookie: aliceCookie })).response.status, 404)
})

test('validates profile fields, syncs WS room members on profile update, enriches public profile and leaderboard', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'admin_m1_3', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)

  const aliceRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '画师A', username: 'artist_profile_a', password: 'artist-password' },
  })
  const aliceCookie = sessionCookie(aliceRes.response)
  const bobRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '猜手B', username: 'guesser_profile_b', password: 'guesser-password' },
  })
  const bobCookie = sessionCookie(bobRes.response)

  // 非法 website 和 favoriteBrush 必须返回 400
  assert.equal((await request(host.origin, '/api/profile', {
    cookie: aliceCookie, body: { website: 'javascript:alert(1)' },
  })).response.status, 400)
  assert.equal((await request(host.origin, '/api/profile', {
    cookie: aliceCookie, body: { website: 'ftp://example.com' },
  })).response.status, 400)
  assert.equal((await request(host.origin, '/api/profile', {
    cookie: aliceCookie, body: { favoriteBrush: 'invalid-brush' },
  })).response.status, 400)

  // 合法更新应返回 { user, profile } 并同步 /api/me
  const updated = await request<{ user: User; profile: PublicProfile }>(host.origin, '/api/profile', {
    cookie: aliceCookie,
    body: {
      name: '画师狐狸',
      bio: '热爱水彩',
      avatarEmoji: '🦊',
      avatarColor: '#ef4444',
      favoriteBrush: 'watercolor',
      website: 'https://moew.example/fox',
      showOnline: false,
    },
  })
  assert.equal(updated.response.status, 200)
  assert.equal(updated.data.user.name, '画师狐狸')
  assert.equal(updated.data.user.avatarEmoji, '🦊')
  assert.equal(updated.data.user.favoriteBrush, 'watercolor')
  assert.equal(updated.data.user.showOnline, false)
  const me = await request<{ user: User }>(host.origin, '/api/me', { cookie: aliceCookie })
  assert.deepEqual(me.data.user, updated.data.user)

  // 投稿并精选作品，随后改名仍保留 featuredCount 与 featuredWorks
  const sub = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: aliceCookie,
    body: {
      title: '狐狸代表作',
      reason: '精选展示',
      answer: '狐狸',
      marks: reviewMarks({ id: randomUUID(), pen: { brush: 'watercolor', color: '#ef4444', width: 8 }, points: [[0.4, 0.4, 0.9]], complete: true }),
      tags: ['萌宠'],
    },
  })
  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'feature', id: sub.data.review.id, enabled: true },
  })

  // 建立房间并在房间内保存 profile，验证 WS RoomState.players 实时同步头像/昵称/在线偏好
  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: aliceCookie,
    body: { title: '个人资料联动房', mode: 'guess', rounds: 1, wordSource: 'private', privateWords: [{ word: '草莓' }] },
  })
  const room = created.data.room.id
  const wsA = await openSocket(t, host.origin, aliceCookie)
  const wsB = await openSocket(t, host.origin, bobCookie)
  wsA.send({ type: 'join', room, password: '' })
  wsB.send({ type: 'join', room, password: '' })
  const joined = await wsB.event('state', e => e.state.players.length === 2)
  const playerA = joined.state.players.find(p => p.id === aliceRes.data.user.id)
  assert.equal(playerA?.avatarEmoji, '🦊')
  assert.equal(playerA?.avatarColor, '#ef4444')
  assert.equal(playerA?.showOnline, false)

  await request(host.origin, '/api/profile', {
    cookie: aliceCookie,
    body: { name: '熊猫画师', avatarEmoji: '🐼', avatarColor: '#10b981', showOnline: true, website: '' },
  })
  const synced = await wsB.event('state', e => e.state.players.some(p => p.id === aliceRes.data.user.id && p.name === '熊猫画师'))
  const syncedA = synced.state.players.find(p => p.id === aliceRes.data.user.id)
  assert.equal(syncedA?.avatarEmoji, '🐼')
  assert.equal(syncedA?.avatarColor, '#10b981')
  assert.equal(syncedA?.showOnline, true)

  // 完成一轮猜词并送花，验证 Room.archive 写入 authorId & 排行榜包含 id/avatarEmoji/avatarColor
  wsA.send({ type: 'start' })
  await selectRoomWord(wsA)
  await wsA.event('state', e => e.state.phase === 'drawing')
  const strokeIds = Array.from({ length: 5 }, () => randomUUID())
  for (const id of strokeIds) {
    wsA.send({ type: 'begin', id, point: [0.5, 0.5, 1], pen: { brush: 'round', color: '#000000', width: 4 } })
    wsA.send({ type: 'end', id })
  }
  await wsB.event('end', event => event.id === strokeIds.at(-1))
  wsB.send({ type: 'flower' })
  wsB.send({ type: 'chat', text: '草莓' })
  await wsB.event('state', e => e.state.phase === 'reveal')

  const publicProfile = await request<{ profile: PublicProfile & { email?: unknown; password?: unknown; username?: unknown } }>(
    host.origin, `/api/profile/${aliceRes.data.user.id}`, { cookie: bobCookie },
  )
  assert.equal(publicProfile.response.status, 200)
  assert.equal(publicProfile.data.profile.name, '熊猫画师')
  assert.equal(publicProfile.data.profile.featuredCount, 1)
  assert.equal(publicProfile.data.profile.featuredWorks.length, 1)
  assert.equal(publicProfile.data.profile.featuredWorks[0].id, sub.data.review.id)
  assert.equal(typeof publicProfile.data.profile.createdAt, 'number')
  assert.equal(publicProfile.data.profile.email, undefined)
  assert.equal(publicProfile.data.profile.password, undefined)
  assert.equal(publicProfile.data.profile.username, undefined)

  const lb = await request<{ score: LeaderboardEntry[]; flowers: LeaderboardEntry[] }>(host.origin, '/api/leaderboard')
  assert.equal(lb.response.status, 200)
  const flowerTop = lb.data.flowers.find(entry => entry.id === aliceRes.data.user.id)
  assert.equal(flowerTop?.avatarEmoji, '🐼')
  assert.equal(flowerTop?.avatarColor, '#10b981')
  assert.equal(flowerTop?.flowers, 1)

  const aliceMine = await request<{ reviews: ReviewSummary[] }>(host.origin, '/api/reviews?mine=1', { cookie: aliceCookie })
  assert(aliceMine.data.reviews.some(r => r.mode === 'guess' && r.authorId === aliceRes.data.user.id && r.roomCode === room))
})

test('filters all admin users before pagination with literal search and current ban status', async t => {
  const now = new Date('2026-08-13T12:00:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-admin-user-filters-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seed = new Store(database)
  await seed.createUser('筛选管理员', 'filters_admin', 'test-admin-password', 'admin')
  await seed.createUser('筛选玩家', 'filters_member', 'test-member-password')
  seed.close()
  const expiredId = randomUUID()
  const permanentId = randomUUID()
  const temporaryId = randomUUID()
  const guestId = randomUUID()
  const db = new DatabaseSync(database)
  try {
    const insert = db.prepare(`
      INSERT INTO accounts(id, name, username, role, createdAt, lastLoginAt, banned, banExpiresAt, banReason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const timestamp = now.getTime()
    insert.run(expiredId, '早期画师_100%', 'archived_artist', 'member', 10, timestamp - 1, 1, timestamp, '旧封禁')
    insert.run(permanentId, '早期画师_100%', null, 'member', 11, 12, 1, null, '长期封禁')
    insert.run(temporaryId, '早期画师_100%', null, 'member', 11, 11, 1, timestamp + 1, '临时封禁')
    insert.run(guestId, '早期画师X100Y', 'archived_guest', 'guest', 11, null, 0, null, null)
    db.prepare('INSERT INTO account_emails(account, email, verified) VALUES (?, ?, 1)')
      .run(expiredId, 'archived_artist@example.test')
    for (let i = 0; i < 502; i++) {
      insert.run(randomUUID(), `新玩家 ${i}`, null, 'member', 100, null, 0, null, null)
    }
  } finally {
    db.close()
  }

  const host = await startHost(database, dir)
  t.after(() => host.close())
  const admin = await request(host.origin, '/api/auth/login', {
    body: { username: 'filters_admin', password: 'test-admin-password' },
  })
  const member = await request(host.origin, '/api/auth/login', {
    body: { username: 'filters_member', password: 'test-member-password' },
  })
  const cookie = sessionCookie(admin.response)
  type AdminUserRow = { id: string; role: User['role']; banned: number; banExpiresAt: number | null; banReason: string | null }
  const users = (query = '') => request<{ users: AdminUserRow[]; total: number }>(host.origin, '/api/admin/users?' + query, { cookie })
  assert.equal((await request(host.origin, '/api/admin/users', { cookie: sessionCookie(member.response) })).response.status, 403)
  assert.equal((await request(host.origin, '/api/admin/users')).response.status, 403)
  assert.equal((await users('limit=101')).response.status, 400)
  assert.equal((await users('role=moderator')).response.status, 400)
  const first = (await users()).data
  assert.equal(first.total, 508)
  assert.equal(first.users.length, 25)
  const next = (await users('offset=25')).data
  assert.equal(next.total, first.total)
  assert.equal(next.users.length, 25)
  assert.equal(new Set([...first.users, ...next.users].map(user => user.id)).size, 50)
  const oldOverview = await request<{ users: AdminUserRow[] }>(host.origin, '/api/admin', { cookie })
  assert.equal(oldOverview.data.users.length, 500)
  assert(!oldOverview.data.users.some(user => user.id === expiredId))

  const keyword = encodeURIComponent('早期画师_100%')
  const literal = (await users(`q=${keyword}&role=member`)).data
  assert.equal(literal.total, 3)
  assert.deepEqual(literal.users.map(user => user.id), [temporaryId, permanentId, expiredId])
  const active = (await users(`q=${keyword}&role=member&ban=active&limit=1&offset=1`)).data
  assert.equal(active.total, 2)
  assert.deepEqual(active.users.map(user => user.id), [permanentId])
  assert.equal(active.users[0].banned, 1)
  const normal = (await users(`q=${keyword}&ban=normal`)).data
  assert.equal(normal.total, 1)
  assert.equal(normal.users[0].id, expiredId)
  assert.equal(normal.users[0].banned, 0)
  assert.equal(normal.users[0].banExpiresAt, null)
  assert.equal(normal.users[0].banReason, null)
  const lastLogin = (await users(`q=${keyword}&sort=login`)).data
  assert.deepEqual(lastLogin.users.map(user => user.id), [expiredId, permanentId, temporaryId])
  for (const q of [expiredId, 'archived_artist', 'archived_artist@example.test']) {
    const match = (await users(`q=${encodeURIComponent(q)}`)).data
    assert.deepEqual(match.users.map(user => user.id), [expiredId])
  }
  const guests = (await users('role=guest&ban=normal')).data
  assert.equal(guests.total, 1)
  assert.deepEqual(guests.users.map(user => user.id), [guestId])
})

test('filters admin reviews and logs by Beijing date alongside their existing filters', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-13T12:00:00+08:00') })
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-admin-period-filters-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seed = new Store(database)
  const admin = await seed.createUser('日期管理员', 'period_admin', 'test-admin-password', 'admin')
  const save = (title: string, mode: 'solo' | 'guess') => {
    const marks: Mark[] = [{
      id: randomUUID(), owner: admin.id, pen: { brush: 'round', color: '#111111', width: 4 },
      points: [[0.2, 0.2, 0.8]], complete: true,
    }]
    const review = seed.saveReview(title, null, marks, [admin.id], { mode, author: admin.name, authorId: admin.id, submitted: 1 })
    assert(review)
    return review.id
  }
  const oldTitle = '测试_场 旧记录'
  const todayTitle = '测试_场 今日'
  const otherTitle = '测试X场 未匹配'
  const oldId = save(oldTitle, 'solo')
  const todayId = save(todayTitle, 'solo')
  seed.featureReview(save(todayTitle, 'guess'), true)
  seed.audit(admin.id, 'review-reject', oldTitle)
  seed.audit(admin.id, 'review-reject', todayTitle)
  seed.audit(admin.id, 'review-reject-extra', todayTitle)
  seed.logMatch(oldTitle, 2, 1, 'OLDCODE', null)
  seed.logMatch(todayTitle, 2, 1, 'TODAYCODE', null)
  seed.logMatch(otherTitle, 2, 1, 'OTHER', null)
  seed.close()

  const db = new DatabaseSync(database)
  try {
    const boundary = Date.parse('2026-08-13T00:00:00+08:00')
    const dateReview = db.prepare('UPDATE web_reviews SET createdAt = ? WHERE id = ?')
    dateReview.run(boundary - 1, oldId)
    dateReview.run(boundary, todayId)
    const dateAudit = db.prepare('UPDATE admin_audit SET createdAt = ? WHERE target = ?')
    dateAudit.run(boundary - 1, oldTitle)
    dateAudit.run(boundary, todayTitle)
    const dateMatch = db.prepare('UPDATE match_logs SET createdAt = ? WHERE title = ?')
    dateMatch.run(boundary - 1, oldTitle)
    dateMatch.run(boundary, todayTitle)
  } finally {
    db.close()
  }

  const host = await startHost(database, dir)
  t.after(() => host.close())
  const login = await request(host.origin, '/api/auth/login', {
    body: { username: 'period_admin', password: 'test-admin-password' },
  })
  const cookie = sessionCookie(login.response)
  const keyword = encodeURIComponent('测试_场')
  const reviews = await request<{ reviews: ReviewSummary[]; total: number; pendingCount: number; featuredCount: number }>(
    host.origin, `/api/admin/reviews?period=today&mode=solo&status=pending&q=${keyword}&limit=1`, { cookie },
  )
  assert.equal(reviews.response.status, 200)
  assert.equal(reviews.data.total, 1)
  assert.deepEqual(reviews.data.reviews.map(review => review.id), [todayId])
  assert.equal(reviews.data.pendingCount, 2)
  assert.equal(reviews.data.featuredCount, 1)
  const weekly = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, '/api/admin/reviews?period=week&mode=solo&limit=1&offset=1', { cookie },
  )
  assert.equal(weekly.data.total, 2)
  assert.deepEqual(weekly.data.reviews.map(review => review.id), [oldId])
  assert.equal((await request(host.origin, '/api/admin/reviews?mode=unknown', { cookie })).response.status, 400)

  const audit = await request<{ entries: AdminAuditEntry[]; total: number }>(
    host.origin, `/api/admin/audit?period=today&action=review-reject&q=${keyword}`, { cookie },
  )
  assert.equal(audit.response.status, 200)
  assert.equal(audit.data.total, 1)
  assert.deepEqual(audit.data.entries.map(entry => entry.target), [todayTitle])
  const matches = await request<{ matches: MatchLogEntry[]; total: number }>(
    host.origin, `/api/admin/matches?period=today&q=${keyword}`, { cookie },
  )
  assert.equal(matches.response.status, 200)
  assert.equal(matches.data.total, 1)
  assert.deepEqual(matches.data.matches.map(match => match.title), [todayTitle])

  for (const [list, key] of [['reviews', 'reviews'], ['audit', 'entries'], ['matches', 'matches']]) {
    const distantPage = await request<Record<string, unknown>>(host.origin, `/api/admin/${list}?offset=10001`, { cookie })
    assert.equal(distantPage.response.status, 200)
    assert.equal(distantPage.data.total, 3)
    assert.deepEqual(distantPage.data[key], [])
  }
})

test('exposes admin audit, match logs, review filters, and review-reject without deleting reviews', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '超管', username: 'admin_m1_4', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)
  const memberRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '普通用户', username: 'member_m1_4', password: 'member-password' },
  })
  const memberCookie = sessionCookie(memberRes.response)

  // 非管理员禁止访问管理端新增端点
  for (const path of ['/api/admin/audit', '/api/admin/matches', '/api/admin/reviews']) {
    assert.equal((await request(host.origin, path, { cookie: memberCookie })).response.status, 403)
  }

  // 投稿两幅画作并精选其中一幅
  const mk = (): Mark[] => reviewMarks<Mark>({ id: randomUUID(), owner: memberRes.data.user.id,
    pen: { brush: 'round', color: '#334455', width: 5 }, points: [[0.2, 0.3, 0.8]], complete: true })
  const r1 = (await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: memberCookie, body: { title: '待审核画作', reason: '理由一', answer: '苹果', marks: mk() },
  })).data.review
  const r2 = (await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: memberCookie, body: { title: '已精选画作', reason: '理由二', answer: '香蕉', marks: mk() },
  })).data.review
  await request(host.origin, '/api/admin/action', {
    cookie: adminCookie, body: { type: 'feature', id: r2.id, enabled: true },
  })

  const pendingRes = await request<{ reviews: ReviewSummary[]; pendingCount: number; featuredCount: number; total: number }>(
    host.origin, '/api/admin/reviews?status=pending', { cookie: adminCookie },
  )
  assert.equal(pendingRes.data.pendingCount, 1)
  assert.equal(pendingRes.data.featuredCount, 1)
  assert.equal(pendingRes.data.total, 1)
  assert.equal(pendingRes.data.reviews[0].id, r1.id)

  const featuredRes = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, `/api/admin/reviews?status=featured&q=${encodeURIComponent('香蕉')}`, { cookie: adminCookie },
  )
  assert.equal(featuredRes.data.total, 1)
  assert.equal(featuredRes.data.reviews[0].id, r2.id)

  // 驳回投稿（同时验证 type 与 action 兼容形式）：重置 submitted=0, featured=0 但不删除记录
  assert.equal((await request(host.origin, '/api/admin/action', {
    cookie: adminCookie, body: { type: 'review-reject', id: r1.id },
  })).response.status, 200)
  assert.equal((await request(host.origin, '/api/admin/action', {
    cookie: adminCookie, body: { action: 'review-reject', ids: [r2.id] },
  })).response.status, 200)

  const afterReject = await request<{ reviews: ReviewSummary[]; pendingCount: number; featuredCount: number; total: number }>(
    host.origin, '/api/admin/reviews?status=all', { cookie: adminCookie },
  )
  assert.equal(afterReject.data.pendingCount, 0)
  assert.equal(afterReject.data.featuredCount, 0)
  assert.equal(afterReject.data.total, 0)
  const ownerWorks = await request<{ reviews: ReviewSummary[] }>(host.origin, '/api/reviews?mine=1', { cookie: memberCookie })
  assert.equal(ownerWorks.data.reviews.length, 2)
  assert(ownerWorks.data.reviews.every(r => r.submitted === 0 && r.featured === 0))

  // 审计日志查询
  const auditRes = await request<{ entries: AdminAuditEntry[]; total: number }>(
    host.origin, '/api/admin/audit?q=review-reject', { cookie: adminCookie },
  )
  assert.equal(auditRes.response.status, 200)
  assert.equal(auditRes.data.total, 2)
  assert.equal(auditRes.data.entries[0].actorName, '超管')

  // 对局完成并产生 match_logs 后通过 /api/admin/matches 查询
  const guestB = await guest(host.origin, '对手')
  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: memberCookie,
    body: { title: '战绩检索局', mode: 'guess', rounds: 1, wordSource: 'private', privateWords: [{ word: '西瓜' }] },
  })).data.room.id
  const ws1 = await openSocket(t, host.origin, memberCookie)
  const ws2 = await openSocket(t, host.origin, guestB.cookie)
  ws1.send({ type: 'join', room, password: '' })
  ws2.send({ type: 'join', room, password: '' })
  await ws1.event('state', e => e.state.players.length === 2)
  ws1.send({ type: 'start' })
  await selectRoomWord(ws1)
  await ws1.event('state', e => e.state.phase === 'drawing')
  ws2.send({ type: 'chat', text: '西瓜' })
  await ws2.event('state', e => e.state.phase === 'reveal')
  await ws1.event('state', e => e.state.phase === 'finished', 6500)

  const matchesRes = await request<{ matches: MatchLogEntry[]; total: number }>(
    host.origin, `/api/admin/matches?q=${encodeURIComponent('战绩检索局')}`, { cookie: adminCookie },
  )
  assert.equal(matchesRes.response.status, 200)
  assert.equal(matchesRes.data.total, 1)
  assert.equal(matchesRes.data.matches[0].roomCode, room)
  assert.equal(matchesRes.data.matches[0].completedRounds, 1)
})

test('safely migrates legacy web_reviews missing authorId column without data loss', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-migrate-authorid-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacyDb = new DatabaseSync(database)
  legacyDb.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE, password TEXT, role TEXT NOT NULL, banned INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_reviews (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, answer TEXT, marks TEXT NOT NULL,
      createdAt INTEGER NOT NULL, featured INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'multiplayer', author TEXT, roomCode TEXT
    );
    INSERT INTO web_reviews(title, answer, marks, createdAt, featured, mode, author)
    VALUES ('历史精选', '蝴蝶', '[]', 1000, 1, 'solo', '旧画师');
  `)
  legacyDb.close()

  const host = await startHost(database, dir)
  t.after(() => host.close())
  const list = await request<{ reviews: ReviewSummary[]; total: number }>(host.origin, '/api/reviews?featured=1')
  assert.equal(list.response.status, 200)
  assert.equal(list.data.total, 1)
  assert.equal(list.data.reviews[0].title, '历史精选')
  assert.equal(list.data.reviews[0].authorId, null)
  assert.equal(list.data.reviews[0].pngDownloads, 0)
  assert.equal(list.data.reviews[0].pdfDownloads, 0)
  assert.equal(list.data.reviews[0].activityId, null)
})

test('blocks same-display-name impostors on legacy authorId=NULL reviews without review_access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-legacy-authz-'))
  const database = join(dir, 'web.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))

  const seedStore = new Store(database)
  const realOwner = await seedStore.createUser('同名作者', 'real_legacy_owner', 'owner-password')
  const impostor = await seedStore.createUser('同名作者', 'impostor_user', 'impostor-password')
  seedStore.close()

  let legacyUnfeaturedNoAccessId = 0
  let legacyUnfeaturedWithAccessId = 0
  let legacyFeaturedNoAccessId = 0
  let legacyFeaturedWithAccessId = 0
  const db = new DatabaseSync(database)
  try {
    const marks = JSON.stringify([{
      id: randomUUID(), owner: realOwner.id,
      pen: { brush: 'round', color: '#112233', width: 4 }, points: [[0.2, 0.2, 0.8]], complete: true,
    }])
    const insert = db.prepare(`
      INSERT INTO web_reviews(title, answer, marks, createdAt, featured, mode, author, authorId, submitted, submissionReason)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `)
    legacyUnfeaturedNoAccessId = Number(insert.run('无权限旧未精选', '猫', marks, 1000, 0, 'solo', '同名作者', 1, '旧理由A').lastInsertRowid)
    legacyUnfeaturedWithAccessId = Number(insert.run('有权限旧未精选', '狗', marks, 1001, 0, 'solo', '同名作者', 1, '旧理由B').lastInsertRowid)
    legacyFeaturedNoAccessId = Number(insert.run('无权限旧精选', '鸟', marks, 1002, 1, 'solo', '同名作者', 1, '绝密投稿理由').lastInsertRowid)
    legacyFeaturedWithAccessId = Number(insert.run('有权限旧精选', '鱼', marks, 1003, 1, 'solo', '同名作者', 1, '本人旧精选理由').lastInsertRowid)
    db.prepare('INSERT INTO review_access(review, user) VALUES (?, ?)').run(legacyUnfeaturedWithAccessId, realOwner.id)
    db.prepare('INSERT INTO review_access(review, user) VALUES (?, ?)').run(legacyFeaturedWithAccessId, realOwner.id)
  } finally { db.close() }

  const host = await startHost(database, dir)
  t.after(() => host.close())

  const impostorLogin = await request(host.origin, '/api/auth/login', {
    body: { username: 'impostor_user', password: 'impostor-password' },
  })
  assert.equal(impostorLogin.response.status, 200)
  const impostorCookie = sessionCookie(impostorLogin.response)

  const ownerLogin = await request(host.origin, '/api/auth/login', {
    body: { username: 'real_legacy_owner', password: 'owner-password' },
  })
  assert.equal(ownerLogin.response.status, 200)
  const ownerCookie = sessionCookie(ownerLogin.response)
  assert.notEqual(impostor.id, realOwner.id)

  // (a) 同名冒充者在无 review_access 时删除 authorId=NULL 的未精选作品必须返回 403
  const delNoAccess = await request(host.origin, `/api/reviews/${legacyUnfeaturedNoAccessId}`, {
    method: 'DELETE', cookie: impostorCookie,
  })
  assert.equal(delNoAccess.response.status, 403)
  const delOtherAccess = await request(host.origin, `/api/reviews/${legacyUnfeaturedWithAccessId}`, {
    method: 'DELETE', cookie: impostorCookie,
  })
  assert.equal(delOtherAccess.response.status, 403)
  // 真实拥有 review_access 且同名的原旧作者仍可撤回自己的未精选作品
  const delOwnerAccess = await request<{ ok: boolean }>(host.origin, `/api/reviews/${legacyUnfeaturedWithAccessId}`, {
    method: 'DELETE', cookie: ownerCookie,
  })
  assert.equal(delOwnerAccess.response.status, 200)
  assert.equal(delOwnerAccess.data.ok, true)

  // (b) 同名冒充者在无 review_access 时请求 GET /api/reviews?mine=1，不应看到或泄露 featured=1, authorId=NULL 的 submissionReason
  const impostorMine = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, '/api/reviews?mine=1', { cookie: impostorCookie },
  )
  assert.equal(impostorMine.response.status, 200)
  assert.equal(impostorMine.data.total, 0)
  assert.equal(impostorMine.data.reviews.length, 0)
  assert.equal(impostorMine.data.reviews.some(r => r.id === legacyFeaturedNoAccessId), false)

  // 原作者在拥有 review_access 时仍可在 mine=1 中看到自己的旧精选及理由
  const ownerMine = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, '/api/reviews?mine=1', { cookie: ownerCookie },
  )
  assert.equal(ownerMine.response.status, 200)
  assert.equal(ownerMine.data.total, 1)
  assert.equal(ownerMine.data.reviews[0].id, legacyFeaturedWithAccessId)
  assert.equal(ownerMine.data.reviews[0].submissionReason, '本人旧精选理由')

  // (d) 空白 tag 参数（tag=%20%20）不应误返回 0 条结果
  const whitespaceTag = await request<{ reviews: ReviewSummary[]; total: number }>(
    host.origin, '/api/reviews?featured=1&tag=%20%20',
  )
  assert.equal(whitespaceTag.response.status, 200)
  assert.equal(whitespaceTag.data.total, 2)
  assert.equal(whitespaceTag.data.reviews.length, 2)
})

test('uses updated profile on WS join after pre-join profile update and preserves author when artist leaves mid-drawing', async t => {
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())
  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '审核员', username: 'admin_m1_r2', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)

  const aliceRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '初始甲', username: 'prejoin_alice', password: 'alice-password' },
  })
  const aliceCookie = sessionCookie(aliceRes.response)
  const bobRes = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '初始乙', username: 'prejoin_bob', password: 'bob-password' },
  })
  const bobCookie = sessionCookie(bobRes.response)

  const created = await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: aliceCookie,
    body: { title: '加入前改资料测试', mode: 'guess', rounds: 1, wordSource: 'private', privateWords: [{ word: '草莓' }] },
  })
  const room = created.data.room.id

  // (c) 先建立 /ws 连接，再通过 POST /api/profile 更新资料，然后才发送 join
  const wsAlice = await openSocket(t, host.origin, aliceCookie)
  const wsBob = await openSocket(t, host.origin, bobCookie)

  const updatedBob = await request(host.origin, '/api/profile', {
    cookie: bobCookie,
    body: { name: '新名乙', avatarEmoji: '🐼', avatarColor: '#10b981', showOnline: false, website: '' },
  })
  assert.equal(updatedBob.response.status, 200)

  wsAlice.send({ type: 'join', room, password: '' })
  wsBob.send({ type: 'join', room, password: '' })
  const joined = await wsAlice.event('state', e => e.state.players.length === 2)
  const bobPlayer = joined.state.players.find(p => p.id === bobRes.data.user.id)
  assert.equal(bobPlayer?.name, '新名乙')
  assert.equal(bobPlayer?.avatarEmoji, '🐼')
  assert.equal(bobPlayer?.avatarColor, '#10b981')
  assert.equal(bobPlayer?.showOnline, false)

  // 验证画师在绘画阶段中途离开时，归档复盘仍保留 author 与 authorId
  wsAlice.send({ type: 'start' })
  await selectRoomWord(wsAlice)
  await wsAlice.event('state', e => e.state.phase === 'drawing')
  const archiveIds = Array.from({ length: 5 }, () => randomUUID())
  for (const id of archiveIds) {
    wsAlice.send({ type: 'begin', id, point: [0.5, 0.5, 1], pen: { brush: 'round', color: '#000000', width: 4 } })
    wsAlice.send({ type: 'end', id })
  }
  await wsBob.event('end', event => event.id === archiveIds.at(-1))
  wsAlice.send({ type: 'leave' })
  await wsBob.event('state', e => e.state.phase === 'reveal')

  const aliceMine = await request<{ reviews: ReviewSummary[] }>(host.origin, '/api/reviews?mine=1', { cookie: aliceCookie })
  const archived = aliceMine.data.reviews.find(r => r.roomCode === room)
  assert(archived)
  assert.equal(archived.authorId, aliceRes.data.user.id)
  assert.equal(archived.author, '初始甲')

  // 同时验证 review-reject 在同时传入 id 与 ids 时审计 target 与实际驳回 ids 一致
  const sub = await request<{ review: ReviewSummary }>(host.origin, '/api/reviews/submit', {
    cookie: bobCookie,
    body: {
      title: '审计一致性',
      reason: '测试',
      answer: '西瓜',
      marks: reviewMarks({ id: randomUUID(), pen: { brush: 'round', color: '#111111', width: 4 }, points: [[0.2, 0.2, 0.5]], complete: true }),
    },
  })
  assert.equal((await request(host.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { action: 'review-reject', id: 999999, ids: [sub.data.review.id] },
  })).response.status, 200)
  const audit = await request<{ entries: AdminAuditEntry[] }>(host.origin, '/api/admin/audit?q=review-reject', { cookie: adminCookie })
  assert.equal(audit.data.entries[0].target, String(sub.data.review.id))
})

test('validates voice signaling schemas and allows >16KB SDP payloads over WebSocket', { timeout: 7000 }, async t => {
  const peerId = randomUUID()

  // Valid command & signal variants
  assert.equal(commandSchema.parse({ type: 'voice-join' }).type, 'voice-join')
  assert.equal(commandSchema.parse({ type: 'voice-leave' }).type, 'voice-leave')
  assert.deepEqual(commandSchema.parse({ type: 'voice-mute', muted: true }), { type: 'voice-mute', muted: true })
  assert.deepEqual(commandSchema.parse({ type: 'voice-speaking', speaking: false }), { type: 'voice-speaking', speaking: false })
  assert.equal(voiceSignalSchema.parse({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' }).type, 'offer')
  assert.equal(voiceSignalSchema.parse({ type: 'answer', sdp: 'v=0\r\ns=-\r\n' }).type, 'answer')
  assert.equal(voiceSignalSchema.parse({ type: 'candidate', candidate: null }).type, 'candidate')
  assert.equal(voiceSignalSchema.parse({ type: 'candidate', candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 9999 typ host' }).type, 'candidate')
  assert.deepEqual(
    commandSchema.parse({
      type: 'voice-signal',
      to: peerId,
      signal: {
        type: 'candidate',
        candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd', extraIgnored: 'x' },
      },
    }),
    {
      type: 'voice-signal',
      to: peerId,
      signal: {
        type: 'candidate',
        candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' },
      },
    },
  )

  // Invalid bounds & shapes rejected
  assert.throws(() => voiceSignalSchema.parse({ type: 'offer', sdp: '' }))
  assert.throws(() => voiceSignalSchema.parse({ type: 'offer', sdp: 'a'.repeat(32_769) }))
  assert.throws(() => voiceSignalSchema.parse({ type: 'answer', sdp: 'a'.repeat(32_769) }))
  assert.throws(() => voiceSignalSchema.parse({ type: 'candidate', candidate: 'c'.repeat(2049) }))
  assert.throws(() => voiceSignalSchema.parse({ type: 'candidate', candidate: { sdpMLineIndex: 65 } }))
  assert.throws(() => commandSchema.parse({ type: 'voice-mute', muted: 'yes' }))
  assert.throws(() => commandSchema.parse({ type: 'voice-speaking', speaking: 1 }))
  assert.throws(() => commandSchema.parse({ type: 'voice-signal', to: 'not-a-uuid', signal: { type: 'offer', sdp: 'v=0' } }))

  // Live WS >16 KB SDP headroom test (maxPayload raised to 65_536)
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())
  const alice = await guest(host.origin, '发信人')
  const bob = await guest(host.origin, '收信人')
  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie, body: { title: '大SDP语音测试', mode: 'together' },
  })).data.room.id

  const wsA = await openSocket(t, host.origin, alice.cookie)
  const wsB = await openSocket(t, host.origin, bob.cookie)
  wsA.send({ type: 'join', room, password: '' })
  wsB.send({ type: 'join', room, password: '' })
  await Promise.all([wsA.event('state'), wsB.event('state')])

  wsA.send({ type: 'voice-join' })
  wsB.send({ type: 'voice-join' })
  await wsA.event('voice-state', e => e.members.length === 2)

  const largeSdp = 'v=0\r\n' + 'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\r\n'.repeat(450)
  assert(Buffer.byteLength(largeSdp, 'utf8') > 16_384)
  assert(largeSdp.length <= 32_768)

  wsA.send({ type: 'voice-signal', to: bob.user.id, signal: { type: 'offer', sdp: largeSdp } })
  const relayed = await wsB.event('voice-signal')
  assert.equal(relayed.from, alice.user.id)
  assert.equal(relayed.signal.type, 'offer')
  assert.equal(relayed.signal.sdp, largeSdp)
})

test('manages room voice lifecycle, non-artist access, mute/speaking gating, profile rename sync, and targeted signal isolation', { timeout: 9000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())

  const alice = await request<{ user: User }>(host.origin, '/api/auth/register', {
    body: { name: '房主甲', username: 'voice_alice', password: 'voice-password' },
  })
  const aliceCookie = sessionCookie(alice.response)
  const bob = await guest(host.origin, '猜手乙')
  const cara = await guest(host.origin, '旁观丙')
  const outsider = await guest(host.origin, '隔壁房间丁')

  const roomA = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: aliceCookie, body: { title: '仅房主作画语音房', mode: 'host' },
  })).data.room.id
  const roomB = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: outsider.cookie, body: { title: '隔壁房间', mode: 'together' },
  })).data.room.id

  const wsA = await openSocket(t, host.origin, aliceCookie)
  const wsB = await openSocket(t, host.origin, bob.cookie)
  const wsOut = await openSocket(t, host.origin, outsider.cookie)

  wsA.send({ type: 'join', room: roomA, password: '' })
  wsB.send({ type: 'join', room: roomA, password: '' })
  wsOut.send({ type: 'join', room: roomB, password: '' })

  const stateB = await wsB.event('state', e => e.state.players.length === 2)
  assert.equal(stateB.state.canDraw, false)
  assert.deepEqual(stateB.state.voice, [])
  await wsOut.event('state')

  // 非语音成员发送 voice-signal 必须拒绝
  wsB.send({ type: 'voice-signal', to: alice.data.user.id, signal: { type: 'offer', sdp: 'v=0' } })
  assert.match((await wsB.event('error')).message, /语音/)

  // 不可画成员（bob）也可加入语音频道
  wsA.send({ type: 'voice-join' })
  await wsA.event('voice-state', e => e.members.length === 1)
  wsB.send({ type: 'voice-join' })
  const joinedVoice = await wsA.event('voice-state', e => e.members.length === 2)
  assert.deepEqual(joinedVoice.members.map(m => ({ id: m.id, muted: m.muted, speaking: m.speaking })), [
    { id: alice.data.user.id, muted: false, speaking: false },
    { id: bob.user.id, muted: false, speaking: false },
  ])

  // 新加入房间的成员应通过 RoomState.voice 立即看到当前语音列表
  const wsC = await openSocket(t, host.origin, cara.cookie)
  wsC.send({ type: 'join', room: roomA, password: '' })
  const stateC = await wsC.event('state')
  assert.equal(stateC.state.voice.length, 2)

  // speaking -> mute(true) 强制清零 speaking，且静音期间 voice-speaking(true) 不生效
  wsB.send({ type: 'voice-speaking', speaking: true })
  const speakingState = await wsA.event('voice-state', e => e.members.some(m => m.id === bob.user.id && m.speaking))
  assert.equal(speakingState.members.find(m => m.id === bob.user.id)?.speaking, true)

  wsB.send({ type: 'voice-mute', muted: true })
  const mutedState = await wsA.event('voice-state', e => e.members.some(m => m.id === bob.user.id && m.muted))
  assert.equal(mutedState.members.find(m => m.id === bob.user.id)?.speaking, false)

  wsB.send({ type: 'voice-speaking', speaking: true })
  await assert.rejects(
    wsA.event('voice-state', e => e.members.some(m => m.id === bob.user.id && m.speaking), 100),
    { name: 'AbortError' },
  )

  // 个人资料改名应同步更新 VoiceMember.name
  assert.equal((await request(host.origin, '/api/profile', {
    cookie: aliceCookie, body: { name: '新声房主', website: '' },
  })).response.status, 200)
  const renamedVoice = await wsB.event('voice-state', e => e.members.some(m => m.id === alice.data.user.id && m.name === '新声房主'))
  assert.equal(renamedVoice.members.find(m => m.id === alice.data.user.id)?.name, '新声房主')

  // 第三位成员也加入语音，验证 voice-signal 严格仅转发给目标 to
  wsC.send({ type: 'voice-join' })
  await wsA.event('voice-state', e => e.members.length === 3)

  const offerSignal: VoiceSignal = { type: 'offer', sdp: 'v=0\r\ns=targeted-offer\r\n' }
  wsA.send({ type: 'voice-signal', to: bob.user.id, signal: offerSignal })
  const gotB = await wsB.event('voice-signal')
  assert.equal(gotB.from, alice.data.user.id)
  assert.deepEqual(gotB.signal, offerSignal)
  await assert.rejects(wsC.event('voice-signal', undefined, 100), { name: 'AbortError' })

  // 跨房间信号屏蔽：roomB 中的 outsider 即使在自己房间加入语音也不能收到或发给 roomA 成员
  wsOut.send({ type: 'voice-join' })
  await wsOut.event('voice-state')
  wsA.send({ type: 'voice-signal', to: outsider.user.id, signal: offerSignal })
  await assert.rejects(wsOut.event('voice-signal', undefined, 100), { name: 'AbortError' })

  // 非语音目标屏蔽：cara 离开语音后，发给 cara 的信号不转发
  wsC.send({ type: 'voice-leave' })
  await wsA.event('voice-state', e => e.members.length === 2)
  wsA.send({ type: 'voice-signal', to: cara.user.id, signal: offerSignal })
  await assert.rejects(wsC.event('voice-signal', undefined, 100), { name: 'AbortError' })
})

test('cleans up voice peers immediately on WS detach (45s grace), tab takeover (4001), leave, and vote kick', { timeout: 9000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())

  const alice = await guest(host.origin, '房主')
  const bob = await guest(host.origin, '掉线者')
  const cara = await guest(host.origin, '投票者')
  const dave = await guest(host.origin, '被踢者')

  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: alice.cookie, body: { title: '语音清理测试', mode: 'together' },
  })).data.room.id

  const wsA = await openSocket(t, host.origin, alice.cookie)
  const wsB = await openSocket(t, host.origin, bob.cookie)
  const wsC = await openSocket(t, host.origin, cara.cookie)
  const wsD = await openSocket(t, host.origin, dave.cookie)

  for (const s of [wsA, wsB, wsC, wsD]) s.send({ type: 'join', room, password: '' })
  await wsA.event('state', e => e.state.players.length === 4)

  for (let i = 0; i < [wsA, wsB, wsC, wsD].length; i++) {
    const s = [wsA, wsB, wsC, wsD][i]
    s.send({ type: 'voice-join' })
    await wsA.event('voice-state', e => e.members.length === i + 1)
  }

  // 1. WS 断线进入 45s 重连保留期时，语音列表必须立刻清除该成员（无幽灵节点）
  const bobClosed = once(wsB.ws, 'close')
  wsB.ws.close()
  await bobClosed
  const afterDetachState = await wsA.event('state', e => e.state.players.some(p => p.id === bob.user.id && !p.online))
  assert.equal(afterDetachState.state.voice.some(v => v.id === bob.user.id), false)
  const afterDetachVoice = await wsA.event('voice-state', e => e.members.length === 3 && !e.members.some(m => m.id === bob.user.id))
  assert.equal(afterDetachVoice.members.length, 3)

  // 2. 同账号新标签页顶号（4001 replaced）时，旧语音状态必须立刻清理
  const oldClosed = once(wsC.ws, 'close')
  const wsC2 = await openSocket(t, host.origin, cara.cookie)
  wsC2.send({ type: 'join', room, password: '' })
  assert.equal((await oldClosed)[0], 4001)
  const takeoverState = await wsC2.event('state')
  assert.equal(takeoverState.state.voice.some(v => v.id === cara.user.id), false)
  await wsA.event('voice-state', e => e.members.length === 2 && !e.members.some(m => m.id === cara.user.id))

  // 重新加入语音以完成投票踢人阈值（在线 3 人：A、C2、D）
  wsC2.send({ type: 'voice-join' })
  await wsA.event('voice-state', e => e.members.length === 3)

  // 3. 投票踢出 dave，应立刻从语音移除
  wsA.send({ type: 'vote', action: 'kick', target: dave.user.id })
  wsC2.send({ type: 'vote', action: 'kick', target: dave.user.id })
  await wsA.event('voice-state', e => e.members.length === 2 && !e.members.some(m => m.id === dave.user.id))

  // 4. 主动 leave 离开房间，应立刻从语音移除
  wsC2.send({ type: 'leave' })
  const finalVoice = await wsA.event('voice-state', e => e.members.length === 1)
  assert.deepEqual(finalVoice.members.map(m => m.id), [alice.user.id])
})

test('RoomVoiceClient is Node-import-safe and handles join rollback, glare negotiation, candidate queueing, mute, and cleanup', async t => {
  // 1. Node 环境下无任何浏览器全局对象时可安全创建并操作
  const sentNoop: VoiceClientCommand[] = []
  const noopClient = new RoomVoiceClient({ send: cmd => { sentNoop.push(cmd) } })
  assert.equal(noopClient.isJoined(), false)
  assert.equal(noopClient.isMuted(), false)
  noopClient.leave()
  noopClient.destroy()
  assert.equal(sentNoop.length, 0)

  // 2. 安装临时浏览器模拟环境并在测试结束后还原
  function stubGlobal(key: string, value: unknown) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev)
      else delete (globalThis as Record<string, unknown>)[key]
    })
  }

  class MockTrack {
    enabled = true
    stopped = false
    kind = 'audio'
    stop() { this.stopped = true }
  }
  class MockMediaStream {
    private readonly tracks: MockTrack[]
    constructor(tracks: MockTrack[] = [new MockTrack()]) { this.tracks = tracks }
    getAudioTracks() { return this.tracks }
    getTracks() { return this.tracks }
  }

  let getUserMediaImpl: () => Promise<MockMediaStream> = async () => new MockMediaStream()
  stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => getUserMediaImpl(),
    },
  })

  const createdAudioElements: {
    autoplay: boolean
    hidden: boolean
    srcObject: unknown
    paused: boolean
    removed: boolean
    attrs: Record<string, string>
    playsInline?: boolean
    setAttribute(k: string, v: string): void
    play(): Promise<void>
    pause(): void
    remove(): void
  }[] = []

  stubGlobal('document', {
    body: {
      appendChild() {},
    },
    createElement(tag: string) {
      assert.equal(tag, 'audio')
      const el = {
        autoplay: false,
        hidden: false,
        srcObject: null as unknown,
        paused: false,
        removed: false,
        attrs: {} as Record<string, string>,
        playsInline: false,
        setAttribute(k: string, v: string) { el.attrs[k] = v },
        async play() {},
        pause() { el.paused = true },
        remove() { el.removed = true },
      }
      createdAudioElements.push(el)
      return el
    },
  })

  stubGlobal('MediaStream', MockMediaStream)

  let audioCtxClosed = 0
  let intervalTicks: (() => void)[] = []
  const sampleBytes = new Uint8Array(16).fill(128)
  stubGlobal('AudioContext', class MockAudioContext {
    state = 'running'
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createAnalyser() {
      return {
        fftSize: 0,
        smoothingTimeConstant: 0,
        frequencyBinCount: 16,
        connect() {},
        disconnect() {},
        getByteTimeDomainData(buf: Uint8Array) { buf.fill(sampleBytes[0]) },
      }
    }
    createMediaStreamDestination() { return { stream: new MockMediaStream() } }
    async close() { audioCtxClosed++ }
  })

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  stubGlobal('setInterval', ((fn: () => void) => {
    intervalTicks.push(fn)
    return intervalTicks.length as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval)
  stubGlobal('clearInterval', (() => {}) as typeof clearInterval)
  t.after(() => {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  })

  const peerInstances: MockPeerConnection[] = []
  class MockPeerConnection {
    signalingState: RTCSignalingState = 'stable'
    connectionState: RTCPeerConnectionState = 'new'
    localDescription: RTCSessionDescriptionInit | null = null
    remoteDescription: RTCSessionDescriptionInit | null = null
    addedCandidates: RTCIceCandidateInit[] = []
    closed = false
    onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null
    ontrack: ((ev: { streams: MockMediaStream[]; track: MockTrack }) => void) | null = null
    onnegotiationneeded: (() => void | Promise<void>) | null = null
    onconnectionstatechange: (() => void) | null = null

    constructor() { peerInstances.push(this) }
    addTrack() { void this.onnegotiationneeded?.() }
    async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: 'offer', sdp: 'v=0\r\nmock-offer\r\n' } }
    async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: 'answer', sdp: 'v=0\r\nmock-answer\r\n' } }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      this.remoteDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
    }
    async addIceCandidate(candidate: RTCIceCandidateInit) {
      assert(this.remoteDescription, 'addIceCandidate must only run after remoteDescription is set')
      this.addedCandidates.push(candidate)
    }
    close() { this.closed = true }
  }
  stubGlobal('RTCPeerConnection', MockPeerConnection)

  // (a) getUserMedia 拒绝权限时回滚状态并触发 onError
  const errors: Error[] = []
  const cmds: VoiceClientCommand[] = []
  getUserMediaImpl = async () => {
    const err = new Error('denied')
    err.name = 'NotAllowedError'
    throw err
  }
  const failing = new RoomVoiceClient({
    send: cmd => { cmds.push(cmd) },
    onError: err => { errors.push(err) },
  })
  await assert.rejects(() => failing.join('peer-a'), /麦克风权限/)
  assert.equal(failing.isJoined(), false)
  assert.equal(failing.getState().joining, false)
  assert.equal(cmds.length, 0)
  assert.equal(errors.length, 1)

  // (b) join() 挂起期间调用 leave() 取消加入，解析后必须立即 stop tracks 且不发送 voice-join
  let resolveMic!: (stream: MockMediaStream) => void
  const pendingStream = new MockMediaStream()
  getUserMediaImpl = () => new Promise<MockMediaStream>(resolve => { resolveMic = resolve })
  const cancelledCmds: VoiceClientCommand[] = []
  const cancelling = new RoomVoiceClient({ send: cmd => { cancelledCmds.push(cmd) } })
  const pendingJoin = cancelling.join('peer-a')
  assert.equal(cancelling.getState().joining, true)
  cancelling.leave()
  resolveMic(pendingStream)
  await pendingJoin
  assert.equal(cancelling.isJoined(), false)
  assert.equal(pendingStream.getTracks()[0].stopped, true)
  assert.equal(cancelledCmds.some(c => c.type === 'voice-join'), false)

  // (c) 双端 polite/impolite glare 协商、pre-remoteDescription candidate 队列、静音与清理
  const streamA = new MockMediaStream()
  const streamB = new MockMediaStream()
  let nextStream = streamA
  getUserMediaImpl = async () => nextStream

  const sentA: VoiceClientCommand[] = []
  const sentB: VoiceClientCommand[] = []
  const clientA = new RoomVoiceClient({ send: c => { sentA.push(c) } })
  const clientB = new RoomVoiceClient({ send: c => { sentB.push(c) } })

  await clientA.join('peer-a')
  nextStream = streamB
  await clientB.join('peer-b')

  const members: VoiceMember[] = [
    { id: 'peer-a', name: 'A', muted: false, speaking: false },
    { id: 'peer-b', name: 'B', muted: false, speaking: false },
  ]
  clientA.updateMembers(members)
  clientB.updateMembers(members)
  await new Promise(resolve => setTimeout(resolve, 10))

  const pcA = peerInstances[0]
  const pcB = peerInstances[1]
  // 在收到远端 SDP 前先到达的 candidate 应先入队，等 setRemoteDescription 后冲刷
  await clientA.handleSignal('peer-b', { type: 'candidate', candidate: { candidate: 'cand-early', sdpMid: '0', sdpMLineIndex: 0 } })
  assert.equal(pcA.addedCandidates.length, 0)

  // 两端同时发出 offer（发生 glare）：peer-a ('peer-a' < 'peer-b') 为 polite，接收 offer 并回发 answer；peer-b 为 impolite，忽略冲突 offer
  const offerFromA = sentA.find((c): c is Extract<VoiceClientCommand, { type: 'voice-signal' }> => c.type === 'voice-signal' && c.signal.type === 'offer')
  const offerFromB = sentB.find((c): c is Extract<VoiceClientCommand, { type: 'voice-signal' }> => c.type === 'voice-signal' && c.signal.type === 'offer')
  assert(offerFromA && offerFromB)

  await clientB.handleSignal('peer-a', offerFromA.signal)
  assert.equal(pcB.remoteDescription, null) // impolite 忽略冲突 offer

  await clientA.handleSignal('peer-b', offerFromB.signal)
  assert.equal(pcA.remoteDescription?.type, 'offer')
  assert.equal(pcA.addedCandidates.length, 1) // queued candidate 已冲刷
  const answerFromA = sentA.find((c): c is Extract<VoiceClientCommand, { type: 'voice-signal' }> => c.type === 'voice-signal' && c.signal.type === 'answer')
  assert(answerFromA)

  await clientB.handleSignal('peer-a', answerFromA.signal)
  assert.equal(pcB.remoteDescription?.type, 'answer')

  // 触发远端音轨挂载隐藏 <audio>
  const remoteTrack = new MockTrack()
  pcA.ontrack?.({ streams: [new MockMediaStream([remoteTrack])], track: remoteTrack })
  assert.equal(createdAudioElements.length, 1)
  assert.equal(createdAudioElements[0].hidden, true)
  assert.equal(createdAudioElements[0].attrs.playsinline, '')

  // 开启持续讲话后，高音量帧触发传声。闭麦立即停止传声。
  assert.equal(clientA.isMuted(), true)
  clientA.setMuted(false)
  sampleBytes.fill(200)
  intervalTicks.forEach(fn => fn())
  assert.equal(clientA.getState().speaking, true)
  assert(sentA.some(c => c.type === 'voice-speaking' && c.speaking === true))

  clientA.setMuted(true)
  assert.equal(clientA.isMuted(), true)
  assert.equal(streamA.getAudioTracks()[0].enabled, false)
  assert.equal(clientA.getState().speaking, false)
  assert(sentA.some(c => c.type === 'voice-mute' && c.muted === true))

  // updateMembers 移除 peer-b 时立即关闭 peerConnection 并清理 <audio>
  clientA.updateMembers([{ id: 'peer-a', name: 'A', muted: true, speaking: false }])
  assert.equal(pcA.closed, true)
  assert.equal(createdAudioElements[0].paused, true)
  assert.equal(createdAudioElements[0].srcObject, null)
  assert.equal(createdAudioElements[0].removed, true)

  // leave / destroy 完整释放麦克风轨、AudioContext 与连接
  clientA.leave()
  assert.equal(streamA.getAudioTracks()[0].stopped, true)
  assert(sentA.some(c => c.type === 'voice-leave'))
  clientB.destroy()
  assert.equal(pcB.closed, true)
  assert.equal(streamB.getAudioTracks()[0].stopped, true)
  assert(audioCtxClosed >= 2)
})

test('RoomVoiceClient handles glare stale-candidate flush, polite createOffer race, early offer before updateMembers, mute-while-joining, and restartIce under strict WebRTC mocks', async t => {
  function stubGlobal(key: string, value: unknown) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev)
      else delete (globalThis as Record<string, unknown>)[key]
    })
  }

  class MockTrack {
    enabled = true
    stopped = false
    kind = 'audio'
    stop() { this.stopped = true }
  }
  class MockMediaStream {
    private readonly tracks: MockTrack[]
    constructor(tracks: MockTrack[] = [new MockTrack()]) { this.tracks = tracks }
    getAudioTracks() { return this.tracks }
    getTracks() { return this.tracks }
  }

  let getUserMediaImpl: () => Promise<MockMediaStream> = async () => new MockMediaStream()
  stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => getUserMediaImpl(),
    },
  })
  stubGlobal('MediaStream', MockMediaStream)

  let createOfferDelayMs = 0
  let createAnswerDelayMs = 0
  const peerInstances: StrictMockPeerConnection[] = []

  class StrictMockPeerConnection {
    signalingState: RTCSignalingState = 'stable'
    connectionState: RTCPeerConnectionState = 'new'
    localDescription: RTCSessionDescriptionInit | null = null
    remoteDescription: RTCSessionDescriptionInit | null = null
    addedCandidates: RTCIceCandidateInit[] = []
    setLocalDescriptionCalls: { type?: RTCSdpType; stateAtCall: RTCSignalingState }[] = []
    restartIceCalls = 0
    closed = false
    onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null
    ontrack: ((ev: { streams: MockMediaStream[]; track: MockTrack }) => void) | null = null
    onnegotiationneeded: (() => void | Promise<void>) | null = null
    onconnectionstatechange: (() => void) | null = null

    constructor() { peerInstances.push(this) }
    addTrack() { void this.onnegotiationneeded?.() }
    async createOffer(): Promise<RTCSessionDescriptionInit> {
      if (createOfferDelayMs > 0) await new Promise(resolve => setTimeout(resolve, createOfferDelayMs))
      return { type: 'offer', sdp: 'v=0\r\nstrict-offer\r\n' }
    }
    async createAnswer(): Promise<RTCSessionDescriptionInit> {
      if (createAnswerDelayMs > 0) await new Promise(resolve => setTimeout(resolve, createAnswerDelayMs))
      return { type: 'answer', sdp: 'v=0\r\nstrict-answer\r\n' }
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.setLocalDescriptionCalls.push({ type: desc.type, stateAtCall: this.signalingState })
      if (desc.type === 'offer' && this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
        throw Object.assign(new Error(`cannot setLocalDescription(offer) while in ${this.signalingState}`), { name: 'InvalidStateError' })
      }
      if (desc.type === 'answer' && this.signalingState !== 'have-remote-offer') {
        throw Object.assign(new Error(`cannot setLocalDescription(answer) while in ${this.signalingState}`), { name: 'InvalidStateError' })
      }
      this.localDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      if (desc.type === 'offer' && this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
        throw Object.assign(new Error(`cannot setRemoteDescription(offer) while in ${this.signalingState}`), { name: 'InvalidStateError' })
      }
      if (desc.type === 'answer' && this.signalingState !== 'have-local-offer') {
        throw Object.assign(new Error(`cannot setRemoteDescription(answer) while in ${this.signalingState}`), { name: 'InvalidStateError' })
      }
      this.remoteDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
    }
    async addIceCandidate(candidate: RTCIceCandidateInit) {
      if (!this.remoteDescription) {
        throw Object.assign(new Error('remoteDescription is null'), { name: 'InvalidStateError' })
      }
      if (candidate.candidate === 'stale-cand-from-rejected-offer') {
        throw Object.assign(new Error('Unknown ufrag'), { name: 'OperationError' })
      }
      this.addedCandidates.push(candidate)
    }
    restartIce() { this.restartIceCalls++ }
    close() { this.closed = true }
  }
  stubGlobal('RTCPeerConnection', StrictMockPeerConnection)

  // 1. Impolite peer (peer-z) 忽略碰撞 offer 后缓存陈旧+有效 candidate，收到 answer 冲刷后仅应用有效 candidate 且不触发 onError
  const errors1: Error[] = []
  const sent1: VoiceClientCommand[] = []
  const clientZ = new RoomVoiceClient({
    send: c => { sent1.push(c) },
    onError: e => { errors1.push(e) },
  })
  await clientZ.join('peer-z')
  clientZ.updateMembers([
    { id: 'peer-z', name: 'Z', muted: false, speaking: false },
    { id: 'peer-a', name: 'A', muted: false, speaking: false },
  ])
  await new Promise(resolve => setTimeout(resolve, 10))
  const pcZ = peerInstances[0]
  assert.equal(pcZ.signalingState, 'have-local-offer')

  await clientZ.handleSignal('peer-a', { type: 'offer', sdp: 'v=0\r\ncolliding-offer\r\n' })
  assert.equal(pcZ.remoteDescription, null)
  await clientZ.handleSignal('peer-a', {
    type: 'candidate',
    candidate: { candidate: 'stale-cand-from-rejected-offer', sdpMid: '0', sdpMLineIndex: 0 },
  })
  await clientZ.handleSignal('peer-a', {
    type: 'candidate',
    candidate: { candidate: 'valid-cand', sdpMid: '0', sdpMLineIndex: 0 },
  })
  await clientZ.handleSignal('peer-a', { type: 'answer', sdp: 'v=0\r\nremote-answer\r\n' })

  assert.equal(pcZ.remoteDescription?.type, 'answer')
  assert.deepEqual(pcZ.addedCandidates, [{ candidate: 'valid-cand', sdpMid: '0', sdpMLineIndex: 0 }])
  assert.equal(errors1.length, 0)

  // 5. onconnectionstatechange 切换到 failed 时安全调用 pc.restartIce()
  pcZ.connectionState = 'connected'
  pcZ.onconnectionstatechange?.()
  assert.equal(pcZ.restartIceCalls, 0)
  pcZ.connectionState = 'failed'
  pcZ.onconnectionstatechange?.()
  assert.equal(pcZ.restartIceCalls, 1)
  // 若运行环境/Mock 不提供 restartIce 方法，状态变为 failed 时也不得抛错
  const pcZAny = pcZ as unknown as { restartIce?: () => void }
  delete pcZAny.restartIce
  assert.doesNotThrow(() => pcZ.onconnectionstatechange?.())
  clientZ.destroy()

  // 2. Polite peer (peer-a) 在 createOffer() 异步挂起期间收到远端 offer：不得在 have-remote-offer 中调用 setLocalDescription(offer)，无 InvalidStateError，且正常发出 answer
  createOfferDelayMs = 20
  createAnswerDelayMs = 35
  const errors2: Error[] = []
  const sent2: VoiceClientCommand[] = []
  const clientA = new RoomVoiceClient({
    send: c => { sent2.push(c) },
    onError: e => { errors2.push(e) },
  })
  await clientA.join('peer-a')
  clientA.updateMembers([
    { id: 'peer-a', name: 'A', muted: false, speaking: false },
    { id: 'peer-b', name: 'B', muted: false, speaking: false },
  ])
  const pcA = peerInstances[1]
  await new Promise(resolve => setTimeout(resolve, 5))
  await clientA.handleSignal('peer-b', { type: 'offer', sdp: 'v=0\r\npeer-b-offer\r\n' })
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.equal(errors2.length, 0)
  assert.equal(pcA.setLocalDescriptionCalls.some(c => c.type === 'offer' && c.stateAtCall === 'have-remote-offer'), false)
  assert.equal(sent2.some(c => c.type === 'voice-signal' && c.signal.type === 'offer'), false)
  assert.equal(sent2.some(c => c.type === 'voice-signal' && c.to === 'peer-b' && c.signal.type === 'answer'), true)
  clientA.destroy()
  createOfferDelayMs = 0
  createAnswerDelayMs = 0

  // 3. updateMembers 仅包含自己时提前到达的远端 offer 不得被丢弃，应正常回复 answer
  const errors3: Error[] = []
  const sent3: VoiceClientCommand[] = []
  const clientEarly = new RoomVoiceClient({
    send: c => { sent3.push(c) },
    onError: e => { errors3.push(e) },
  })
  await clientEarly.join('peer-a')
  clientEarly.updateMembers([{ id: 'peer-a', name: 'A', muted: false, speaking: false }])
  await clientEarly.handleSignal('peer-b', { type: 'offer', sdp: 'v=0\r\nearly-offer\r\n' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(errors3.length, 0)
  assert.equal(sent3.some(c => c.type === 'voice-signal' && c.to === 'peer-b' && c.signal.type === 'answer'), true)
  clientEarly.destroy()

  // 4. 获取麦克风期间请求闭麦，加入消息直接声明闭麦且音轨保持禁用。
  let resolveMic!: (stream: MockMediaStream) => void
  const delayedStream = new MockMediaStream()
  getUserMediaImpl = () => new Promise<MockMediaStream>(resolve => { resolveMic = resolve })
  const sent4: VoiceClientCommand[] = []
  const clientMuteRace = new RoomVoiceClient({ send: c => { sent4.push(c) } })
  const joinPromise = clientMuteRace.join('peer-a')
  clientMuteRace.setMuted(true)
  resolveMic(delayedStream)
  await joinPromise

  assert.equal(clientMuteRace.isJoined(), true)
  assert.equal(clientMuteRace.isMuted(), true)
  assert.equal(delayedStream.getAudioTracks()[0].enabled, false)
  assert.deepEqual(sent4, [{ type: 'voice-join', muted: true }])
  clientMuteRace.destroy()
})

test('RoomVoiceClient suppresses teardown InvalidStateError reports and resets muted when join rejects', async t => {
  function stubGlobal(key: string, value: unknown) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev)
      else delete (globalThis as Record<string, unknown>)[key]
    })
  }

  class MockTrack {
    enabled = true
    stopped = false
    kind = 'audio'
    stop() { this.stopped = true }
  }
  class MockMediaStream {
    private readonly tracks: MockTrack[]
    constructor(tracks: MockTrack[] = [new MockTrack()]) { this.tracks = tracks }
    getAudioTracks() { return this.tracks }
    getTracks() { return this.tracks }
  }

  let getUserMediaImpl: () => Promise<MockMediaStream> = async () => new MockMediaStream()
  stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: () => getUserMediaImpl(),
    },
  })
  stubGlobal('MediaStream', MockMediaStream)

  let onOfferStart: (() => void) | null = null
  let onAnswerStart: (() => void) | null = null
  const peerInstances: TeardownMockPeerConnection[] = []

  class TeardownMockPeerConnection {
    signalingState: RTCSignalingState = 'stable'
    connectionState: RTCPeerConnectionState = 'new'
    localDescription: RTCSessionDescriptionInit | null = null
    remoteDescription: RTCSessionDescriptionInit | null = null
    closed = false
    onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null
    ontrack: ((ev: { streams: MockMediaStream[]; track: MockTrack }) => void) | null = null
    onnegotiationneeded: (() => void | Promise<void>) | null = null
    onconnectionstatechange: (() => void) | null = null

    private pendingRejects: ((err: Error) => void)[] = []
    private negotiationPromise: Promise<void> | null = null

    constructor() { peerInstances.push(this) }
    addTrack() {
      this.negotiationPromise = Promise.resolve(this.onnegotiationneeded?.())
    }
    waitNegotiation() {
      return this.negotiationPromise ?? Promise.resolve()
    }
    createOffer(): Promise<RTCSessionDescriptionInit> {
      return new Promise((_, reject) => {
        this.pendingRejects.push(reject)
        onOfferStart?.()
      })
    }
    createAnswer(): Promise<RTCSessionDescriptionInit> {
      return new Promise((_, reject) => {
        this.pendingRejects.push(reject)
        onAnswerStart?.()
      })
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      this.remoteDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
    }
    async addIceCandidate() {}
    close() {
      this.closed = true
      const err = Object.assign(new Error('PeerConnection is closed'), { name: 'InvalidStateError' })
      while (this.pendingRejects.length) {
        this.pendingRejects.shift()!(err)
      }
    }
  }
  stubGlobal('RTCPeerConnection', TeardownMockPeerConnection)

  const selfMember: VoiceMember = { id: 'peer-a', name: 'A', muted: false, speaking: false }
  const remoteMember: VoiceMember = { id: 'peer-b', name: 'B', muted: false, speaking: false }

  // 1a/1b/1c. createOffer() 在协商途中因 leave() / destroy() / updateMembers([self]) 关闭 pc 而抛出 InvalidStateError 时，不得触发 onError
  for (const teardownAction of ['leave', 'destroy', 'removePeer'] as const) {
    const errors: Error[] = []
    let notifyOfferStarted!: () => void
    const offerStarted = new Promise<void>(resolve => { notifyOfferStarted = resolve })
    onOfferStart = notifyOfferStarted

    const client = new RoomVoiceClient({
      send: () => {},
      onError: err => { errors.push(err) },
    })
    await client.join('peer-a')
    const beforeCount = peerInstances.length
    client.updateMembers([selfMember, remoteMember])
    await offerStarted

    const pc = peerInstances[beforeCount]
    if (teardownAction === 'leave') {
      client.leave()
    } else if (teardownAction === 'destroy') {
      client.destroy()
    } else {
      client.updateMembers([selfMember])
    }
    await pc.waitNegotiation()

    assert.equal(pc.closed, true)
    assert.equal(errors.length, 0)
    client.destroy()
  }
  onOfferStart = null

  // 2. createAnswer() 在 handleSignal 途中因 leave() 关闭 pc 而抛出 InvalidStateError 时，不得触发 onError
  {
    const errors: Error[] = []
    let notifyAnswerStarted!: () => void
    const answerStarted = new Promise<void>(resolve => { notifyAnswerStarted = resolve })
    onAnswerStart = notifyAnswerStarted

    const client = new RoomVoiceClient({
      send: () => {},
      onError: err => { errors.push(err) },
    })
    await client.join('peer-a')
    const beforeCount = peerInstances.length
    const signalPromise = client.handleSignal('peer-b', { type: 'offer', sdp: 'v=0\r\nincoming-offer\r\n' })
    await answerStarted

    const pc = peerInstances[beforeCount]
    client.leave()
    await signalPromise

    assert.equal(pc.closed, true)
    assert.equal(errors.length, 0)
    client.destroy()
  }
  onAnswerStart = null

  // 3. join() 等待 getUserMedia() 期间调用 setMuted(true)，随后 getUserMedia() 拒绝时，必须重置 muted=false 且 joined=false
  {
    const errors: Error[] = []
    let rejectMic!: (err: Error) => void
    getUserMediaImpl = () => new Promise<MockMediaStream>((_, reject) => { rejectMic = reject })

    const client = new RoomVoiceClient({
      send: () => {},
      onError: err => { errors.push(err) },
    })
    const joinPromise = client.join('peer-a')
    client.setMuted(true)
    assert.equal(client.getState().muted, true)

    rejectMic(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
    await assert.rejects(() => joinPromise, /麦克风权限/)

    const state = client.getState()
    assert.equal(state.joined, false)
    assert.equal(state.joining, false)
    assert.equal(state.muted, false)
    assert.equal(client.isMuted(), false)
    assert.equal(errors.length, 1)
    client.destroy()
  }
})

function rawRequest(
  url: string,
  { method = 'GET', headers, body, timeoutMs = 4000 }:
    { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

function rawGet(url: string, headers: Record<string, string> = {}, timeoutMs = 4000) {
  return rawRequest(url, { headers, timeoutMs })
}

test('F29: configures SQLite WAL/PRAGMAs/indexes and performs bounded pruneExpired & isSessionActive checks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-f29-store-'))
  const dbPath = join(dir, 'store.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))

  const store = new Store(dbPath)
  try {
    const probe = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const journal = probe.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      assert.equal(journal.journal_mode.toLowerCase(), 'wal')

      const indexes = (probe.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'",
      ).all() as { name: string }[]).map(row => row.name)
      for (const expected of [
        'accounts_role', 'web_sessions_expiry', 'web_sessions_user', 'review_access_user',
        'review_likes_user', 'rankings_score', 'rankings_flowers', 'custom_words_category_word',
        'match_logs_created_at', 'admin_audit_created_at', 'web_reviews_author_id',
        'web_reviews_featured_id', 'web_reviews_featured_likes', 'web_reviews_featured_views',
        'web_reviews_submitted_featured_id', 'web_reviews_mode_trim',
      ]) {
        assert(indexes.includes(expected), `missing SQLite index: ${expected}`)
      }
    } finally {
      probe.close()
    }

    // Verify Store's own DB PRAGMAs directly
    const internalDb = (store as unknown as { db: DatabaseSync }).db
    assert.equal((internalDb.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, 1)
    assert.equal((internalDb.prepare('PRAGMA temp_store').get() as { temp_store: number }).temp_store, 2)
    assert.equal((internalDb.prepare('PRAGMA cache_size').get() as { cache_size: number }).cache_size, -16000)
    assert.equal((internalDb.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1)

    // isSessionActive + bounded pruneExpired
    const activeUser = await store.createUser('活跃用户', 'active_f29', 'password123')
    const activeSess = store.session(activeUser.id)
    assert.equal(store.isSessionActive(activeSess.token), true)
    assert.equal(store.isSessionActive('invalid-token'), false)

    const oldGuest1 = await store.createUser('旧游客1', undefined, undefined, 'guest')
    const oldGuest2 = await store.createUser('旧游客2', undefined, undefined, 'guest')
    const oldGuest3 = await store.createUser('旧游客3', undefined, undefined, 'guest')
    const freshGuest = await store.createUser('新游客', undefined, undefined, 'guest')
    const guestWithSession = await store.createUser('在线游客', undefined, undefined, 'guest')
    const guestSess = store.session(guestWithSession.id)

    const now = Date.now()
    const expiredGuestAge = 31 * 86_400_000
    internalDb.prepare('UPDATE accounts SET createdAt = ?, lastLoginAt = ? WHERE id IN (?, ?, ?, ?)').run(
      now - expiredGuestAge, now - expiredGuestAge, oldGuest1.id, oldGuest2.id, oldGuest3.id, guestWithSession.id,
    )
    internalDb.prepare('UPDATE accounts SET createdAt = ? WHERE id = ?').run(now - 5_000, freshGuest.id)

    // Create 3 expired sessions on activeUser + 1 expired verification
    const s1 = store.session(activeUser.id)
    const s2 = store.session(activeUser.id)
    const s3 = store.session(activeUser.id)
    internalDb.prepare('UPDATE web_sessions SET expires = ? WHERE digest IN (?, ?, ?)').run(
      now - 1000,
      createHash('sha256').update(s1.token).digest('hex'),
      createHash('sha256').update(s2.token).digest('hex'),
      createHash('sha256').update(s3.token).digest('hex'),
    )
    store.bindEmail(activeUser.id, 'f29@example.test')
    store.startEmailVerification(activeUser.id, 'f29@example.test')
    internalDb.prepare('UPDATE email_verifications SET expires = ? WHERE account = ?').run(now - 1000, activeUser.id)

    // Batch 1: limit 2 deletes at most 2 expired sessions, 1 verification, 2 old orphaned guests
    const firstBatch = store.pruneExpired(now, 2)
    assert.equal(firstBatch.sessions, 2)
    assert.equal(firstBatch.verifications, 1)
    assert.equal(firstBatch.guests, 2)

    // Batch 2: cleans up remaining 1 expired session and 1 old orphaned guest
    const secondBatch = store.pruneExpired(now, 2)
    assert.equal(secondBatch.sessions, 1)
    assert.equal(secondBatch.verifications, 0)
    assert.equal(secondBatch.guests, 1)

    // Active sessions and guests younger than the configured retention window must be preserved.
    assert.equal(store.isSessionActive(activeSess.token), true)
    assert.equal(store.isSessionActive(guestSess.token), true)
    assert(internalDb.prepare('SELECT 1 FROM accounts WHERE id = ?').get(freshGuest.id))
    assert(internalDb.prepare('SELECT 1 FROM accounts WHERE id = ?').get(guestWithSession.id))

    // Banning invalidates isSessionActive immediately
    store.setBan(activeUser.id, true)
    assert.equal(store.isSessionActive(activeSess.token), false)
  } finally {
    store.close()
  }
})

test('F29: HTTP compression (br/gzip/q=0/threshold/binary), cache headers, weak ETag 304, and idempotent close()', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-f29-http-'))
  const assetsDir = join(dir, 'assets')
  await mkdir(assetsDir, { recursive: true })
  const jsBody = 'export const msg = "' + 'hello-moewdoodle-'.repeat(12_000) + '";\n'
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2048, 7)])
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>喵朵朵测试</title>')
  await writeFile(join(assetsDir, 'bundle.abc123.js'), jsBody)
  await writeFile(join(assetsDir, 'image.abc123.png'), pngBytes)

  const host = await startHost(':memory:', dir)
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  // /assets/*.js with br + gzip -> br + immutable + weak ETag -> 304 on If-None-Match
  const brRes = await rawGet(`${host.origin}/assets/bundle.abc123.js`, { 'Accept-Encoding': 'gzip, br' })
  assert.equal(brRes.status, 200)
  assert.equal(brRes.headers['content-encoding'], 'br')
  assert.match(String(brRes.headers['cache-control']), /public, max-age=31536000, immutable/)
  assert.match(String(brRes.headers.vary), /Accept-Encoding/i)
  const etag = String(brRes.headers.etag)
  assert(etag.startsWith('W/'), `expected weak ETag starting with W/, got ${etag}`)
  assert.equal(brotliDecompressSync(brRes.body).toString('utf8'), jsBody)

  const res304 = await rawGet(`${host.origin}/assets/bundle.abc123.js`, {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': etag,
  })
  assert.equal(res304.status, 304)

  // br;q=0 falls back to gzip
  const gzipRes = await rawGet(`${host.origin}/assets/bundle.abc123.js`, { 'Accept-Encoding': 'br;q=0, gzip;q=0.9' })
  assert.equal(gzipRes.status, 200)
  assert.equal(gzipRes.headers['content-encoding'], 'gzip')
  assert.equal(gunzipSync(gzipRes.body).toString('utf8'), jsBody)

  // Binary PNG skips compression
  const pngRes = await rawGet(`${host.origin}/assets/image.abc123.png`, { 'Accept-Encoding': 'br, gzip' })
  assert.equal(pngRes.status, 200)
  assert.equal(pngRes.headers['content-encoding'], undefined)
  assert.equal(pngRes.body.length, pngBytes.length)

  // index.html no-cache, /healthz no-store, tiny /api/me uncompressed
  const htmlRes = await rawGet(`${host.origin}/index.html`, { 'Accept-Encoding': 'br, gzip' })
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers['cache-control'], 'no-cache')

  const healthRes = await rawGet(`${host.origin}/healthz`, { 'Accept-Encoding': 'gzip' })
  assert.equal(healthRes.status, 200)
  assert.equal(healthRes.headers['cache-control'], 'no-store')

  const tinyApi = await rawGet(`${host.origin}/api/me`, { 'Accept-Encoding': 'br, gzip' })
  assert.equal(tinyApi.status, 200)
  assert.equal(tinyApi.headers['content-encoding'], undefined)
  assert.equal(tinyApi.headers['cache-control'], 'no-store')
  assert.match(String(tinyApi.headers.vary), /Accept-Encoding/i)

  // Large JSON response (/api/home with >1024B announcement) compresses cleanly and uses store.categories()
  const adminToken = 'setup-secret-token-for-testing-24chars'
  const host2 = await startHost(':memory:', dir, { setupToken: adminToken })
  t.after(() => host2.close())
  const adminLogin = await request(host2.origin, '/api/auth/setup-admin', {
    body: { name: '管理员', username: 'f29_http_admin', password: 'admin-password', token: adminToken },
  })
  const adminCookie = sessionCookie(adminLogin.response)
  await request(host2.origin, '/api/admin/action', {
    cookie: adminCookie,
    body: { type: 'announcement', value: '公告内容测试'.repeat(220) },
  })
  const homeRes = await rawGet(`${host2.origin}/api/home`, { 'Accept-Encoding': 'gzip' })
  assert.equal(homeRes.status, 200)
  assert.equal(homeRes.headers['content-encoding'], 'gzip')
  assert.equal(homeRes.headers['cache-control'], 'no-store')
  const homeJson = JSON.parse(gunzipSync(homeRes.body).toString('utf8')) as { categories: string[]; announcement: string }
  assert(homeJson.categories.includes('全部'))
  assert(homeJson.categories.includes('动物'))
  assert.equal(homeJson.announcement, '公告内容测试'.repeat(220))

  // Idempotent close() completes rapidly
  await Promise.all([host.close(), host.close()])
})

test('F29: express.static streams >250KB high-entropy JS bundle (>100KB compressed) across gzip/br without hanging', { timeout: 6000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moewdoodle-f29-static-large-'))
  const assetsDir = join(dir, 'assets')
  await mkdir(assetsDir, { recursive: true })

  const chunks: string[] = []
  for (let i = 0; i < 6500; i++) {
    chunks.push(createHash('sha256').update(`moewdoodle-bundle-${i}`).digest('base64url'))
  }
  const largeBundle = `export const tokens = [\n"${chunks.join('",\n"')}"\n];\n`
  assert(Buffer.byteLength(largeBundle, 'utf8') > 250_000)

  await writeFile(join(dir, 'index.html'), '<!doctype html><title>大体积资源测试</title>')
  await writeFile(join(assetsDir, 'index-bundle123.js'), largeBundle)

  const host = await startHost(':memory:', dir)
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  const cases: Array<{ acceptEncoding: string; expectedEncoding: 'gzip' | 'br'; decompress: (buf: Buffer) => Buffer }> = [
    { acceptEncoding: 'gzip', expectedEncoding: 'gzip', decompress: gunzipSync },
    { acceptEncoding: 'br', expectedEncoding: 'br', decompress: brotliDecompressSync },
    { acceptEncoding: 'gzip, br', expectedEncoding: 'br', decompress: brotliDecompressSync },
  ]

  for (const { acceptEncoding, expectedEncoding, decompress } of cases) {
    const res = await rawGet(`${host.origin}/assets/index-bundle123.js`, { 'Accept-Encoding': acceptEncoding }, 3000)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-encoding'], expectedEncoding)
    assert.match(String(res.headers.vary), /Accept-Encoding/i)
    assert(res.body.length > 100_000, `expected >100KB ${expectedEncoding} output, got ${res.body.length}B`)
    assert.equal(decompress(res.body).toString('utf8'), largeBundle)
  }

  // Aborting a compressed stream mid-transfer must tear down cleanly without crashing the host
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest(`${host.origin}/assets/index-bundle123.js`, {
      method: 'GET',
      headers: { 'Accept-Encoding': 'gzip, br' },
    }, res => {
      res.once('data', () => {
        req.destroy()
        resolve()
      })
      res.on('error', () => resolve())
    })
    req.on('error', err => {
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') resolve()
      else reject(err)
    })
    req.end()
  })

  const afterAbort = await rawGet(`${host.origin}/healthz`, {}, 2000)
  assert.equal(afterAbort.status, 200)
})

test('F29: compressionMiddleware short-circuits pre-decide and same-tick destroyed responses without leaking listeners or compressors', { timeout: 5000 }, async t => {
  const app = express()
  app.use(compressionMiddleware)

  let pendingProbe: Promise<void> = Promise.resolve()

  app.get('/pre-destroy', (_req, res) => {
    pendingProbe = (async () => {
      res.status(200).type('application/javascript')
      const closeBefore = res.listenerCount('close')
      const drainBefore = res.listenerCount('drain')
      res.destroy()
      await once(res, 'close')
      assert.equal(res.destroyed, true)

      let writeCbErr: Error | null | undefined
      const writeRet = res.write('x'.repeat(2048), err => { writeCbErr = err })
      assert.equal(writeRet, false)
      assert(writeCbErr instanceof Error, 'expected pre-decide write callback error on destroyed response')

      let endCbCalled = false
      const endRet = res.end('y'.repeat(2048), () => { endCbCalled = true })
      assert.equal(endRet, res)
      assert.equal(endCbCalled, true)
      assert.equal(res.listenerCount('drain'), 0)
      assert.equal(res.listenerCount('drain'), drainBefore)
      assert.equal(res.listenerCount('close'), closeBefore)
      assert.equal(res.getHeader('content-encoding'), undefined)
    })()
  })

  app.get('/pre-destroy-write-only', (_req, res) => {
    pendingProbe = (async () => {
      res.status(200).type('application/javascript')
      const closeBefore = res.listenerCount('close')
      res.destroy()
      await once(res, 'close')

      let writeCbErr: Error | null | undefined
      const writeRet = res.write('small-chunk', err => { writeCbErr = err })
      assert.equal(writeRet, false)
      assert(writeCbErr instanceof Error)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(res.listenerCount('drain'), 0)
      assert.equal(res.listenerCount('close'), closeBefore)
      assert.equal(res.getHeader('content-encoding'), undefined)
    })()
  })

  app.get('/same-tick-destroy', (_req, res) => {
    try {
      res.status(200).type('application/javascript')
      const firstRet = res.write('a'.repeat(2048))
      assert.equal(firstRet, true)
      res.destroy()
      assert.equal(res.destroyed, true)

      let secondCbErr: Error | null | undefined
      const secondRet = res.write('b'.repeat(2048), err => { secondCbErr = err })
      assert.equal(secondRet, false)
      assert(secondCbErr instanceof Error, 'expected same-tick post-decide write callback error on destroyed response')

      let endCbCalled = false
      const endRet = res.end('c'.repeat(128), () => { endCbCalled = true })
      assert.equal(endRet, res)
      assert.equal(endCbCalled, true)
      assert.equal(res.listenerCount('drain'), 0)
      pendingProbe = Promise.resolve()
    } catch (err) {
      pendingProbe = Promise.reject(err)
    }
  })

  app.get('/ok', (_req, res) => {
    res.status(200).type('application/javascript').send('export const ok = "' + 'z'.repeat(2048) + '";')
  })

  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const origin = `http://127.0.0.1:${addr.port}`

  const fireExpectReset = (path: string, acceptEncoding: string) => new Promise<void>((resolve, reject) => {
    const req = httpRequest(`${origin}${path}`, {
      method: 'GET',
      headers: { 'Accept-Encoding': acceptEncoding },
    }, res => {
      res.resume()
      res.on('end', resolve)
      res.on('close', resolve)
      res.on('error', () => resolve())
    })
    req.on('error', () => resolve())
    req.setTimeout(2000, () => reject(new Error(`timeout waiting for ${path}`)))
    req.end()
  })

  for (const encoding of ['gzip', 'br']) {
    await fireExpectReset('/pre-destroy', encoding)
    await pendingProbe

    await fireExpectReset('/pre-destroy-write-only', encoding)
    await pendingProbe

    await fireExpectReset('/same-tick-destroy', encoding)
    await pendingProbe
  }

  const healthy = await rawGet(`${origin}/ok`, { 'Accept-Encoding': 'gzip, br' }, 2000)
  assert.equal(healthy.status, 200)
  assert.equal(healthy.headers['content-encoding'], 'br')
  assert.equal(brotliDecompressSync(healthy.body).toString('utf8'), 'export const ok = "' + 'z'.repeat(2048) + '";')
})

test('F29: sendRaw enforces two-tier WS backpressure and Rooms evicts idle rooms', async () => {
  const store = new Store(':memory:')
  try {
    // 1. sendRaw backpressure checks
    let sentPayloads: string[] = []
    let terminated = 0
    const softBufferedSocket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 300_000,
      send(payload: string, cb?: (err?: Error) => void) {
        sentPayloads.push(payload)
        cb?.()
      },
      terminate() { terminated++ },
    } as unknown as WebSocket

    // 仅临时猜题提示可以略过，画布增量与结束帧保持完整。
    sendRoomEvent(softBufferedSocket, { type: 'points', id: 'm1', points: [[0.1, 0.1, 1]] })
    sendRoomEvent(softBufferedSocket, { type: 'guess-feedback', feedback: 'wrong' })
    assert.equal(sentPayloads.length, 1)
    assert.equal(terminated, 0)

    // Critical event still delivered below 1 MB
    sendRoomEvent(softBufferedSocket, { type: 'end', id: 'm1' })
    assert.deepEqual(sentPayloads.map(payload => JSON.parse(payload).type), ['points', 'end'])
    assert.equal(terminated, 0)

    // Hard backpressure > 1 MB terminates socket without sending (both critical and ephemeral events)
    sentPayloads = []
    const stalledSocket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 1_100_000,
      send(payload: string) { sentPayloads.push(payload) },
      terminate() { terminated++ },
    } as unknown as WebSocket
    sendRaw(stalledSocket, '{"type":"end","id":"m1"}', false)
    sendRoomEvent(stalledSocket, { type: 'points', id: 'm1', points: [[0.1, 0.1, 1]] })
    assert.equal(sentPayloads.length, 0)
    assert.equal(terminated, 2)

    // Throwing socket.send terminates safely without throwing to caller
    const throwingSocket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send() { throw new Error('broken pipe') },
      terminate() { terminated++ },
    } as unknown as WebSocket
    assert.doesNotThrow(() => sendRaw(throwingSocket, '{"type":"end","id":"m1"}', false))
    assert.equal(terminated, 3)

    // 2. Idle room eviction & closeAll()
    const rooms = new Rooms(store, { idleTimeoutMs: 50 })
    const hostUser = await store.createUser('房主', undefined, undefined, 'guest')
    const summary = rooms.create({
      title: '空闲测试房', mode: 'together', capacity: 4, rounds: 3, seconds: 60,
      category: '全部', visibility: 'public', chooseWord: false, artistOrder: 'rotate',
      hints: 'automatic', wordSource: 'default', privateWords: [], password: '',
    }, hostUser)
    assert.equal(rooms.publicSummaries().length, 1)
    assert.equal(rooms.active.has(summary.id), true)

    rooms.tick(Date.now() + 200)
    assert.equal(rooms.active.size, 0)
    assert.equal(rooms.publicSummaries().length, 0)

    rooms.create({
      title: '待关闭房', mode: 'together', capacity: 4, rounds: 3, seconds: 60,
      category: '全部', visibility: 'public', chooseWord: false, artistOrder: 'rotate',
      hints: 'automatic', wordSource: 'default', privateWords: [], password: '',
    }, hostUser)
    rooms.closeAll('shutdown')
    assert.equal(rooms.active.size, 0)
  } finally {
    store.close()
  }
})

test('F30: validates expanded votes, direct moderation and choice schemas with backward compatibility', () => {
  const targetId = randomUUID()
  const allKinds: VoteKind[] = ['skip', 'restart', 'kick', 'mute', 'unmute', 'reroll', 'end', 'wordbank']
  for (const kind of allKinds) {
    assert.equal(voteKindSchema.parse(kind), kind)
    assert.equal(commandSchema.parse({ type: 'vote', action: kind, target: targetId }).action, kind)
    assert.equal(commandSchema.parse({ type: 'vote', kind, targetId }).kind, kind)
  }
  assert.deepEqual(
    commandSchema.parse({ type: 'host-mute', target: targetId, muted: true }),
    { type: 'host-mute', target: targetId, muted: true },
  )

  assert.throws(() => commandSchema.parse({ type: 'vote' }))
  assert.throws(() => commandSchema.parse({ type: 'vote', action: 'bogus-action' }))
  assert.throws(() => commandSchema.parse({ type: 'host-mute', target: 'not-a-uuid', muted: true }))
  assert.throws(() => commandSchema.parse({ type: 'host-mute', target: targetId, muted: 'yes' }))
  assert.doesNotThrow(() => commandSchema.parse({ type: 'choose', index: 3 }))
  assert.throws(() => commandSchema.parse({ type: 'choose', index: 4 }))
  assert.throws(() => commandSchema.parse({ type: 'host-kick', target: 'not-a-uuid' }))
})

test('F30: enforces vote mute/unmute, host-mute, strict muted boolean, chat/guess block, and voice mute', { timeout: 9000 }, async t => {
  const host = await startHost(':memory:', 'dist/site')
  t.after(() => host.close())

  const p1 = await guest(host.origin, '房主甲')
  const p2 = await guest(host.origin, '玩家乙')
  const p3 = await guest(host.origin, '玩家丙')

  const room = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: p1.cookie,
    body: {
      title: '禁言投票测试房', mode: 'guess', rounds: 2, seconds: 60,
      artistOrder: 'host', wordSource: 'private', privateWords: [{ word: '西瓜' }, { word: '月亮' }],
    },
  })).data.room.id

  const ws1 = await openSocket(t, host.origin, p1.cookie)
  const ws2 = await openSocket(t, host.origin, p2.cookie)
  const ws3 = await openSocket(t, host.origin, p3.cookie)
  for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room, password: '' })
  const initialState = await ws1.event('state', e => e.state.players.length === 3)
  assert.equal(initialState.state.players.every(p => p.muted === false), true)
  assert.equal(initialState.state.vote, null)

  // Boundary guards: self-mute, nonexistent target, unmuting unmuted player
  ws1.send({ type: 'vote', action: 'mute', target: p1.user.id })
  assert((await ws1.event('error')).message)
  ws1.send({ type: 'vote', action: 'mute', target: randomUUID() })
  assert((await ws1.event('error')).message)
  ws1.send({ type: 'vote', action: 'unmute', target: p3.user.id })
  assert((await ws1.event('error')).message)

  // Non-host host-mute rejected
  ws2.send({ type: 'host-mute', target: p3.user.id, muted: true })
  assert((await ws2.event('error')).message)

  // p3 joins voice and speaks before being muted
  ws3.send({ type: 'voice-join' })
  await ws1.event('voice-state', e => e.members.some(m => m.id === p3.user.id && !m.muted))
  ws3.send({ type: 'voice-speaking', speaking: true })
  await ws1.event('voice-state', e => e.members.some(m => m.id === p3.user.id && m.speaking))

  // Vote mute p3: 1/2 updates RoomState.vote, duplicate vote ignored, 2/2 mutes chat & voice
  ws1.send({ type: 'vote', action: 'mute', target: p3.user.id })
  const progress = await ws2.event('state', e => e.state.vote?.kind === 'mute' && e.state.vote.voters.length === 1)
  assert.equal(progress.state.vote?.needed, 2)
  assert.equal(progress.state.vote?.targetId, p3.user.id)
  assert.equal(progress.state.vote?.initiatorId, p1.user.id)

  ws1.send({ type: 'vote', action: 'mute', target: p3.user.id })
  ws2.send({ type: 'vote', action: 'mute', target: p3.user.id })
  const mutedState = await ws1.event('state', e => e.state.players.find(p => p.id === p3.user.id)?.muted === true)
  assert.equal(mutedState.state.vote, null)
  const forcedVoiceMute = await ws1.event('voice-state', e => e.members.some(m => m.id === p3.user.id && m.muted && !m.speaking))
  assert.equal(forcedVoiceMute.members.find(m => m.id === p3.user.id)?.muted, true)

  // Cannot unmute-bypass via voice-mute(false) or voice-leave + voice-join while room-muted
  ws3.send({ type: 'voice-mute', muted: false })
  assert.match((await ws3.event('error')).message, /禁言/)
  ws3.send({ type: 'voice-leave' })
  await ws1.event('voice-state', e => e.members.length === 0)
  ws3.send({ type: 'voice-join' })
  const rejoinedVoice = await ws1.event('voice-state', e => e.members.length === 1)
  assert.equal(rejoinedVoice.members[0].muted, true)

  // Already-muted target cannot be mute-voted again
  ws1.send({ type: 'vote', action: 'mute', target: p3.user.id })
  assert((await ws1.event('error')).message)

  // Start match: muted p3 sending exact answer must be blocked (no score, no reveal, no guess-feedback)
  ws1.send({ type: 'start' })
  await selectRoomWord(ws1)
  const drawState = await ws1.event('state', e => e.state.phase === 'drawing')
  const answer = drawState.state.prompt!
  ws3.send({ type: 'chat', text: answer })
  assert.match((await ws3.event('error')).message, /禁言/)
  await assert.rejects(ws3.event('guess-feedback', undefined, 100), { name: 'AbortError' })
  await assert.rejects(ws1.event('state', e => e.state.phase === 'reveal', 120), { name: 'AbortError' })

  // Vote unmute restores muted === false and allows guessing & unmuted voice join
  ws1.send({ type: 'vote', kind: 'unmute', targetId: p3.user.id })
  ws2.send({ type: 'vote', kind: 'unmute', targetId: p3.user.id })
  const unmutedState = await ws1.event('state', e => e.state.players.find(p => p.id === p3.user.id)?.muted === false)
  assert.equal(unmutedState.state.players.find(p => p.id === p3.user.id)?.muted, false)

  ws3.send({ type: 'voice-leave' })
  await ws1.event('voice-state', e => e.members.length === 0)
  ws3.send({ type: 'voice-join' })
  const unmutedVoice = await ws1.event('voice-state', e => e.members.some(m => m.id === p3.user.id && !m.muted))
  assert.equal(unmutedVoice.members[0].muted, false)

  // Host mute + host unmute clears open mute vote
  ws2.send({ type: 'vote', action: 'mute', target: p3.user.id })
  await ws1.event('state', e => e.state.vote?.kind === 'mute')
  ws1.send({ type: 'host-mute', target: p3.user.id, muted: true })
  const hostMuted = await ws1.event('state', e => e.state.players.find(p => p.id === p3.user.id)?.muted === true && e.state.vote === null)
  assert.equal(hostMuted.state.vote, null)
  ws1.send({ type: 'host-mute', target: p3.user.id, muted: false })
  await ws1.event('state', e => e.state.players.find(p => p.id === p3.user.id)?.muted === false)
})

test('F30: handles vote reroll (drawing & choosing), vote end with match_logs, and disconnect quorum recalculation', { timeout: 9000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const token = 'setup-secret-token-for-testing-24chars'
  const host = await startHost(':memory:', 'dist/site', { setupToken: token })
  t.after(() => host.close())

  const adminRes = await request(host.origin, '/api/auth/setup-admin', {
    body: { name: '战绩超管', username: 'f30_admin', password: 'admin-password', token },
  })
  const adminCookie = sessionCookie(adminRes.response)

  const p1 = await guest(host.origin, '甲')
  const p2 = await guest(host.origin, '乙')
  const p3 = await guest(host.origin, '丙')
  const p4 = await guest(host.origin, '丁')

  // 1. Drawing-phase reroll + end vote
  const room1 = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: p1.cookie,
    body: {
      title: '换题结束房', mode: 'guess', rounds: 3, seconds: 60, chooseWord: false,
      wordSource: 'private', privateWords: [{ word: '猫咪' }, { word: '狗狗' }, { word: '兔子' }],
    },
  })).data.room.id

  const ws1 = await openSocket(t, host.origin, p1.cookie)
  const ws2 = await openSocket(t, host.origin, p2.cookie)
  const ws3 = await openSocket(t, host.origin, p3.cookie)
  for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room1, password: '' })
  await ws1.event('state', e => e.state.players.length === 3)

  // Lobby rejects reroll and end
  ws1.send({ type: 'vote', action: 'reroll' })
  assert((await ws1.event('error')).message)
  ws1.send({ type: 'vote', action: 'end' })
  assert((await ws1.event('error')).message)

  ws1.send({ type: 'start' })
  await selectRoomWord(ws1)
  const d1 = await ws1.event('state', e => e.state.phase === 'drawing')
  const d2 = await ws2.event('state', e => e.state.phase === 'drawing')
  const d3 = await ws3.event('state', e => e.state.phase === 'drawing')
  const artistId = d1.state.artist!
  const artistWs = artistId === p1.user.id ? ws1 : artistId === p2.user.id ? ws2 : ws3
  const artistState = artistId === p1.user.id ? d1 : artistId === p2.user.id ? d2 : d3
  const oldPrompt = artistState.state.prompt!

  const markId = randomUUID()
  artistWs.send({ type: 'begin', id: markId, pen: { brush: 'round', color: '#000000', width: 4 }, point: [0.2, 0.2, 1] })
  artistWs.send({ type: 'end', id: markId })
  await ws1.event('end', e => e.id === markId)

  const voters = [ws1, ws2, ws3].filter(w => w !== artistWs)
  // Non-targeted vote must not populate stray targetId even if client sends target
  voters[0].send({ type: 'vote', action: 'reroll', target: p4.user.id })
  const rerollProgress = await ws1.event('state', e => e.state.vote?.kind === 'reroll')
  assert.equal(rerollProgress.state.vote?.targetId, undefined)
  voters[1].send({ type: 'vote', action: 'reroll' })
  const rerollReveal = await artistWs.event('state', e => e.state.phase === 'reveal')
  assert.equal(rerollReveal.state.reveal?.answer, oldPrompt)
  t.mock.timers.setTime(rerollReveal.state.deadline!)
  const cleared = await ws1.event('board', e => e.marks.length === 0)
  assert.deepEqual(cleared.marks, [])
  await selectRoomWord(artistWs)
  const rerolled = await artistWs.event('state', e => e.state.phase === 'drawing' && e.state.prompt !== oldPrompt)
  assert.equal(rerolled.state.round, 1)
  assert.notEqual(rerolled.state.prompt, oldPrompt)

  // Majority end reveals the current answer and records the match after the result timer.
  ws1.send({ type: 'vote', action: 'end' })
  ws2.send({ type: 'vote', action: 'end' })
  const endReveal = await ws1.event('state', e => e.state.phase === 'reveal' && e.state.prompt !== oldPrompt)
  t.mock.timers.setTime(endReveal.state.deadline!)
  const finished = await ws1.event('state', e => e.state.phase === 'finished')
  assert.equal(finished.state.phase, 'finished')
  assert.equal(finished.state.artist, null)
  assert.equal(finished.state.deadline, null)

  // Finished rejects reroll and end
  ws1.send({ type: 'vote', action: 'reroll' })
  assert((await ws1.event('error')).message)
  ws1.send({ type: 'vote', action: 'end' })
  assert((await ws1.event('error')).message)

  const matches = await request<{ matches: MatchLogEntry[] }>(host.origin, '/api/admin/matches', { cookie: adminCookie })
  assert(matches.data.matches.some(m => m.roomCode === room1))

  // 2. Choosing-phase reroll
  const room2 = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: p1.cookie,
    body: {
      title: '选词换题房', mode: 'guess', rounds: 1, seconds: 60, chooseWord: true, category: '全部',
    },
  })).data.room.id
  const cw1 = await openSocket(t, host.origin, p1.cookie)
  const cw2 = await openSocket(t, host.origin, p2.cookie)
  const cw3 = await openSocket(t, host.origin, p3.cookie)
  for (const ws of [cw1, cw2, cw3]) ws.send({ type: 'join', room: room2, password: '' })
  await cw1.event('state', e => e.state.players.length === 3)
  cw1.send({ type: 'start' })
  const c1 = await cw1.event('state', e => e.state.phase === 'choosing')
  const c2 = await cw2.event('state', e => e.state.phase === 'choosing')
  const c3 = await cw3.event('state', e => e.state.phase === 'choosing')
  const cArtistId = c1.state.artist!
  const cArtistWs = cArtistId === p1.user.id ? cw1 : cArtistId === p2.user.id ? cw2 : cw3
  const cArtistState = cArtistId === p1.user.id ? c1 : cArtistId === p2.user.id ? c2 : c3
  const oldChoices = cArtistState.state.choices!
  assert.equal(oldChoices.length, 4)

  const cVoters = [cw1, cw2, cw3].filter(w => w !== cArtistWs)
  cVoters[0].send({ type: 'vote', action: 'reroll' })
  cVoters[1].send({ type: 'vote', action: 'reroll' })
  const rerolledChoose = await cArtistWs.event(
    'state',
    e => e.state.phase === 'choosing' && JSON.stringify(e.state.choices) !== JSON.stringify(oldChoices),
  )
  assert.equal(rerolledChoose.state.round, 1)
  assert.equal(rerolledChoose.state.choices?.length, 4)

  // 3. Peer disconnect recalculates vote quorum without hanging + target leave cancels targeted vote
  const room3 = (await request<{ room: RoomSummary }>(host.origin, '/api/rooms', {
    cookie: p1.cookie,
    body: { title: '断线重算房', mode: 'together' },
  })).data.room.id
  const q1 = await openSocket(t, host.origin, p1.cookie)
  const q2 = await openSocket(t, host.origin, p2.cookie)
  const q3 = await openSocket(t, host.origin, p3.cookie)
  const q4 = await openSocket(t, host.origin, p4.cookie)
  for (const ws of [q1, q2, q3, q4]) ws.send({ type: 'join', room: room3, password: '' })
  await q1.event('state', e => e.state.players.length === 4)

  q1.send({ type: 'vote', action: 'mute', target: p4.user.id })
  await q2.event('state', e => e.state.vote?.kind === 'mute')
  q3.ws.close()
  await q1.event('state', e => e.state.players.some(p => p.id === p3.user.id && !p.online))

  q2.send({ type: 'vote', action: 'mute', target: p4.user.id })
  const qMuted = await q1.event('state', e => e.state.players.find(p => p.id === p4.user.id)?.muted === true)
  assert.equal(qMuted.state.players.find(p => p.id === p4.user.id)?.muted, true)

  // Target leave cancels open unmute vote cleanly
  q1.send({ type: 'vote', action: 'unmute', target: p4.user.id })
  await q2.event('state', e => e.state.vote?.kind === 'unmute')
  q4.send({ type: 'leave' })
  const afterLeave = await q1.event('state', e => !e.state.players.some(p => p.id === p4.user.id))
  assert.equal(afterLeave.state.vote, null)
})
