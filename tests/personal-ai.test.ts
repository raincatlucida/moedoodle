import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import express, { type Request, type Response } from 'express'
import type { WebSocket } from 'ws'
import { defaultPersonalAiBaseUrl } from '../src/shared/ai-plugins.js'
import type { Mark, RoomEvent } from '../src/shared/protocol.js'
import { RoomBoards } from '../src/host/boards/room-boards.js'
import { PluginError } from '../src/host/plugin-archive.js'
import { loadPersonalAiMasterKey } from '../src/host/plugins/ai/master-key.js'
import { normalizeAiBaseUrl, parsePersonalDrawing } from '../src/host/plugins/ai/personal-drawing.js'
import { registerPersonalAiRoutes } from '../src/host/plugins/ai/personal-routes.js'
import { PersonalAiStore } from '../src/host/plugins/ai/personal-store.js'
import { Room } from '../src/host/rooms.js'
import { Store } from '../src/host/store.js'

const config = { baseUrl: defaultPersonalAiBaseUrl, model: 'fixture-model', size: 'medium', kind: 'art', key: 'fixture-personal-key' } as const
const shared = { enabled: true, baseUrl: defaultPersonalAiBaseUrl, model: 'fixture-shared-model', key: 'fixture-shared-key', dailyLimit: 2 }
const master = 'ab'.repeat(32)
const modelDrawing = { choices: [{ message: { content: JSON.stringify({
  strokes: [{ color: '#315d80', width: 4, points: [[0, 0], [1, 1]] }],
}) } }] }

test('deployment creates a private master key once and respects existing keys and explicit overrides', t => {
  const directory = mkdtempSync(join(tmpdir(), 'moew-ai-startup-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'data', 'store.sqlite')
  const keyfile = file + '.ai-key'
  const key = loadPersonalAiMasterKey(file, '')
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(readFileSync(keyfile, 'utf8'), key + '\n')
  if (process.platform !== 'win32') assert.equal(statSync(keyfile).mode & 0o777, 0o600)
  assert.equal(loadPersonalAiMasterKey(file, ''), key)
  assert.equal(loadPersonalAiMasterKey(file, master), master)
  assert.equal(loadPersonalAiMasterKey(file, ''), key)
  const separate = join(directory, 'override.sqlite')
  assert.equal(loadPersonalAiMasterKey(separate, master), master)
  assert(!existsSync(separate + '.ai-key'))
  assert.throws(() => loadPersonalAiMasterKey(separate, 'bad-key'), /十六进制/)
  writeFileSync(keyfile, '')
  assert.throws(() => loadPersonalAiMasterKey(file, ''), /主密钥文件/)
  assert.equal(readFileSync(keyfile, 'utf8'), '')
})

test('personal AI settings survive restart with account-bound encryption and safe provider URLs', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'moew-personal-ai-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const hostStore = new Store(file)
  let owner: string
  let other: string
  try {
    owner = (await hostStore.createUser('AI 作者')).id
    other = (await hostStore.createUser('另一位用户')).id
  } finally { hostStore.close() }
  let db = new DatabaseSync(file)
  let settings = new PersonalAiStore(db, master)
  settings.save(owner, config)
  const encrypted = db.prepare('SELECT secret FROM personal_ai_settings WHERE owner = ?').get(owner)?.secret
  assert.equal(typeof encrypted, 'string')
  assert(!String(encrypted).includes(config.key))
  db.close()

  db = new DatabaseSync(file)
  t.after(() => db.close())
  settings = new PersonalAiStore(db, master)
  assert.equal(settings.credentials(owner, config.baseUrl).key, config.key)
  assert.equal(settings.settings(other).hasKey, false)
  settings.save(other, config)
  db.prepare('UPDATE personal_ai_settings SET secret = ? WHERE owner = ?').run(encrypted!, other)
  assert.throws(() => settings.credentials(other, config.baseUrl), /无法读取/)
  assert.throws(() => new PersonalAiStore(db, 'wrong').credentials(owner, config.baseUrl), /加密密钥/)
  const reopened = new Store(file)
  const backup = join(directory, 'backup.sqlite')
  try { await reopened.backupDatabase(backup) } finally { reopened.close() }
  const restored = new DatabaseSync(backup)
  try {
    assert.equal(new PersonalAiStore(restored, master).credentials(owner, config.baseUrl).key, config.key)
  } finally { restored.close() }
  settings.save(owner, { ...config, key: null })
  assert.equal(settings.settings(owner).hasKey, false)
  const alternate = 'https://provider.example/v1'
  settings.setProviders(owner, [alternate])
  settings.save(owner, { ...config, baseUrl: alternate })
  const revision = settings.credentials(owner, alternate).revision
  settings.setProviders(owner, [alternate, 'https://other-provider.example/v1'])
  assert(settings.valid(owner, revision))
  settings.setProviders(owner, [])
  settings.setProviders(owner, [alternate])
  assert(!settings.valid(owner, revision))
  assert.equal(normalizeAiBaseUrl('https://EXAMPLE.COM/v1/'), 'https://example.com/v1')
  for (const url of ['http://example.com/v1', 'https://127.0.0.1/v1', 'https://[::1]/v1', 'https://example.com/?key=value', 'https://user@example.com/']) {
    assert.equal(normalizeAiBaseUrl(url), undefined)
  }
})

test('shared AI encrypts its credential and preserves the Beijing daily limit through settings updates and restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'moew-shared-ai-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'store.sqlite')
  const db = new DatabaseSync(file)
  const yesterday = Date.parse('2026-12-04T15:59:59Z')
  let initialRevision: string
  try {
    db.exec(`
      CREATE TABLE web_settings(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE admin_audit(actor TEXT, action TEXT, target TEXT, createdAt INTEGER);
    `)
    const store = new PersonalAiStore(db, master)
    assert.equal(store.sharedSettings().dailyLimit, 50)
    assert.equal(store.sharedService(), undefined)
    store.saveShared('admin', { ...shared, dailyLimit: 1 })
    const persisted = db.prepare('SELECT secret FROM shared_ai_settings').get()?.secret
    assert.equal(typeof persisted, 'string')
    assert(!String(persisted).includes(shared.key))
    initialRevision = store.sharedCredentials(shared.baseUrl, yesterday).revision
    assert.equal(store.sharedService()?.revision, initialRevision)
    store.saveShared('admin', { ...shared, key: undefined, dailyLimit: 1 })
    assert.notEqual(store.sharedService()?.revision, initialRevision)
    assert.throws(() => store.sharedCredentials(shared.baseUrl, yesterday), { code: 'ai_shared_quota' })
    assert.equal(db.prepare('SELECT count(*) AS events FROM admin_audit WHERE action = ?').get('ai-shared-update')?.events, 2)
  } finally {
    db.close()
  }
  const reopened = new DatabaseSync(file)
  try {
    const store = new PersonalAiStore(reopened, master)
    assert.throws(() => store.sharedCredentials(shared.baseUrl, yesterday), { code: 'ai_shared_quota' })
    assert.equal(store.sharedCredentials(shared.baseUrl, yesterday + 1000).key, shared.key)
    assert.throws(() => store.sharedCredentials(shared.baseUrl, yesterday + 1001), { code: 'ai_shared_quota' })
    assert.throws(() => store.saveShared('admin', { ...shared, key: null }), { code: 'ai_shared_settings_required' })
    assert.equal(store.sharedSettings().hasKey, true)
    store.saveShared('admin', { ...shared, enabled: false, key: null })
    assert.equal(store.sharedSettings().hasKey, false)
    assert.equal(store.sharedService(), undefined)

    const approved = 'https://provider.example/v1'
    store.setProviders('admin', [approved])
    store.saveShared('admin', { ...shared, baseUrl: approved })
    const providerRevision = store.sharedService()?.revision
    store.setProviders('admin', [])
    assert.throws(() => store.sharedCredentials(approved), { code: 'ai_shared_unavailable' })
    store.setProviders('admin', [approved])
    assert.notEqual(store.sharedService()?.revision, providerRevision)
    store.setProviders('admin', [])
    store.saveShared('admin', { ...shared, baseUrl: approved, enabled: false, key: null })
    assert.equal(store.sharedSettings().hasKey, false)
  } finally {
    reopened.close()
  }
})

function testSocket() {
  const events: RoomEvent[] = []
  const socket = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (raw: string) => events.push(JSON.parse(raw) as RoomEvent) }
  return { events, socket: socket as unknown as WebSocket }
}

test('personal AI uses the server question, previews privately and rejects stale or borrowed previews', async t => {
  const roomStore = new Store(':memory:')
  const db = new DatabaseSync(':memory:')
  t.after(() => { db.close(); roomStore.close() })
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY); CREATE TABLE web_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE admin_audit(actor TEXT, action TEXT, target TEXT, createdAt INTEGER);
  `)
  const author = await roomStore.createUser('画师')
  const viewer = await roomStore.createUser('猜题者')
  for (const account of [author, viewer]) db.prepare('INSERT INTO accounts VALUES (?)').run(account.id)
  const settings = new PersonalAiStore(db, master)
  settings.save(author.id, config)
  const room = new Room('ABCDEF', {
    title: 'AI 实例测试', mode: 'guess', capacity: 2, rounds: 2, seconds: 60,
    category: '全部', visibility: 'invite', chooseWord: false, artistOrder: 'host',
    hints: 'off', wordSource: 'private', privateWords: [{ word: '紫色海豚', aliases: [] }], password: '',
  }, author, roomStore)
  const artistSocket = testSocket()
  const viewerSocket = testSocket()
  room.join(author, '', artistSocket.socket)
  room.join(viewer, '', viewerSocket.socket)
  room.command(author.id, artistSocket.socket, { type: 'start' })
  room.command(author.id, artistSocket.socket, { type: 'choose', index: 0 })
  const current = room.aiDrawingContext(author.id, artistSocket.socket)
  assert(current)
  assert.equal(current.prompt, '紫色海豚')
  assert.equal(room.aiDrawingContext(viewer.id, viewerSocket.socket), undefined)

  const app = express()
  app.use(express.json())
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const routes = registerPersonalAiRoutes(app, {
    store: settings,
    account: request => request.get('test-account'),
    personalAccount: request => request.get('test-account') === author.id ? author.id : undefined,
    admin: request => request.get('test-account') === 'admin' ? 'admin' : undefined,
    roomSession: (_request, id) => ({ room, socket: id === author.id ? artistSocket.socket : viewerSocket.socket }),
    allow: () => true,
    asyncRoute: handler => (request, response) => handler(request, response),
    generate: async ({ key, prompt, hint, kind, size, owner, signal }) => {
      if (key === shared.key) {
        assert.equal(hint, '共享草图')
        assert.equal(prompt, owner === author.id ? '紫色海豚' : '游客主题')
        return parsePersonalDrawing(modelDrawing, kind, size, owner)
      }
      assert.equal(key, config.key)
      assert.equal(prompt, '紫色海豚')
      if (hint === '等待取消') {
        const aborted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            cancelled.resolve()
            reject(signal.reason)
          }, { once: true })
        })
        started.resolve()
        return await aborted
      }
      assert.equal(hint, '水彩效果')
      return parsePersonalDrawing(modelDrawing, kind, size, owner)
    },
  })
  app.use((error: unknown, _request: Request, response: Response, _next: express.NextFunction) => {
    response.sendStatus(error instanceof PluginError ? error.status : 500)
  })
  const server = createServer(app).listen(0, '127.0.0.1')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const settingsUrl = origin + '/api/ai-plugins/personal'
  const adminUrl = origin + '/api/admin/ai-shared'
  const request = (actor: string, patch = {}, signal?: AbortSignal) => fetch(settingsUrl + '/generate', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'test-account': actor },
    signal,
    body: JSON.stringify({ baseUrl: config.baseUrl, kind: 'art', roomId: room.id, roundKey: current.roundKey,
      prompt: '客户端提交的题目', hint: '水彩效果', consent: true, ...patch }),
  })
  assert.equal((await request(viewer.id)).status, 403)
  assert.equal((await request(viewer.id, { source: 'shared' })).status, 409)
  assert.equal((await request(author.id, { baseUrl: 'https://unlisted.example/v1' })).status, 409)
  const controller = new AbortController()
  const pending = request(author.id, { hint: '等待取消' }, controller.signal)
  const cancellation = assert.rejects(pending, { name: 'AbortError' })
  await started.promise
  controller.abort()
  await Promise.all([cancelled.promise, cancellation])
  const render = await request(author.id)
  assert.equal(render.status, 200)
  const { previewId, marks } = await render.json() as { previewId: string; marks: Mark[] }
  assert.equal(marks[0]?.pen.color, '#315d80')
  assert.equal(viewerSocket.events.filter(event => event.type === 'mark').length, 0)
  assert.throws(() => routes.apply(viewer.id, room, viewerSocket.socket, previewId), /预览已失效/)
  routes.apply(author.id, room, artistSocket.socket, previewId)
  assert.equal(viewerSocket.events.filter(event => event.type === 'mark').length, 1)
  assert.throws(() => routes.apply(author.id, room, artistSocket.socket, previewId), /预览已失效/)

  const next = await (await request(author.id)).json() as { previewId: string }
  room.command(author.id, artistSocket.socket, { type: 'clear' })
  assert.throws(() => routes.apply(author.id, room, artistSocket.socket, next.previewId), /绘画任务已变化/)
  assert.equal((await request(author.id)).status, 409)

  const adminSettings = (actor: string, body = shared, requestOrigin = origin) => fetch(adminUrl, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'test-account': actor, Origin: requestOrigin },
    body: JSON.stringify(body),
  })
  assert.equal((await adminSettings(viewer.id)).status, 403)
  assert.equal((await adminSettings('admin', shared, 'http://example.test')).status, 403)
  const saved = await adminSettings('admin')
  assert.equal(saved.status, 200)
  const savedConfig = await saved.json() as { hasKey: boolean; key?: string }
  assert.equal(savedConfig.hasKey, true)
  assert(!Object.hasOwn(savedConfig, 'key'))
  assert.equal((await fetch(adminUrl, { headers: { 'test-account': viewer.id } })).status, 403)
  const guest = await fetch(settingsUrl, { headers: { 'test-account': viewer.id } })
  const guestConfig = await guest.json() as {
    canConfigure: boolean; shared: { baseUrl: string; model: string; revision: string }; revision: string | null
  }
  assert.equal(guestConfig.canConfigure, false)
  assert.equal(guestConfig.revision, null)
  assert.deepEqual(Object.keys(guestConfig.shared).sort(), ['baseUrl', 'model', 'revision'])
  const sharedSource = { source: 'shared', hint: '共享草图' }
  const guestPreview = await request(viewer.id, { ...sharedSource, roomId: undefined, roundKey: undefined, prompt: '游客主题' })
  assert.equal(guestPreview.status, 200)
  const activeRound = room.aiDrawingContext(author.id, artistSocket.socket)
  assert(activeRound)
  const sharedPreview = await request(author.id, { ...sharedSource, roundKey: activeRound.roundKey })
  assert.equal(sharedPreview.status, 200)
  const sharedResult = await sharedPreview.json() as { previewId: string; revision: string }
  assert.equal(sharedResult.revision, guestConfig.shared.revision)
  assert.equal((await request(author.id, { ...sharedSource, roundKey: activeRound.roundKey })).status, 429)
  assert.equal((await adminSettings('admin', { ...shared, enabled: false })).status, 200)
  assert.throws(() => routes.apply(author.id, room, artistSocket.socket, sharedResult.previewId), /预览已失效/)
})

test('generated strokes count toward capacity atomically and undo as ordinary strokes', () => {
  const boards = new RoomBoards(() => {}, () => {})
  const mark = parsePersonalDrawing(modelDrawing, 'sketch', 'small', 'artist')[0]
  assert.equal(mark.pen.color, '#292738')
  assert.throws(() => boards.appendCompleted('artist', undefined,
    Array.from({ length: 601 }, () => ({ ...mark, id: randomUUID() }))), /空间不足/)
  assert.deepEqual(boards.completed(), [])
  boards.appendCompleted('artist', undefined, [mark])
  assert.deepEqual(boards.completed(), [mark])
  boards.apply('artist', undefined, { type: 'undo' })
  assert.deepEqual(boards.completed(), [])
})
