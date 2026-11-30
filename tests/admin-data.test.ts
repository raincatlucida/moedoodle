import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import type { CleanupPreview, CleanupScope, ReviewBatchPreview, ReviewBatchRequest } from '../src/shared/admin-data.js'
import { Store } from '../src/host/store.js'
import type { RoomSummary } from '../src/shared/protocol.js'
import { createClient, makeMarks, openWs, startE2EHost, type AdminAuditEntryDto, type ReviewSummaryDto } from './e2e/helpers.js'

async function assertBackupRemoved(path: string) {
  assert(path)
  const directory = dirname(path)
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await access(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    await setTimeout(10)
  }
  await assert.rejects(access(directory), { code: 'ENOENT' })
}

function updateTestDatabase(path: string, update: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(path)
  try {
    update(database)
  } finally {
    database.close()
  }
}

test('admin SQLite backup downloads a standalone database with live writes and removes temporary files', async t => {
  const host = await startE2EHost({}, t)
  const backupDatabase = Store.prototype.backupDatabase
  let artifact = ''
  t.mock.method(Store.prototype, 'backupDatabase', function (this: Store, path: string) {
    artifact = path
    return backupDatabase.call(this, path)
  })
  const admin = createClient(host.origin)
  await admin.setupAdmin('backup_admin', 'AdminBackup123!')
  const member = createClient(host.origin)
  const account = await member.register('backup_member', 'TestBackup123!')
  const announcement = '备份期间仍在运行'
  await admin.post('/api/admin/action', { type: 'announcement', value: announcement })
  updateTestDatabase(host.dbPath, db => {
    db.prepare(`
      INSERT INTO cloud_drafts(id, owner, title, paperColor, marks, strokeCount, revision, updatedAt)
      VALUES (?, ?, ?, '#ffffff', '[]', 0, 1, ?)
    `).run(randomUUID(), account.id, '本人草稿', Date.now())
  })
  assert((await stat(host.dbPath + '-wal')).size > 0)

  const path = '/api/admin/data/backup'
  assert.equal((await member.get(path)).status, 403)
  assert.equal((await createClient(host.origin).get(path)).status, 403)
  const stats = await admin.get<{ counts: Record<string, number> }>('/api/admin/data')
  assert.equal(stats.data.counts.cloud_drafts, 1)

  const response = await fetch(host.origin + path, { headers: { Cookie: admin.cookie } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename=("?)moewdoodle-backup-[0-9TZ-]+\.sqlite\1$/)
  assert.equal(response.headers.get('content-type'), 'application/vnd.sqlite3')
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  const copy = join(host.dir, 'downloaded.sqlite')
  await writeFile(copy, Buffer.from(await response.arrayBuffer()))
  const backup = new DatabaseSync(copy, { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.equal(backup.prepare("SELECT value FROM web_settings WHERE key = 'announcement'").get()?.value, announcement)
    assert.equal(backup.prepare('SELECT title FROM cloud_drafts WHERE owner = ?').get(account.id)?.title, '本人草稿')
    assert.equal(backup.prepare('SELECT count(*) AS total FROM web_sessions').get()?.total, 2)
  } finally {
    backup.close()
  }

  await assertBackupRemoved(artifact)
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?action=data-backup')
  assert.equal(audit.data.entries.length, 1)
  assert.match(audit.data.entries[0].target ?? '', /moewdoodle-backup-.*\.sqlite$/)
  const summary = await admin.get<Record<string, unknown>>('/api/admin/data/export')
  assert.equal(summary.data.announcement, announcement)
  assert.equal('cloud_drafts' in summary.data, false)
})

test('failed backup removes its partial SQLite file and releases the download slot', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('failed_backup', 'AdminBackup123!')
  let partial = ''
  const failure = t.mock.method(Store.prototype, 'backupDatabase', async (path: string) => {
    partial = path
    await writeFile(path, 'incomplete backup')
    throw new Error('test failure while generating a backup')
  })
  t.mock.method(console, 'error', () => {})
  assert.equal((await admin.get('/api/admin/data/backup')).status, 500)
  await assertBackupRemoved(partial)
  failure.mock.restore()
  const retry = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(retry.status, 200)
  assert((await retry.arrayBuffer()).byteLength > 0)
})

test('backup fails while completed online drawing statistics cannot be saved and retries without double counting', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  const member = createClient(host.origin)
  await member.register('backup_artist', 'TestBackup123!')
  const room = await member.post<{ room: RoomSummary }>('/api/rooms', { title: '备份笔画统计', mode: 'together' })
  assert.equal(room.status, 201)
  const socket = await openWs(t, host.origin, member.cookie)
  socket.send({ type: 'join', room: room.data.room.id })
  await socket.waitFor('state')
  t.mock.method(console, 'error', () => {})
  updateTestDatabase(host.dbPath, db => db.exec(`
    CREATE TRIGGER fixture_block_drawing_stats BEFORE INSERT ON drawing_brush_usage
    BEGIN SELECT RAISE(ABORT, 'fixture drawing statistics failure'); END
  `))
  const stroke = randomUUID()
  try {
    socket.send({ type: 'begin', id: stroke, point: [0.3, 0.3, 1], pen: { brush: 'round', width: 4, color: '#e23035' } })
    socket.send({ type: 'end', id: stroke })
    await socket.waitFor('end', event => event.id === stroke)
    const failed = await admin.get('/api/admin/data/backup')
    assert.equal(failed.status, 500)
    const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?action=data-backup')
    assert.deepEqual(audit.data.entries, [])
  } finally {
    updateTestDatabase(host.dbPath, db => db.exec('DROP TRIGGER fixture_block_drawing_stats'))
  }

  for (const attempt of [1, 2]) {
    const download = () => fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
    let retry = await download()
    for (let waiting = 0; waiting < 40 && retry.status === 409; waiting++) {
      await retry.body?.cancel()
      await setTimeout(10)
      retry = await download()
    }
    assert.equal(retry.status, 200)
    const path = join(host.dir, `drawing-stats-retry-${attempt}.sqlite`)
    await writeFile(path, Buffer.from(await retry.arrayBuffer()))
    const backup = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(backup.prepare('SELECT count(*) AS count FROM drawing_stat_receipts WHERE id = ?').get(stroke)?.count, 1)
      assert.equal(backup.prepare("SELECT count FROM drawing_brush_usage WHERE source = 'online' AND key = 'round'").get()?.count, 1)
      assert.equal(backup.prepare("SELECT count FROM drawing_color_usage WHERE source = 'online' AND key = 'red'").get()?.count, 1)
    } finally { backup.close() }
  }
})

test('an interrupted backup download releases its temporary SQLite copy', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('cancel_backup', 'AdminBackup123!')
  const created = Promise.withResolvers<string>()
  const finish = Promise.withResolvers<void>()
  const paused = t.mock.method(Store.prototype, 'backupDatabase', async (path: string) => {
    await writeFile(path, 'mock file waiting for its transfer')
    created.resolve(path)
    await finish.promise
    return 1
  })
  const controller = new AbortController()
  const download = fetch(host.origin + '/api/admin/data/backup', {
    headers: { Cookie: admin.cookie }, signal: controller.signal,
  })
  try {
    const path = await created.promise
    assert.equal((await admin.get('/api/admin/data/backup')).status, 409)
    controller.abort()
    await assert.rejects(download, { name: 'AbortError' })
    finish.resolve()
    await assertBackupRemoved(path)
  } finally {
    finish.resolve()
    paused.mock.restore()
  }
})

test('cleanup verifies a fresh scoped preview and rolls back deletions when the audit write fails', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('cleanup_admin', 'AdminCleanup123!')
  const member = createClient(host.origin)
  await member.register('cleanup_member', 'TestCleanup123!')
  const addReview = async (title: string, mode: 'solo' | 'guess' = 'solo') => {
    const submitted = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title, mode, reason: '用于测试清理范围', answer: null, marks: makeMarks(1),
    })
    assert.equal(submitted.status, 201)
    return submitted.data.review.id
  }
  const featured = await addReview('精选保留')
  await admin.post('/api/admin/action', { type: 'feature', id: featured, enabled: true })
  const pending = await addReview('待审核')
  const preview = async (scope: CleanupScope) => {
    const result = await admin.get<CleanupPreview>('/api/admin/data/cleanup-preview?scope=' + scope)
    assert.equal(result.status, 200)
    assert.equal(result.data.scope, scope)
    return result.data
  }
  const cleanup = (data: Pick<CleanupPreview, 'scope' | 'revision'>) =>
    admin.post<{ deleted: number }>('/api/admin/data/cleanup', { scope: data.scope, revision: data.revision, confirmed: true })
  assert.equal((await member.get('/api/admin/data/cleanup-preview?scope=all')).status, 403)
  assert.equal((await admin.post('/api/admin/data/cleanup', { scope: 'all', confirmed: true })).status, 400)

  const original = await preview('unfeatured')
  assert.equal(original.counts.reviews, 1)
  assert.equal(original.counts.pendingReviews, 1)
  assert.equal(original.counts.featuredReviews, 0)
  assert.equal((await cleanup({ ...original, scope: 'all' })).status, 409)
  await addReview('预览后新增', 'guess')
  assert.equal((await cleanup(original)).status, 409)

  const current = await preview('unfeatured')
  assert.equal(current.counts.soloReviews, 1)
  assert.equal(current.counts.multiplayerReviews, 1)
  assert(current.counts.reviewAccess >= 2)
  updateTestDatabase(host.dbPath, db => db.exec(`
    CREATE TRIGGER stop_cleanup_audit BEFORE INSERT ON admin_audit
    WHEN new.action = 'cleanup-reviews' BEGIN SELECT RAISE(ABORT, 'test blocked audit'); END;
  `))
  t.mock.method(console, 'error', () => {})
  assert.equal((await cleanup(current)).status, 500)
  assert.deepEqual(await preview('unfeatured'), current)
  assert.equal((await member.get('/api/reviews/' + pending)).status, 200)
  updateTestDatabase(host.dbPath, db => db.exec('DROP TRIGGER stop_cleanup_audit'))
  const completed = await cleanup(current)
  assert.equal(completed.status, 200)
  assert.equal(completed.data.deleted, 2)
  assert.equal((await member.get('/api/reviews/' + pending)).status, 404)
  assert.equal((await member.get('/api/reviews/' + featured)).status, 200)
  assert.equal((await cleanup(current)).status, 409)

  updateTestDatabase(host.dbPath, db => db.prepare(`
    INSERT INTO match_logs(title, players, completedRounds, createdAt) VALUES ('测试对局', 2, 1, ?)
  `).run(Date.now()))
  const logs = await preview('logs')
  assert.equal(logs.counts.logs, 1)
  assert.equal(logs.counts.reviews, 0)
  assert.equal((await cleanup(logs)).data.deleted, 1)
  assert.equal((await preview('all')).counts.featuredReviews, 1)
  assert.equal((await cleanup(await preview('all'))).data.deleted, 1)
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?action=cleanup-reviews')
  assert.deepEqual(audit.data.entries.map(entry => entry.target), ['all', 'logs', 'unfeatured'])
})

test('member audit filters identify a member in individual and batch action targets', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('member_audit', 'AdminCleanup123!')
  const first = await createClient(host.origin).register('audit_first', 'TestCleanup123!')
  const second = await createClient(host.origin).register('audit_second', 'TestCleanup123!')
  await admin.post('/api/admin/action', { type: 'user-batch-ban', ids: [first.id, second.id], enabled: true })
  await admin.post('/api/admin/action', { type: 'ban', id: second.id, enabled: false })
  await admin.post('/api/admin/action', { type: 'announcement', value: '与成员无关的操作' })
  const read = (id: string) => admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?memberId=' + id)
  assert.deepEqual((await read(first.id)).data.entries.map(entry => entry.action), ['user-batch-ban'])
  assert.deepEqual((await read(second.id)).data.entries.map(entry => entry.action), ['ban', 'user-batch-ban'])
  assert.deepEqual((await read(randomUUID())).data.entries, [])
})

test('admin review batch previews bind action and selection and reject stale moderation state', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('review_admin', 'AdminReviewBatch123!')
  const member = createClient(host.origin)
  await member.register('review_member', 'TestReviewBatch123!')
  const submit = async (title: string) => {
    const result = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title, answer: null, reason: '批量审核测试', marks: makeMarks(1),
    })
    assert.equal(result.status, 201)
    return result.data.review.id
  }
  const first = await submit('待审核作品')
  const second = await submit('已精选作品')
  const missing = second + 100
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id: second, enabled: true })).status, 200)

  const previewPath = '/api/admin/reviews/batch-preview'
  const batchPath = '/api/admin/reviews/batch'
  const request: ReviewBatchRequest = { operation: 'feature', ids: [second, first, missing] }
  assert.equal((await createClient(host.origin).post(previewPath, request)).status, 403)
  assert.equal((await member.post(previewPath, request)).status, 403)
  assert.equal((await member.post(batchPath, { ...request, confirmed: true, revision: 'a'.repeat(64) })).status, 403)
  assert.equal((await admin.post(previewPath, { ...request, ids: [first, first] })).status, 400)
  const before = await admin.post<ReviewBatchPreview>(previewPath, request)
  assert.equal(before.status, 200)
  assert.deepEqual(before.data.items, [
    { id: first, title: '待审核作品', status: 'pending', affected: true },
    { id: second, title: '已精选作品', status: 'featured', affected: false },
    { id: missing, title: null, status: 'missing', affected: false },
  ])
  assert.deepEqual(before.data.counts, { affected: 1, reviewLikes: 0, reviewAccess: 0, reviewCategories: 0 })
  assert.equal((await admin.post(batchPath, { ...request, revision: before.data.revision })).status, 400)
  assert.equal((await admin.post(batchPath, { ...request, operation: 'reject', revision: before.data.revision, confirmed: true })).status, 409)
  assert.equal((await admin.post(batchPath, { ...request, ids: [first], revision: before.data.revision, confirmed: true })).status, 409)

  const unfeature: ReviewBatchRequest = { operation: 'unfeature', ids: [second] }
  const unfeaturePreview = await admin.post<ReviewBatchPreview>(previewPath, unfeature)
  assert.equal(unfeaturePreview.status, 200)
  assert.equal((await admin.post(batchPath, { ...unfeature, revision: unfeaturePreview.data.revision, confirmed: true })).status, 200)
  const stale = await admin.post<{ code: string }>(batchPath, { ...request, revision: before.data.revision, confirmed: true })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.code, 'review_batch_changed')
  assert.equal((await admin.get<{ total: number }>('/api/admin/reviews?status=pending')).data.total, 2)

  const fresh = await admin.post<ReviewBatchPreview>(previewPath, { ...request, ids: [...request.ids].reverse() })
  const done = await admin.post<{ affected: number }>(batchPath, { ...request, revision: fresh.data.revision, confirmed: true })
  assert.equal(done.status, 200)
  assert.equal(done.data.affected, 2)
  assert.equal((await admin.post(batchPath, { ...request, revision: fresh.data.revision, confirmed: true })).status, 409)

  const reject: ReviewBatchRequest = { operation: 'reject', ids: [first, second] }
  const rejected = await admin.post<ReviewBatchPreview>(previewPath, reject)
  assert.equal(rejected.data.counts.affected, 2)
  assert.equal((await admin.post(batchPath, { ...reject, revision: rejected.data.revision, confirmed: true })).status, 200)
  assert.equal((await admin.get<{ total: number }>('/api/admin/reviews')).data.total, 0)
  assert.equal((await member.get('/api/reviews/' + first)).status, 200)
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?action=review-batch-feature')
  assert.deepEqual(audit.data.entries.map(entry => entry.target), [`${first},${second}`])
})

test('admin review deletion previews linked records and rolls back the batch when audit fails', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const administrator = await admin.setupAdmin('review_delete_admin', 'AdminReviewDelete123!')
  const member = createClient(host.origin)
  const owner = await member.register('review_delete_owner', 'TestReviewDelete123!')
  const submit = async (title: string) => {
    const result = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title, answer: null, reason: '批量删除测试', marks: makeMarks(1),
    })
    assert.equal(result.status, 201)
    return result.data.review.id
  }
  const first = await submit('有个人分类的作品')
  const second = await submit('所选的另一份作品')
  const other = await submit('未选择的作品')
  updateTestDatabase(host.dbPath, db => {
    const category = randomUUID()
    db.prepare('INSERT INTO personal_categories(id, owner, name) VALUES (?, ?, ?)').run(category, owner.id, '收藏')
    db.prepare('INSERT INTO personal_review_categories(owner, review, category) VALUES (?, ?, ?)').run(owner.id, first, category)
    db.prepare('INSERT INTO review_likes(review, user, createdAt) VALUES (?, ?, ?)').run(first, owner.id, 1)
  })
  const batch: ReviewBatchRequest = { operation: 'delete', ids: [first, second] }
  const readPreview = async () => {
    const response = await admin.post<ReviewBatchPreview>('/api/admin/reviews/batch-preview', batch)
    assert.equal(response.status, 200)
    return response.data
  }
  const confirm = (revision: string) => admin.post<{ affected: number }>('/api/admin/reviews/batch', { ...batch, revision, confirmed: true })
  const before = await readPreview()
  assert.deepEqual(before.counts, { affected: 2, reviewLikes: 1, reviewAccess: 2, reviewCategories: 1 })
  updateTestDatabase(host.dbPath, db => db.prepare('UPDATE review_likes SET user = ? WHERE review = ?').run(administrator.id, first))
  const fresh = await readPreview()
  assert.deepEqual(fresh.counts, before.counts)
  assert.notEqual(fresh.revision, before.revision)
  assert.equal((await confirm(before.revision)).status, 409)

  updateTestDatabase(host.dbPath, db => db.exec(`
    CREATE TRIGGER stop_review_batch_audit BEFORE INSERT ON admin_audit
    WHEN new.action = 'review-batch-remove' BEGIN SELECT RAISE(ABORT, 'test blocked audit'); END;
  `))
  t.mock.method(console, 'error', () => {})
  assert.equal((await confirm(fresh.revision)).status, 500)
  assert.deepEqual(await readPreview(), fresh)
  updateTestDatabase(host.dbPath, db => db.exec('DROP TRIGGER stop_review_batch_audit'))
  const done = await confirm(fresh.revision)
  assert.equal(done.status, 200)
  assert.equal(done.data.affected, 2)
  assert.equal((await member.get('/api/reviews/' + first)).status, 404)
  assert.equal((await member.get('/api/reviews/' + second)).status, 404)
  assert.equal((await member.get('/api/reviews/' + other)).status, 200)
  updateTestDatabase(host.dbPath, db => {
    assert.equal(db.prepare('SELECT count(*) AS count FROM review_likes').get()?.count, 0)
    assert.equal(db.prepare('SELECT count(*) AS count FROM review_access').get()?.count, 1)
    assert.equal(db.prepare('SELECT count(*) AS count FROM personal_review_categories').get()?.count, 0)
  })
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?action=review-batch-remove')
  assert.deepEqual(audit.data.entries.map(entry => entry.target), [`${first},${second}`])
})
