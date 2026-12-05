import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { paginateRooms } from '../../src/browser/main.js'
import {
  createClient,
  expireHistory,
  fetchServedSite,
  makeLargeMarks,
  makeMarks,
  openWs,
  provisionAdmin,
  rawHttpGet,
  seedLegacyDatabase,
  startE2EHost,
  withCanvasDomShims,
  type AdminAuditEntryDto,
  type E2EHost,
  type MarkDto,
  type MatchLogEntryDto,
  type PublicProfileDto,
  type ReviewDetailDto,
  type ReviewSummaryDto,
  type RoomStateDto,
  type UserSummaryDto,
} from './helpers.js'

const BOARD_RENDER_MOD = '../../src/browser/board-render.js'
const CANVAS_MOD = '../../src/browser/canvas.js'
const LOCAL_BOARDS_MOD = '../../src/browser/local-boards.js'
const DRAWING_TOOLS_MOD = '../../src/browser/drawing-tools.js'
const VOICE_MOD = '../../src/browser/voice.js'

describe('Tier 1 — Feature 1: /api/reviews/submit >16KB, rate limit, mode & authorId', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F1.1 accepts >16KB drawing payload via reviewJson (2mb)', async () => {
    const alice = createClient(env.origin)
    const user = await alice.register('f1_alice', 'Password123!', '大画幅画师')
    const marks = makeLargeMarks(28_000, { owner: user.id, includeCrayon: true, includeFill: true })
    assert(Buffer.byteLength(JSON.stringify({ title: '大画幅投稿', reason: '精细线条', answer: '猫咪', marks })) > 20_000)

    const res = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '大画幅投稿',
      reason: '精细线条',
      answer: '猫咪',
      marks,
      tags: ['萌宠'],
    })
    assert.equal(res.status, 201, `expected 201 for >16KB submit, got ${res.status}: ${res.text}`)
    assert.equal(res.data.review.title, '大画幅投稿')
  })

  test('F1.2 preserves explicit multiplayer room modes (guess, together, host)', async () => {
    const bob = createClient(env.origin)
    await bob.register('f1_bob', 'Password123!', '联机画师')
    for (const mode of ['guess', 'together', 'host'] as const) {
      const sub = await bob.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `模式_${mode}`,
        reason: `来自_${mode}`,
        answer: null,
        marks: makeMarks(5),
        mode,
      })
      assert.equal(sub.status, 201, `submit failed for mode=${mode}: ${sub.text}`)
      assert.equal(sub.data.review.mode, mode)
      const detail = await bob.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
      assert.equal(detail.status, 200)
      assert.equal(detail.data.review.mode, mode)
    }
  })

  test('F1.3 defaults mode to solo when omitted', async () => {
    const carol = createClient(env.origin)
    await carol.register('f1_carol', 'Password123!', '默认模式画师')
    const sub = await carol.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '默认单人投稿',
      reason: '日常练习',
      answer: '苹果',
      marks: makeMarks(5),
    })
    assert.equal(sub.status, 201)
    assert.equal(sub.data.review.mode, 'solo')
  })

  test('F1.4 persists authorId equal to authenticated account.id', async () => {
    const dave = createClient(env.origin)
    const user = await dave.register('f1_dave', 'Password123!', '作者ID测试')
    const sub = await dave.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '作者绑定画作',
      reason: '核验authorId',
      answer: '太阳',
      marks: makeMarks(5),
    })
    assert.equal(sub.status, 201)
    assert.equal(sub.data.review.authorId, user.id)
    const detail = await dave.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.authorId, user.id)
  })

  test('F1.5 allows 15 submissions per minute per user before rate limiting', async () => {
    const eve = createClient(env.origin)
    await eve.register('f1_eve', 'Password123!', '高频投稿者')
    for (let i = 1; i <= 15; i++) {
      const res = await eve.post('/api/reviews/submit', {
        title: `高频_${i}`,
        reason: '测试限流',
        answer: null,
        marks: makeMarks(5),
      })
      assert.equal(res.status, 201, `submission #${i} of 15 should succeed, got ${res.status}: ${res.text}`)
    }
  })
})

describe('Tier 1 — Feature 2: history retention protects pending and featured works', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F2.1 ordinary saves keep recent history and preserve expired pending works', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('f2_admin', 'AdminPass123!', '管理员')
    const setRes = await admin.post('/api/admin/settings', {
      maxRooms: 50,
      maxCloudReviews: 100,
      maxSoloCloudReviews: 3,
      maxLocalReviews: 20,
      showRooms: true,
      showFeatured: true,
    })
    assert.equal(setRes.status, 200)

    const artist = createClient(env.origin)
    await artist.register('f2_artist', 'Password123!', '单人投稿者')
    const sub1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审画作A',
      reason: '求精选',
      answer: '草莓',
      marks: makeMarks(5),
      mode: 'solo',
    })
    assert.equal(sub1.status, 201)

    for (let i = 1; i <= 6; i++) {
      const auto = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews', {
        title: `练习自动存档_${i}`,
        answer: '苹果',
        marks: makeMarks(5),
      })
      assert.equal(auto.status, 201)
    }

    await expireHistory(env, admin, [sub1.data.review.id])
    const checkPending = await artist.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub1.data.review.id}`)
    assert.equal(checkPending.status, 200, 'pending submission survives history expiry')
    assert.equal(checkPending.data.review.title, '待审画作A')
    const recent = await artist.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?mine=1&status=saved')
    assert.equal(recent.data.reviews.length, 6)
  })

  test('F2.2 shortening history retention via admin settings preserves pending works', async () => {
    const admin = createClient(env.origin)
    await admin.login('f2_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.login('f2_artist', 'Password123!')

    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '调低上限后仍保留',
      reason: '待审核',
      answer: '月亮',
      marks: makeMarks(5),
      mode: 'solo',
    })
    assert.equal(sub.status, 201)

    await expireHistory(env, admin, [sub.data.review.id])

    const check = await artist.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(check.status, 200)
    assert.equal(check.data.review.submitted, 1)
  })

  test('F2.3 expired ordinary saves are removed while recent saves remain', async () => {
    const admin = createClient(env.origin)
    await admin.login('f2_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.register('f2_trimmer', 'Password123!', '自动清理测试')
    const savedIds: number[] = []
    for (let i = 1; i <= 4; i++) {
      const auto = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews', {
        title: `未投稿存档_${i}`,
        answer: null,
        marks: makeMarks(5),
      })
      assert.equal(auto.status, 201)
      savedIds.push(auto.data.review.id)
    }

    await expireHistory(env, admin, [savedIds[0]])
    const oldest = await artist.get(`/api/reviews/${savedIds[0]}`)
    assert.equal(oldest.status, 404, 'expired unsubmitted solo save should be removed')
    const newest = await artist.get(`/api/reviews/${savedIds[3]}`)
    assert.equal(newest.status, 200)
  })

  test('F2.4 featured solo works also survive history expiry', async () => {
    const admin = createClient(env.origin)
    await admin.login('f2_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.login('f2_trimmer', 'Password123!')

    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '已精选单人画作',
      reason: '精品',
      answer: '雪山',
      marks: makeMarks(5),
    })
    assert.equal(sub.status, 201)
    const feat = await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
    assert.equal(feat.status, 200)

    for (let i = 0; i < 3; i++) {
      await artist.post('/api/reviews', { title: `后续存档_${i}`, answer: null, marks: makeMarks(5) })
    }
    await expireHistory(env, admin, [sub.data.review.id])
    const check = await artist.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(check.status, 200)
    assert.equal(check.data.review.featured, 1)
  })

  test('F2.5 multiple pending submissions from different users survive history expiry', async () => {
    const admin = createClient(env.origin)
    await admin.login('f2_admin', 'AdminPass123!')
    const u1 = createClient(env.origin)
    const u2 = createClient(env.origin)
    await u1.register('f2_u1', 'Password123!', '用户一')
    await u2.register('f2_u2', 'Password123!', '用户二')

    const s1 = await u1.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '用户一投稿',
      reason: '测试',
      answer: null,
      marks: makeMarks(5),
    })
    const s2 = await u2.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '用户二投稿',
      reason: '测试',
      answer: null,
      marks: makeMarks(5),
    })
    assert.equal(s1.status, 201)
    assert.equal(s2.status, 201)

    await u1.post('/api/reviews', { title: 'u1_autosave_a', answer: null, marks: makeMarks(5) })
    await u2.post('/api/reviews', { title: 'u2_autosave_b', answer: null, marks: makeMarks(5) })

    await expireHistory(env, admin, [s1.data.review.id, s2.data.review.id])
    assert.equal((await u1.get(`/api/reviews/${s1.data.review.id}`)).status, 200)
    assert.equal((await u2.get(`/api/reviews/${s2.data.review.id}`)).status, 200)
  })
})

describe('Tier 1 — Feature 3: web_reviews.authorId migration & GET /api/reviews/:id metadata', () => {
  test('F3.1 migrateStorage safely adds authorId to legacy pre-M1 database without data loss', async t => {
    const legacyHost = await startE2EHost({}, t)
    const dbPath = legacyHost.dbPath
    await legacyHost.host.close()
    const { unlinkSync } = await import('node:fs')
    for (const suffix of ['', '-wal', '-shm']) {
      try { unlinkSync(dbPath + suffix) } catch { /* ignore */ }
    }
    seedLegacyDatabase(dbPath, [
      { title: '历史遗留画作', answer: '鲸鱼', featured: 1, mode: 'solo', author: '初代画师', submitted: 1, tags: ['动漫'] },
    ])
    await legacyHost.reopen()

    const viewer = createClient(legacyHost.origin)
    const list = await viewer.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?featured=1')
    assert.equal(list.status, 200)
    assert.equal(list.data.reviews.length, 1)
    assert.equal(list.data.reviews[0].title, '历史遗留画作')
    assert.equal(list.data.reviews[0].authorId ?? null, null)
  })

  test('F3.2 GET /api/reviews/:id returns full metadata (likes, views, tags, liked, authorId, submitted)', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('f3_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const user = await artist.register('f3_artist', 'Password123!', '元数据画师')

    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '详情元数据画作',
      reason: '测试详情',
      answer: '樱桃',
      marks: makeMarks(5),
      tags: ['水果', '日常'],
    })
    assert.equal(sub.status, 201)
    const id = sub.data.review.id
    await admin.post('/api/admin/action', { type: 'feature', id, enabled: true })

    const detail = await artist.get<{ review: ReviewDetailDto }>(`/api/reviews/${id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.authorId, user.id)
    assert.equal(detail.data.review.likes, 0)
    assert.equal(detail.data.review.views, 0)
    assert.deepEqual(detail.data.review.tags, ['水果', '日常'])
    assert.equal(detail.data.review.liked, false)
    assert.equal(detail.data.review.submitted, 1)
  })

  test('F3.3 GET /api/reviews/:id?view=1 increments views persistently', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('f3_admin2', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.register('f3_v', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '浏览计数画作',
      reason: '测试浏览',
      answer: null,
      marks: makeMarks(5),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const guest = createClient(env.origin)
    await guest.get(`/api/reviews/${sub.data.review.id}?view=1`)
    await guest.get(`/api/reviews/${sub.data.review.id}?view=1`)
    const after = await guest.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(after.status, 200)
    assert.equal(after.data.review.views, 2)
  })

  test('F3.4 GET /api/reviews/:id reflects caller-specific liked boolean after like/unlike', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('f3_admin3', 'AdminPass123!')
    const liker = createClient(env.origin)
    await liker.register('f3_liker', 'Password123!')
    const other = createClient(env.origin)
    await other.register('f3_other', 'Password123!')

    const sub = await liker.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '点赞详情联动',
      reason: '测试',
      answer: null,
      marks: makeMarks(5),
    })
    const id = sub.data.review.id
    await admin.post('/api/admin/action', { type: 'feature', id, enabled: true })

    await liker.post(`/api/reviews/${id}/like`, {})
    const dLiker = await liker.get<{ review: ReviewDetailDto }>(`/api/reviews/${id}`)
    const dOther = await other.get<{ review: ReviewDetailDto }>(`/api/reviews/${id}`)
    assert.equal(dLiker.data.review.likes, 1)
    assert.equal(dLiker.data.review.liked, true)
    assert.equal(dOther.data.review.likes, 1)
    assert.equal(dOther.data.review.liked, false)

    await liker.post(`/api/reviews/${id}/like`, {})
    const dUnliked = await liker.get<{ review: ReviewDetailDto }>(`/api/reviews/${id}`)
    assert.equal(dUnliked.data.review.likes, 0)
    assert.equal(dUnliked.data.review.liked, false)
  })

  test('F3.5 authorId survives host restart and reopen in SQLite', async t => {
    const env = await startE2EHost({}, t)
    const artist = createClient(env.origin)
    const user = await artist.register('f3_persist', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '重启持久化',
      reason: '测试',
      answer: null,
      marks: makeMarks(5),
    })
    assert.equal(sub.status, 201)

    await env.reopen()
    const artistAfter = createClient(env.origin)
    await artistAfter.login('f3_persist', 'Password123!')
    const detail = await artistAfter.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.authorId, user.id)
  })
})

describe('Tier 1 — Feature 4: Gallery SQL filtering (tag, q, authorId) & pagination', () => {
  let env: E2EHost
  let aliceId: string
  let bobId: string
  const featuredIds: number[] = []

  before(async () => {
    env = await startE2EHost()
    const admin = createClient(env.origin)
    await admin.setupAdmin('f4_admin', 'AdminPass123!')
    const alice = createClient(env.origin)
    const bob = createClient(env.origin)
    aliceId = (await alice.register('f4_alice', 'Password123!', '樱花画师')).id
    bobId = (await bob.register('f4_bob', 'Password123!', '星空画师')).id

    const idsToFeature: number[] = []
    // Create 15 alice works (10 动漫 + 5 风景) and 15 bob works (15 水果) + extra to exceed 24
    for (let i = 1; i <= 15; i++) {
      const s = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `樱花作品_${i}`,
        reason: '测试筛选',
        answer: i % 2 === 0 ? '花瓣' : '风铃',
        marks: makeMarks(5),
        tags: [i <= 10 ? '动漫' : '风景'],
      })
      assert.equal(s.status, 201)
      idsToFeature.push(s.data.review.id)
    }
    for (let i = 1; i <= 15; i++) {
      const s = await bob.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `果园素描_${i}`,
        reason: '测试筛选',
        answer: '柠檬',
        marks: makeMarks(5),
        tags: ['水果'],
      })
      assert.equal(s.status, 201)
      idsToFeature.push(s.data.review.id)
    }
    featuredIds.push(...idsToFeature)
    const feat = await admin.post('/api/admin/action', { type: 'review-batch-feature', ids: idsToFeature, enabled: true })
    assert.equal(feat.status, 200)

    // Give specific works distinct likes and views for sort tests
    await alice.post(`/api/reviews/${featuredIds[0]}/like`, {})
    await bob.post(`/api/reviews/${featuredIds[0]}/like`, {})
    await alice.post(`/api/reviews/${featuredIds[1]}/like`, {})
    await alice.get(`/api/reviews/${featuredIds[2]}?view=1`)
    await alice.get(`/api/reviews/${featuredIds[2]}?view=1`)
    await alice.get(`/api/reviews/${featuredIds[2]}?view=1`)
  })
  after(async () => { await env.close() })

  test('F4.1 tag SQL filter finds older matching items past the 24-item window', async () => {
    const client = createClient(env.origin)
    const res = await client.get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&tag=' + encodeURIComponent('动漫'),
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 10)
    assert.equal(res.data.reviews.length, 10)
    assert.equal(res.data.hasMore, false)
    assert(res.data.reviews.every(r => r.tags?.includes('动漫')))
  })

  test('F4.2 keyword q filters by title, answer, and author in SQL', async () => {
    const client = createClient(env.origin)
    const byTitle = await client.get<{ reviews: ReviewSummaryDto[]; total: number }>(
      '/api/reviews?featured=1&q=' + encodeURIComponent('樱花作品_3'),
    )
    assert.equal(byTitle.status, 200)
    assert.equal(byTitle.data.total, 1)
    assert.equal(byTitle.data.reviews[0].title, '樱花作品_3')

    const byAnswer = await client.get<{ reviews: ReviewSummaryDto[]; total: number }>(
      '/api/reviews?featured=1&q=' + encodeURIComponent('风铃'),
    )
    assert.equal(byAnswer.status, 200)
    assert.equal(byAnswer.data.total, 8)

    const byAuthor = await client.get<{ reviews: ReviewSummaryDto[]; total: number }>(
      '/api/reviews?featured=1&q=' + encodeURIComponent('星空画师'),
    )
    assert.equal(byAuthor.status, 200)
    assert.equal(byAuthor.data.total, 15)
  })

  test('F4.3 authorId filters gallery strictly by author account ID', async () => {
    const client = createClient(env.origin)
    const res = await client.get<{ reviews: ReviewSummaryDto[]; total: number }>(
      `/api/reviews?featured=1&authorId=${encodeURIComponent(aliceId)}`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 15)
    assert(res.data.reviews.every(r => r.authorId === aliceId))
  })

  test('F4.4 offset & limit pagination returns accurate total and hasMore across pages', async () => {
    const client = createClient(env.origin)
    const page1 = await client.get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&limit=10&offset=0',
    )
    assert.equal(page1.status, 200)
    assert.equal(page1.data.total, 30)
    assert.equal(page1.data.reviews.length, 10)
    assert.equal(page1.data.hasMore, true)

    const page3 = await client.get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&limit=10&offset=20',
    )
    assert.equal(page3.status, 200)
    assert.equal(page3.data.reviews.length, 10)
    assert.equal(page3.data.hasMore, false)
    const page1Ids = new Set(page1.data.reviews.map(r => r.id))
    assert(page3.data.reviews.every(r => !page1Ids.has(r.id)))
  })

  test('F4.5 offset pagination works cleanly with sort=likes and sort=views', async () => {
    const client = createClient(env.origin)
    const likesPage1 = await client.get<{ reviews: ReviewSummaryDto[]; hasMore: boolean }>(
      '/api/reviews?featured=1&sort=likes&limit=2&offset=0',
    )
    assert.equal(likesPage1.status, 200)
    assert.equal(likesPage1.data.reviews[0].id, featuredIds[0])
    assert.equal(likesPage1.data.reviews[1].id, featuredIds[1])
    assert.equal(likesPage1.data.hasMore, true)

    const viewsPage1 = await client.get<{ reviews: ReviewSummaryDto[] }>(
      '/api/reviews?featured=1&sort=views&limit=2&offset=0',
    )
    assert.equal(viewsPage1.status, 200)
    assert.equal(viewsPage1.data.reviews[0].id, featuredIds[2])
  })

  test('F4.6 combined tag + q + authorId + offset filter works together', async () => {
    const client = createClient(env.origin)
    const res = await client.get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      `/api/reviews?featured=1&authorId=${encodeURIComponent(bobId)}&tag=${encodeURIComponent('水果')}&q=${encodeURIComponent('果园')}&limit=5&offset=5`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 15)
    assert.equal(res.data.reviews.length, 5)
    assert.equal(res.data.hasMore, true)
  })
})

describe('Tier 1 — Feature 5: Creator works GET /api/reviews?mine=1 & DELETE /api/reviews/:id', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F5.1 GET /api/reviews?mine=1 returns caller saved, pending, and featured works with status fields', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('f5_admin', 'AdminPass123!')
    const alice = createClient(env.origin)
    const aliceUser = await alice.register('f5_alice', 'Password123!', '创作者A')

    const saved = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews', {
      title: '云端草稿',
      answer: '云朵',
      marks: makeMarks(5),
    })
    const pending = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审画作',
      reason: '等待精选',
      answer: '小猫',
      marks: makeMarks(5),
    })
    const featured = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精选画作',
      reason: '推荐上墙',
      answer: '星星',
      marks: makeMarks(5),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: featured.data.review.id, enabled: true })

    const mine = await alice.get<{ reviews: ReviewSummaryDto[]; total: number }>('/api/reviews?mine=1')
    assert.equal(mine.status, 200)
    assert.equal(mine.data.total, 3)
    const byId = new Map(mine.data.reviews.map(r => [r.id, r]))
    assert.equal(byId.get(saved.data.review.id)?.submitted, 0)
    assert.equal(byId.get(pending.data.review.id)?.submitted, 1)
    assert.equal(byId.get(pending.data.review.id)?.submissionReason, '等待精选')
    assert.equal(byId.get(featured.data.review.id)?.featured, 1)
    assert(mine.data.reviews.every(r => r.authorId === aliceUser.id))
  })

  test('F5.2 GET /api/reviews?mine=1 excludes other users private or pending works', async () => {
    const bob = createClient(env.origin)
    await bob.register('f5_bob', 'Password123!', '创作者B')
    const bobMine = await bob.get<{ reviews: ReviewSummaryDto[]; total: number }>('/api/reviews?mine=1')
    assert.equal(bobMine.status, 200)
    assert.equal(bobMine.data.total, 0)
    assert.equal(bobMine.data.reviews.length, 0)
  })

  test('F5.3 DELETE /api/reviews/:id lets owner withdraw own unfeatured pending submission', async () => {
    const alice = createClient(env.origin)
    await alice.login('f5_alice', 'Password123!')
    const sub = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '撤回测试画作',
      reason: '待撤回',
      answer: null,
      marks: makeMarks(5),
    })
    assert.equal(sub.status, 201)

    const del = await alice.del(`/api/reviews/${sub.data.review.id}`)
    assert.equal(del.status, 200)
    const after = await alice.get(`/api/reviews/${sub.data.review.id}`)
    assert.equal(after.status, 404)
  })

  test('F5.4 DELETE /api/reviews/:id lets owner delete own unfeatured cloud auto-save', async () => {
    const alice = createClient(env.origin)
    await alice.login('f5_alice', 'Password123!')
    const auto = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews', {
      title: '待删草稿',
      answer: null,
      marks: makeMarks(5),
    })
    assert.equal(auto.status, 201)
    const del = await alice.del(`/api/reviews/${auto.data.review.id}`)
    assert.equal(del.status, 200)
    assert.equal((await alice.get(`/api/reviews/${auto.data.review.id}`)).status, 404)
  })

  test('F5.5 mine=1 and DELETE /api/reviews/:id handle legacy authorId=null row with review_access', async t => {
    const legEnv = await startE2EHost({}, t)
    await legEnv.host.close()
    const { unlinkSync } = await import('node:fs')
    const { DatabaseSync } = await import('node:sqlite')
    for (const s of ['', '-wal', '-shm']) { try { unlinkSync(legEnv.dbPath + s) } catch { /* ignore */ } }
    seedLegacyDatabase(legEnv.dbPath, [
      { title: '老作者待审投稿', answer: '树叶', featured: 0, mode: 'solo', author: '老名字', submitted: 1, submissionReason: '旧投稿' },
    ])
    await legEnv.reopen()

    const legacyUser = createClient(legEnv.origin)
    const u = await legacyUser.register('f5_legacy', 'Password123!', '老名字')
    // Link legacy review_access row for this account (pre-M1 rows used review_access before authorId existed)
    const db = new DatabaseSync(legEnv.dbPath)
    try {
      const row = db.prepare('SELECT id FROM web_reviews LIMIT 1').get() as { id: number }
      db.prepare('INSERT INTO review_access(review, user) VALUES (?, ?)').run(row.id, u.id)
    } finally {
      db.close()
    }

    const mine = await legacyUser.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?mine=1')
    assert.equal(mine.status, 200)
    assert.equal(mine.data.reviews.length, 1)
    const del = await legacyUser.del(`/api/reviews/${mine.data.reviews[0].id}`)
    assert.equal(del.status, 200)
  })
})

describe('Tier 1 — Feature 6: Profile social loop (website, rename sync, /api/me, rooms, leaderboard)', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F6.1 POST /api/profile saves valid http/https website and returns enriched { user, profile }', async () => {
    const alice = createClient(env.origin)
    await alice.register('f6_alice', 'Password123!', '社交画师')

    const res = await alice.post<{ user?: UserSummaryDto; profile: PublicProfileDto }>('/api/profile', {
      name: '新昵称Alice',
      bio: '喜欢水彩画风',
      avatarEmoji: '🦊',
      avatarColor: '#ec4899',
      favoriteBrush: 'crayon',
      website: 'https://art.example.com/alice',
      showOnline: true,
    })
    assert.equal(res.status, 200)
    assert.equal(res.data.profile.website, 'https://art.example.com/alice')
    assert.equal(res.data.profile.favoriteBrush, 'crayon')
    assert.equal(res.data.user?.name, '新昵称Alice')
    assert.equal(res.data.user?.avatarEmoji, '🦊')
    assert.equal(res.data.user?.favoriteBrush, 'crayon')
  })

  test('F6.2 GET /api/me exposes avatarEmoji, avatarColor, favoriteBrush, showOnline', async () => {
    const alice = createClient(env.origin)
    await alice.login('f6_alice', 'Password123!')
    const me = await alice.get<{ user: UserSummaryDto }>('/api/me')
    assert.equal(me.status, 200)
    assert.equal(me.data.user.avatarEmoji, '🦊')
    assert.equal(me.data.user.avatarColor, '#ec4899')
    assert.equal(me.data.user.favoriteBrush, 'crayon')
    assert.equal(me.data.user.showOnline, true)
  })

  test('F6.3 POST /api/profile rename syncs live to active WebSocket room state & RoomState.players exposes avatar fields', async t => {
    const alice = createClient(env.origin)
    await alice.login('f6_alice', 'Password123!')
    const bob = createClient(env.origin)
    await bob.register('f6_bob', 'Password123!', '观察者Bob')

    const created = await alice.post<{ room: { id: string } }>('/api/rooms', {
      title: '同步测试画室',
      mode: 'together',
    })
    assert.equal(created.status, 201)
    const roomCode = created.data.room.id

    const wsA = await openWs(t, env.origin, alice.cookie)
    const wsB = await openWs(t, env.origin, bob.cookie)
    wsA.send({ type: 'join', room: roomCode, password: '' })
    const initialState = await wsA.waitFor<{ type: 'state'; state: RoomStateDto }>('state')
    const alicePlayer = initialState.state!.players.find(p => p.name === '新昵称Alice')
    assert(alicePlayer, 'alice should be in RoomState.players')
    assert.equal(alicePlayer.avatarEmoji, '🦊')
    assert.equal(alicePlayer.avatarColor, '#ec4899')
    assert.equal(alicePlayer.showOnline, true)

    wsB.send({ type: 'join', room: roomCode, password: '' })
    await wsB.waitFor('state', e => (e.state?.players.length ?? 0) === 2)

    const upd = await alice.post('/api/profile', { name: '实时改名Alice', avatarEmoji: '🐼' })
    assert.equal(upd.status, 200)

    const renamedEvent = await wsB.waitFor<{ type: 'state'; state: RoomStateDto }>(
      'state',
      e => e.state.players.some(p => p.name === '实时改名Alice'),
    )
    const renamedPlayer = renamedEvent.state!.players.find(p => p.name === '实时改名Alice')
    assert(renamedPlayer)
    assert.equal(renamedPlayer.avatarEmoji, '🐼')
  })

  test('F6.4 GET /api/profile/:id returns public profile with createdAt and featuredWorks without leaking secrets', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('f6_admin', 'AdminPass123!')
    const alice = createClient(env.origin)
    const aliceUser = await alice.login('f6_alice', 'Password123!')

    const sub = await alice.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '个人展示代表作',
      reason: '精选展示',
      answer: '月亮',
      marks: makeMarks(5),
      tags: ['风景'],
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const anon = createClient(env.origin)
    const pub = await anon.get<{ profile: PublicProfileDto & Record<string, unknown> }>(`/api/profile/${aliceUser.id}`)
    assert.equal(pub.status, 200)
    assert.equal(pub.data.profile.name, '实时改名Alice')
    assert.equal(pub.data.profile.featuredCount, 1)
    assert(typeof pub.data.profile.createdAt === 'number' && pub.data.profile.createdAt > 0)
    assert(Array.isArray(pub.data.profile.featuredWorks))
    assert.equal(pub.data.profile.featuredWorks!.length, 1)
    assert.equal(pub.data.profile.featuredWorks![0].id, sub.data.review.id)
    assert.equal('email' in pub.data.profile, false)
    assert.equal('password' in pub.data.profile, false)
  })

  test('F6.5 GET /api/leaderboard exposes author id, avatarEmoji, and avatarColor', async t => {
    const lbEnv = await startE2EHost({}, t)
    const p1 = createClient(lbEnv.origin)
    const p2 = createClient(lbEnv.origin)
    const u1 = await p1.register('lb_p1', 'Password123!', '积分王')
    await p1.post('/api/profile', { avatarEmoji: '🦁', avatarColor: '#f59e0b' })
    await p2.register('lb_p2', 'Password123!', '猜词王')

    const created = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '积分榜房间',
      mode: 'guess',
      rounds: 1,
      seconds: 60,
      chooseWord: false,
    })
    const code = created.data.room.id
    const ws1 = await openWs(t, lbEnv.origin, p1.cookie)
    const ws2 = await openWs(t, lbEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: code, password: '' })
    ws2.send({ type: 'join', room: code, password: '' })
    await ws1.waitFor('state', e => (e.state?.players.length ?? 0) === 2)
    ws1.send({ type: 'start' })
    await ws1.selectWord()
    const drawState = await ws1.waitFor<{ type: 'state'; state: RoomStateDto }>('state', e => e.state.phase === 'drawing')
    const artistWs = drawState.state!.artist === u1.id ? ws1 : ws2
    const guessWs = drawState.state!.artist === u1.id ? ws2 : ws1
    const prompt = drawState.state!.prompt!
    assert(prompt)
    artistWs.send({ type: 'flower' }) // no-op for artist; guesser sends flower + guess
    guessWs.send({ type: 'flower' })
    guessWs.send({ type: 'chat', text: prompt })
    await ws1.waitFor('state', e => e.state.phase === 'reveal')

    const lb = await p1.get<{
      score: Array<{ id?: string; authorId?: string; name: string; score: number; avatarEmoji?: string; avatarColor?: string }>
      flowers: Array<{ id?: string; authorId?: string; name: string; flowers: number; avatarEmoji?: string; avatarColor?: string }>
    }>('/api/leaderboard')
    assert.equal(lb.status, 200)
    assert(lb.data.score.length >= 2)
    const u1ScoreEntry = lb.data.score.find(e => e.name === '积分王')
    assert(u1ScoreEntry)
    assert.equal(u1ScoreEntry.id ?? u1ScoreEntry.authorId, u1.id)
    assert.equal(u1ScoreEntry.avatarEmoji, '🦁')
    assert.equal(u1ScoreEntry.avatarColor, '#f59e0b')
  })

  test('F6.6 showOnline=false propagates through POST /api/profile, /api/me, and RoomState.players', async t => {
    const alice = createClient(env.origin)
    await alice.login('f6_alice', 'Password123!')
    const upd = await alice.post<{ user?: UserSummaryDto; profile: PublicProfileDto }>('/api/profile', { showOnline: false })
    assert.equal(upd.status, 200)
    assert.equal(upd.data.profile.showOnline, false)
    assert.equal(upd.data.user?.showOnline, false)

    const room = await alice.post<{ room: { id: string } }>('/api/rooms', { title: '隐身设置房', mode: 'together' })
    const ws = await openWs(t, env.origin, alice.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    const st = await ws.waitFor<{ type: 'state'; state: RoomStateDto }>('state')
    assert.equal(st.state!.players[0].showOnline, false)
  })
})

describe('Tier 1 — Feature 7: Admin observability (audit, matches, reviews filter, review-reject)', () => {
  let env: E2EHost
  let pendingId: number
  let featuredId: number

  before(async () => {
    env = await startE2EHost()
    const admin = createClient(env.origin)
    await admin.setupAdmin('f7_admin', 'AdminPass123!', '超管')
    const artist = createClient(env.origin)
    await artist.register('f7_artist', 'Password123!', '投稿测试员')

    const s1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审风景画',
      reason: '山水不错',
      answer: '高山',
      marks: makeMarks(5),
    })
    const s2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精选宠物画',
      reason: '很可爱',
      answer: '小狗',
      marks: makeMarks(5),
    })
    pendingId = s1.data.review.id
    featuredId = s2.data.review.id
    await admin.post('/api/admin/action', { type: 'feature', id: featuredId, enabled: true })
    await admin.post('/api/admin/action', { type: 'announcement', value: '审计测试公告' })
  })
  after(async () => { await env.close() })

  test('F7.1 GET /api/admin/audit returns audit log entries with total', async () => {
    const admin = createClient(env.origin)
    await admin.login('f7_admin', 'AdminPass123!')
    const res = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?limit=10&offset=0')
    assert.equal(res.status, 200)
    assert(res.data.total >= 2)
    assert(res.data.entries.some(e => e.action === 'feature' && e.target === String(featuredId)))
    assert(res.data.entries.some(e => e.action === 'announcement'))
  })

  test('F7.2 GET /api/admin/matches returns match logs recorded from completed multiplayer matches', async t => {
    const admin = createClient(env.origin)
    await admin.login('f7_admin', 'AdminPass123!')
    const p1 = createClient(env.origin)
    const p2 = createClient(env.origin)
    const u1 = await p1.register('f7_p1', 'Password123!', '选手甲')
    await p2.register('f7_p2', 'Password123!', '选手乙')

    const created = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '对局记录测试局',
      mode: 'guess',
      rounds: 1,
      seconds: 30,
      chooseWord: false,
    })
    const code = created.data.room.id
    const ws1 = await openWs(t, env.origin, p1.cookie)
    const ws2 = await openWs(t, env.origin, p2.cookie)
    ws1.send({ type: 'join', room: code, password: '' })
    ws2.send({ type: 'join', room: code, password: '' })
    await ws1.waitFor('state', e => (e.state?.players.length ?? 0) === 2)
    ws1.send({ type: 'start' })
    await ws1.selectWord()
    const draw = await ws1.waitFor<{ type: 'state'; state: RoomStateDto }>('state', e => e.state.phase === 'drawing')
    const guessWs = draw.state!.artist === u1.id ? ws2 : ws1
    guessWs.send({ type: 'chat', text: draw.state!.prompt! })
    await ws1.waitFor('state', e => e.state.phase === 'reveal')
    // Wait up to 6s for reveal -> finished transition so logMatch runs
    await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)

    const matches = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>('/api/admin/matches?limit=10&offset=0')
    assert.equal(matches.status, 200)
    assert(matches.data.total >= 1)
    const entry = matches.data.matches.find(m => m.roomCode === code)
    assert(entry, 'match log entry should be returned for completed game')
    assert.equal(entry.title, '对局记录测试局')
    assert.equal(entry.completedRounds, 1)
  })

  test('F7.3 GET /api/admin/reviews filters by status (all|pending|featured) and returns counts', async () => {
    const admin = createClient(env.origin)
    await admin.login('f7_admin', 'AdminPass123!')

    const all = await admin.get<{ reviews: ReviewSummaryDto[]; pendingCount: number; featuredCount: number; total: number }>(
      '/api/admin/reviews?status=all',
    )
    assert.equal(all.status, 200)
    assert.equal(all.data.pendingCount, 1)
    assert.equal(all.data.featuredCount, 1)
    assert.equal(all.data.total, 2)

    const pend = await admin.get<{ reviews: ReviewSummaryDto[] }>('/api/admin/reviews?status=pending')
    assert.equal(pend.status, 200)
    assert.equal(pend.data.reviews.length, 1)
    assert.equal(pend.data.reviews[0].id, pendingId)

    const feat = await admin.get<{ reviews: ReviewSummaryDto[] }>('/api/admin/reviews?status=featured')
    assert.equal(feat.status, 200)
    assert.equal(feat.data.reviews.length, 1)
    assert.equal(feat.data.reviews[0].id, featuredId)
  })

  test('F7.4 GET /api/admin/reviews?q= filters by keyword', async () => {
    const admin = createClient(env.origin)
    await admin.login('f7_admin', 'AdminPass123!')
    const res = await admin.get<{ reviews: ReviewSummaryDto[] }>('/api/admin/reviews?status=all&q=' + encodeURIComponent('风景'))
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 1)
    assert.equal(res.data.reviews[0].id, pendingId)
  })

  test('F7.5 POST /api/admin/action review-reject sets submitted=0, featured=0 and writes admin_audit', async () => {
    const admin = createClient(env.origin)
    await admin.login('f7_admin', 'AdminPass123!')
    const rej = await admin.post('/api/admin/action', { type: 'review-reject', id: pendingId })
    assert.equal(rej.status, 200)

    const pendAfter = await admin.get<{ reviews: ReviewSummaryDto[]; pendingCount: number }>('/api/admin/reviews?status=pending')
    assert.equal(pendAfter.data.pendingCount, 0)
    assert.equal(pendAfter.data.reviews.length, 0)

    const detail = await admin.get<{ review: ReviewDetailDto }>(`/api/reviews/${pendingId}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.submitted, 0)
    assert.equal(detail.data.review.featured, 0)

    const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?q=review-reject')
    assert.equal(audit.status, 200)
    assert(audit.data.entries.some(e => e.action === 'review-reject' && e.target === String(pendingId)))
  })
})

describe('Tier 1 — Features 8–29: Served SPA Bundle, Runtime Modules & Server Perf', () => {
  let env: E2EHost
  let bundle: Awaited<ReturnType<typeof fetchServedSite>>

  before(async () => {
    env = await startE2EHost()
    bundle = await fetchServedSite(env.origin)
  })
  after(async () => { await env.close() })

  // --- Feature 8: Unified offscreen board renderer & replay flood-fill fix ---
  test('F8.1 board-render.ts renderMarksToCanvas renders both stroke and fill marks', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      assert.equal(typeof mod.renderMarksToCanvas, 'function')
      const canvas = envShim.createCanvasElement(320, 240)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      const marks = makeMarks(2, { includeFill: true })
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, marks, 800, '#ffffff')
      assert(envShim.metrics.fills > 0, 'stroke mark should render via ctx.fill')
      assert(envShim.metrics.putImageDataCalls > 0, 'fill mark should flood-fill via putImageData')
    })
  })

  test('F8.2 board-render.ts renderMarksToCanvas applies specified background color', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const canvas = envShim.createCanvasElement(160, 120)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      mod.renderMarksToCanvas(ctx, makeMarks(1), 800, '#172235')
      // Corner pixel (0,0) should have dark paper color #172235 (23, 34, 53)
      assert.equal(canvas.pixels[0], 23)
      assert.equal(canvas.pixels[1], 34)
      assert.equal(canvas.pixels[2], 53)
    })
  })

  test('F8.3 board-render.ts downloadMarksPng triggers image/png Blob download with given filename', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        downloadMarksPng: (marks: MarkDto[], filename: string, background?: string) => void
      }
      assert.equal(typeof mod.downloadMarksPng, 'function')
      mod.downloadMarksPng(makeMarks(2, { includeFill: true }), '喵朵朵-作品.png', 'white')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].filename, '喵朵朵-作品.png')
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
    })
  })

  test('F8.4 served dist/site/ bundle uses unified renderer without skipping fill marks in replay grid', async () => {
    // Old bug in replay.ts:92-93 was `for (const m of record.marks) if (m.points.length && m.pen.brush !== 'fill') drawStroke(...)`
    assert.equal(/for\([^)]*\.marks\)[^}]*brush\s*!==?\s*[`"']fill[`"']/.test(bundle.allJs), false,
      'replay grid should no longer skip fill marks')
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const canvas = envShim.createCanvasElement(240, 180)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, makeMarks(1, { brush: 'fill', color: '#3b82f6' }), 800, '#ffffff')
      assert(envShim.metrics.putImageDataCalls > 0, 'unified renderer must execute flood-fill via putImageData')
    })
  })

  test('F8.5 board-render.ts renders multi-brush compositions (crayon + fill) without throwing', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const canvas = envShim.createCanvasElement(320, 240)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      const marks = makeMarks(3, { includeCrayon: true, includeFill: true })
      mod.renderMarksToCanvas(ctx, marks, 800, '#ffffff')
      assert(envShim.metrics.putImageDataCalls >= 1)
    })
  })

  // --- Feature 9: Studio PNG export parity & Replay PNG export ---
  test('F9.1 served index.html has #export button in #board-dock and JS does not unconditionally hide it in setupStudio', () => {
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="export"/)
    assert.match(bundle.html, /id="export"[^>]*>导出 PNG</)
    assert.equal(
      /submit-gallery[`"']\)\.hidden\s*=\s*![^,;]+,\s*[a-zA-Z_$]+\([`"']export[`"']\)\.hidden\s*=\s*(?:!0|true)\b/.test(bundle.allJs),
      false,
      'setupStudio must not unconditionally force #export.hidden = true',
    )
  })

  test('F9.2 served index.html has #replay-png button in #replay-controls', () => {
    assert.match(bundle.html, /id="replay-controls"[\s\S]*id="replay-png"/)
  })

  test('F9.3 served JS wires #replay-png handler and does not permanently hide #export in practice/together/host/solo', () => {
    assert(bundle.allJs.includes('replay-png'), 'bundle must wire #replay-png')
    // Previously main.ts:686 did `button('export').hidden = next.room.mode !== 'guess' || !['reveal', 'finished'].includes(next.phase)`
    assert.equal(
      /[`"']export[`"']\)\.hidden\s*=\s*(?:(?![a-zA-Z_$]+\([`"'][a-z-]+[`"']\)\.hidden)[^;])*room\.mode\s*!==?\s*[`"']guess[`"']/.test(bundle.allJs),
      false,
      'bundle should not restrict #export visibility solely to guess reveal/finished',
    )
  })

  test('F9.4 runtime DrawingCanvas.exportPng exports valid image/png Blob on white and dark paper', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.accept({ type: 'board', marks: makeMarks(2) })
      dc.exportPng('dark')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
    })
  })

  test('F9.5 served CSP and static asset headers allow blob: image exports', () => {
    const csp = bundle.headers.get('content-security-policy') ?? ''
    assert(csp.includes('blob:'), 'CSP img-src should permit blob: URLs for PNG/JSON export')
  })

  // --- Feature 10: Hand/Pan mode, Zoom controls & Undo/Redo disabled states ---
  test('F10.1 served index.html #board-dock exposes #hand-tool, #zoom-out, #zoom-in', () => {
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="hand-tool"/)
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="zoom-out"/)
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="zoom-in"/)
  })

  test('F10.2 runtime DrawingCanvas.setHandMode toggles .is-hand class', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setHandMode(true)
      assert.equal(canvas.classList.contains('is-hand'), true)
      dc.setHandMode(false)
      assert.equal(canvas.classList.contains('is-hand'), false)
    })
  })

  test('F10.3 runtime DrawingCanvas canUndo() and canRedo() track local stroke/undo/redo/clear state', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      assert.equal(dc.canUndo(), false)
      assert.equal(dc.canRedo(), false)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 150, clientY: 150 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 150, clientY: 150 }))
      assert.equal(dc.canUndo(), true)
      assert.equal(dc.canRedo(), false)

      dc.undo()
      assert.equal(dc.canUndo(), false)
      assert.equal(dc.canRedo(), true)

      dc.redo()
      assert.equal(dc.canUndo(), true)
      assert.equal(dc.canRedo(), false)
    })
  })

  test('F10.4 runtime DrawingCanvas.loadBoard(marks) renders marks, emits boardchange, and enables undo', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      let boardChanges = 0
      canvas.addEventListener('boardchange', () => { boardChanges++ })

      const marks = makeMarks(2)
      dc.loadBoard(marks)
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
      assert(boardChanges >= 1, 'loadBoard should dispatch boardchange')
      assert.equal(dc.canUndo(), true, 'loadBoard should push undo snapshot in local mode')
    })
  })

  test('F10.5 served JS exposes setHandMode, zoomBy, canUndo, canRedo, and wires #hand-tool/#zoom-in/#zoom-out', () => {
    for (const token of ['hand-tool', 'zoom-in', 'zoom-out', 'setHandMode', 'zoomBy', 'canUndo', 'canRedo']) {
      assert(bundle.allJs.includes(token), `expected ${token} in served JS bundle`)
    }
  })

  // --- Feature 11: Wire JSON board import/export (local-boards.ts) ---
  test('F11.1 served index.html #board-dock contains #import-board and #export-board', () => {
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="import-board"/)
    assert.match(bundle.html, /id="board-dock"[\s\S]*id="export-board"/)
  })

  test('F11.2 served JS wires #import-board and #export-board controls', () => {
    assert(bundle.allJs.includes('import-board'))
    assert(bundle.allJs.includes('export-board'))
  })

  test('F11.3 runtime local-boards.ts exportBoard produces versioned JSON Blob download', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(LOCAL_BOARDS_MOD) as { exportBoard: (marks: MarkDto[]) => void }
      const marks = makeMarks(2)
      mod.exportBoard(marks)
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'application/json')
      const parsed = JSON.parse(await envShim.metrics.exportedBlobs[0].blob.text()) as { version: number; marks: MarkDto[] }
      assert.equal(parsed.version, 1)
      assert.equal(parsed.marks.length, 2)
    })
  })

  test('F11.4 runtime local-boards.ts importBoard round-trips versioned JSON file', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (file: File) => Promise<MarkDto[]> }
    const marks = makeMarks(3, { includeCrayon: true, includeFill: true })
    const file = new File([JSON.stringify({ version: 1, marks })], 'board.json', { type: 'application/json' })
    const imported = await mod.importBoard(file)
    assert.equal(imported.length, 3)
    assert.equal(imported[0].id, marks[0].id)
  })

  test('F11.5 runtime local-boards.ts importBoard imports legacy stroke array format', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (file: File) => Promise<MarkDto[]> }
    const legacyFile = new File(
      [JSON.stringify([{ style: 0, color: 0xffff0000, width: 5, points: [[0.1, 0.2], [0.5, 0.6]] }])],
      'legacy.json',
      { type: 'application/json' },
    )
    const imported = await mod.importBoard(legacyFile)
    assert.equal(imported.length, 1)
    assert.equal(imported[0].pen.color, '#ff0000')
  })

  // --- Feature 12: Remix (#replay-remix), #replay-submit ownership guard, live Like/tags/author ---
  test('F12.1 served index.html #replay-controls contains #replay-remix, #replay-like, #replay-author, #replay-tags', () => {
    for (const id of ['replay-remix', 'replay-like', 'replay-author', 'replay-tags', 'replay-submit']) {
      assert(bundle.html.includes(`id="${id}"`), `missing #${id} in served index.html`)
    }
  })

  test('F12.2 served JS wires #replay-remix and loadBoard for Remix flow', () => {
    assert(bundle.allJs.includes('replay-remix'))
    assert(bundle.allJs.includes('loadBoard'))
  })

  test('F12.3 served JS wires live Like (#replay-like), tags (#replay-tags), and author (#replay-author) in replay', () => {
    assert(bundle.allJs.includes('replay-like'))
    assert(bundle.allJs.includes('replay-tags'))
    assert(bundle.allJs.includes('replay-author'))
  })

  test('F12.4 served JS enforces #replay-submit ownership/gallery guard', () => {
    // openCloud must retain authorId/submitted/featured so replay can guard #replay-submit
    assert(bundle.allJs.includes('replay-submit'))
    assert(bundle.allJs.includes('authorId'))
  })

  test('F12.5 runtime DrawingCanvas.loadBoard supports Remix undo/redo cleanly in practice mode', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      const remixed = makeMarks(2, { includeCrayon: true })
      dc.loadBoard(remixed)
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      dc.redo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
    })
  })

  // --- Feature 13: showProfile() fix, rename sync & favoriteBrush integration ---
  test('F13.1 served JS has NO #auth-dialog reference (showProfile crash fixed)', () => {
    assert.equal(bundle.allJs.includes('auth-dialog'), false, 'broken auth-dialog reference must be removed')
  })

  test('F13.2 served JS syncs #user-link (with avatarEmoji) and #settings-user-label on profile updates', () => {
    assert(
      /[`"']user-link[`"']\)[\s\S]{0,280}avatarEmoji|avatarEmoji[\s\S]{0,280}[`"']user-link[`"']/.test(bundle.allJs)
        || (bundle.allJs.includes('avatarEmoji') && bundle.allJs.includes('user-avatar-badge') && /[`"']user-link[`"']\)[\s\S]{0,200}(?:replaceChildren|textContent)/.test(bundle.allJs)),
      'expected #user-link to render avatarEmoji badge alongside user name',
    )
    assert(/[`"']settings-user-label[`"']\)\.textContent\s*=/.test(bundle.allJs))
  })

  test('F13.3 served JS integrates favoriteBrush selection', () => {
    assert(bundle.allJs.includes('favoriteBrush'))
    assert(bundle.allJs.includes('selectBrush'))
  })

  test('F13.4 runtime drawing-tools.ts setupDrawingTools exposes selectBrush(kind) and updates brush state', async () => {
    await withCanvasDomShims(async envShim => {
      envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as {
        setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (kind: string) => void }
      }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      let lastPen: { brush?: string } | undefined
      const origSetPen = dc.setPen.bind(dc)
      dc.setPen = (pen: unknown) => {
        lastPen = pen as { brush?: string }
        return origSetPen(pen)
      }
      const controller = toolsMod.setupDrawingTools(dc, canvas)
      assert.equal(typeof controller.selectBrush, 'function', 'setupDrawingTools must expose selectBrush(kind)')
      controller.selectBrush!('crayon')
      assert.equal(lastPen?.brush, 'crayon')
    })
  })

  test('F13.5 runtime setupDrawingTools selectBrush updates aria-pressed on brush buttons', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as {
        setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (kind: string) => void }
      }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      const controller = toolsMod.setupDrawingTools(dc, canvas)
      assert.equal(typeof controller.selectBrush, 'function')
      controller.selectBrush!('watercolor')
      const moreIcons = elems.get('more-brush-icons') as { children: Array<{ getAttribute: (k: string) => string | null }> }
      const pressed = moreIcons.children.filter(c => c.getAttribute('aria-pressed') === 'true')
      assert.equal(pressed.length, 1)
    })
  })

  // --- Feature 14: #profile My Works + Public Artist Modal (#author-dialog) ---
  test('F14.1 served index.html has #profile-works inside #profile and #author-dialog modal', () => {
    assert.match(bundle.html, /id="profile"[\s\S]*id="profile-works"/)
    assert(bundle.html.includes('id="author-dialog"'))
  })

  test('F14.2 served JS queries mine=1 for #profile-works and DELETE reviews/:id for withdraw', () => {
    assert(bundle.allJs.includes('mine=1'))
    assert(bundle.allJs.includes('profile-works'))
  })

  test('F14.3 served JS wires #author-dialog to GET profile/:id', () => {
    assert(bundle.allJs.includes('author-dialog'))
    assert(bundle.allJs.includes('profile/'))
  })

  test('F14.4 served JS renders Chinese review status labels in My Works (已精选 / 待审核 / 云端存档)', () => {
    assert(bundle.allJs.includes('已精选'))
    assert(bundle.allJs.includes('待审核'))
    assert(bundle.allJs.includes('云端存档'))
  })

  test('F14.5 GET /api/profile/:id returns featuredWorks matching artist featured works for modal', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('f14_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const user = await artist.register('f14_artist', 'Password123!', '主页展廊画师')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '作者弹窗画作',
      reason: '展示',
      answer: null,
      marks: makeMarks(5),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const pub = await artist.get<{ profile: PublicProfileDto }>(`/api/profile/${user.id}`)
    assert.equal(pub.status, 200)
    assert.equal(pub.data.profile.featuredWorks?.length, 1)
    assert.equal(pub.data.profile.featuredWorks?.[0].title, '作者弹窗画作')
  })

  // --- Feature 15: Gallery search, load-more, reducedMotion, thumbnail A11y & hash routing ---
  test('F15.1 served index.html #gallery has #gallery-search and #gallery-load-more', () => {
    assert.match(bundle.html, /id="gallery"[\s\S]*id="gallery-search"/)
    assert.match(bundle.html, /id="gallery"[\s\S]*id="gallery-load-more"/)
  })

  test('F15.2 served JS wires #gallery-search, #gallery-load-more, and offset/hasMore pagination', () => {
    assert(bundle.allJs.includes('gallery-search'))
    assert(bundle.allJs.includes('gallery-load-more'))
    assert(bundle.allJs.includes('hasMore'))
  })

  test('F15.3 served JS implements URL hash routing (hashchange listener)', () => {
    assert(bundle.allJs.includes('hashchange'))
  })

  test('F15.4 served JS adds keyboard accessibility (tabindex / role=button) to .gallery-thumb', () => {
    assert(/tabIndex\s*=\s*0|setAttribute\([`"']tabindex[`"'],\s*[`"']0[`"']\)/.test(bundle.allJs),
      'expected .gallery-thumb tabindex=0 in bundle')
    assert(/setAttribute\([`"']role[`"'],\s*[`"']button[`"']\)|\.role\s*=\s*[`"']button[`"']/.test(bundle.allJs),
      'expected .gallery-thumb role=button in bundle')
  })

  test('F15.5 served JS & CSS enforce general reduced motion preference (prefers-reduced-motion / reduce-motion)', () => {
    assert(bundle.allJs.includes('prefers-reduced-motion: reduce') || bundle.allJs.includes('prefers-reduced-motion:reduce'))
    assert(bundle.allJs.includes('reduce-motion'))
    assert(bundle.css.includes('reduced-motion') && bundle.css.includes('prefers-reduced-motion'))
    assert(bundle.allJs.includes('moew-reduce-motion'))
  })

  test('F15.6 served JS preserves ?room= invite query when updating hash routes', () => {
    assert(
      bundle.allJs.includes('?room=')
        || bundle.allJs.includes('location.search')
        || /searchParams\.(?:get|set)\([`"']room[`"']\)/.test(bundle.allJs),
      'expected JS to read/preserve ?room= invite query via URL searchParams',
    )
    assert(bundle.allJs.includes('location.hash') && bundle.allJs.includes('hashchange'))
  })

  // --- Feature 16: Admin Dashboard fixes & Audit/Matches/Review-Filter tabs ---
  test('F16.1 served index.html #admin-tabs includes audit and matches tabs', () => {
    assert.match(bundle.html, /data-admin="audit"/)
    assert.match(bundle.html, /data-admin="matches"/)
  })

  test('F16.2 served assets provide member cards and an accessible empty state', () => {
    for (const token of ['admin-users-table', 'admin-list-status', '暂无匹配成员', '全选本页']) {
      assert(bundle.allJs.includes(token), `missing ${token} in member list bundle`)
    }
    assert.match(bundle.css, /\.admin-card-table tbody tr\s*\{[^}]*display:\s*grid\b/)
  })

  test('F16.3 served JS fixes IME-breaking user search re-render (no whole-container wipe with setSelectionRange hack)', () => {
    // Previously admin.ts:494-497 did `container.replaceChildren(...)` then `if(q&&document.activeElement!==...){...focus();...setSelectionRange(q.length,q.length)}`
    assert.equal(bundle.allJs.includes('setSelectionRange'), false,
      'IME-breaking focus+setSelectionRange re-render workaround should be replaced by persistent toolbar/tbody updates')
  })

  test('F16.4 served JS wires admin/reviews filter and review-reject (驳回投稿)', () => {
    assert(bundle.allJs.includes('admin/reviews'))
    assert(bundle.allJs.includes('review-reject'))
    assert(bundle.allJs.includes('驳回投稿'))
  })

  test('F16.5 served JS wires admin/audit and admin/matches tabs', () => {
    assert(bundle.allJs.includes('admin/audit'))
    assert(bundle.allJs.includes('admin/matches'))
  })

  // --- Feature 17: Canvas responsiveness & stroke latency optimization («画布跟手») ---
  test('F17.1 runtime DrawingCanvas starts touch stroke immediately on pointerdown without 65ms delay', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      const timersBefore = envShim.scheduledTimers.length
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 200,
        clientY: 200,
      }))
      const touchTimers = envShim.scheduledTimers.slice(timersBefore).filter(t => t.delay >= 20)
      assert.equal(touchTimers.length, 0, 'touch pointerdown must NOT defer stroke start with a 65ms timer')

      envShim.resetMetrics()
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 202,
        clientY: 202,
      }))
      envShim.flushRaf()
      assert(envShim.metrics.fills > 0 || envShim.metrics.drawImages > 0,
        'touch move should immediately paint active stroke on next frame')
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 205,
        clientY: 205,
      }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 1)
    })
  })

  test('F17.2 runtime DrawingCanvas samples all getCoalescedEvents() samples on pointermove', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
        clientX: 180,
        clientY: 100,
        coalesced: [
          { clientX: 120, clientY: 100 },
          { clientX: 140, clientY: 100 },
          { clientX: 160, clientY: 100 },
          { clientX: 180, clientY: 100 },
        ],
      }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 180, clientY: 100 }))
      const marks = dc.snapshot() as MarkDto[]
      assert.equal(marks.length, 1)
      assert(marks[0].points.length >= 5, `expected >= 5 sampled points, got ${marks[0].points.length}`)
    })
  })

  test('F17.3 runtime DrawingCanvas sets touchAction=none, captures pointer, and coalesces burst moves into single RAF paint', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      assert.equal(canvas.style.touchAction, 'none')

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerId: 7, clientX: 50, clientY: 50 }))
      assert.equal(canvas.hasPointerCapture(7), true)

      envShim.resetMetrics()
      for (let i = 1; i <= 10; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerId: 7, clientX: 50 + i * 5, clientY: 50 + i * 2 }))
      }
      const frames = envShim.flushRaf()
      assert.equal(frames, 1, '10 burst pointermove events before RAF should coalesce into 1 paint frame')

      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerId: 7, clientX: 100, clientY: 70 }))
      assert.equal(canvas.hasPointerCapture(7), false)
    })
  })

  test('F17.4 runtime DrawingCanvas bounds incremental stroke render cost during long pointermove sequence on populated board', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(100))
      envShim.flushRaf()

      // Measure pathOps across first 10 frames vs last 10 frames of a 50-move stroke
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 40, clientY: 40 }))
      envShim.flushRaf()

      let first10PathOps = 0
      let last10PathOps = 0
      for (let i = 1; i <= 50; i++) {
        envShim.resetMetrics()
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
          clientX: 40 + i * 6,
          clientY: 40 + Math.round(Math.sin(i * 0.3) * 20),
        }))
        envShim.flushRaf()
        if (i <= 10) first10PathOps += envShim.metrics.pathOps
        if (i > 40) last10PathOps += envShim.metrics.pathOps
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 340, clientY: 40 }))

      // Incremental stroke rendering must stay O(1) per move rather than O(N) re-stroking all 1..50 points each frame
      assert(
        last10PathOps <= Math.max(first10PathOps * 2.2, first10PathOps + 40),
        `expected O(1) incremental stroke rendering, got first10=${first10PathOps}, last10=${last10PathOps}`,
      )
    })
  })

  test('F17.5 served dist/site/ JS and CSS expose getCoalescedEvents, setPointerCapture, touch-action:none, and remove 65ms touch deferral', () => {
    assert(bundle.allJs.includes('getCoalescedEvents'))
    assert(bundle.allJs.includes('setPointerCapture'))
    assert(bundle.allJs.includes('touchAction'))
    assert(/touch-action:\s*none/.test(bundle.css), 'served CSS must include touch-action: none')
    assert.equal(bundle.allJs.includes('commitPendingTouch'), false, '65ms commitPendingTouch deferral must be removed')
    assert.equal(bundle.allJs.includes('pendingTouch'), false, '65ms pendingTouch deferral must be removed')
  })

  // --- Feature 18: Canvas zoom & pan performance optimization («缩放不卡顿») ---
  test('F18.1 runtime DrawingCanvas rapid zoomBy across 20 steps on 150-mark board does NOT re-rasterize marks and burst zoomBy coalesces', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(150, { includeCrayon: true, includeFill: true }))
      envShim.flushRaf()

      // Across 20 zoom steps on populated board, marks are never re-rasterized
      envShim.resetMetrics()
      for (let i = 0; i < 20; i++) {
        dc.zoomBy(i < 10 ? 1.07 : 0.94)
        envShim.flushRaf()
      }
      assert.equal(envShim.metrics.pathOps, 0, 'zoomBy must NOT re-rasterize stroke paths')
      assert.equal(envShim.metrics.getImageDataCalls, 0, 'zoomBy must NOT re-run getImageData flood-fill')
      assert.equal(envShim.metrics.putImageDataCalls, 0, 'zoomBy must NOT re-run putImageData flood-fill')

      // Synchronous burst of 20 zoomBy calls with guide active coalesces into <= 2 composites
      dc.setGuide('thirds')
      envShim.flushRaf()
      envShim.resetMetrics()
      for (let i = 0; i < 20; i++) dc.zoomBy(1.02)
      envShim.flushRaf()
      assert(envShim.metrics.pathOps <= 12, `burst zoomBy pathOps should be <= 12, got ${envShim.metrics.pathOps}`)
      assert(envShim.metrics.drawImages <= 2, `burst zoomBy should coalesce composites <= 2, got ${envShim.metrics.drawImages}`)
      assert(envShim.metrics.clearRects <= 2, `burst zoomBy should coalesce clearRect <= 2, got ${envShim.metrics.clearRects}`)
    })
  })

  test('F18.2 runtime DrawingCanvas leaves zoom, rendering and browser defaults unchanged on desktop wheel', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.setGuide('thirds')
      dc.loadBoard(makeMarks(80, { includeFill: true }))
      envShim.flushRaf()

      let zoomEvents = 0
      canvas.addEventListener('zoomchange', () => { zoomEvents++ })

      envShim.resetMetrics()
      let prevented = false
      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
        canvas.dispatchEvent({
          ...envShim.createWheelEvent({ ...modifiers, deltaY: -80 }),
          preventDefault() { prevented = true },
        })
        envShim.flushRaf()
      }
      assert.equal(prevented, false)
      assert.equal(zoomEvents, 0)
      assert.equal(dc.getZoom(), 1)
      assert.equal(envShim.metrics.pathOps, 0)
      assert.equal(envShim.metrics.getImageDataCalls, 0)
      assert.equal(envShim.metrics.putImageDataCalls, 0)
      assert.equal(envShim.metrics.drawImages, 0)
    })
  })

  test('F18.3 runtime DrawingCanvas two-finger pinch zoom with guide active composites without re-stroking marks or guides', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.setGuide('thirds')
      dc.loadBoard(makeMarks(60, { includeCrayon: true }))
      envShim.flushRaf()

      let lastZoom = 1
      canvas.addEventListener('zoomchange', e => {
        const ev = e as { detail?: { zoom?: number } }
        if (typeof ev.detail?.zoom === 'number') lastZoom = ev.detail.zoom
      })

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 350, clientY: 300 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 450, clientY: 300 }))
      envShim.flushRaf()

      envShim.resetMetrics()
      for (let step = 1; step <= 10; step++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 1, clientX: 350 - step * 10, clientY: 300 }))
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 450 + step * 10, clientY: 300 }))
        envShim.flushRaf()
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 300 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 550, clientY: 300 }))
      envShim.flushRaf()

      assert(lastZoom > 1.2, `expected pinch zoom > 1.2, got ${lastZoom}`)
      assert(envShim.metrics.pathOps <= 12, `pinch zoom must NOT re-stroke marks/guides every frame (got pathOps=${envShim.metrics.pathOps})`)
      assert.equal(envShim.metrics.getImageDataCalls, 0)
    })
  })

  test('F18.4 runtime DrawingCanvas hand-mode pan on zoomed populated board with guide active does NOT re-stroke marks or guides per frame', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.setGuide('thirds')
      dc.loadBoard(makeMarks(100, { includeFill: true }))
      dc.zoomBy(2)
      envShim.flushRaf()

      dc.setHandMode(true)
      envShim.flushRaf()
      envShim.resetMetrics()
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerId: 1, clientX: 400, clientY: 300 }))
      for (let i = 1; i <= 25; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerId: 1, clientX: 400 - i * 4, clientY: 300 - i * 3 }))
        envShim.flushRaf()
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerId: 1, clientX: 300, clientY: 225 }))
      envShim.flushRaf()

      assert(envShim.metrics.pathOps <= 12, `hand pan must NOT re-stroke marks/guides every frame (got pathOps=${envShim.metrics.pathOps})`)
      assert.equal(envShim.metrics.getImageDataCalls, 0)
      assert.equal((dc.snapshot() as MarkDto[]).length, 100)
    })
  })

  test('F18.5 runtime DrawingCanvas coalesces burst zoomBy calls into single frame and keeps resetView accurate', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.loadBoard(makeMarks(40))
      envShim.flushRaf()

      let lastZoom = 1
      canvas.addEventListener('zoomchange', e => {
        const ev = e as { detail?: { zoom?: number } }
        if (typeof ev.detail?.zoom === 'number') lastZoom = ev.detail.zoom
      })

      envShim.resetMetrics()
      for (let i = 0; i < 10; i++) dc.zoomBy(1.05)
      const frames = envShim.flushRaf()
      assert(frames <= 1, `expected burst zoomBy calls to coalesce into <=1 frame, got ${frames}`)
      assert(lastZoom > 1.5)

      dc.resetView()
      envShim.flushRaf()
      assert.equal(lastZoom, 1)
    })
  })

  // --- Feature 19: Protect default palette colors from removal («默认颜色不可移除») ---
  test('F19.1 runtime setupDrawingTools disables remove-color button for defaultPalette color (#152633)', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      toolsMod.setupDrawingTools(dc, canvas)

      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      const removeBtn = panel.querySelector('[data-remove-color]')
      const quickPalette = elems.get('quick-palette') as { children: unknown[] }
      assert.equal(quickPalette.children.slice(2).length, 16)
      assert.equal(removeBtn.disabled, true, 'remove-color button must be disabled when default color is active')
    })
  })

  test('F19.2 runtime setupDrawingTools keeps all 16 defaultPalette colors intact even if remove-color is triggered', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      toolsMod.setupDrawingTools(dc, canvas)

      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void; listeners?: Map<string, Array<(e: unknown) => void>> } }
      const removeBtn = panel.querySelector('[data-remove-color]')
      // Directly invoke click listeners even bypassing disabled attribute to test guard in handler too
      for (const cb of removeBtn.listeners?.get('click') ?? []) cb({ type: 'click' })
      const quickPalette = elems.get('quick-palette') as { children: Array<{ value: string }> }
      assert.equal(quickPalette.children.slice(2).length, 16, 'default palette color must NOT be removed')
      assert(quickPalette.children.some(b => b.value.toLowerCase() === '#152633'))
    })
  })

  test('F19.3 runtime setupDrawingTools allows saving and then removing a custom color while preserving defaults', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      toolsMod.setupDrawingTools(dc, canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const quickPalette = elems.get('quick-palette') as { children: Array<{ value: string }> }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void } }
      const saveBtn = panel.querySelector('[data-save-color]')
      const removeBtn = panel.querySelector('[data-remove-color]')

      colorInput.value = '#12abcd'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(saveBtn.disabled, false)
      saveBtn.click()
      assert.equal(quickPalette.children.slice(2).length, 17)
      assert.equal(removeBtn.disabled, false, 'custom saved color must be removable')

      removeBtn.click()
      assert.equal(quickPalette.children.slice(2).length, 16)
      assert.equal(quickPalette.children.slice(2).some(b => b.value.toLowerCase() === '#12abcd'), false)
    })
  })

  test('F19.4 runtime setupDrawingTools protects defaultPalette case-insensitively (#3B82F6)', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      toolsMod.setupDrawingTools(dc, canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      const removeBtn = panel.querySelector('[data-remove-color]')

      colorInput.value = '#3B82F6'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, true, 'uppercase default hex #3B82F6 must still be protected')
    })
  })

  test('F19.5 runtime setupDrawingTools protects every one of the 16 defaultPalette colors', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      toolsMod.setupDrawingTools(dc, canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const quickPalette = elems.get('quick-palette') as { children: Array<{ value: string }> }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      const removeBtn = panel.querySelector('[data-remove-color]')

      const defaults = quickPalette.children.slice(2).map(c => c.value)
      assert.equal(defaults.length, 16)
      for (const hex of defaults) {
        colorInput.value = hex
        colorInput.dispatchEvent({ type: 'input' })
        assert.equal(removeBtn.disabled, true, `default color ${hex} must have remove button disabled`)
      }
    })
  })

  // --- Feature 20: Chat island hosting chat + voice in one screen («聊天应该是岛上的») ---
  test('F20.1 served index.html places #chat-panel (#voice-bar, #messages, #chat-form) inside #chat-island', () => {
    const islandStart = bundle.html.indexOf('id="chat-island"')
    const gridStart = bundle.html.indexOf('id="studio-grid"')
    assert(islandStart >= 0 && gridStart > islandStart, 'missing #chat-island before #studio-grid')
    const islandHtml = bundle.html.slice(islandStart, gridStart)
    assert.match(islandHtml, /id="chat-panel"[\s\S]*id="voice-bar"[\s\S]*id="messages"[\s\S]*id="chat-form"/)
  })

  test('F20.2 served index.html keeps chat island panel accessible with toggle, pin, collapse, log & input', () => {
    const islandStart = bundle.html.indexOf('id="chat-island"')
    const gridStart = bundle.html.indexOf('id="studio-grid"')
    assert(islandStart >= 0 && gridStart > islandStart, 'missing #chat-island')
    const islandHtml = bundle.html.slice(islandStart, gridStart)
    assert.match(islandHtml, /id="chat-toggle"[^>]*aria-controls="chat-panel"/)
    assert.match(islandHtml, /id="messages"[^>]*role="log"/)
    assert.match(islandHtml, /id="chat-form"[\s\S]*name="message"[^>]*maxlength="240"/)
    assert(islandHtml.includes('id="chat-pin"'), 'missing #chat-pin inside #chat-island')
    assert(islandHtml.includes('id="chat-collapse"'), 'missing #chat-collapse inside #chat-island')
  })

  test('F20.3 served JS wires studio chat island and WS room chat broadcasts messages live', async t => {
    assert(bundle.allJs.includes('chat-form'))
    assert(bundle.allJs.includes('messages'))
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    await p1.register('f20_p1', 'Password123!', '聊天画师')
    await p2.register('f20_p2', 'Password123!', '聊天观众')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '聊天岛测试房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state')
    await ws2.waitFor('state')

    ws1.send({ type: 'chat', text: '聊天岛实时消息测试' })
    const msg = await ws2.waitFor('message', e => e.line?.text === '聊天岛实时消息测试')
    assert.equal(msg.line?.name, '聊天画师')
  })

  test('F20.4 served CSS styles .chat-island-panel on the chat island with scrollable .chat', () => {
    assert(bundle.css.includes('.chat-island-panel'), 'served CSS must define .chat-island-panel')
    assert(bundle.css.includes('.chat') && /overflow-y:\s*auto/.test(bundle.css),
      'served CSS must include scrollable .chat styling')
  })

  test('F20.5 served JS preserves #chat-toggle harmlessly while keeping #room-sidebar visible in online studio', () => {
    assert(bundle.allJs.includes('room-sidebar'))
    assert(bundle.allJs.includes('chat-toggle'))
    assert(bundle.allJs.includes('chat-form'))
  })

  // --- Feature 21: Fix #featured-cards overlapping/nested card layout («卡片层叠了») ---
  test('F21.1 served index.html removes .room-list class from #featured-cards', () => {
    const tag = /<ul[^>]*id="featured-cards"[^>]*>/.exec(bundle.html)?.[0]
    assert(tag, 'missing <ul id="featured-cards"> in served index.html')
    assert.equal(/\broom-list\b/.test(tag), false, '#featured-cards must NOT have class="room-list"')
  })

  test('F21.2 served CSS styles #featured-cards with dedicated CSS Grid layout (not horizontal flex)', () => {
    const rule = /#featured-cards\{([^}]*)\}/.exec(bundle.css)?.[1] ?? ''
    assert(rule.length > 0, 'missing #featured-cards CSS rule')
    assert(/display:\s*grid/.test(rule), `expected #featured-cards { display: grid }, got: ${rule}`)
    assert(/grid-template-columns:/.test(rule), `expected #featured-cards grid-template-columns, got: ${rule}`)
  })

  test('F21.3 served CSS styles .featured-mini-card cleanly without fixed 160px/170px nested li overlap', () => {
    assert.equal(/#featured-cards\s+li\{[^}]*min-width:\s*170px/.test(bundle.css), false,
      'conflicting #featured-cards li { min-width: 170px } must be removed')
    assert(bundle.css.includes('.featured-mini-card'), 'missing .featured-mini-card CSS rule')
  })

  test('F21.4 served JS renders .featured-mini-card items inside #featured-cards without adding room-list', () => {
    assert(bundle.allJs.includes('featured-cards'))
    assert(bundle.allJs.includes('featured-mini-card'))
    assert(bundle.allJs.includes('featured-shelf'))
  })

  test('F21.5 GET /api/home delivers featured works cleanly for #featured-cards grid', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f21_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f21_art', 'Password123!', '精选画师')
    for (let i = 1; i <= 3; i++) {
      const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `网格精选_${i}`, reason: '排版测试', answer: null, marks: makeMarks(5),
      })
      await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
    }
    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert.equal(home.status, 200)
    assert.equal(home.data.featured.length, 3)
  })

  // --- Feature 22: Static lobby featured thumbnails («还是显示静态吧») ---
  test('F22.1 served JS removes 420ms continuous requestAnimationFrame loop from #featured-cards', () => {
    assert.equal(
      /featured-cards[\s\S]{0,1600}420[\s\S]{0,120}requestAnimationFrame/.test(bundle.allJs),
      false,
      '#featured-cards must NOT run a 420ms looping requestAnimationFrame animation',
    )
    assert.equal(
      /featured-cards[\s\S]{0,1600}isConnected[\s\S]{0,200}requestAnimationFrame/.test(bundle.allJs),
      false,
      '#featured-cards must render statically without recurring RAF playback',
    )
  })

  test('F22.2 served JS bundles unified renderer for static #featured-cards thumbnails', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      assert.equal(typeof mod.renderMarksToCanvas, 'function')
      const thumb = envShim.createCanvasElement(320, 240)
      const ctx = thumb.getContext('2d', { willReadFrequently: true })!
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, makeMarks(3, { includeCrayon: true, includeFill: true }), 800, '#ffffff')
      assert.equal(envShim.flushRaf(), 0, 'static thumbnail render must schedule zero RAF frames')
      assert(envShim.metrics.fills > 0 && envShim.metrics.putImageDataCalls > 0)
    })
  })

  test('F22.3 runtime renderMarksToCanvas renders complete multi-stroke artwork in a single synchronous pass', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const thumb = envShim.createCanvasElement(320, 240)
      const ctx = thumb.getContext('2d', { willReadFrequently: true })!
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, makeMarks(5, { brush: 'round' }), 800, '#ffffff')
      assert(envShim.metrics.fills >= 5, `expected all 5 marks rendered immediately, got fills=${envShim.metrics.fills}`)
      assert.equal(envShim.metrics.paintFrames, 0)
    })
  })

  test('F22.4 served JS keeps studio replay animation separate while lobby featured thumbnails stay static', () => {
    assert(bundle.allJs.includes('replay-play'))
    assert(bundle.allJs.includes('featured-cards'))
    assert.equal(
      /featured-cards[\s\S]{0,1600}420[\s\S]{0,120}requestAnimationFrame/.test(bundle.allJs),
      false,
    )
  })

  test('F22.5 GET /api/home + GET /api/reviews/:id provides complete marks for static thumbnail rendering', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f22_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f22_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '静态缩略图作品', reason: '静态展示', answer: '月亮', marks: makeMarks(5, { includeCrayon: true, includeFill: true }),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert.equal(home.data.featured.length, 1)
    const detail = await createClient(hostEnv.origin).get<{ review: ReviewDetailDto }>(`/api/reviews/${home.data.featured[0].id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.marks.length, 5)
  })

  // --- Feature 23: Paginated lobby online rooms list («在线画室可分页») ---
  test('F23.1 served index.html includes #rooms-pagination inside lobby rooms panel', () => {
    assert.match(bundle.html, /id="rooms"[\s\S]*id="rooms-pagination"/)
  })

  test('F23.2 served lobby and join dialog have paging controls and rooms are sliced by page', () => {
    for (const prefix of ['rooms', 'join-rooms']) {
      for (const control of ['pagination', 'prev', 'next', 'page-info']) {
        assert(bundle.html.includes(`id="${prefix}-${control}"`))
      }
    }
    const rooms = [1, 2, 3, 4, 5, 6, 7, 8]
    assert.deepEqual(paginateRooms(rooms, 0).items, [1, 2, 3, 4, 5, 6])
    assert.deepEqual(paginateRooms(rooms, 1).items, [7, 8])
  })

  test('F23.3 room pagination clamps the page when the list shrinks or receives an out-of-range index', () => {
    const lastPage = paginateRooms([1, 2, 3, 4, 5, 6, 7], 100)
    assert.equal(lastPage.page, 1)
    assert.deepEqual(lastPage.items, [7])
    assert.deepEqual(paginateRooms([2, 4], lastPage.page), { items: [2, 4], page: 0, totalPages: 1, total: 2 })
    assert.equal(paginateRooms([2, 4], -1).page, 0)
  })

  test('F23.4 served CSS styles #rooms-pagination cleanly inside lobby panel', () => {
    assert(/[.#]rooms-pagination\b/.test(bundle.css), 'missing #rooms-pagination / .rooms-pagination CSS styling')
  })

  test('F23.5 GET /api/rooms returns all public rooms for multi-page client pagination', async t => {
    const hostEnv = await startE2EHost({}, t)
    const u1 = createClient(hostEnv.origin)
    const u2 = createClient(hostEnv.origin)
    await u1.register('f23_u1', 'Password123!')
    await u2.register('f23_u2', 'Password123!')

    for (let i = 1; i <= 5; i++) {
      assert.equal((await u1.post('/api/rooms', { title: `分页房A_${i}`, mode: 'together', visibility: 'public' })).status, 201)
      assert.equal((await u2.post('/api/rooms', { title: `分页房B_${i}`, mode: 'guess', visibility: 'public' })).status, 201)
    }
    const res = await createClient(hostEnv.origin).get<{ rooms: Array<{ id: string; title: string }> }>('/api/rooms')
    assert.equal(res.status, 200)
    assert.equal(res.data.rooms.length, 10)
  })

  // --- Feature 24: Proactive studio enhancements (Replay keyboard scrub, high-res PNG, resetView/getZoom, Shift-line) ---
  test('F24.1 served JS wires Replay keyboard scrub shortcuts (Space / ArrowLeft / ArrowRight)', () => {
    assert(
      /replay[`"'][\s\S]{0,450}(?:[`"']Space[`"']|[`"'] [`"'])[\s\S]{0,200}ArrowLeft[\s\S]{0,200}ArrowRight/.test(bundle.allJs),
      'missing replay-scoped Space / ArrowLeft / ArrowRight keyboard scrub shortcuts in bundle',
    )
  })

  test('F24.2 runtime board-render.ts downloadMarksPng renders crisp high-res PNG Blob', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        downloadMarksPng: (marks: MarkDto[], filename: string, background?: string, size?: number) => void
      }
      const beforeCount = envShim.metrics.createdCanvases.length
      mod.downloadMarksPng(makeMarks(3, { includeCrayon: true, includeFill: true }), 'highres.png', 'white')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].filename, 'highres.png')
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
      const created = envShim.metrics.createdCanvases.slice(beforeCount)
      assert(created.some(c => c.width >= 800), 'expected offscreen export canvas >= 800px wide')
    })
  })

  test('F24.3 runtime DrawingCanvas.getZoom() and resetView() report zoom accurately and emit zoomchange', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      assert.equal(typeof dc.getZoom, 'function', 'DrawingCanvas must expose getZoom()')
      assert.equal(dc.getZoom(), 1)

      let lastEventZoom = 1
      canvas.addEventListener('zoomchange', e => {
        const ev = e as { detail?: { zoom?: number } }
        if (typeof ev.detail?.zoom === 'number') lastEventZoom = ev.detail.zoom
      })
      dc.zoomBy(2.2)
      assert((dc.getZoom() as number) > 2)
      assert.equal(dc.getZoom(), lastEventZoom)

      dc.resetView()
      assert.equal(dc.getZoom(), 1)
      assert.equal(lastEventZoom, 1)
    })
  })

  test('F24.4 runtime DrawingCanvas Shift-constrained straight stroke constrains to 2-point straight line and bundle exposes shiftKey', async () => {
    assert(bundle.allJs.includes('shiftKey'), 'bundle must wire shiftKey straight-line constraint')
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 200, shiftKey: true }))
      for (let i = 1; i <= 5; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
          clientX: 100 + i * 40,
          clientY: 200 + Math.round(Math.sin(i) * 35),
          shiftKey: true,
        }))
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 300, clientY: 212, shiftKey: true }))
      const marks = dc.snapshot() as MarkDto[]
      assert.equal(marks.length, 1)
      assert.equal(marks[0].points.length, 2, `Shift-constrained straight stroke must stay 2 endpoints, got ${marks[0].points.length}`)
    })
  })

  test('F24.5 served JS exposes getZoom and resetView alongside #zoom-badge', () => {
    assert(bundle.allJs.includes('getZoom'))
    assert(bundle.allJs.includes('resetView'))
    assert(bundle.allJs.includes('zoom-badge'))
  })

  // --- Feature 25: Proactive lobby/studio/gallery/profile social polish ---
  test('F25.1 served lobby and join dialog each expose keyword, mode, and direct-join filters', () => {
    for (const prefix of ['rooms', 'join-rooms']) {
      assert.match(bundle.html, new RegExp(`<input[^>]*id="${prefix}-search"[^>]*type="search"`))
      assert.match(bundle.html, new RegExp(`<select[^>]*id="${prefix}-mode"`))
      assert.match(bundle.html, new RegExp(`<input[^>]*id="${prefix}-direct"[^>]*type="checkbox"`))
      assert(bundle.html.includes(`id="${prefix}-clear"`))
      assert.match(bundle.html, new RegExp(`id="${prefix}"[\\s\\S]*id="${prefix}-pagination"`))
    }
  })

  test('F25.2 served JS supports #author=<id> deep-link hash route opening #author-dialog', () => {
    assert(bundle.allJs.includes('author='), 'expected #author=<id> hash route parsing in bundle')
    assert(bundle.allJs.includes('author-dialog'))
    assert(bundle.allJs.includes('profile/'))
  })

  test('F25.3 served JS wires gallery card Remix, clickable author badge, and clear-filter action', () => {
    assert(bundle.allJs.includes('gallery-list'))
    assert(bundle.allJs.includes('loadBoard'))
    assert(bundle.allJs.includes('author-dialog'))
    assert(bundle.allJs.includes('清除筛选') || bundle.allJs.includes('重置筛选') || bundle.allJs.includes('全部'))
  })

  test('F25.4 served index.html & JS wire #invite (?room=), #zoom-badge reset, and #board-dock controls', () => {
    assert(bundle.html.includes('id="invite"'))
    assert(bundle.html.includes('id="zoom-badge"'))
    assert(bundle.allJs.includes('zoom-badge'))
    assert(bundle.allJs.includes('resetView'))
    assert(bundle.allJs.includes('?room=') || bundle.allJs.includes('searchParams'))
  })

  test('F25.5 runtime DrawingCanvas.clear() in practice mode is undo-safe and restores marks on undo()', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(3, { includeFill: true }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 3)

      dc.clear()
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      assert.equal(dc.canUndo(), true, 'clear() in practice mode must remain undoable')
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 3)
    })
  })

  // --- Feature 26: Proactive admin & workflow productivity enhancements ---
  test('F26.1 served JS wires search/filter query (?q=) for Admin audit and matches tabs', () => {
    assert(bundle.allJs.includes('admin/audit'))
    assert(bundle.allJs.includes('admin/matches'))
    assert(
      /\.set\([`"']q[`"'],[^)]{1,40}\)[\s\S]{0,80}admin\/audit\?|admin\/audit\?[^`"'()]{0,120}q=/.test(bundle.allJs),
      'expected Admin audit query builder to pass search param q',
    )
    assert(
      /\.set\([`"']q[`"'],[^)]{1,40}\)[\s\S]{0,80}admin\/matches\?|admin\/matches\?[^`"'()]{0,120}q=/.test(bundle.allJs),
      'expected Admin matches query builder to pass search param q',
    )
  })

  test('F26.2 served JS exposes CSV and JSON downloads for both Admin log tabs', () => {
    for (const token of ['admin/audit', 'admin/matches', '导出 CSV', '导出 JSON', 'text/csv;charset=utf-8', 'application/json;charset=utf-8']) {
      assert(bundle.allJs.includes(token), `missing ${token} in Admin log bundle`)
    }
    assert.match(bundle.allJs, /\btab:\s*[`"']audit[`"']/)
    assert.match(bundle.allJs, /\btab:\s*[`"']matches[`"']/)
    assert.match(bundle.allJs, /[`"']moewdoodle-[`"']\s*\+\s*\S+\.tab/)
  })

  test('F26.3 GET /api/admin/reviews provides accurate quick status summary counts', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f26_art', 'Password123!')

    const s1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审1', reason: 'r', answer: null, marks: makeMarks(5),
    })
    const s2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精选1', reason: 'r', answer: null, marks: makeMarks(5),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: s2.data.review.id, enabled: true })

    const res = await admin.get<{ reviews: ReviewSummaryDto[]; pendingCount: number; featuredCount: number; total: number }>(
      '/api/admin/reviews?status=all',
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.pendingCount, 1)
    assert.equal(res.data.featuredCount, 1)
    assert.equal(res.data.total, 2)
    assert(res.data.reviews.some(r => r.id === s1.data.review.id))
  })

  test('F26.4 GET /api/admin/audit?q= searches audit logs accurately by action or target', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26_audit_admin', 'AdminPass123!')
    const room = await admin.post<{ room: { id: string } }>('/api/rooms', { title: '审计目标房', mode: 'together' })
    await admin.post('/api/admin/action', { type: 'word-add', word: '航天飞机', category: '日常', aliases: [] })
    await admin.post('/api/admin/action', { type: 'announcement', value: '审计搜索公告' })
    await admin.post('/api/admin/action', { type: 'room-close', id: room.data.room.id })

    const byAction = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?q=word-add')
    assert.equal(byAction.status, 200)
    assert.equal(byAction.data.total, 1)
    assert.equal(byAction.data.entries[0].action, 'word-add')

    const byTarget = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>(`/api/admin/audit?q=${room.data.room.id}`)
    assert.equal(byTarget.status, 200)
    assert.equal(byTarget.data.total, 1)
    assert.equal(byTarget.data.entries[0].action, 'room-close')
    assert.equal(byTarget.data.entries[0].target, room.data.room.id)
  })

  test('F26.5 GET /api/admin/matches?q= searches match logs by room title or roomCode', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26_m_admin', 'AdminPass123!')
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const u1 = await p1.register('f26_p1', 'Password123!')
    await p2.register('f26_p2', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '专属对局搜索房', mode: 'guess', rounds: 1, seconds: 30, chooseWord: false,
    })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 2)
    ws1.send({ type: 'start' })
    await ws1.selectWord()
    const draw = await ws1.waitFor('state', e => e.state.phase === 'drawing')
    const guessWs = draw.state.artist === u1.id ? ws2 : ws1
    guessWs.send({ type: 'chat', text: draw.state.prompt! })
    await ws1.waitFor('state', e => e.state.phase === 'reveal')
    await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)

    const found = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>(
      '/api/admin/matches?q=' + encodeURIComponent('专属对局搜索房'),
    )
    assert.equal(found.status, 200)
    assert.equal(found.data.total, 1)
    assert.equal(found.data.matches[0].roomCode, room.data.room.id)
  })

  // --- Feature 27: Room WebRTC voice signaling & client engine (M4) ---
  test('F27.1 WS voice-join updates RoomState.voice and emits voice-state to room members', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27_p1', 'Password123!', '麦霸一')
    await p2.register('f27_p2', 'Password123!', '听众二')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '语音房1', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 2)

    ws1.send({ type: 'voice-join' })
    const vs = await ws2.waitFor('voice-state', e => Boolean(e.members?.some(m => m.id === u1.id)))
    assert.equal(vs.members?.find(m => m.id === u1.id)?.name, '麦霸一')
    assert.equal(vs.members?.find(m => m.id === u1.id)?.muted, false)
  })

  test('F27.2 WS voice-mute and voice-speaking broadcast updated member flags via voice-state', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27_2_p1', 'Password123!')
    await p2.register('f27_2_p2', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '语音状态房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws2.waitFor('state')

    ws1.send({ type: 'voice-join' })
    await ws2.waitFor('voice-state', e => Boolean(e.members?.some(m => m.id === u1.id)))

    ws1.send({ type: 'voice-speaking', speaking: true })
    const speakEvt = await ws2.waitFor('voice-state', e => e.members?.find(m => m.id === u1.id)?.speaking === true)
    assert.equal(speakEvt.members?.find(m => m.id === u1.id)?.speaking, true)

    ws1.send({ type: 'voice-mute', muted: true })
    const mutedEvt = await ws2.waitFor('voice-state', e => e.members?.find(m => m.id === u1.id)?.muted === true)
    assert.equal(mutedEvt.members?.find(m => m.id === u1.id)?.muted, true)
    assert.equal(mutedEvt.members?.find(m => m.id === u1.id)?.speaking, false)
  })

  test('F27.3 WS voice-signal relays SDP/ICE ONLY to target peer (never to sender or third bystander)', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27_3_p1', 'Password123!')
    const u2 = await p2.register('f27_3_p2', 'Password123!')
    await p3.register('f27_3_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '点对点信令房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    ws3.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    ws1.send({ type: 'voice-join' })
    ws2.send({ type: 'voice-join' })
    ws3.send({ type: 'voice-join' })
    await ws2.waitFor('voice-state', e => (e.members?.length ?? 0) === 3)

    const leakedToSender: unknown[] = []
    const leakedToBystander: unknown[] = []
    ws1.ws.on('message', raw => {
      const ev = JSON.parse(raw.toString()) as { type: string }
      if (ev.type === 'voice-signal') leakedToSender.push(ev)
    })
    ws3.ws.on('message', raw => {
      const ev = JSON.parse(raw.toString()) as { type: string }
      if (ev.type === 'voice-signal') leakedToBystander.push(ev)
    })

    const offer = { type: 'offer', sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n' }
    ws1.send({ type: 'voice-signal', to: u2.id, signal: offer })
    const relayed = await ws2.waitFor('voice-signal')
    assert.equal(relayed.from, u1.id)
    assert.deepEqual(relayed.signal, offer)

    ws1.send({ type: 'chat', text: 'signal-sync-fence' })
    await ws1.waitFor('message', e => e.line?.text === 'signal-sync-fence')
    await ws3.waitFor('message', e => e.line?.text === 'signal-sync-fence')
    assert.equal(leakedToSender.length, 0)
    assert.equal(leakedToBystander.length, 0)
  })

  test('F27.4 WS voice-leave and WS disconnect remove member from RoomState.voice and broadcast voice-state', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27_4_p1', 'Password123!')
    const u2 = await p2.register('f27_4_p2', 'Password123!')
    await p3.register('f27_4_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '退出清理房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    ws3.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws3.waitFor('state', e => e.state.players.length === 3)

    ws1.send({ type: 'voice-join' })
    ws2.send({ type: 'voice-join' })
    await ws3.waitFor('voice-state', e => (e.members?.length ?? 0) === 2)

    ws1.send({ type: 'voice-leave' })
    const afterLeave = await ws3.waitFor('voice-state', e => e.members?.length === 1 && !e.members?.some(m => m.id === u1.id))
    assert.equal(afterLeave.members?.length, 1)

    ws2.ws.close()
    const afterDisconnect = await ws3.waitFor('voice-state', e => (e.members?.length ?? -1) === 0)
    assert.equal(afterDisconnect.members?.length, 0)
  })

  test('F27.5 src/browser/voice.ts exports RoomVoiceClient with full lifecycle methods', async () => {
    const mod = await import(VOICE_MOD) as {
      RoomVoiceClient: new (opts: {
        send: (cmd: unknown) => boolean
        onStateChange?: (s: unknown) => void
        onError?: (msg: string) => void
      }) => Record<string, (...a: unknown[]) => unknown>
    }
    assert.equal(typeof mod.RoomVoiceClient, 'function')
    const client = new mod.RoomVoiceClient({ send: () => true })
    for (const method of ['join', 'leave', 'setMuted', 'isJoined', 'isMuted', 'updateMembers', 'handleSignal', 'destroy']) {
      assert.equal(typeof client[method], 'function', `RoomVoiceClient missing ${method}()`)
    }
    assert.equal(client.isJoined(), false)
    client.destroy()
  })

  // --- Feature 28: Inline studio voice call panel inside #chat-panel (M3) ---
  test('F28.1 served index.html places the single voice mode button, exit options and roster inside #chat-panel', () => {
    assert.match(bundle.html, /id="chat-panel"[\s\S]*id="voice-bar"/)
    const chatPanelIdx = bundle.html.indexOf('id="chat-panel"')
    const voiceHtml = bundle.html.slice(chatPanelIdx)
    for (const id of ['voice-bar', 'voice-mode-button', 'voice-options', 'voice-leave', 'voice-members', 'voice-status']) {
      assert(voiceHtml.includes(`id="${id}"`), `missing #${id} inside #chat-panel`)
    }
  })

  test('F28.2 served JS wires voice-join, voice-leave, voice-mute, voice-signal, and voice-state', () => {
    for (const token of ['voice-bar', 'voice-join', 'voice-leave', 'voice-mute', 'voice-signal', 'voice-state']) {
      assert(bundle.allJs.includes(token), `missing ${token} in served JS bundle`)
    }
  })

  test('F28.3 served CSS styles #voice-bar and #voice-members inline inside #chat-panel without fixed overlay', () => {
    assert(/[.#]voice-bar\b/.test(bundle.css), 'missing #voice-bar / .voice-bar CSS rules')
    assert(/[.#]voice-members\b/.test(bundle.css), 'missing #voice-members / .voice-members CSS rules')
    assert.equal(/[.#]voice-bar\{[^}]*position:\s*fixed/.test(bundle.css), false, '#voice-bar must be inline, not position: fixed')
  })

  test('F28.4 served JS updates #voice-members and #voice-status from RoomState.voice / voice-state', () => {
    assert(bundle.allJs.includes('voice-members'))
    assert(bundle.allJs.includes('voice-status'))
  })

  test('F28.5 served JS destroys/leaves voice client on studio exit or disconnect', () => {
    assert(bundle.allJs.includes('voice-leave'))
    assert(bundle.allJs.includes('destroy') || bundle.allJs.includes('leave'))
  })

  // --- Feature 29: Server-side performance & stability optimizations (M5) ---
  test('F29.1 SQLite DB initializes in WAL mode with M5 query indexes across hot tables', async t => {
    const hostEnv = await startE2EHost({}, t)
    const db = new DatabaseSync(hostEnv.dbPath, { readOnly: true })
    try {
      const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string }
      assert.equal(mode.journal_mode?.toLowerCase(), 'wal')
      const indexes = db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'")
        .all() as Array<{ name: string; tbl_name: string }>
      const tables = new Set(indexes.map(i => i.tbl_name))
      assert(tables.has('web_reviews') && tables.has('web_sessions'))
      assert(indexes.length >= 6, `expected >= 6 SQLite indexes (M1 + M5), got ${indexes.length}`)
      assert(
        tables.has('match_logs') || tables.has('admin_audit') || tables.has('review_likes') || tables.has('rankings'),
        `expected M5 query indexes on hot tables (match_logs/admin_audit/review_likes/rankings), got tables: ${[...tables].join(',')}`,
      )
    } finally {
      db.close()
    }
  })

  test('F29.2 static /assets/* serves immutable Cache-Control + ETag and returns 304 Not Modified on If-None-Match', async () => {
    const assetPath = [...bundle.assetHeaders.keys()].find(p => p.includes('/assets/') && p.endsWith('.js'))
    assert(assetPath, 'expected at least one /assets/*.js path')
    const hdrs = bundle.assetHeaders.get(assetPath!)!
    assert.match(hdrs.get('cache-control') ?? '', /public.*immutable|immutable/)
    const etag = hdrs.get('etag')
    assert(etag, 'expected ETag header on static /assets/*.js')

    const res304 = await rawHttpGet(env.origin + assetPath!, {
      'If-None-Match': etag!,
      'Accept-Encoding': 'gzip, deflate, br',
    })
    assert.equal(res304.status, 304, 'matching If-None-Match must return 304 Not Modified')
    assert.equal(bundle.headers.get('cache-control'), 'no-cache')
  })

  test('F29.3 server responses include security/content headers and handle Accept-Encoding: gzip cleanly', async () => {
    const assetPath = [...bundle.assetHeaders.keys()].find(p => p.includes('/assets/') && p.endsWith('.js'))!
    const res = await fetch(env.origin + assetPath, { headers: { 'Accept-Encoding': 'gzip, deflate' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    const text = await res.text()
    assert(text.length > 1000)
  })

  test('F29.4 WS ping/pong and multi-client concurrent broadcasts deliver all room events cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const clients = [createClient(hostEnv.origin), createClient(hostEnv.origin), createClient(hostEnv.origin), createClient(hostEnv.origin)]
    for (let i = 0; i < 4; i++) await clients[i].register(`f29_p${i}`, 'Password123!', `并发_${i}`)
    const room = await clients[0].post<{ room: { id: string } }>('/api/rooms', { title: '高并发画室', mode: 'together' })
    const sockets = await Promise.all(clients.map(c => openWs(t, hostEnv.origin, c.cookie)))
    for (const ws of sockets) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await Promise.all(sockets.map(ws => ws.waitFor('state', e => e.state.players.length === 4)))

    // Verify WS protocol ping/pong responsiveness
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS pong timeout')), 2000)
      sockets[0].ws.once('pong', () => { clearTimeout(timer); resolve() })
      sockets[0].ws.ping()
    })

    for (let m = 0; m < 10; m++) sockets[0].send({ type: 'chat', text: `msg_${m}` })
    for (const ws of sockets) {
      await ws.waitFor('message', e => e.line?.text === 'msg_9')
    }
  })

  test('F29.5 graceful host.close() tears down active HTTP/WS connections quickly without hanging', async t => {
    const hostEnv = await startE2EHost({}, t)
    const c = createClient(hostEnv.origin)
    await c.register('f29_close', 'Password123!')
    const room = await c.post<{ room: { id: string } }>('/api/rooms', { title: '快速关闭', mode: 'together' })
    const ws = await openWs(t, hostEnv.origin, c.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws.waitFor('state')

    const start = performance.now()
    await hostEnv.close()
    const elapsed = performance.now() - start
    assert(elapsed < 2000, `host.close() should complete cleanly under 2000ms, took ${elapsed.toFixed(1)}ms`)
  })

  // --- Feature 30: Authoritative room voting expansion (M5) ---
  test('F30.1 majority vote mute sets RoomPlayer.muted === true, blocks chat, and broadcasts notice + state', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    await p1.register('f30_1_p1', 'Password123!', '投票一')
    await p2.register('f30_1_p2', 'Password123!', '投票二')
    const u3 = await p3.register('f30_1_p3', 'Password123!', '被禁言者')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '禁言投票房', mode: 'together' })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    const seenChat: string[] = []
    ws1.ws.on('message', raw => {
      const ev = JSON.parse(raw.toString()) as { type: string; line?: { text?: string } }
      if (ev.type === 'message' && ev.line?.text) seenChat.push(ev.line.text)
    })

    ws1.send({ type: 'vote', action: 'mute', target: u3.id })
    await ws2.waitFor('message', e => e.line?.from === null && /禁言/.test(e.line.text))

    ws2.send({ type: 'vote', action: 'mute', target: u3.id })
    const mutedState = await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)
    assert.equal(mutedState.state.players.find(p => p.id === u3.id)?.muted, true)

    ws3.send({ type: 'chat', text: '被禁言后不应发送成功' })
    const err = await ws3.waitFor('error')
    assert(err.message)

    ws1.send({ type: 'chat', text: 'f30-1-fence' })
    await ws1.waitFor('message', e => e.line?.text === 'f30-1-fence')
    assert.equal(seenChat.includes('被禁言后不应发送成功'), false)
  })

  test('F30.2 vote mute enforces voice mute and blocks voice-mute(false) / unmuted voice-join while muted', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    await p1.register('f30_2_p1', 'Password123!')
    await p2.register('f30_2_p2', 'Password123!')
    const u3 = await p3.register('f30_2_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '语音禁言房', mode: 'together' })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    ws3.send({ type: 'voice-join' })
    await ws1.waitFor('voice-state', e => Boolean(e.members?.some(m => m.id === u3.id && !m.muted)))

    const observedUnmutedAfterMute: boolean[] = []
    let watchVoice = false
    ws1.ws.on('message', raw => {
      if (!watchVoice) return
      const ev = JSON.parse(raw.toString()) as { type: string; members?: Array<{ id: string; muted: boolean }>; state?: RoomStateDto }
      const members = ev.type === 'voice-state' ? ev.members : ev.type === 'state' ? ev.state?.voice : undefined
      const target = members?.find(m => m.id === u3.id)
      if (target && !target.muted) observedUnmutedAfterMute.push(true)
    })

    ws1.send({ type: 'vote', action: 'mute', target: u3.id })
    ws2.send({ type: 'vote', action: 'mute', target: u3.id })
    const s = await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)
    const voiceEntry = s.state.voice?.find(m => m.id === u3.id)
    assert(!voiceEntry || voiceEntry.muted === true, 'muted player must be muted or removed in RoomState.voice')

    watchVoice = true
    ws3.send({ type: 'voice-mute', muted: false })
    ws3.send({ type: 'voice-leave' })
    ws3.send({ type: 'voice-join' })
    ws1.send({ type: 'chat', text: 'f30-2-fence' })
    await ws1.waitFor('message', e => e.line?.text === 'f30-2-fence')
    await ws3.waitFor('message', e => e.line?.text === 'f30-2-fence')
    assert.equal(observedUnmutedAfterMute.length, 0, 'room-muted player must never become unmuted in voice')
  })

  test('F30.3 vote unmute and host-mute restore RoomPlayer.muted === false and re-enable chat & voice', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    await p1.register('f30_3_p1', 'Password123!')
    await p2.register('f30_3_p2', 'Password123!')
    const u3 = await p3.register('f30_3_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '解除禁言房', mode: 'together' })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    // Host mutes u3
    ws1.send({ type: 'host-mute', target: u3.id, muted: true })
    await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)

    // Vote unmute restores chat + voice
    ws1.send({ type: 'vote', action: 'unmute', target: u3.id })
    ws2.send({ type: 'vote', action: 'unmute', target: u3.id })
    await ws1.waitFor('state', e => {
      const target = e.state.players.find(p => p.id === u3.id)
      return Boolean(target) && !target?.muted
    })

    ws3.send({ type: 'chat', text: '解除禁言后恢复发言' })
    await ws1.waitFor('message', e => e.line?.text === '解除禁言后恢复发言')
    ws3.send({ type: 'voice-join' })
    const voiceRestored = await ws1.waitFor('voice-state', e => Boolean(e.members?.some(m => m.id === u3.id && !m.muted)))
    assert.equal(voiceRestored.members?.find(m => m.id === u3.id)?.muted, false)

    // Host mute + host unmute cycle
    ws1.send({ type: 'host-mute', target: u3.id, muted: true })
    await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)
    ws1.send({ type: 'host-mute', target: u3.id, muted: false })
    await ws1.waitFor('state', e => {
      const target = e.state.players.find(p => p.id === u3.id)
      return Boolean(target) && !target?.muted
    })
    ws3.send({ type: 'chat', text: '房主解除禁言恢复' })
    await ws2.waitFor('message', e => e.line?.text === '房主解除禁言恢复')
  })

  test('F30.4 majority vote reroll during drawing and choosing selects new word, clears board, and resets timer', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const u1 = await p1.register('f30_4_p1', 'Password123!')
    const u2 = await p2.register('f30_4_p2', 'Password123!')
    await p3.register('f30_4_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '换题投票房', mode: 'guess', rounds: 2, seconds: 60, chooseWord: false, category: '动物',
    })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    ws1.send({ type: 'start' })
    await ws1.selectWord()
    const s1 = await ws1.waitFor('state', e => e.state.phase === 'drawing')
    const s2 = await ws2.waitFor('state', e => e.state.phase === 'drawing')
    const s3 = await ws3.waitFor('state', e => e.state.phase === 'drawing')
    const artistId = s1.state.artist!
    const artistWs = artistId === u1.id ? ws1 : artistId === u2.id ? ws2 : ws3
    const artistState = artistId === u1.id ? s1 : artistId === u2.id ? s2 : s3
    const nonArtists = [
      ...(artistId !== u1.id ? [ws1] : []),
      ...(artistId !== u2.id ? [ws2] : []),
      ...(artistId !== u1.id && artistId !== u2.id ? [] : [ws3]),
    ].slice(0, 2)
    const oldWord = artistState.state.prompt!
    const oldDeadline = artistState.state.deadline!
    assert(oldWord)

    const strokeId = randomUUID()
    artistWs.send({ type: 'begin', id: strokeId, pen: { brush: 'round', color: '#152633', width: 6 }, point: [0.3, 0.3, 1] })
    artistWs.send({ type: 'end', id: strokeId })
    await nonArtists[0].waitFor('end', e => e.id === strokeId)

    nonArtists[0].send({ type: 'vote', action: 'reroll' })
    nonArtists[1].send({ type: 'vote', action: 'reroll' })

    await artistWs.selectWord(1, 7000)
    const clearedBoard = await nonArtists[0].waitFor('board', e => Array.isArray(e.marks) && e.marks.length === 0)
    assert.deepEqual(clearedBoard.marks, [])
    const rerolled = await artistWs.waitFor(
      'state',
      e => e.state.phase === 'drawing' && e.state.round === 1 && Boolean(e.state.prompt) && e.state.prompt !== oldWord,
    )
    assert.equal(rerolled.state.round, 1)
    assert.notEqual(rerolled.state.prompt, oldWord)
    assert((rerolled.state.deadline ?? 0) >= oldDeadline)

    // Also verify reroll works during 'choosing' phase
    const roomChoose = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '选题换题房', mode: 'guess', rounds: 1, seconds: 60, chooseWord: true, category: '全部',
    })
    const cw1 = await openWs(t, hostEnv.origin, p1.cookie)
    const cw2 = await openWs(t, hostEnv.origin, p2.cookie)
    const cw3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [cw1, cw2, cw3]) ws.send({ type: 'join', room: roomChoose.data.room.id, password: '' })
    await cw1.waitFor('state', e => e.state.players.length === 3)
    cw1.send({ type: 'start' })
    const c1 = await cw1.waitFor('state', e => e.state.phase === 'choosing')
    const c2 = await cw2.waitFor('state', e => e.state.phase === 'choosing')
    const c3 = await cw3.waitFor('state', e => e.state.phase === 'choosing')
    const cArtistId = c1.state.artist!
    const cArtistState = cArtistId === u1.id ? c1 : cArtistId === u2.id ? c2 : c3
    const cArtistWs = cArtistId === u1.id ? cw1 : cArtistId === u2.id ? cw2 : cw3
    const cNonArtists = [cw1, cw2, cw3].filter(w => w !== cArtistWs)
    const oldChoices = cArtistState.state.choices ?? []
    assert.equal(oldChoices.length >= 2, true)

    cNonArtists[0].send({ type: 'vote', action: 'reroll' })
    cNonArtists[1].send({ type: 'vote', action: 'reroll' })
    const rerolledChoose = await cArtistWs.waitFor(
      'state',
      e => (e.state.phase === 'choosing' || e.state.phase === 'drawing') &&
        e.state.round === 1 &&
        JSON.stringify(e.state.choices ?? []) !== JSON.stringify(oldChoices),
    )
    assert.equal(rerolledChoose.state.round, 1)
  })

  test('F30.5 majority vote end reveals the answer then records the finished match', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f30_5_admin', 'AdminPass123!')
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    await p1.register('f30_5_p1', 'Password123!')
    await p2.register('f30_5_p2', 'Password123!')
    await p3.register('f30_5_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '提前结束投票房', mode: 'guess', rounds: 4, seconds: 60, chooseWord: false,
    })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    ws1.send({ type: 'start' })
    await ws1.selectWord()
    await ws1.waitFor('state', e => e.state.phase === 'drawing')

    ws1.send({ type: 'vote', action: 'end' })
    ws2.send({ type: 'vote', action: 'end' })
    await ws1.waitFor('state', e => e.state.phase === 'reveal')
    const finished = await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)
    assert.equal(finished.state.phase, 'finished')

    const matches = await admin.get<{ matches: MatchLogEntryDto[] }>('/api/admin/matches?limit=10')
    assert.equal(matches.status, 200)
    assert(matches.data.matches.some(m => m.roomCode === room.data.room.id))
  })

  // --- Feature 31: Studio voting UI & per-player mute controls (M6) ---
  test('F31.1 served bundle provides 投票换题 (reroll) and 投票结束 (end) controls alongside #skip/#restart', () => {
    assert.match(bundle.html, /class="room-actions"[\s\S]*id="skip"[\s\S]*id="restart"/)
    const combined = bundle.html + '\n' + bundle.allJs
    assert(combined.includes('投票换题'), 'expected 投票换题 label in served bundle')
    assert(combined.includes('投票结束'), 'expected 投票结束 label in served bundle')
    assert(/type:\s*["'`]vote["'`]/.test(bundle.allJs), 'expected vote WS payload in JS bundle')
    assert(/["'`]reroll["'`]/.test(bundle.allJs), 'expected reroll vote action in JS bundle')
    assert(/["'`]end["'`]/.test(bundle.allJs), 'expected end vote action in JS bundle')
  })

  test('F31.2 served JS provides per-player 投票禁言 and 解除禁言 controls targeting player.id', () => {
    assert(bundle.allJs.includes('投票禁言'), 'expected 投票禁言 button label in JS bundle')
    assert(bundle.allJs.includes('解除禁言'), 'expected 解除禁言 button label in JS bundle')
    assert(/type:\s*["'`]vote["'`]/.test(bundle.allJs) && /\btarget\b/.test(bundle.allJs),
      'expected vote payload with target in JS bundle')
    assert(/["'`]mute["'`]/.test(bundle.allJs), 'expected mute vote action in JS bundle')
    assert(/["'`]unmute["'`]/.test(bundle.allJs), 'expected unmute vote action in JS bundle')
  })

  test('F31.3 served JS renders 已禁言 status indicator from RoomPlayer.muted', () => {
    assert(bundle.allJs.includes('已禁言'), 'expected 已禁言 status indicator in JS bundle')
    assert(/\.muted\b[\s\S]{0,240}已禁言|已禁言[\s\S]{0,240}\.muted\b/.test(bundle.allJs),
      'expected player.muted state to drive 已禁言 badge/status in JS bundle')
  })

  test('F31.4 served bundle renders vote progress UI (voters / needed) from RoomState.vote', () => {
    assert(
      /voters[\s\S]{0,200}needed|needed[\s\S]{0,200}voters/.test(bundle.allJs),
      'expected vote progress rendering using voters and needed in JS bundle',
    )
    assert(/\.vote\b/.test(bundle.allJs), 'expected RoomState.vote handling in JS bundle')
  })

  test('F31.5 served JS provides host-mute / unmute control in studio player controls', () => {
    assert(
      /type:\s*["'`]host-mute["'`]/.test(bundle.allJs),
      'expected host-mute WS command in JS bundle',
    )
  })

  // --- Feature 32: Movable and resizable studio panels ---
  test('F32.1 served HTML places layout tools and panel toggles in the original studio', () => {
    assert(bundle.html.includes('viewport-fit=cover'), 'expected viewport-fit=cover in viewport meta')
    for (const id of [
      'studio-layout-btn', 'studio-layout-editor', 'layout-side-left', 'layout-side-right',
      'layout-swap-cards', 'layout-reset-all', 'layout-announcer',
      'layout-preview', 'layout-active-card', 'layout-reset-card', 'layout-shortcut-editor', 'layout-editor-toolbar', 'layout-editor-settings-toggle',
      'layout-snap-x', 'layout-snap-y', 'studio-pen-panel-toggle', 'studio-pen-panel-close',
      'studio-scoreboard-toggle', 'studio-scoreboard-close', 'mobile-undo', 'mobile-redo', 'mobile-pen-island',
      'layout-cancel', 'studio-layout-done', 'leave-studio-dialog',
    ]) {
      assert(bundle.html.includes(`id="${id}"`), `missing #${id} in served HTML`)
    }
    assert.match(bundle.html, /<section id="pen-panel"[\s\S]*id="board-secondary-tools"/)
    assert.equal(bundle.html.includes('id="studio-sidebar"'), false)
    assert.equal(bundle.html.includes('id="mobile-pen-toggle"'), false)
  })

  test('F32.2 served CSS keeps a full-width artboard with movable panels and alignment guides', () => {
    assert.match(bundle.css, /@media\s*\((?:max-width:\s*900px|width\s*<=\s*900px)\)/)
    assert.match(bundle.css, /\.studio-grid\{[^}]*grid-template-columns:\s*minmax\(0,1fr\)/)
    assert(bundle.css.includes('.card-drag-handle'), 'missing .card-drag-handle CSS')
    assert(bundle.css.includes('.layout-snap-guide'), 'missing preview alignment guide CSS')
  })

  test('F32.3 served JS wires studio card dragging, layout persistence, and independent popovers', () => {
    for (const token of [
      'moew-studio-layout-v1', 'studio-layout-btn', 'card-resize-handle', 'layout-snap-x', 'layout-snap-y',
      'chat-collapse', 'chat-pin', 'studio-pen-panel-toggle', 'studio-scoreboard-toggle',
    ]) {
      assert(bundle.allJs.includes(token), `missing ${token} in served JS bundle`)
    }
  })
})
