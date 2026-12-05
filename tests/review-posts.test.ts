import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { normalizeReviewImage } from '../src/host/review-images.js'
import type { Review, ReviewDetail } from '../src/shared/protocol.js'
import { reviewAccountHeader, reviewImageLimit } from '../src/shared/review-posts.js'
import { createClient, makeMarks, seedLegacyDatabase, startE2EHost } from './e2e/helpers.js'

const executeFile = promisify(execFile)
const artwork = () => sharp({ create: { width: 660, height: 330, channels: 3, background: '#c579a0' } })

test('image posts decode supported input and reject corrupt, non-image, and oversized data', async () => {
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const input = await artwork().withMetadata({ orientation: 6 }).toFormat(format).toBuffer()
    const result = await normalizeReviewImage(input)
    const image = await sharp(result.image).metadata()
    assert.equal(image.format, 'webp')
    assert.equal(image.orientation, undefined)
    assert.equal(image.width, 330)
    assert.equal(image.height, 660)
    assert.equal((await sharp(result.thumbnail).metadata()).height, 640)
  }
  await assert.rejects(normalizeReviewImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), /PNG、JPEG 或 WebP/)
  await assert.rejects(normalizeReviewImage(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), /无法解码/)
  await assert.rejects(normalizeReviewImage(Buffer.alloc(reviewImageLimit)), /小于 5 MiB/)
})

test('猫窝 reviews protect pending images and notes, publish in review order, and restore artwork from backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-cats-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dbPath = join(directory, 'old.sqlite')
  const legacyTime = Date.now() - 86_400_000
  seedLegacyDatabase(dbPath, [{ title: '旧精选', answer: null, featured: 1, createdAt: legacyTime, marks: makeMarks(1) }])
  const host = await startE2EHost({ dbPath }, t)
  const author = createClient(host.origin)
  const artist = await author.register('cats_artist', 'CatPosts123!')
  const guest = createClient(host.origin)
  const admin = createClient(host.origin)
  await admin.setupAdmin('cats_admin', 'CatModeration123!')

  const metadata = { title: '猫咪的午休', reason: '给管理员的备注', body: '先用彩铅铺色。\n然后补上胡须。', tags: ['萌宠'] }
  const image = (await artwork().png().toBuffer()).toString('base64')
  const submission = { ...metadata, image }
  assert.equal((await guest.post('/api/reviews/submit-image', submission)).status, 401)
  assert.equal((await author.request('POST', '/api/reviews/submit-image', {
    body: submission, headers: { [reviewAccountHeader]: 'old-account' },
  })).status, 409)
  const first = await author.post<{ review: Review }>('/api/reviews/submit-image', submission)
  assert.equal(first.status, 201, first.text)
  const id = first.data.review.id
  const detailPath = `/api/reviews/${id}`
  const imagePath = detailPath + '/image'
  const legacyDates = new DatabaseSync(dbPath)
  try { legacyDates.prepare('UPDATE web_reviews SET createdAt = ? WHERE id = ?').run(legacyTime, id) }
  finally { legacyDates.close() }
  assert.equal(first.data.review.hasImage, true)
  assert.equal((await guest.get(detailPath)).status, 404)
  assert.equal((await guest.get(imagePath + '?size=thumbnail')).status, 404)
  assert.equal((await author.get(imagePath)).headers.get('content-type'), 'image/webp')
  assert.equal((await admin.get(imagePath)).status, 200)
  const own = await author.get<{ review: ReviewDetail }>(detailPath)
  assert.equal(own.data.review.submissionReason, metadata.reason)
  assert.deepEqual(own.data.review.marks, [])

  const vector = await author.post<{ review: Review }>('/api/reviews/submit', {
    title: '另一幅画', reason: '旧格式保留', marks: makeMarks(5), answer: null,
  })
  assert.equal(vector.status, 201, vector.text)
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id: vector.data.review.id, enabled: true })).status, 200)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id, enabled: true })).status, 200)

  const latest = await guest.get<{ reviews: Review[]; hasMore: boolean }>('/api/reviews?featured=1&sort=published&limit=2')
  assert.deepEqual(latest.data.reviews.map(review => review.id), [id, vector.data.review.id])
  assert.equal(latest.data.hasMore, true)
  const next = await guest.get<{ reviews: Review[] }>('/api/reviews?featured=1&sort=published&limit=2&offset=2')
  assert.equal(next.data.reviews[0]?.publishedAt, legacyTime)
  const publishedToday = await guest.get<{ reviews: Review[] }>('/api/reviews?featured=1&sort=published&period=today&periodBasis=published')
  assert.deepEqual(publishedToday.data.reviews.map(review => review.id), [id, vector.data.review.id])
  const createdToday = await guest.get<{ reviews: Review[] }>('/api/reviews?featured=1&period=today')
  assert.deepEqual(createdToday.data.reviews.map(review => review.id), [vector.data.review.id])
  const recommended = await guest.get<{ reviews: Review[] }>('/api/reviews?featured=1&sort=recommended&tag=%E8%90%8C%E5%AE%A0')
  assert.deepEqual(recommended.data.reviews.map(review => review.id), [id])
  assert.equal((await author.post(`/api/reviews/${vector.data.review.id}/like`, {})).status, 200)
  const ranked = await guest.get<{ reviews: Review[] }>('/api/reviews?featured=1&sort=recommended&limit=2')
  assert.deepEqual(ranked.data.reviews.map(review => review.id), [vector.data.review.id, id])
  const published = await guest.get<{ review: ReviewDetail }>(detailPath)
  assert.equal(published.data.review.body, metadata.body)
  assert.equal(published.data.review.authorId, artist.id)
  assert.equal('submissionReason' in published.data.review, false)
  assert.equal((await guest.get(imagePath)).headers.get('cache-control'), 'no-store')

  const backupResponse = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backupResponse.status, 200)
  const backupPath = join(directory, 'copy.sqlite')
  const restoredPath = join(directory, 'restored.sqlite')
  await writeFile(backupPath, new Uint8Array(await backupResponse.arrayBuffer()))
  await executeFile(process.execPath, ['scripts/restore-backup.mjs', '--source', backupPath, '--output', restoredPath])
  const restored = await startE2EHost({ dbPath: restoredPath }, t)
  const restoredImage = await fetch(restored.origin + imagePath)
  assert.equal(restoredImage.status, 200)
  assert.equal((await sharp(Buffer.from(await restoredImage.arrayBuffer())).metadata()).format, 'webp')

  await host.reopen()
  for (const client of [author, admin, guest]) client.origin = host.origin
  assert.equal((await guest.get(imagePath)).status, 200)
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id, enabled: false })).status, 200)
  assert.equal((await guest.get(detailPath)).status, 404)
  assert.equal((await guest.get(imagePath)).status, 404)
  assert.equal((await author.get(imagePath)).status, 200)
  assert.equal((await author.request('DELETE', detailPath)).status, 200)
  assert.equal((await admin.get(imagePath)).status, 404)
  const database = new DatabaseSync(dbPath, { readOnly: true })
  try { assert.equal(database.prepare('SELECT 1 FROM review_images WHERE review = ?').get(id), undefined) }
  finally { database.close() }
})
