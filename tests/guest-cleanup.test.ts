import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Rooms } from '../src/host/rooms.js'
import { Store, type ServiceSettings } from '../src/host/store.js'
import { statsDayMs } from '../src/shared/stats.js'
import { roomOptions } from '../src/shared/validation.js'
import { createClient, makeMarks, startE2EHost } from './e2e/helpers.js'

test('automatic guest cleanup is bounded, audited, and protects sessions, room seats, and saved content', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'moew-guest-cleanup-'))
  const database = join(directory, 'store.sqlite')
  const store = new Store(database)
  const db = new DatabaseSync(database)
  t.after(() => { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  const makeGuest = (name: string) => store.createUser(name, undefined, undefined, 'guest')
  const [first, second, online, reserved, author, favorite, replayFavorite, signedOut, young] = await Promise.all([
    makeGuest('先到期'), makeGuest('后到期'), makeGuest('在线'), makeGuest('联机席位'), makeGuest('投稿作者'),
    makeGuest('画作收藏者'), makeGuest('小游戏收藏者'), makeGuest('刚退出'), makeGuest('新游客'),
  ])
  const credentialed = await store.createUser('旧版游客', 'old_guest', 'fixture-only', 'guest')
  const formal = await store.createUser('正式画师', 'regular_artist', 'fixture-only')
  const now = Date.now()
  const setAge = db.prepare('UPDATE accounts SET createdAt = ?, lastLoginAt = ?, guestLastActivityAt = NULL WHERE id = ?')
  for (const account of [first, second, online, reserved, author, favorite, replayFavorite, signedOut, credentialed, formal]) {
    setAge.run(now - 31 * statsDayMs, now - 31 * statsDayMs, account.id)
  }
  setAge.run(now - 32 * statsDayMs, now - 32 * statsDayMs, first.id)
  const active = store.session(online.id)!
  const former = store.session(signedOut.id)!
  store.logout(former.token)
  const rooms = new Rooms(store)
  rooms.create(roomOptions.parse({ title: '重连保护', mode: 'together' }), reserved)
  const marks = makeMarks(5)
  const work = store.saveReview('被收藏的正式作品', null, marks, [formal.id, favorite.id], { authorId: formal.id })!
  store.saveReview('历史投稿', null, marks, [author.id], { author: author.name, authorId: author.id, submitted: 1 })
  assert.equal(store.setReviewFavorite(work.id, favorite.id, true), true)
  const replayId = randomUUID()
  store.minigameReplays.save(replayId, 'relay', '回放收藏保护', [replayFavorite.id], { endedEarly: false, steps: [] }, now)
  assert.equal(store.minigameReplays.setFavorite(replayFavorite.id, replayId, true), true)
  store.toggleReviewLike(work.id, first.id)

  const exists = (id: string) => Boolean(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id))
  assert.deepEqual([...rooms.guestAccountIds()], [reserved.id])
  store.saveServiceSettings({ ...store.serviceSettings(), guestCleanupEnabled: false })
  assert.equal(store.pruneExpired(now, 1, rooms.guestAccountIds()).guests, 0)
  assert(exists(first.id))
  store.saveServiceSettings({ ...store.serviceSettings(), guestCleanupEnabled: true })
  db.exec(`
    CREATE TRIGGER reject_guest_cleanup_audit BEFORE INSERT ON admin_audit
    WHEN NEW.action = 'guest-cleanup' BEGIN SELECT RAISE(ABORT, 'fixture audit write failure'); END;
  `)
  assert.throws(() => store.pruneExpired(now, 1, rooms.guestAccountIds()), /fixture audit write failure/)
  assert(exists(first.id))
  assert.equal(store.review(work.id, formal)?.likes, 1)
  db.exec('DROP TRIGGER reject_guest_cleanup_audit')
  assert.equal(store.pruneExpired(now, 1, rooms.guestAccountIds()).guests, 1)
  assert(!exists(first.id))
  assert(exists(second.id))
  assert.equal(store.review(work.id, formal)?.likes, 0)
  assert.equal(store.pruneExpired(now, 500, rooms.guestAccountIds()).guests, 1)
  assert(!exists(second.id))
  for (const account of [online, reserved, author, favorite, replayFavorite, signedOut, young, credentialed, formal]) {
    assert(exists(account.id), account.name)
  }
  assert(store.isSessionActive(active.token))
  assert.equal(store.adminAudit({ action: 'guest-cleanup' }).entries.length, 2)
  assert(store.adminAudit({ action: 'guest-cleanup' }).entries.every(entry => entry.actor === 'system' && entry.target === '1'))
  // 席位保护同时续记活动。在画室关闭后的第一轮批处理里仍保留该游客。
  rooms.closeAll()
  assert.equal(store.pruneExpired(now + 1).guests, 0)
  assert(exists(reserved.id))
})

test('administrator configures guest cleanup, and restart follows the saved policy', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const guest = createClient(host.origin)
  await admin.setupAdmin('guest_cleanup_admin', 'GuestCleanup123!')
  const account = await guest.asGuest()
  const original = await admin.get<ServiceSettings>('/api/admin/settings')
  assert.equal(original.data.guestCleanupEnabled, true)
  assert.equal(original.data.guestRetentionDays, 30)
  assert.equal((await guest.post('/api/admin/settings', { ...original.data, guestRetentionDays: 1 })).status, 403)
  assert.equal((await admin.post('/api/admin/settings', { ...original.data, guestRetentionDays: 0 })).status, 400)
  const disabled = await admin.post<ServiceSettings>('/api/admin/settings', {
    ...original.data, guestCleanupEnabled: false, guestRetentionDays: 1,
  })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.data.guestCleanupEnabled, false)
  const db = new DatabaseSync(host.dbPath)
  t.after(() => db.close())
  assert.equal((await guest.get('/api/me')).status, 200)
  db.prepare('UPDATE accounts SET createdAt = ?, lastLoginAt = ?, guestLastActivityAt = NULL WHERE id = ?')
    .run(Date.now() - 2 * statsDayMs, Date.now() - 2 * statsDayMs, account.id)
  db.prepare('UPDATE web_sessions SET expires = ? WHERE user = ?').run(Date.now() - 1, account.id)
  const exists = () => Boolean(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(account.id))
  await host.reopen()
  admin.origin = host.origin
  assert(exists())
  assert.equal((await admin.get<ServiceSettings>('/api/admin/settings')).data.guestRetentionDays, 1)
  assert.equal((await admin.post('/api/admin/settings', { ...disabled.data, guestCleanupEnabled: true })).status, 200)
  await host.reopen()
  admin.origin = host.origin
  assert(!exists())
  const audit = await admin.get<{ entries: { actor: string; target: string }[] }>('/api/admin/audit?action=guest-cleanup')
  assert.deepEqual(audit.data.entries.map(({ actor, target }) => ({ actor, target })), [{ actor: 'system', target: '1' }])
})
