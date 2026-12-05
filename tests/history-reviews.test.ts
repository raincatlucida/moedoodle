import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { CleanupPreview } from '../src/shared/admin-data.js'
import type { Review } from '../src/shared/protocol.js'
import { minimumReviewMarks } from '../src/shared/review-posts.js'
import { statsDayMs } from '../src/shared/stats.js'
import { createClient, makeMarks, openWs, startE2EHost } from './e2e/helpers.js'

test('vector review and submission require five complete, distinct marks', async t => {
  const host = await startE2EHost({}, t)
  const artist = createClient(host.origin)
  await artist.register('history_boundary', 'HistoryBoundary123!')
  const short = makeMarks(minimumReviewMarks - 1)
  const full = makeMarks(minimumReviewMarks)
  const draft = { title: '有效复盘', marks: short }
  const submission = { ...draft, reason: '保留创作' }
  assert.equal((await artist.post('/api/reviews', draft)).status, 400)
  assert.deepEqual((await artist.post('/api/reviews', { ...draft, automatic: true })).data, { review: null })
  assert.equal((await artist.post('/api/reviews/submit', submission)).status, 400)
  assert.equal((await artist.post('/api/reviews', { ...draft, marks: [...short, short[0]] })).status, 400)
  const saved = await artist.post<{ review: Review }>('/api/reviews', { ...draft, marks: full })
  assert.equal(saved.status, 201)
  assert.equal(saved.data.review.markCount, minimumReviewMarks)
  const posted = await artist.post<{ review: Review }>('/api/reviews/submit', { ...submission, marks: full })
  assert.equal(posted.status, 201)
})

test('room saves count finished marks only and publish a review at the five-mark boundary', async t => {
  const host = await startE2EHost({}, t)
  const artist = createClient(host.origin)
  await artist.register('history_room', 'HistoryRoom123!')
  const created = await artist.post<{ room: { id: string } }>('/api/rooms', { title: '复盘门槛', mode: 'together' })
  assert.equal(created.status, 201)
  const socket = await openWs(t, host.origin, artist.cookie)
  socket.send({ type: 'join', room: created.data.room.id, password: '' })
  await socket.waitFor('state', event => event.state.canDraw)
  const marks = makeMarks(minimumReviewMarks)
  const begin = (mark: typeof marks[number]) =>
    socket.send({ type: 'begin', id: mark.id, pen: mark.pen, point: mark.points[0] })
  for (const mark of marks.slice(0, -1)) {
    begin(mark)
    socket.send({ type: 'end', id: mark.id })
  }
  const last = marks.at(-1)!
  begin(last)
  socket.send({ type: 'save' })
  await socket.waitFor('error', event => event.message?.includes('至少 5 笔') === true)
  assert.deepEqual((await artist.get<{ reviews: Review[] }>('/api/reviews?history=1')).data.reviews, [])
  socket.send({ type: 'end', id: last.id })
  socket.send({ type: 'save' })
  await socket.waitFor('message', event => event.line?.text.includes('保存了画板复盘') === true)
  const saved = await artist.get<{ reviews: Review[] }>('/api/reviews?history=1')
  assert.equal(saved.data.reviews[0]?.markCount, minimumReviewMarks)
})

test('cloud history is private to participants, pins are per account, and pinned reviews survive aging and deletion paths', async t => {
  const server = await startE2EHost({}, t)
  const author = createClient(server.origin)
  const other = createClient(server.origin)
  const admin = createClient(server.origin)
  const anonymous = createClient(server.origin)
  const authorAccount = await author.register('history_writer', 'HistoryWriter123!')
  const otherAccount = await other.register('history_member', 'HistoryMember123!')
  await admin.setupAdmin('history_admin', 'HistoryAdmin123!')
  assert.equal((await anonymous.get<{ historyRetentionDays: number }>('/api/home')).data.historyRetentionDays, 30)
  assert.equal((await anonymous.get('/api/reviews?history=1')).status, 401)
  const marks = makeMarks(minimumReviewMarks)
  const save = async (title: string) => {
    const response = await author.post<{ review: Review }>('/api/reviews', { title, marks })
    assert.equal(response.status, 201)
    return response.data.review.id
  }
  const pinned = await save('旧画板，留存')
  const expired = await save('旧画板，过期')
  const recent = await save('新画板')
  const pending = await author.post<{ review: Review }>('/api/reviews/submit', { title: '待审核', reason: '定期保留', marks })
  assert.equal(pending.status, 201)
  const published = await other.post<{ review: Review }>('/api/reviews/submit', { title: '公开作品', reason: '定期保留', marks })
  assert.equal(published.status, 201)
  const featured = published.data.review.id
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id: featured, enabled: true })).status, 200)
  const db = new DatabaseSync(server.dbPath)
  t.after(() => db.close())
  db.prepare('UPDATE web_reviews SET createdAt = ? WHERE id IN (?, ?, ?, ?)')
    .run(Date.now() - 2 * statsDayMs, pinned, expired, pending.data.review.id, featured)
  db.prepare('INSERT INTO review_access(review, user) VALUES (?, ?)').run(pinned, otherAccount.id)

  const favorite = (client: typeof author, id: number, value: boolean) =>
    client.request<{ favorite: boolean }>('PATCH', `/api/reviews/${id}/favorite`, { body: { favorite: value } })
  const history = (client: typeof author, query = '') =>
    client.get<{ reviews: Review[]; total: number; hasMore: boolean }>('/api/reviews?history=1' + query)
  assert.equal((await favorite(anonymous, pinned, true)).status, 401)
  assert.equal((await favorite(other, expired, true)).status, 404)
  assert.equal((await favorite(author, featured, true)).status, 404)
  assert.equal((await favorite(other, pinned, true)).data.favorite, true)
  assert.equal((await history(author, '&favorite=only')).data.total, 0)
  assert.equal((await favorite(author, pinned, true)).data.favorite, true)
  const profileWorks = await author.get<{ reviews: Review[] }>('/api/reviews?mine=1')
  assert.equal(profileWorks.data.reviews.find(review => review.id === pinned)?.favorite, true)
  const all = await history(author)
  assert.deepEqual(all.data.reviews.map(review => [review.id, review.favorite]), [
    [pinned, true], [pending.data.review.id, false], [recent, false], [expired, false],
  ])
  assert.equal((await history(author, '&limit=1')).data.hasMore, true)
  assert.deepEqual((await history(author, '&limit=1&offset=1')).data.reviews.map(review => review.id), [pending.data.review.id])
  assert.deepEqual((await history(author, '&favorite=only')).data.reviews.map(review => review.id), [pinned])
  assert.deepEqual((await history(author, '&period=today&mode=solo')).data.reviews.map(review => review.id), [recent])

  const settings = { maxRooms: 100, maxCloudReviews: 1, maxSoloCloudReviews: 1, showRooms: true, showFeatured: true }
  assert.equal((await admin.post('/api/admin/settings', { ...settings, historyRetentionDays: 0 })).status, 400)
  const configured = await admin.post<{ historyRetentionDays: number }>('/api/admin/settings', { ...settings, historyRetentionDays: 1 })
  assert.equal(configured.data.historyRetentionDays, 1)
  assert.equal((await author.get(`/api/reviews/${expired}`)).status, 404)
  assert.equal((await author.get(`/api/reviews/${pinned}`)).status, 200)
  assert.equal((await author.get(`/api/reviews/${pending.data.review.id}`)).status, 200)
  assert.equal((await anonymous.get(`/api/reviews/${featured}`)).status, 200)
  await server.reopen()
  for (const client of [author, other, admin]) client.origin = server.origin
  assert.deepEqual((await history(other, '&favorite=only')).data.reviews.map(review => review.id), [pinned])
  assert.equal((await favorite(author, pinned, false)).data.favorite, false)
  assert.equal((await author.del(`/api/reviews/${pinned}`)).status, 409)
  assert.equal((await admin.post('/api/admin/action', { type: 'review-remove', id: pinned })).status, 409)
  assert.equal((await admin.post('/api/admin/action', { type: 'review-batch-remove', ids: [pinned] })).status, 200)
  assert.equal((await history(other, '&favorite=only')).data.reviews.some(review => review.id === pinned), true)
  const preview = await admin.get<CleanupPreview>('/api/admin/data/cleanup-preview?scope=all')
  const cleaned = await admin.post('/api/admin/data/cleanup', { scope: 'all', revision: preview.data.revision, confirmed: true })
  assert.equal(cleaned.status, 200)
  assert.equal((await other.get(`/api/reviews/${pinned}`)).status, 200)
  assert.equal((await favorite(other, pinned, false)).data.favorite, false)
  assert.equal((await author.del(`/api/reviews/${pinned}`)).status, 200)
  assert.equal((await author.get(`/api/reviews/${pinned}`)).status, 404)
  assert.equal(db.prepare('SELECT count(*) AS count FROM review_favorites WHERE user = ?').get(authorAccount.id)?.count, 0)
})
