import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { createHost, provisionAdmin } from '../src/host/app.js'
import type { Command, Mark, Review, RoomEvent, RoomSummary, User } from '../src/shared/protocol.js'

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
  options: { body?: object; cookie?: string; source?: string; method?: string } = {},
) {
  const headers: Record<string, string> = { Origin: options.source ?? origin }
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

function expectGuessPoints(points: number | undefined) {
  assert.equal(points, 5)
}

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
  const drawing = await artist.event('state', event => event.state.phase === 'drawing')
  const answer = drawing.state.prompt
  assert(answer)
  assert.equal((await guesser.event('state', event => event.state.phase === 'drawing')).state.prompt, null)

  const id = randomUUID()
  artist.send({ type: 'begin', id, point: [0.5, 0.5, 1], pen: { brush: 'fine', color: '#000000', width: 1 } })
  artist.send({ type: 'end', id })
  assert.equal((await guesser.event('end')).id, id)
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
  await replacement.event('message', event => event.line.text.includes('保存了画板复盘'))
  replacement.send({ type: 'save' })
  assert.match((await replacement.event('error')).message, /暂无新的已完成笔画/)

  const list = await request<{ reviews: Review[] }>(host.origin, '/api/reviews', { cookie: alice.cookie })
  assert.equal(list.data.reviews.length, 1)
  assert.equal(list.data.reviews[0].answer, null)
  const details = await request<{ review: { marks: Mark[] } }>(
    host.origin, `/api/reviews/${list.data.reviews[0].id}`, { cookie: alice.cookie },
  )
  assert.deepEqual(details.data.review.marks.map(mark => mark.id), [firstId, secondId])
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
  const nextRound = await first.event('state', event => event.state.round === 2 && event.state.phase === 'drawing', 6500)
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
  await next.event('state', event => event.state.phase === 'drawing')
  artist.send({ type: 'leave' })
  await next.event('state', event => event.state.phase === 'reveal')
  const nextRound = await next.event('state', event => event.state.phase === 'drawing' && event.state.round === 2, 6200)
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
  const next = snapshot.state.phase === 'drawing' ? snapshot : await returning.event('state', event => event.state.phase === 'drawing')
  assert.equal(next.state.round, 2)
  assert.equal(next.state.artist, second.user.id)
  const scoreBefore = reveal.state.players.find(player => player.id === second.user.id)?.score
  expectGuessPoints(scoreBefore)
  assert.equal(next.state.players.find(player => player.id === second.user.id)?.score, scoreBefore)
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
      privateWords: ['石头', '月亮', '树木'].map(word => ({ word })) },
  })
  const a = await openSocket(t, host.origin, artist.cookie)
  const b = await openSocket(t, host.origin, viewer.cookie)
  a.send({ type: 'join', room: created.data.room.id, password: '' })
  b.send({ type: 'join', room: created.data.room.id, password: '' })
  await a.event('state', event => event.state.players.filter(player => player.online).length === 2)
  a.send({ type: 'start' })
  const choose = (await a.event('state', event => event.state.phase === 'choosing')).state
  assert.equal(choose.choices?.length, 3)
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
  const cap = { maxRooms: 100, maxCloudReviews: 50, maxSoloCloudReviews: 1, maxLocalReviews: 20, showRooms: true, showFeatured: true }
  assert.equal((await request(host.origin, '/api/admin/settings', { cookie: adminCookie, body: cap })).response.status, 200)
  const mark = { id: randomUUID(), owner: stranger.user.id, pen: { brush: 'round', color: '#102030', width: 4 }, points: [[.2, .3, .4]], complete: true }
  const body = { title: '单人画', answer: '山峰', marks: [mark] }
  assert.equal((await request(host.origin, '/api/reviews', { body })).response.status, 401)
  assert.equal((await request(host.origin, '/api/reviews', {
    cookie: artist.cookie, body: { ...body, marks: [mark, mark] },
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
  assert.equal((await request(host.origin, '/api/reviews/' + firstId)).response.status, 200)
  assert.equal((await request(host.origin, '/api/reviews/' + second.data.review.id, { cookie: artist.cookie })).response.status, 404)
  assert.equal((await request(host.origin, '/api/reviews/' + third.data.review.id, { cookie: artist.cookie })).response.status, 200)
  const stats = await request<{ soloReviews: number }>(host.origin, '/api/admin/overview', { cookie: adminCookie })
  assert.equal(stats.data.soloReviews, 2)
  const snapshot = await request<{ reviews: Record<string, unknown>[]; settings: object }>(host.origin, '/api/admin/data/export', { cookie: adminCookie })
  assert.deepEqual(snapshot.data.settings, cap)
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
  const bindEmail = (email: string) => request(host.origin, '/api/user/bind-email', { cookie, body: { email } })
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
      marks: [{ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.1, 0.2, 0.5]], complete: true }],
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
      marks: [{ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.2, 0.3, 0.5]], complete: true }],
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
  const marks = [{ id: randomUUID(), pen: { brush: 'round', color: '#152633', width: 6 }, points: [[0.1, 0.2, 0.5]], complete: true }]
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
