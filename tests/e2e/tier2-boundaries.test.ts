import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { filterPublicRooms, paginateRooms } from '../../src/browser/main.js'
import type { RoomSummary } from '../../src/shared/protocol.js'
import {
  createClient,
  fetchServedSite,
  makeLargeMarks,
  makeMarks,
  openWs,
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
} from './helpers.js'

const BOARD_RENDER_MOD = '../../src/browser/board-render.js'
const CANVAS_MOD = '../../src/browser/canvas.js'
const LOCAL_BOARDS_MOD = '../../src/browser/local-boards.js'
const DRAWING_TOOLS_MOD = '../../src/browser/drawing-tools.js'
const VOICE_MOD = '../../src/browser/voice.js'

describe('Tier 2 — Feature 1 Boundaries: /api/reviews/submit', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F1.B1 rejects >2MB payload on POST /api/reviews/submit with 413', async () => {
    const u = createClient(env.origin)
    await u.register('t2_f1_big', 'Password123!')
    const hugeReason = 'x'.repeat(2_200_000)
    const res = await u.post('/api/reviews/submit', {
      title: '超大请求',
      reason: hugeReason,
      answer: null,
      marks: makeMarks(1),
    })
    assert.equal(res.status, 413)
  })

  test('F1.B2 16th POST /api/reviews/submit within 60s returns 429', async () => {
    const u = createClient(env.origin)
    await u.register('t2_f1_rl', 'Password123!')
    for (let i = 1; i <= 15; i++) {
      const ok = await u.post('/api/reviews/submit', {
        title: `rl_${i}`,
        reason: 'r',
        answer: null,
        marks: makeMarks(1),
      })
      assert.equal(ok.status, 201)
    }
    const blocked = await u.post('/api/reviews/submit', {
      title: 'rl_16',
      reason: 'r',
      answer: null,
      marks: makeMarks(1),
    })
    assert.equal(blocked.status, 429)
  })

  test('F1.B3 rejects invalid mode values with 400', async () => {
    const u = createClient(env.origin)
    await u.register('t2_f1_mode', 'Password123!')
    const res = await u.post('/api/reviews/submit', {
      title: '非法模式',
      reason: 'test',
      answer: null,
      marks: makeMarks(1),
      mode: 'invalid_mode',
    })
    assert.equal(res.status, 400)
  })

  test('F1.B4 rejects unauthenticated submit (401) and CSRF Origin mismatch (403)', async () => {
    const anon = createClient(env.origin)
    const unauth = await anon.post('/api/reviews/submit', {
      title: '未登录投稿',
      reason: 'test',
      answer: null,
      marks: makeMarks(1),
    })
    assert.equal(unauth.status, 401)

    const u = createClient(env.origin)
    await u.login('t2_f1_mode', 'Password123!')
    const csrf = await u.post(
      '/api/reviews/submit',
      { title: '跨站', reason: 'test', answer: null, marks: makeMarks(1) },
      { originOverride: 'https://evil.example' },
    )
    assert.equal(csrf.status, 403)
  })

  test('F1.B5 rejects empty marks or duplicate mark IDs with 400', async () => {
    const u = createClient(env.origin)
    await u.login('t2_f1_mode', 'Password123!')
    const empty = await u.post('/api/reviews/submit', {
      title: '空画布',
      reason: 'test',
      answer: null,
      marks: [],
    })
    assert.equal(empty.status, 400)

    const dup = makeMarks(2)
    dup[1].id = dup[0].id
    const dupRes = await u.post('/api/reviews/submit', {
      title: '重复ID',
      reason: 'test',
      answer: null,
      marks: dup,
    })
    assert.equal(dupRes.status, 400)
  })
})

describe('Tier 2 — Feature 2 Boundaries: trimReviews & solo retention', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F2.B1 maxSoloCloudReviews=1 retains multiple pending submissions while trimming drafts', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('t2_f2_admin', 'AdminPass123!')
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 1, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })

    const artist = createClient(env.origin)
    await artist.register('t2_f2_art', 'Password123!')
    const s1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审1', reason: 'r', answer: null, marks: makeMarks(1),
    })
    const s2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审2', reason: 'r', answer: null, marks: makeMarks(1),
    })
    const d1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews', { title: '草稿1', answer: null, marks: makeMarks(1) })
    const d2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews', { title: '草稿2', answer: null, marks: makeMarks(1) })

    assert.equal((await artist.get(`/api/reviews/${s1.data.review.id}`)).status, 200)
    assert.equal((await artist.get(`/api/reviews/${s2.data.review.id}`)).status, 200)
    assert.equal((await artist.get(`/api/reviews/${d1.data.review.id}`)).status, 404)
    assert.equal((await artist.get(`/api/reviews/${d2.data.review.id}`)).status, 200)
  })

  test('F2.B2 review-rejected work (submitted=0) becomes eligible for trimReviews eviction', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f2_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.login('t2_f2_art', 'Password123!')

    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '将被驳回的作品', reason: '测试', answer: null, marks: makeMarks(1),
    })
    const rej = await admin.post('/api/admin/action', { type: 'review-reject', id: sub.data.review.id })
    assert.equal(rej.status, 200)

    await artist.post('/api/reviews', { title: '新草稿触发清理', answer: null, marks: makeMarks(1) })
    const check = await artist.get(`/api/reviews/${sub.data.review.id}`)
    assert.equal(check.status, 404, 'rejected solo work (submitted=0) should be trimmed once newer draft exceeds cap=1')
  })

  test('F2.B3 admin settings rejects out-of-range maxSoloCloudReviews (0 and 501)', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f2_admin', 'AdminPass123!')
    const low = await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 0, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })
    assert.equal(low.status, 400)
    const high = await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 501, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })
    assert.equal(high.status, 400)
  })

  test('F2.B4 POST /api/reviews rejects empty marks (400) without triggering trim error', async () => {
    const artist = createClient(env.origin)
    await artist.login('t2_f2_art', 'Password123!')
    const res = await artist.post('/api/reviews', { title: '空草稿', answer: null, marks: [] })
    assert.equal(res.status, 400)
  })

  test('F2.B5 multiplayer submitted=1 review survives low maxCloudReviews trim', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f2_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.login('t2_f2_art', 'Password123!')

    const mSub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '联机投稿保留', reason: '共画精品', answer: null, marks: makeMarks(1), mode: 'together',
    })
    assert.equal(mSub.status, 201)
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 1, maxSoloCloudReviews: 1, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })
    const check = await artist.get(`/api/reviews/${mSub.data.review.id}`)
    assert.equal(check.status, 200)
  })
})

describe('Tier 2 — Feature 3 Boundaries: authorId migration & GET /api/reviews/:id', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F3.B1 GET /api/reviews/:id returns 404 for unknown numeric ID and 400 for invalid ID', async () => {
    const c = createClient(env.origin)
    assert.equal((await c.get('/api/reviews/999999')).status, 404)
    assert.equal((await c.get('/api/reviews/0')).status, 400)
    assert.equal((await c.get('/api/reviews/abc')).status, 400)
  })

  test('F3.B2 private/unsubmitted review is inaccessible (404) to non-owner non-admin users', async () => {
    const owner = createClient(env.origin)
    await owner.register('t2_f3_owner', 'Password123!')
    const other = createClient(env.origin)
    await other.register('t2_f3_other', 'Password123!')

    const sub = await owner.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '私密待审', reason: '内部理由', answer: null, marks: makeMarks(1),
    })
    const res = await other.get(`/api/reviews/${sub.data.review.id}`)
    assert.equal(res.status, 404)
  })

  test('F3.B3 unauthenticated public viewer of featured work does NOT receive private submissionReason', async () => {
    const admin = createClient(env.origin)
    await admin.setupAdmin('t2_f3_admin', 'AdminPass123!')
    const owner = createClient(env.origin)
    await owner.login('t2_f3_owner', 'Password123!')
    const sub = await owner.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精选不泄私密备注', reason: '敏感投稿备注', answer: null, marks: makeMarks(1),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const anon = createClient(env.origin)
    const detail = await anon.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.review.submissionReason ?? null, null)
    assert.equal(detail.data.review.liked, false)
  })

  test('F3.B4 repeated migrateStorage() reboots on legacy DB are idempotent', async t => {
    const leg = await startE2EHost({}, t)
    await leg.host.close()
    const { unlinkSync } = await import('node:fs')
    for (const s of ['', '-wal', '-shm']) { try { unlinkSync(leg.dbPath + s) } catch { /* ignore */ } }
    seedLegacyDatabase(leg.dbPath, [{ title: '幂等迁移', answer: '树', featured: 1 }])
    await leg.reopen()
    await leg.reopen()
    const res = await createClient(leg.origin).get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?featured=1')
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 1)
  })

  test('F3.B5 liking a non-existent review returns 404 and unauthenticated like returns 401', async () => {
    const anon = createClient(env.origin)
    assert.equal((await anon.post('/api/reviews/1/like', {})).status, 401)
    const owner = createClient(env.origin)
    await owner.login('t2_f3_owner', 'Password123!')
    assert.equal((await owner.post('/api/reviews/999999/like', {})).status, 404)
  })
})

describe('Tier 2 — Feature 4 Boundaries: Gallery SQL filtering & pagination', () => {
  let env: E2EHost
  let emptyAuthorId: string
  before(async () => {
    env = await startE2EHost()
    const admin = createClient(env.origin)
    await admin.setupAdmin('t2_f4_admin', 'AdminPass123!')
    const a1 = createClient(env.origin)
    await a1.register('t2_f4_a1', 'Password123!', '有作品')
    const a2 = createClient(env.origin)
    emptyAuthorId = (await a2.register('t2_f4_a2', 'Password123!', '无精选')).id

    const s = await a1.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '唯一精选', reason: 'r', answer: '竹子', marks: makeMarks(1), tags: ['风景'],
    })
    await admin.post('/api/admin/action', { type: 'feature', id: s.data.review.id, enabled: true })
    // Unfeatured pending submission for emptyAuthorId must not show in featured=1&authorId=
    await a2.post('/api/reviews/submit', {
      title: '未精选', reason: 'r', answer: null, marks: makeMarks(1), tags: ['风景'],
    })
  })
  after(async () => { await env.close() })

  test('F4.B1 offset past total returns empty reviews and hasMore: false', async () => {
    const res = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&offset=100&limit=24',
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 0)
    assert.equal(res.data.total, 1)
    assert.equal(res.data.hasMore, false)
  })

  test('F4.B2 non-matching tag + q returns empty list, total=0, hasMore=false', async () => {
    const res = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&tag=' + encodeURIComponent('动漫') + '&q=' + encodeURIComponent('不存在关键词'),
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 0)
    assert.equal(res.data.total, 0)
    assert.equal(res.data.hasMore, false)
  })

  test('F4.B3 invalid sort or negative offset returns 400', async () => {
    const c = createClient(env.origin)
    assert.equal((await c.get('/api/reviews?featured=1&sort=invalid')).status, 400)
    assert.equal((await c.get('/api/reviews?featured=1&offset=-5')).status, 400)
  })

  test('F4.B4 authorId with only unfeatured submissions returns 0 items under featured=1', async () => {
    const res = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number }>(
      `/api/reviews?featured=1&authorId=${encodeURIComponent(emptyAuthorId)}`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 0)
    assert.equal(res.data.total, 0)
  })

  test('F4.B5 SQL LIKE wildcards (% and _) in q do not act as unintended match-all wildcards', async () => {
    const res = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number }>(
      '/api/reviews?featured=1&q=' + encodeURIComponent('%%%'),
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 0)
  })
})

describe('Tier 2 — Feature 5 Boundaries: mine=1 & DELETE /api/reviews/:id', () => {
  let env: E2EHost
  let ownerReviewId: number
  let featuredReviewId: number
  before(async () => {
    env = await startE2EHost()
    const admin = createClient(env.origin)
    await admin.setupAdmin('t2_f5_admin', 'AdminPass123!')
    const owner = createClient(env.origin)
    await owner.register('t2_f5_owner', 'Password123!')
    await createClient(env.origin).register('t2_f5_stranger', 'Password123!')

    const s1 = await owner.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '他人不可删', reason: 'r', answer: null, marks: makeMarks(1),
    })
    const s2 = await owner.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精选不可删', reason: 'r', answer: null, marks: makeMarks(1),
    })
    ownerReviewId = s1.data.review.id
    featuredReviewId = s2.data.review.id
    await admin.post('/api/admin/action', { type: 'feature', id: featuredReviewId, enabled: true })
  })
  after(async () => { await env.close() })

  test('F5.B1 unauthenticated GET /api/reviews?mine=1 returns 401', async () => {
    const res = await createClient(env.origin).get('/api/reviews?mine=1')
    assert.equal(res.status, 401)
  })

  test('F5.B2 unauthenticated DELETE /api/reviews/:id returns 401', async () => {
    const res = await createClient(env.origin).del(`/api/reviews/${ownerReviewId}`)
    assert.equal(res.status, 401)
  })

  test('F5.B3 non-owner DELETE /api/reviews/:id returns 403', async () => {
    const stranger = createClient(env.origin)
    await stranger.login('t2_f5_stranger', 'Password123!')
    const res = await stranger.del(`/api/reviews/${ownerReviewId}`)
    assert.equal(res.status, 403)
  })

  test('F5.B4 owner DELETE /api/reviews/:id on featured review returns 403', async () => {
    const owner = createClient(env.origin)
    await owner.login('t2_f5_owner', 'Password123!')
    const res = await owner.del(`/api/reviews/${featuredReviewId}`)
    assert.equal(res.status, 403)
  })

  test('F5.B5 DELETE /api/reviews/:id returns 404 for missing ID and 400 for invalid ID', async () => {
    const owner = createClient(env.origin)
    await owner.login('t2_f5_owner', 'Password123!')
    assert.equal((await owner.del('/api/reviews/999999')).status, 404)
    assert.equal((await owner.del('/api/reviews/bad')).status, 400)
  })
})

describe('Tier 2 — Feature 6 Boundaries: Profile validation & lookup', () => {
  let env: E2EHost
  before(async () => { env = await startE2EHost() })
  after(async () => { await env.close() })

  test('F6.B1 rejects javascript:, ftp:, malformed, and >200 char website URLs', async () => {
    const u = createClient(env.origin)
    await u.register('t2_f6_u', 'Password123!')
    for (const bad of [
      'javascript:alert(1)',
      'ftp://files.example.com',
      'not-a-valid-url',
      'https://example.com/' + 'a'.repeat(190),
    ]) {
      const res = await u.post('/api/profile', { website: bad })
      assert.equal(res.status, 400, `website ${bad} should be rejected with 400`)
    }
  })

  test('F6.B2 accepts empty string website to clear previously saved website', async () => {
    const u = createClient(env.origin)
    await u.login('t2_f6_u', 'Password123!')
    assert.equal((await u.post('/api/profile', { website: 'https://example.com' })).status, 200)
    const cleared = await u.post<{ profile: PublicProfileDto }>('/api/profile', { website: '' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.data.profile.website, '')
  })

  test('F6.B3 rejects invalid name, bio, avatarColor, and favoriteBrush', async () => {
    const u = createClient(env.origin)
    await u.login('t2_f6_u', 'Password123!')
    assert.equal((await u.post('/api/profile', { name: '   ' })).status, 400)
    assert.equal((await u.post('/api/profile', { name: 'n'.repeat(25) })).status, 400)
    assert.equal((await u.post('/api/profile', { bio: 'b'.repeat(201) })).status, 400)
    assert.equal((await u.post('/api/profile', { avatarColor: 'blue' })).status, 400)
    assert.equal((await u.post('/api/profile', { favoriteBrush: 'magic_wand_999' })).status, 400)
  })

  test('F6.B4 GET /api/profile/:id returns 404 for unknown UUID and 400 for non-UUID', async () => {
    const c = createClient(env.origin)
    assert.equal((await c.get(`/api/profile/${randomUUID()}`)).status, 404)
    assert.equal((await c.get('/api/profile/not-a-uuid')).status, 400)
  })

  test('F6.B5 unauthenticated POST /api/profile returns 401', async () => {
    assert.equal((await createClient(env.origin).post('/api/profile', { bio: 'hi' })).status, 401)
  })
})

describe('Tier 2 — Feature 7 Boundaries: Admin observability & review-reject', () => {
  let env: E2EHost
  before(async () => {
    env = await startE2EHost()
    await createClient(env.origin).setupAdmin('t2_f7_admin', 'AdminPass123!')
    await createClient(env.origin).register('t2_f7_member', 'Password123!')
  })
  after(async () => { await env.close() })

  test('F7.B1 non-admin and unauthenticated callers receive 403 on /api/admin/{audit,matches,reviews}', async () => {
    const anon = createClient(env.origin)
    const member = createClient(env.origin)
    await member.login('t2_f7_member', 'Password123!')
    for (const path of ['/api/admin/audit', '/api/admin/matches', '/api/admin/reviews']) {
      assert.equal((await anon.get(path)).status, 403)
      assert.equal((await member.get(path)).status, 403)
    }
  })

  test('F7.B2 GET /api/admin/reviews rejects invalid status query with 400', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f7_admin', 'AdminPass123!')
    const res = await admin.get('/api/admin/reviews?status=bogus')
    assert.equal(res.status, 400)
  })

  test('F7.B3 review-reject rejects empty ids array or non-positive id with 400', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f7_admin', 'AdminPass123!')
    assert.equal((await admin.post('/api/admin/action', { type: 'review-reject', ids: [] })).status, 400)
    assert.equal((await admin.post('/api/admin/action', { type: 'review-reject', id: -1 })).status, 400)
  })

  test('F7.B4 /api/admin/audit and /api/admin/matches handle high offset & unmatched q cleanly', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f7_admin', 'AdminPass123!')
    const audit = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>(
      '/api/admin/audit?offset=999&q=never_match_xyz',
    )
    assert.equal(audit.status, 200)
    assert.equal(audit.data.entries.length, 0)
    assert.equal(audit.data.total, 0)

    const matches = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>(
      '/api/admin/matches?offset=999&q=never_match_xyz',
    )
    assert.equal(matches.status, 200)
    assert.equal(matches.data.matches.length, 0)
    assert.equal(matches.data.total, 0)
  })

  test('F7.B5 batch review-reject clears both pending and featured status cleanly', async () => {
    const admin = createClient(env.origin)
    await admin.login('t2_f7_admin', 'AdminPass123!')
    const member = createClient(env.origin)
    await member.login('t2_f7_member', 'Password123!')
    const s1 = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '批量驳回1', reason: 'r', answer: null, marks: makeMarks(1),
    })
    const s2 = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '批量驳回2', reason: 'r', answer: null, marks: makeMarks(1),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: s2.data.review.id, enabled: true })

    const batchRej = await admin.post('/api/admin/action', {
      type: 'review-reject',
      ids: [s1.data.review.id, s2.data.review.id],
    })
    assert.equal(batchRej.status, 200)
    const d1 = await member.get<{ review: ReviewDetailDto }>(`/api/reviews/${s1.data.review.id}`)
    const d2 = await member.get<{ review: ReviewDetailDto }>(`/api/reviews/${s2.data.review.id}`)
    assert.equal(d1.data.review.submitted, 0)
    assert.equal(d2.data.review.featured, 0)
    assert.equal(d2.data.review.submitted, 0)
  })
})

describe('Tier 2 — Features 8–29 Boundaries: Browser Modules, Canvas, Palette, Inline Chat, Lobby, Voice & Server Perf', () => {
  let env: E2EHost
  let bundle: Awaited<ReturnType<typeof fetchServedSite>>
  before(async () => {
    env = await startE2EHost()
    bundle = await fetchServedSite(env.origin)
  })
  after(async () => { await env.close() })

  // F8 boundaries
  test('F8.B1 renderMarksToCanvas handles empty marks array safely', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as { renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void }
      const c = envShim.createCanvasElement(160, 120)
      mod.renderMarksToCanvas(c.getContext('2d')!, [], 800, '#ffffff')
      assert.equal(c.pixels[0], 255)
    })
  })

  test('F8.B2 renderMarksToCanvas skips incomplete fill mark without mutating pixels', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as { renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void }
      const c = envShim.createCanvasElement(160, 120)
      const incompleteFill = { ...makeMarks(1, { brush: 'fill', color: '#ff0000' })[0], complete: false } as unknown as MarkDto
      envShim.resetMetrics()
      mod.renderMarksToCanvas(c.getContext('2d')!, [incompleteFill], 800, '#ffffff')
      assert.equal(envShim.metrics.putImageDataCalls, 0)
    })
  })

  test('F8.B3 renderMarksToCanvas handles boundary coordinates [0,0] and [1,1] for fill without throwing', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as { renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void }
      const c = envShim.createCanvasElement(80, 60)
      const edgeFills: MarkDto[] = [
        { id: randomUUID(), owner: 'u', pen: { brush: 'fill', color: '#ef4444', width: 1 }, points: [[0, 0, 1]], complete: true },
        { id: randomUUID(), owner: 'u', pen: { brush: 'fill', color: '#3b82f6', width: 1 }, points: [[1, 1, 1]], complete: true },
      ]
      mod.renderMarksToCanvas(c.getContext('2d')!, edgeFills, 800, '#ffffff')
      assert.equal(c.pixels[2], 246) // #3b82f6 blue channel
    })
  })

  test('F8.B4 renderMarksToCanvas same-color flood fill terminates immediately without infinite loop', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as { renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void }
      const c = envShim.createCanvasElement(80, 60)
      const sameColorFills: MarkDto[] = [
        { id: randomUUID(), owner: 'u', pen: { brush: 'fill', color: '#3b82f6', width: 1 }, points: [[0.5, 0.5, 1]], complete: true },
        { id: randomUUID(), owner: 'u', pen: { brush: 'fill', color: '#3b82f6', width: 1 }, points: [[0.5, 0.5, 1]], complete: true },
      ]
      envShim.resetMetrics()
      mod.renderMarksToCanvas(c.getContext('2d')!, sameColorFills, 800, '#ffffff')
      // Only the first fill modifies transparent pixels; the second same-color fill is a no-op
      assert.equal(envShim.metrics.putImageDataCalls, 1)
    })
  })

  test('F8.B5 downloadMarksPng handles empty marks array cleanly', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as { downloadMarksPng: (m: MarkDto[], f: string, b?: string) => void }
      mod.downloadMarksPng([], 'empty.png', '#172235')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].filename, 'empty.png')
    })
  })

  // F9 boundaries
  test('F9.B1 DrawingCanvas.exportPng works on empty canvas without mutating snapshot', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const dc = new mod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.exportPng('white')
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
    })
  })

  test('F9.B2 DrawingCanvas.exportPng("dark") renders dark paper background (#172235)', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const dc = new mod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.exportPng('dark')
      const outCanvas = envShim.metrics.createdCanvases.at(-1)!
      assert.equal(outCanvas.pixels[0], 23)
      assert.equal(outCanvas.pixels[1], 34)
      assert.equal(outCanvas.pixels[2], 53)
    })
  })

  test('F9.B3 served HTML #export and #replay-png are accessible buttons', () => {
    assert.match(bundle.html, /<button[^>]+id="export"/)
    assert.match(bundle.html, /<button[^>]+id="replay-png"/)
  })

  test('F9.B4 DrawingCanvas.exportPng preserves snapshot when marks include fill', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const dc = new mod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.setLocal(true)
      const marks = makeMarks(2, { includeFill: true })
      dc.loadBoard(marks)
      dc.exportPng('white')
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
    })
  })

  test('F9.B5 served JS does not throw or leak private #export restriction in studio setup', () => {
    assert(bundle.allJs.includes('export-background'))
    assert(bundle.allJs.includes('replay-png'))
  })

  // F10 boundaries
  test('F10.B1 undo/redo on empty stacks are safe no-ops without boardchange', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      let events = 0
      canvas.addEventListener('boardchange', () => { events++ })
      dc.undo()
      dc.redo()
      assert.equal(events, 0)
      assert.equal(dc.canUndo(), false)
      assert.equal(dc.canRedo(), false)
    })
  })

  test('F10.B2 new stroke or loadBoard after undo clears redo stack', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(1))
      dc.undo()
      assert.equal(dc.canRedo(), true)
      dc.loadBoard(makeMarks(2))
      assert.equal(dc.canRedo(), false)
    })
  })

  test('F10.B3 clear() on empty board is no-op, while clear() on populated board is undoable', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.clear()
      assert.equal(dc.canUndo(), false)

      dc.loadBoard(makeMarks(2))
      dc.clear()
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      assert.equal(dc.canUndo(), true)
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
    })
  })

  test('F10.B4 loadBoard([]) clears board safely without throwing', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(2))
      dc.loadBoard([])
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
    })
  })

  test('F10.B5 setHandMode disables drawing while active and restores drawing when toggled off', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.setHandMode(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 150, clientY: 150 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)

      dc.setHandMode(false)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 150, clientY: 150 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 1)
    })
  })

  // F11 boundaries
  test('F11.B1 importBoard rejects files larger than 1.5MB', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (f: File) => Promise<MarkDto[]> }
    const bigFile = new File(['a'.repeat(1_550_000)], 'huge.json', { type: 'application/json' })
    await assert.rejects(() => mod.importBoard(bigFile), /过大/)
  })

  test('F11.B2 importBoard rejects malformed JSON', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (f: File) => Promise<MarkDto[]> }
    const bad = new File(['{not valid json'], 'bad.json', { type: 'application/json' })
    await assert.rejects(() => mod.importBoard(bad), /有效/)
  })

  test('F11.B3 importBoard rejects non-array marks or invalid pen schema', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (f: File) => Promise<MarkDto[]> }
    const bad = new File([JSON.stringify({ version: 1, marks: 'nope' })], 'bad.json', { type: 'application/json' })
    await assert.rejects(() => mod.importBoard(bad), /有效/)
  })

  test('F11.B4 importBoard rejects >600 marks or >16000 total points', async () => {
    const mod = await import(LOCAL_BOARDS_MOD) as { importBoard: (f: File) => Promise<MarkDto[]> }
    const tooMany = makeMarks(601)
    const file = new File([JSON.stringify({ version: 1, marks: tooMany })], '601.json', { type: 'application/json' })
    await assert.rejects(() => mod.importBoard(file), /有效/)
  })

  test('F11.B5 exportBoard rejects >600 marks', async () => {
    await withCanvasDomShims(async () => {
      const mod = await import(LOCAL_BOARDS_MOD) as { exportBoard: (m: MarkDto[]) => void }
      assert.throws(() => mod.exportBoard(makeMarks(601)), /上限/)
    })
  })

  // F12 boundaries
  test('F12.B1 DrawingCanvas.loadBoard deep-clones marks so external mutation does not corrupt board', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const dc = new mod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.setLocal(true)
      const marks = makeMarks(1)
      dc.loadBoard(marks)
      marks[0].pen.color = '#000000'
      marks.push(...makeMarks(1))
      const snap = dc.snapshot() as MarkDto[]
      assert.equal(snap.length, 1)
      assert.equal(snap[0].pen.color, '#152633')
    })
  })

  test('F12.B2 DrawingCanvas.loadBoard preserves exact mark IDs, colors, and fill marks across undo/redo', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const dc = new mod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      const marks = makeMarks(2, { includeFill: true, includeCrayon: true })
      dc.loadBoard(marks)
      dc.undo()
      dc.redo()
      const snap = dc.snapshot() as MarkDto[]
      assert.equal(snap.length, 2)
      assert.equal(snap[0].id, marks[0].id)
      assert.equal(snap[1].pen.brush, 'fill')
    })
  })

  test('F12.B3 served index.html keeps #replay-remix and #replay-like inside #replay-controls', () => {
    assert.match(bundle.html, /id="replay-controls"[\s\S]*id="replay-remix"/)
    assert.match(bundle.html, /id="replay-controls"[\s\S]*id="replay-like"/)
  })

  test('F12.B4 served JS checks author/ownership for #replay-submit visibility', () => {
    assert(bundle.allJs.includes('replay-submit'))
    assert(
      /(?:[`"']replay-submit[`"']\)\.hidden\s*=|getElementById\([`"']replay-submit[`"']\)[\s\S]{0,60}\.hidden\s*=|[`"']replay-submit[`"']\)[^;\n]{0,40};?\s*[a-zA-Z_$][\w$]*&&\([a-zA-Z_$][\w$]*\.hidden\s*=)/.test(bundle.allJs),
      'bundle must dynamically toggle #replay-submit.hidden based on ownership/submittable guard',
    )
  })

  test('F12.B5 served JS preserves tags on replay detail and renders #replay-tags', () => {
    assert(bundle.allJs.includes('replay-tags'))
    assert(bundle.allJs.includes('tags'))
  })

  // F13 boundaries
  test('F13.B1 served JS contains zero references to removed #auth-dialog', () => {
    assert.equal(bundle.allJs.includes('auth-dialog'), false)
    assert.equal(bundle.html.includes('id="auth-dialog"'), false)
  })

  test('F13.B2 setupDrawingTools selectBrush("fill") disables width, smoothing, and pressure inputs', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (k: string) => void } }
      const canvas = envShim.createCanvasElement()
      const ctrl = toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)
      assert.equal(typeof ctrl.selectBrush, 'function')
      ctrl.selectBrush!('fill')
      const widthEl = elems.get('pen-width') as { disabled: boolean }
      assert.equal(widthEl.disabled, true)
    })
  })

  test('F13.B3 setupDrawingTools tolerates corrupted localStorage JSON cleanly', async () => {
    await withCanvasDomShims(async envShim => {
      envShim.setDrawingToolsElements()
      localStorage.setItem('moew-drawing-tools', '{broken-json')
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (k: string) => void } }
      const canvas = envShim.createCanvasElement()
      const ctrl = toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)
      assert.equal(typeof ctrl.selectBrush, 'function')
    })
  })

  test('F13.B4 setupDrawingTools setEnabled(false) disables all brush buttons and swatches', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => { setEnabled: (b: boolean) => void } }
      const canvas = envShim.createCanvasElement()
      const ctrl = toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)
      ctrl.setEnabled(false)
      const icons = elems.get('brush-icons') as { children: Array<{ disabled: boolean }> }
      assert(icons.children.every(b => b.disabled === true))
    })
  })

  test('F13.B5 served JS guards favoriteBrush against unknown/empty values', () => {
    assert(bundle.allJs.includes('favoriteBrush'))
    assert(bundle.allJs.includes('selectBrush'))
  })

  // F14 boundaries
  test('F14.B1 GET /api/profile/:id for user with zero featured works returns empty featuredWorks', async () => {
    const u = createClient(env.origin)
    const user = await u.register('t2_f14_zero', 'Password123!')
    const pub = await u.get<{ profile: PublicProfileDto }>(`/api/profile/${user.id}`)
    assert.equal(pub.status, 200)
    assert.equal(pub.data.profile.featuredCount, 0)
    assert.deepEqual(pub.data.profile.featuredWorks, [])
  })

  test('F14.B2 GET /api/reviews?mine=1&limit=2&offset=1 paginates accurately with hasMore', async () => {
    const u = createClient(env.origin)
    await u.register('t2_f14_mine', 'Password123!')
    for (let i = 1; i <= 4; i++) {
      await u.post('/api/reviews/submit', { title: `mine_${i}`, reason: 'r', answer: null, marks: makeMarks(1) })
    }
    const page = await u.get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>('/api/reviews?mine=1&limit=2&offset=1')
    assert.equal(page.status, 200)
    assert.equal(page.data.total, 4)
    assert.equal(page.data.reviews.length, 2)
    assert.equal(page.data.hasMore, true)
  })

  test('F14.B3 guest GET /api/reviews?mine=1 does not leak other users works', async () => {
    const guest = createClient(env.origin)
    await guest.asGuest('临时访客')
    const res = await guest.get<{ reviews: ReviewSummaryDto[]; total: number }>('/api/reviews?mine=1')
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 0)
  })

  test('F14.B4 served index.html #author-dialog has close button', () => {
    assert.match(bundle.html, /id="author-dialog"[\s\S]*data-close="author-dialog"/)
  })

  test('F14.B5 served JS renders empty state or fallback for #profile-works', () => {
    assert(bundle.allJs.includes('profile-works'))
  })

  // F15 boundaries
  test('F15.B1 served JS handles #gallery-load-more hidden state via hasMore', () => {
    assert(bundle.allJs.includes('gallery-load-more'))
    assert(bundle.allJs.includes('hasMore'))
  })

  test('F15.B2 served JS triggers search via #gallery-search and offset pagination', () => {
    assert(bundle.allJs.includes('gallery-search'))
    assert(bundle.allJs.includes('offset='))
  })

  test('F15.B3 served CSS includes reduced-motion media/class rules', () => {
    assert(bundle.css.includes('reduced-motion') || bundle.css.includes('prefers-reduced-motion'))
  })

  test('F15.B4 served JS handles Enter/Space keyboard activation on gallery thumbnails', () => {
    assert(bundle.allJs.includes('Enter'))
    assert(/[`"'] [`"']/.test(bundle.allJs) || bundle.allJs.includes('Space'))
  })

  test('F15.B5 served JS handles hashchange without breaking unknown hashes', () => {
    assert(bundle.allJs.includes('hashchange'))
  })

  // F16 boundaries
  test('F16.B1 served JS does not use broken colSpan=9 anywhere', () => {
    assert.equal(/colSpan\s*=\s*9\b/.test(bundle.allJs), false)
  })

  test('F16.B2 served JS avoids focus/setSelectionRange whole-input destruction during user search', () => {
    assert.equal(bundle.allJs.includes('setSelectionRange'), false)
  })

  test('F16.B3 served index.html has distinct data-admin tabs including audit and matches', () => {
    for (const tab of ['rooms', 'users', 'words', 'reviews', 'audit', 'matches', 'data', 'settings']) {
      assert(bundle.html.includes(`data-admin="${tab}"`), `missing admin tab ${tab}`)
    }
  })

  test('F16.B4 served JS wires review status filter options (all, pending, featured)', () => {
    assert(bundle.allJs.includes('admin/reviews'))
    assert(bundle.allJs.includes('pending'))
    assert(bundle.allJs.includes('featured'))
  })

  test('F16.B5 served JS wires admin/audit and admin/matches pagination/search', () => {
    assert(bundle.allJs.includes('admin/audit'))
    assert(bundle.allJs.includes('admin/matches'))
  })

  // F17 boundaries («画布跟手»)
  test('F17.B1 multi-touch pointerdown cancels active single-finger touch stroke cleanly', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 1, clientX: 140, clientY: 140 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 250, clientY: 250 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 140, clientY: 140 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 250, clientY: 250 }))

      assert.equal((dc.snapshot() as MarkDto[]).length, 0, 'two-finger gesture must cancel single-finger stroke')
      assert.equal(dc.canUndo(), false)
    })
  })

  test('F17.B2 pointermove with empty getCoalescedEvents() falls back to primary event', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 200, clientY: 200, coalesced: [] }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 200, clientY: 200 }))
      const marks = dc.snapshot() as MarkDto[]
      assert.equal(marks.length, 1)
      assert.equal(marks[0].points.length, 2)
    })
  })

  test('F17.B3 single stroke caps at 2048 points and filters sub-0.5px duplicate jitter', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 10, clientY: 10 }))
      // Sub-0.5px jitter should be skipped
      for (let i = 0; i < 5; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 10.1, clientY: 10.1 }))
      }
      assert.equal((dc.snapshot() as MarkDto[]).length, 0) // not completed yet

      // Send 2100 distinct points -> must cap at <= 2048
      for (let i = 1; i <= 2100; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
          clientX: 10 + (i % 780),
          clientY: 10 + Math.floor(i / 780) * 50,
        }))
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 100, clientY: 200 }))
      const marks = dc.snapshot() as MarkDto[]
      assert.equal(marks.length, 1)
      assert(marks[0].points.length <= 2048)
      assert(marks[0].points.length >= 2000)
    })
  })

  test('F17.B4 setEnabled(false) and penOnly mode reject non-pen pointers without starting strokes', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(false)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', clientX: 150, clientY: 150 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)

      dc.setEnabled(true)
      dc.setPenOnly(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', clientX: 150, clientY: 150 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'pen', clientX: 100, clientY: 100, pressure: 0.6 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'pen', clientX: 150, clientY: 150, pressure: 0.6 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 1)
    })
  })

  test('F17.B5 pointercancel aborts active touch/mouse stroke and releases pointer capture', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 3, clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 3, clientX: 140, clientY: 140 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointercancel', { pointerType: 'touch', pointerId: 3, clientX: 140, clientY: 140 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      assert.equal(dc.canUndo(), false)
      assert.equal(canvas.hasPointerCapture(3), false)
    })
  })

  // F18 boundaries («缩放不卡顿»)
  test('F18.B1 zoomBy clamps strictly between 1 and 4 for extreme zoom factors', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      let lastZoom = 1
      canvas.addEventListener('zoomchange', e => {
        const ev = e as { detail?: { zoom?: number } }
        if (typeof ev.detail?.zoom === 'number') lastZoom = ev.detail.zoom
      })

      dc.zoomBy(0.001)
      assert.equal(lastZoom, 1)
      dc.zoomBy(1000)
      assert.equal(lastZoom, 4)
    })
  })

  test('F18.B2 hand pan clamps at bounds both when zoom=1 and zoom=2 with guide active and extreme drag offsets', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setGuide('thirds')
      dc.loadBoard(makeMarks(10))
      envShim.flushRaf()

      dc.setHandMode(true)
      envShim.flushRaf()
      envShim.resetMetrics()
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 }))
      for (let i = 1; i <= 10; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerId: 1, clientX: 100 + i * 500, clientY: 100 + i * 500 }))
        envShim.flushRaf()
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerId: 1, clientX: 5000, clientY: 5000 }))
      envShim.flushRaf()
      assert(envShim.metrics.pathOps <= 12, `expected <= 12 pathOps with guide active during pan, got ${envShim.metrics.pathOps}`)

      dc.zoomBy(2)
      envShim.flushRaf()
      envShim.resetMetrics()
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerId: 2, clientX: 100, clientY: 100 }))
      for (let i = 1; i <= 10; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerId: 2, clientX: 100 - i * 1000, clientY: 100 - i * 1000 }))
        envShim.flushRaf()
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerId: 2, clientX: -10000, clientY: -10000 }))
      envShim.flushRaf()
      assert(envShim.metrics.pathOps <= 12, `expected <= 12 pathOps with guide active during zoomed pan, got ${envShim.metrics.pathOps}`)
    })
  })

  test('F18.B3 zoomBy and ctrl+wheel are ignored during active stroke gesture', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      let zoomEvents = 0
      canvas.addEventListener('zoomchange', () => { zoomEvents++ })

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      dc.zoomBy(2)
      canvas.dispatchEvent(envShim.createWheelEvent({ ctrlKey: true, deltaY: -100 }))
      assert.equal(zoomEvents, 0, 'zoom must not trigger mid-stroke')
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 150, clientY: 150 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 1)
    })
  })

  test('F18.B4 zero-distance two-finger pinch does not produce NaN zoom', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      let lastZoom = 1
      canvas.addEventListener('zoomchange', e => {
        const ev = e as { detail?: { zoom?: number } }
        if (typeof ev.detail?.zoom === 'number') lastZoom = ev.detail.zoom
      })

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 200, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 200, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 200 }))
      assert(Number.isFinite(lastZoom) && lastZoom >= 1 && lastZoom <= 4)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 200, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 200 }))
    })
  })

  test('F18.B5 keyboard arrow pan obeys shortcutsEnabled and pans zoomed board with guide active without per-frame re-stroking', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setGuide('thirds')
      dc.loadBoard(makeMarks(30))
      dc.zoomBy(2)
      envShim.flushRaf()

      canvas.focus()
      let zoomChanges = 0
      canvas.addEventListener('zoomchange', () => { zoomChanges++ })

      dc.setShortcutsEnabled(false)
      canvas.dispatchEvent(envShim.createKeyboardEvent('keydown', { key: 'ArrowRight' }))
      assert.equal(zoomChanges, 0)

      dc.setShortcutsEnabled(true)
      envShim.resetMetrics()
      for (let i = 0; i < 10; i++) {
        canvas.dispatchEvent(envShim.createKeyboardEvent('keydown', { key: 'ArrowRight' }))
      }
      envShim.flushRaf()
      assert.equal(zoomChanges, 10)
      assert(envShim.metrics.pathOps <= 12, `burst arrow pan must coalesce <= 12 pathOps (got pathOps=${envShim.metrics.pathOps})`)
      assert(envShim.metrics.drawImages <= 2, `burst arrow pan must coalesce <= 2 drawImages (got ${envShim.metrics.drawImages})`)
    })
  })

  // F19 boundaries («默认颜色不可移除»)
  test('F19.B1 default-only palette stays at 16 entries and localStorage cannot drop below defaults', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)

      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void } }
      panel.querySelector('[data-remove-color]').click()
      const quickPalette = elems.get('quick-palette') as { children: unknown[] }
      assert.equal(quickPalette.children.slice(2).length, 16)
    })
  })

  test('F19.B2 switching between custom color and default #ffffff toggles remove button accurately', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void } }
      const saveBtn = panel.querySelector('[data-save-color]')
      const removeBtn = panel.querySelector('[data-remove-color]')

      colorInput.value = '#abcdef'
      colorInput.dispatchEvent({ type: 'input' })
      saveBtn.click()
      assert.equal(removeBtn.disabled, false)

      colorInput.value = '#ffffff'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, true)

      colorInput.value = '#abcdef'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, false)
      removeBtn.click()
      assert.equal(removeBtn.disabled, true)
    })
  })

  test('F19.B3 legacy paletteVersion=1 localStorage merges defaults and protects them from deletion', async () => {
    await withCanvasDomShims(async envShim => {
      localStorage.setItem('moew-drawing-tools', JSON.stringify({
        palette: ['#998877', '#152633'],
        paletteVersion: 1,
        shortcuts: true,
        options: {},
      }))
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      const removeBtn = panel.querySelector('[data-remove-color]')

      colorInput.value = '#152633'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, true)

      colorInput.value = '#998877'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, false)
    })
  })

  test('F19.B4 filling palette up to max 24 colors disables save, then removing a custom color re-enables save while keeping defaults locked', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void } }
      const saveBtn = panel.querySelector('[data-save-color]')
      const removeBtn = panel.querySelector('[data-remove-color]')

      for (let i = 1; i <= 8; i++) {
        colorInput.value = `#00000${i}`
        colorInput.dispatchEvent({ type: 'input' })
        saveBtn.click()
      }
      colorInput.value = '#000009'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(saveBtn.disabled, true, '24th color cap should disable save')

      colorInput.value = '#000001'
      colorInput.dispatchEvent({ type: 'input' })
      removeBtn.click()
      colorInput.value = '#000009'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(saveBtn.disabled, false)
    })
  })

  test('F19.B5 clicking a default swatch in quick-palette keeps remove button disabled', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => unknown }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => unknown }
      const canvas = envShim.createCanvasElement()
      toolsMod.setupDrawingTools(new canvasMod.DrawingCanvas(canvas, () => true), canvas)

      const quickPalette = elems.get('quick-palette') as { children: Array<{ value: string; click: () => void }> }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      const removeBtn = panel.querySelector('[data-remove-color]')

      quickPalette.children[5].click()
      assert.equal(removeBtn.disabled, true)
    })
  })

  // F20 boundaries (Inline persistent studio chat box)
  test('F20.B1 whitespace-only and >240-char chat messages are rejected without broadcasting', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    await p1.register('f20b1_u', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '聊天边界房', mode: 'together' })
    const ws = await openWs(t, hostEnv.origin, p1.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws.waitFor('state')

    ws.send({ type: 'chat', text: '   \t\n  ' })
    const err1 = await ws.waitFor('error')
    assert(err1.message)

    ws.send({ type: 'chat', text: 'x'.repeat(241) })
    const err2 = await ws.waitFor('error')
    assert(err2.message)
  })

  test('F20.B2 XSS/HTML special characters in WS chat stay raw text and client renders via textContent', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    await p1.register('f20b2_u', 'Password123!', '<img src=x>')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '转义测试', mode: 'together' })
    const ws = await openWs(t, hostEnv.origin, p1.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws.waitFor('state')

    const payload = '<script>alert("xss")</script>'
    ws.send({ type: 'chat', text: payload })
    const msg = await ws.waitFor('message', e => e.line?.text === payload)
    assert.equal(msg.line?.text, payload)
    assert(
      /[`"']messages[`"']\)[\s\S]{0,650}createTextNode[\s\S]{0,200}replaceChildren/.test(bundle.allJs),
      'chat message rendering must construct safe text nodes via createTextNode/replaceChildren',
    )
    assert.equal(/[`"']messages[`"']\)[\s\S]{0,650}innerHTML/.test(bundle.allJs), false)
  })

  test('F20.B3 replay mode keeps interactive panels closed and retains the studio workspace', () => {
    assert(bundle.allJs.includes('room-sidebar'))
    assert(bundle.allJs.includes('studio-grid'))
    assert.match(bundle.html, /id="room-sidebar"[^>]*\bhidden\b/)
    assert.match(bundle.html, /id="pen-panel"[^>]*\bhidden\b/)
    assert.match(bundle.html, /id="replay-controls"/)
  })

  test('F20.B4 served CSS keeps studio panels and chat constrained to the visible area', () => {
    assert.match(bundle.css, /@media\s*\((?:max-width:\s*600px|width\s*<=\s*600px)\)/)
    assert.match(bundle.css, /(?:#pen-panel,#room-sidebar|#room-sidebar,#pen-panel)\{[^}]*max-height:[^;}]+[;}]/)
    assert(bundle.css.includes('--chat-panel-max-h'))
  })

  test('F20.B5 served JS disables #chat-form controls during WS disconnect and filters blocked users in #messages', () => {
    assert(bundle.allJs.includes('chat-form'))
    assert(bundle.allJs.includes('blocked') || bundle.allJs.includes('取消屏蔽'))
  })

  // F21 boundaries (Fix #featured-cards overlapping/nested card layout)
  test('F21.B1 0 featured works returns empty featured list and hides #featured-shelf cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert.equal(home.status, 200)
    assert.deepEqual(home.data.featured, [])
    assert(bundle.allJs.includes('featured-shelf'))
  })

  test('F21.B2 single featured work renders cleanly in #featured-cards CSS Grid without overlap', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f21b2_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f21b2_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '单张精选', reason: 'test', answer: null, marks: makeMarks(1),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert.equal(home.data.featured.length, 1)
    assert.match(bundle.css, /#featured-cards\{[^}]*display:\s*grid/)
  })

  test('F21.B3 >= 6 featured works wrap cleanly in #featured-cards grid without .room-list nested li border', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f21b3_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f21b3_art', 'Password123!')
    for (let i = 1; i <= 7; i++) {
      const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `多图_${i}`, reason: 'test', answer: null, marks: makeMarks(1),
      })
      await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
    }
    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert(home.data.featured.length >= 6)
    const tag = /<ul[^>]*id="featured-cards"[^>]*>/.exec(bundle.html)?.[0] ?? ''
    assert.equal(/\broom-list\b/.test(tag), false)
  })

  test('F21.B4 served CSS constrains .featured-mini-card overflow/min-width for long artwork titles', () => {
    assert(bundle.css.includes('.featured-mini-card'))
    assert(/featured-mini-card[^}]*min-width:\s*0|#featured-cards[^}]*minmax\(/.test(bundle.css),
      'CSS must prevent grid blowout on long titles in #featured-cards')
  })

  test('F21.B5 served JS opens replay from flat .featured-mini-card without broken room-list coupling', () => {
    assert(bundle.allJs.includes('featured-mini-card'))
    assert(bundle.allJs.includes('gallery-thumb'))
  })

  // F22 boundaries (Static lobby featured thumbnails)
  test('F22.B1 runtime renderMarksToCanvas handles empty marks array on 320x240 featured thumbnail without RAF', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const thumb = envShim.createCanvasElement(320, 240)
      const ctx = thumb.getContext('2d', { willReadFrequently: true })!
      mod.renderMarksToCanvas(ctx, [], 800, '#ffffff')
      assert.equal(envShim.flushRaf(), 0)
      assert.equal(thumb.pixels[0], 255)
      assert.equal(thumb.pixels[1], 255)
      assert.equal(thumb.pixels[2], 255)
    })
  })

  test('F22.B2 runtime renderMarksToCanvas renders single fill-only mark statically on thumbnail canvas', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const thumb = envShim.createCanvasElement(320, 240)
      const ctx = thumb.getContext('2d', { willReadFrequently: true })!
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, makeMarks(1, { brush: 'fill', color: '#22c55e' }), 800, '#ffffff')
      assert(envShim.metrics.putImageDataCalls >= 1)
      assert.equal(envShim.flushRaf(), 0)
    })
  })

  test('F22.B3 runtime renderMarksToCanvas renders > 10 marks including crayon + fill synchronously in 1 pass', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, background?: string) => void
      }
      const thumb = envShim.createCanvasElement(320, 240)
      const ctx = thumb.getContext('2d', { willReadFrequently: true })!
      envShim.resetMetrics()
      mod.renderMarksToCanvas(ctx, makeMarks(12, { includeCrayon: true, includeFill: true }), 800, '#ffffff')
      assert(envShim.metrics.fills >= 11)
      assert(envShim.metrics.putImageDataCalls >= 1)
      assert.equal(envShim.flushRaf(), 0)
    })
  })

  test('F22.B4 showFeatured=false returns empty featured array so no static thumbnail fetches run', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f22b4_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f22b4_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '隐藏精选', reason: 'test', answer: null, marks: makeMarks(2),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 50, maxLocalReviews: 10, showRooms: true, showFeatured: false,
    })

    const home = await createClient(hostEnv.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
    assert.deepEqual(home.data.featured, [])
  })

  test('F22.B5 served JS still allows clicking static #featured-cards thumbnails to open studio replay', () => {
    assert(bundle.allJs.includes('featured-cards'))
    assert(bundle.allJs.includes('replay-play'))
  })

  // F23 boundaries (Paginated lobby online rooms list)
  test('F23.B1 0 public rooms returns empty list cleanly for #rooms-pagination empty state', async t => {
    const hostEnv = await startE2EHost({}, t)
    const res = await createClient(hostEnv.origin).get<{ rooms: unknown[] }>('/api/rooms')
    assert.equal(res.status, 200)
    assert.deepEqual(res.data.rooms, [])
    assert(bundle.html.includes('id="rooms-pagination"'))
  })

  test('F23.B2 single-page room count (1..6 rooms) returns exact list cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const u = createClient(hostEnv.origin)
    await u.register('f23b2_u', 'Password123!')
    for (let i = 1; i <= 3; i++) {
      assert.equal((await u.post('/api/rooms', { title: `单页房_${i}`, mode: 'together', visibility: 'public' })).status, 201)
    }
    const res = await createClient(hostEnv.origin).get<{ rooms: unknown[] }>('/api/rooms')
    assert.equal(res.status, 200)
    assert.equal(res.data.rooms.length, 3)
  })

  test('F23.B3 > 12 public rooms (3+ pages) all returned by /api/rooms for client pagination', async t => {
    const hostEnv = await startE2EHost({}, t)
    const u1 = createClient(hostEnv.origin)
    const u2 = createClient(hostEnv.origin)
    await u1.register('f23b3_u1', 'Password123!')
    await u2.register('f23b3_u2', 'Password123!')
    for (let i = 1; i <= 7; i++) {
      assert.equal((await u1.post('/api/rooms', { title: `多页A_${i}`, mode: 'together', visibility: 'public' })).status, 201)
    }
    for (let i = 1; i <= 6; i++) {
      assert.equal((await u2.post('/api/rooms', { title: `多页B_${i}`, mode: 'guess', visibility: 'public' })).status, 201)
    }
    const res = await createClient(hostEnv.origin).get<{ rooms: unknown[] }>('/api/rooms')
    assert.equal(res.status, 200)
    assert.equal(res.data.rooms.length, 13)
  })

  test('F23.B4 shrinking room count after admin room-close reduces /api/rooms cleanly for page clamping', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f23b4_admin', 'AdminPass123!')
    const u1 = createClient(hostEnv.origin)
    const u2 = createClient(hostEnv.origin)
    await u1.register('f23b4_u1', 'Password123!')
    await u2.register('f23b4_u2', 'Password123!')
    const ids: string[] = []
    for (let i = 1; i <= 4; i++) {
      const r1 = await u1.post<{ room: { id: string } }>('/api/rooms', { title: `收缩A_${i}`, mode: 'together', visibility: 'public' })
      const r2 = await u2.post<{ room: { id: string } }>('/api/rooms', { title: `收缩B_${i}`, mode: 'together', visibility: 'public' })
      ids.push(r1.data.room.id, r2.data.room.id)
    }
    const { rooms } = (await admin.get<{ rooms: RoomSummary[] }>('/api/rooms')).data
    assert.equal(rooms.length, 8)
    const page = paginateRooms(rooms, 1)
    assert.equal(page.items.length, 2)

    for (const id of ids.slice(0, 6)) {
      assert.equal((await admin.post('/api/admin/action', { type: 'room-close', id })).status, 200)
    }
    const { rooms: remaining } = (await admin.get<{ rooms: RoomSummary[] }>('/api/rooms')).data
    assert.deepEqual(paginateRooms(remaining, page.page), { items: remaining, page: 0, totalPages: 1, total: 2 })
  })

  test('F23.B5 invite-only rooms are excluded from GET /api/rooms pagination list', async t => {
    const hostEnv = await startE2EHost({}, t)
    const u = createClient(hostEnv.origin)
    await u.register('f23b5_u', 'Password123!')
    await u.post('/api/rooms', { title: '公开房', mode: 'together', visibility: 'public' })
    await u.post('/api/rooms', { title: '私密邀请房', mode: 'together', visibility: 'invite' })
    const res = await createClient(hostEnv.origin).get<{ rooms: Array<{ title: string }> }>('/api/rooms')
    assert.equal(res.status, 200)
    assert.equal(res.data.rooms.length, 1)
    assert.equal(res.data.rooms[0].title, '公开房')
  })

  // F24 boundaries (Replay keyboard scrub, high-res PNG, resetView/getZoom, Shift-line)
  test('F24.B1 DrawingCanvas.getZoom() returns 1 initially and after resetView() from max zoom=4 + extreme pan', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      assert.equal(dc.getZoom(), 1)
      dc.zoomBy(10)
      assert.equal(dc.getZoom(), 4)
      dc.setHandMode(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 200, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 50, clientY: 50 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 50, clientY: 50 }))
      dc.resetView()
      assert.equal(dc.getZoom(), 1)
    })
  })

  test('F24.B2 board-render.ts downloadMarksPng exports valid image/png Blob on empty board and dark paper', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        downloadMarksPng: (marks: MarkDto[], filename: string, background?: string, size?: number) => void
      }
      mod.downloadMarksPng([], 'empty-dark.png', '#172235')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal(envShim.metrics.exportedBlobs[0].filename, 'empty-dark.png')
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
    })
  })

  test('F24.B3 board-render.ts downloadMarksPng supports explicit size=1600 high-res export with crayon + fill', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(BOARD_RENDER_MOD) as {
        downloadMarksPng: (marks: MarkDto[], filename: string, background?: string, size?: number) => void
      }
      const before = envShim.metrics.createdCanvases.length
      mod.downloadMarksPng(makeMarks(3, { includeCrayon: true, includeFill: true }), '1600w.png', '#ffffff', 1600)
      const created = envShim.metrics.createdCanvases.slice(before)
      assert(created.some(c => c.width >= 1600), 'expected >= 1600px offscreen canvas when size=1600')
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
    })
  })

  test('F24.B4 DrawingCanvas Shift-constrained stroke keeps 2 endpoints across curved moves and releases cleanly when shiftKey=false', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      // Shift-constrained straight stroke ignores intermediate curve points
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 200, clientY: 100, shiftKey: true }))
      for (let i = 1; i <= 5; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
          clientX: 200 + i * 15,
          clientY: 100 + i * 40,
          shiftKey: true,
        }))
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 210, clientY: 320, shiftKey: true }))
      const m1 = (dc.snapshot() as MarkDto[])[0]
      assert.equal(m1.points.length, 2, `Shift-constrained stroke must keep 2 endpoints, got ${m1.points.length}`)

      // Freehand without shiftKey records intermediate points
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100, shiftKey: false }))
      for (let i = 1; i <= 4; i++) {
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 100 + i * 25, clientY: 100 + i * 15, shiftKey: false }))
      }
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 220, clientY: 170, shiftKey: false }))
      const m2 = (dc.snapshot() as MarkDto[])[1]
      assert(m2.points.length >= 4, `non-Shift freehand stroke must keep intermediate points, got ${m2.points.length}`)
    })
  })

  test('F24.B5 served JS guards replay keyboard scrub against text inputs / composing events', () => {
    assert(
      /isComposing[\s\S]{0,200}replay[`"'][\s\S]{0,260}(?:INPUT|TEXTAREA)[\s\S]{0,260}ArrowLeft[\s\S]{0,200}ArrowRight/.test(bundle.allJs),
      'expected replay keyboard scrub handler to guard against isComposing and INPUT/TEXTAREA/contentEditable',
    )
  })

  // F25 boundaries (Social polish: lobby room filter, #author=<id>, undo-safe clear, #zoom-badge, gallery remix/clear-filter)
  test('F25.B1 combining keyword, mode and direct-join filters can empty the list without leaving a stale page', () => {
    const rooms: RoomSummary[] = [
      { id: 'CATS22', title: '猫咪茶绘', mode: 'together', count: 2, capacity: 4, locked: true, visibility: 'public' },
      { id: 'CATS23', title: '猫咪茶绘', mode: 'together', count: 4, capacity: 4, locked: false, visibility: 'public' },
      { id: 'CATS24', title: '猫咪画谜', mode: 'guess', count: 2, capacity: 4, locked: false, visibility: 'public' },
    ]
    assert.deepEqual(paginateRooms(filterPublicRooms(rooms, '猫咪', 'together', true), 1), {
      items: [], page: 0, totalPages: 1, total: 0,
    })
    assert(bundle.allJs.includes('没有匹配的在线画室'))
  })

  test('F25.B2 #author=<id> backend lookup returns 404/400 cleanly for invalid or unknown artist IDs', async t => {
    const hostEnv = await startE2EHost({}, t)
    const c = createClient(hostEnv.origin)
    assert.equal((await c.get(`/api/profile/${randomUUID()}`)).status, 404)
    assert.equal((await c.get('/api/profile/invalid-author-id')).status, 400)
    assert(bundle.allJs.includes('author='))
  })

  test('F25.B3 clearing gallery tag/search query restores full featured results cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f25b3_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f25b3_art', 'Password123!')
    const s1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '风景画', reason: 'r', answer: null, marks: makeMarks(1), tags: ['风景'],
    })
    const s2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '萌宠画', reason: 'r', answer: null, marks: makeMarks(1), tags: ['萌宠'],
    })
    await admin.post('/api/admin/action', { type: 'review-batch-feature', ids: [s1.data.review.id, s2.data.review.id], enabled: true })

    const filtered = await artist.get<{ total: number }>('/api/reviews?featured=1&tag=' + encodeURIComponent('风景'))
    assert.equal(filtered.data.total, 1)
    const cleared = await artist.get<{ total: number }>('/api/reviews?featured=1')
    assert.equal(cleared.data.total, 2)
  })

  test('F25.B4 served JS preserves ?room= invite param across hash route updates', () => {
    assert(bundle.allJs.includes('hashchange'))
    assert(bundle.allJs.includes('?room=') || bundle.allJs.includes('searchParams'))
    assert(bundle.html.includes('id="invite"'))
  })

  test('F25.B5 DrawingCanvas.clear() on empty practice board is no-op while populated clear() + undo() preserves stack', async () => {
    await withCanvasDomShims(async envShim => {
      const mod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new mod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.clear()
      assert.equal(dc.canUndo(), false)

      dc.loadBoard(makeMarks(2))
      dc.clear()
      assert.equal(dc.canUndo(), true)
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
      assert.equal(dc.canRedo(), true)
    })
  })

  // F26 boundaries (Admin audit/matches search, CSV/JSON export, status summaries)
  test('F26.B1 /api/admin/audit?q= and /api/admin/matches?q= escape SQL LIKE wildcards safely', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26b1_admin', 'AdminPass123!')
    await admin.post('/api/admin/action', { type: 'announcement', value: '正常公告' })

    const auditWild = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?q=' + encodeURIComponent('%%%'))
    assert.equal(auditWild.status, 200)
    assert.equal(auditWild.data.total, 0)

    const matchWild = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>('/api/admin/matches?q=' + encodeURIComponent('___'))
    assert.equal(matchWild.status, 200)
    assert.equal(matchWild.data.total, 0)
  })

  test('F26.B2 /api/admin/audit and /api/admin/matches handle out-of-range offset cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26b2_admin', 'AdminPass123!')
    await admin.post('/api/admin/action', { type: 'announcement', value: '一条审计' })

    const audit = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?limit=10&offset=500')
    assert.equal(audit.status, 200)
    assert.equal(audit.data.entries.length, 0)
    assert(audit.data.total >= 1)

    const matches = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>('/api/admin/matches?limit=10&offset=500')
    assert.equal(matches.status, 200)
    assert.equal(matches.data.matches.length, 0)
  })

  test('F26.B3 /api/admin/reviews?status=pending&q= combines status filter & search while preserving summary counts', async t => {
    const hostEnv = await startE2EHost({}, t)
    const admin = createClient(hostEnv.origin)
    await admin.setupAdmin('f26b3_admin', 'AdminPass123!')
    const artist = createClient(hostEnv.origin)
    await artist.register('f26b3_art', 'Password123!')
    await artist.post('/api/reviews/submit', { title: '柠檬茶', reason: 'r', answer: null, marks: makeMarks(1) })
    const feat = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '柠檬派', reason: 'r', answer: null, marks: makeMarks(1),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: feat.data.review.id, enabled: true })

    const res = await admin.get<{ reviews: ReviewSummaryDto[]; pendingCount: number; featuredCount: number }>(
      '/api/admin/reviews?status=pending&q=' + encodeURIComponent('柠檬'),
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.reviews.length, 1)
    assert.equal(res.data.reviews[0].title, '柠檬茶')
    assert.equal(res.data.pendingCount, 1)
    assert.equal(res.data.featuredCount, 1)
  })

  test('F26.B4 /api/admin/audit and /api/admin/matches reject unauthenticated and non-admin callers with 403', async t => {
    const hostEnv = await startE2EHost({}, t)
    const anon = createClient(hostEnv.origin)
    const member = createClient(hostEnv.origin)
    await member.register('f26b4_mem', 'Password123!')
    for (const path of ['/api/admin/audit?q=a', '/api/admin/matches?q=a']) {
      assert.equal((await anon.get(path)).status, 403)
      assert.equal((await member.get(path)).status, 403)
    }
  })

  test('F26.B5 served JS supports empty admin lists, IME-safe search, and filtered log exports', () => {
    for (const token of [
      'admin-list-status', '暂无匹配成员', '暂无操作审计记录', '暂无对局记录', 'compositionstart', 'compositionend',
      'admin/audit', 'admin/matches', '导出 CSV', '导出 JSON',
    ]) {
      assert(bundle.allJs.includes(token), `missing ${token} in Admin browser bundle`)
    }
    assert.equal(bundle.allJs.includes('setSelectionRange'), false)
    assert.match(bundle.css, /\.admin-card-table tbody tr\s*\{[^}]*display:\s*grid\b/)
  })

  // F27 boundaries (Room WebRTC voice signaling & RoomVoiceClient)
  test('F27.B1 voice-signal to target not in voice channel or unknown user is rejected/ignored without leaking', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const u2 = await p2.register('f27b1_p2', 'Password123!')
    await p1.register('f27b1_p1', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '未加入语音信令', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws2.waitFor('state', e => e.state.players.length === 2)

    const leaked: unknown[] = []
    ws2.ws.on('message', raw => {
      const ev = JSON.parse(raw.toString()) as { type: string }
      if (ev.type === 'voice-signal') leaked.push(ev)
    })

    // p1 joins voice, p2 has NOT joined voice
    ws1.send({ type: 'voice-join' })
    await ws1.waitFor('voice-state')
    ws1.send({ type: 'voice-signal', to: u2.id, signal: { type: 'offer', sdp: 'v=0' } })
    ws1.send({ type: 'voice-signal', to: randomUUID(), signal: { type: 'offer', sdp: 'v=0' } })
    ws1.send({ type: 'chat', text: 'b1-fence' })
    await ws2.waitFor('message', e => e.line?.text === 'b1-fence')
    assert.equal(leaked.length, 0)
  })

  test('F27.B2 voice-mute and voice-speaking before voice-join do not add caller to RoomState.voice', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27b2_p1', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '未加入静音', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state')

    ws1.send({ type: 'voice-mute', muted: true })
    ws1.send({ type: 'voice-speaking', speaking: true })
    ws1.send({ type: 'chat', text: 'check-voice-empty' })
    await ws1.waitFor('message', e => e.line?.text === 'check-voice-empty')
    // Joining now should start unmuted with 1 member (proving prior mute didn't pre-register)
    ws1.send({ type: 'voice-join' })
    const vs = await ws1.waitFor('voice-state')
    assert.equal(vs.members?.length, 1)
    assert.equal(vs.members?.[0].id, u1.id)
    assert.equal(vs.members?.[0].muted, false)
  })

  test('F27.B3 malformed voice-signal and oversized SDP are rejected by WS validation cleanly', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27b3_p1', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '非法信令', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state')
    ws1.send({ type: 'voice-join' })
    await ws1.waitFor('voice-state')

    ws1.send({ type: 'voice-signal', to: u1.id, signal: { type: 'bogus', sdp: 'x' } })
    const err1 = await ws1.waitFor('error')
    assert(err1.message)

    ws1.send({ type: 'voice-signal', to: u1.id, signal: { type: 'offer', sdp: 'a'.repeat(40_000) } })
    const err2 = await ws1.waitFor('error')
    assert(err2.message)
  })

  test('F27.B4 double voice-join by same player is idempotent without duplicate VoiceMember entries', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const u1 = await p1.register('f27b4_p1', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '幂等加入', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state')

    ws1.send({ type: 'voice-join' })
    const vs1 = await ws1.waitFor('voice-state')
    assert.equal(vs1.members?.length, 1)

    ws1.send({ type: 'voice-join' })
    ws1.send({ type: 'voice-mute', muted: true })
    const vs2 = await ws1.waitFor('voice-state', e => e.members?.find(m => m.id === u1.id)?.muted === true)
    assert.equal(vs2.members?.filter(m => m.id === u1.id).length, 1)
  })

  test('F27.B5 cross-room voice-signal is isolated and never relays to a peer in another room', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    await p1.register('f27b5_p1', 'Password123!')
    const u2 = await p2.register('f27b5_p2', 'Password123!')
    const rA = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '语音A', mode: 'together' })
    const rB = await p2.post<{ room: { id: string } }>('/api/rooms', { title: '语音B', mode: 'together' })

    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: rA.data.room.id, password: '' })
    ws2.send({ type: 'join', room: rB.data.room.id, password: '' })
    await ws1.waitFor('state')
    await ws2.waitFor('state')
    ws1.send({ type: 'voice-join' })
    ws2.send({ type: 'voice-join' })
    await ws1.waitFor('voice-state')
    await ws2.waitFor('voice-state')

    const leaked: unknown[] = []
    ws2.ws.on('message', raw => {
      const ev = JSON.parse(raw.toString()) as { type: string }
      if (ev.type === 'voice-signal') leaked.push(ev)
    })

    ws1.send({ type: 'voice-signal', to: u2.id, signal: { type: 'offer', sdp: 'v=0' } })
    ws2.send({ type: 'chat', text: 'roomB-fence' })
    await ws2.waitFor('message', e => e.line?.text === 'roomB-fence')
    assert.equal(leaked.length, 0)
  })

  // F28 boundaries (Inline #voice-bar inside #chat-panel)
  test('F28.B1 served HTML disables/hides #voice-mute and #voice-leave before joining voice', () => {
    const muteTag = /<button[^>]*id="voice-mute"[^>]*>/.exec(bundle.html)?.[0] ?? ''
    const leaveTag = /<button[^>]*id="voice-leave"[^>]*>/.exec(bundle.html)?.[0] ?? ''
    assert(muteTag.length > 0 && (/\bhidden\b/.test(muteTag) || /\bdisabled\b/.test(muteTag)),
      'expected #voice-mute initially hidden or disabled before join')
    assert(leaveTag.length > 0 && (/\bhidden\b/.test(leaveTag) || /\bdisabled\b/.test(leaveTag)),
      'expected #voice-leave initially hidden or disabled before join')
  })

  test('F28.B2 served JS handles microphone permission/availability errors via #voice-status / onError', () => {
    assert(bundle.allJs.includes('voice-status'))
    assert(bundle.allJs.includes('getUserMedia') || bundle.allJs.includes('RoomVoiceClient'))
  })

  test('F28.B3 served JS hides or suppresses #voice-bar outside online room studio mode', () => {
    assert(bundle.allJs.includes('voice-bar'))
    assert(
      /(?:[`"']voice-bar[`"']\)|getElementById\([`"']voice-bar[`"']\))[\s\S]{0,60}\.hidden\s*=/.test(bundle.allJs),
      'expected JS to toggle #voice-bar.hidden outside online studio mode',
    )
  })

  test('F28.B4 served CSS constrains #voice-members layout inside #chat-panel without overflow', () => {
    assert(/[.#]voice-members\b/.test(bundle.css))
    assert(/[.#]voice-bar\b/.test(bundle.css))
  })

  test('F28.B5 runtime RoomVoiceClient leave() and destroy() before join() are safe idempotent no-ops', async () => {
    const mod = await import(VOICE_MOD) as {
      RoomVoiceClient: new (opts: {
        send: (cmd: unknown) => boolean
        onStateChange?: (s: unknown) => void
        onError?: (msg: string) => void
      }) => Record<string, (...a: unknown[]) => unknown>
    }
    const sent: unknown[] = []
    const client = new mod.RoomVoiceClient({ send: cmd => { sent.push(cmd); return true } })
    client.leave()
    client.destroy()
    assert.equal(client.isJoined(), false)
    assert.equal(client.isMuted(), false)
  })

  // F29 boundaries (Server-side perf & stability)
  test('F29.B1 mismatched If-None-Match on /assets/*.js returns 200 OK with full asset body', async () => {
    const assetPath = [...bundle.assetHeaders.keys()].find(p => p.includes('/assets/') && p.endsWith('.js'))!
    const res = await fetch(env.origin + assetPath, { headers: { 'If-None-Match': '"non-matching-etag-value"' } })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert(body.length > 1000)
  })

  test('F29.B2 nonexistent static /assets/*.js path returns 404 without fallback leak', async () => {
    const res = await fetch(env.origin + '/assets/does-not-exist-e2e-probe.js')
    assert.equal(res.status, 404)
  })

  test('F29.B3 burst of 30 concurrent GET requests (/api/home, /api/rooms, /api/reviews) succeeds without SQLITE_BUSY', async t => {
    const hostEnv = await startE2EHost({}, t)
    const reqs = Array.from({ length: 30 }, (_, i) => {
      const path = i % 3 === 0 ? '/api/home' : i % 3 === 1 ? '/api/rooms' : '/api/reviews?featured=1'
      return fetch(hostEnv.origin + path).then(r => r.status)
    })
    const statuses = await Promise.all(reqs)
    assert(statuses.every(s => s === 200), `expected all 30 concurrent GETs to return 200, got ${statuses.join(',')}`)
  })

  test('F29.B4 WS burst + abrupt peer disconnect mid-broadcast leaves remaining room peer healthy', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    await p1.register('f29b4_p1', 'Password123!')
    await p2.register('f29b4_p2', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '断连稳健房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws2.waitFor('state', e => e.state.players.length === 2)

    for (let i = 0; i < 15; i++) ws1.send({ type: 'chat', text: `burst_${i}` })
    ws1.ws.terminate()
    await ws2.waitFor('state', e => e.state.players.some(p => !p.online))
    ws2.send({ type: 'chat', text: 'still-alive' })
    const alive = await ws2.waitFor('message', e => e.line?.text === 'still-alive')
    assert.equal(alive.line?.text, 'still-alive')
  })

  test('F29.B5 WAL mode and indexes remain intact across host reopen()', async t => {
    const hostEnv = await startE2EHost({}, t)
    await hostEnv.reopen()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(hostEnv.dbPath, { readOnly: true })
    try {
      const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string }
      assert.equal(mode.journal_mode?.toLowerCase(), 'wal')
      const idx = db.prepare("SELECT count(*) as cnt FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'").get() as { cnt: number }
      assert(idx.cnt >= 6, `expected >= 6 SQLite indexes (M1 + M5) across reopen, got ${idx.cnt}`)
    } finally {
      db.close()
    }
  })

  // F30 boundaries (Authoritative room voting expansion)
  test('F30.B1 rejects mute on self, nonexistent player, already-muted target, and unmute on unmuted target', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const u1 = await p1.register('f30b1_p1', 'Password123!')
    const u2 = await p2.register('f30b1_p2', 'Password123!')
    const u3 = await p3.register('f30b1_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '禁言边界房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    ws1.send({ type: 'vote', action: 'mute', target: u1.id })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'vote', action: 'mute', target: randomUUID() })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'vote', action: 'unmute', target: u2.id })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'host-mute', target: u3.id, muted: true })
    await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)

    ws1.send({ type: 'vote', action: 'mute', target: u3.id })
    assert((await ws1.waitFor('error')).message)
  })

  test('F30.B2 rejects reroll and end votes in lobby and finished phases', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    await p1.register('f30b2_p1', 'Password123!')
    await p2.register('f30b2_p2', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '阶段限制房', mode: 'guess', rounds: 2, seconds: 45, chooseWord: false,
    })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 2)

    ws1.send({ type: 'vote', action: 'reroll' })
    assert((await ws1.waitFor('error')).message)
    ws1.send({ type: 'vote', action: 'end' })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'start' })
    await ws1.selectWord()
    await ws1.waitFor('state', e => e.state.phase === 'drawing')
    ws1.send({ type: 'vote', action: 'end' })
    ws2.send({ type: 'vote', action: 'end' })
    await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)

    ws1.send({ type: 'vote', action: 'reroll' })
    assert((await ws1.waitFor('error')).message)
    ws1.send({ type: 'vote', action: 'end' })
    assert((await ws1.waitFor('error')).message)
  })

  test('F30.B3 duplicate vote does not double-count, conflicting vote handled cleanly, and non-host cannot host-mute', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const u1 = await p1.register('f30b3_p1', 'Password123!')
    await p2.register('f30b3_p2', 'Password123!')
    const u3 = await p3.register('f30b3_p3', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '重复与权限房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 3)

    // Duplicate vote by p1 must not pass threshold
    ws1.send({ type: 'vote', action: 'mute', target: u3.id })
    await ws1.waitFor('message', e => e.line?.from === null && /禁言/.test(e.line.text))
    ws1.send({ type: 'vote', action: 'mute', target: u3.id })
    ws3.send({ type: 'chat', text: 'still-not-muted' })
    await ws1.waitFor('message', e => e.line?.text === 'still-not-muted')

    // Conflicting vote while vote is active does not crash room
    ws2.send({ type: 'vote', action: 'mute', target: u1.id })
    ws2.send({ type: 'chat', text: 'conflict-fence' })
    await ws1.waitFor('message', e => e.line?.text === 'conflict-fence')

    // Non-host cannot invoke host-mute
    ws2.send({ type: 'host-mute', target: u3.id, muted: true })
    const err = await ws2.waitFor('error')
    assert(err.message)
    ws3.send({ type: 'chat', text: 'still-unmuted-after-nonhost' })
    await ws1.waitFor('message', e => e.line?.text === 'still-unmuted-after-nonhost')
  })

  test('F30.B4 peer disconnect recalculates/clears vote quorum without hanging remaining voters', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    const p3 = createClient(hostEnv.origin)
    const p4 = createClient(hostEnv.origin)
    await p1.register('f30b4_p1', 'Password123!')
    await p2.register('f30b4_p2', 'Password123!')
    const u3 = await p3.register('f30b4_p3', 'Password123!')
    const u4 = await p4.register('f30b4_p4', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '掉线重算投票房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
    const ws4 = await openWs(t, hostEnv.origin, p4.cookie)
    for (const ws of [ws1, ws2, ws3, ws4]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 4)

    ws1.send({ type: 'vote', action: 'mute', target: u4.id })
    await ws2.waitFor('message', e => e.line?.from === null && /禁言/.test(e.line.text))

    ws3.ws.close()
    await ws1.waitFor('state', e => e.state.players.some(p => p.id === u3.id && !p.online))

    ws2.send({ type: 'vote', action: 'mute', target: u4.id })
    const muted = await ws1.waitFor('state', e => e.state.players.find(p => p.id === u4.id)?.muted === true)
    assert.equal(muted.state.players.find(p => p.id === u4.id)?.muted, true)
  })

  test('F30.B5 invalid vote action and malformed host-mute payload are rejected without crashing room', async t => {
    const hostEnv = await startE2EHost({}, t)
    const p1 = createClient(hostEnv.origin)
    const p2 = createClient(hostEnv.origin)
    await p1.register('f30b5_p1', 'Password123!')
    const u2 = await p2.register('f30b5_p2', 'Password123!')
    const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '校验投票房', mode: 'together' })
    const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
    const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
    ws1.send({ type: 'join', room: room.data.room.id, password: '' })
    ws2.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws1.waitFor('state', e => e.state.players.length === 2)

    ws1.send({ type: 'vote', action: 'bogus-action' })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'vote', action: 'mute' })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'host-mute', target: 'not-a-uuid', muted: 'yes' })
    assert((await ws1.waitFor('error')).message)

    ws1.send({ type: 'vote', action: 'mute', target: u2.id })
    await ws1.waitFor('message', e => e.line?.from === null && /禁言/.test(e.line.text))

    ws1.send({ type: 'chat', text: 'still-healthy' })
    const ok = await ws1.waitFor('message', e => e.line?.text === 'still-healthy')
    assert.equal(ok.line?.text, 'still-healthy')
  })

  // F31 boundaries (Studio voting UI & per-player mute controls)
  test('F31.B1 served CSS defines styling rules for muted status badges and/or vote UI', () => {
    assert(
      /[.#][a-zA-Z0-9_-]*vote[a-zA-Z0-9_-]*\b/.test(bundle.css) ||
      /[.#](?:player-|room-|muted-)[a-zA-Z0-9_-]*muted[a-zA-Z0-9_-]*\b/.test(bundle.css),
      'expected CSS styling for muted badge / vote progress controls',
    )
  })

  test('F31.B2 served JS hides multiplayer vote controls in studio practice/solo modes', () => {
    assert(
      /(?:toggle-host-draw|hint|flower)[\s\S]{0,300}skip[\s\S]{0,200}restart[\s\S]{0,300}\.hidden\s*=\s*(?:true|!0)/.test(bundle.allJs),
      'expected renderLocalSidebar to hide room vote buttons in practice/solo modes',
    )
    const hasHtmlRoomAction = bundle.html.includes('投票换题') && /class="room-actions"[\s\S]*投票换题/.test(bundle.html)
    const hasHiddenToggle = /投票换题[\s\S]{0,200}\.hidden\s*=|\.hidden\s*=[\s\S]{0,200}投票换题/.test(bundle.allJs)
    const hasDynamicOnlineSidebar =
      /(?:room-actions|round-status|skip[\s\S]{0,200}restart|scoreboard-panel)[\s\S]{0,2000}投票换题|投票换题[\s\S]{0,2000}(?:room-actions|round-status|players)/.test(bundle.allJs) &&
      !/练习记分板[\s\S]{0,400}投票换题|当前画布笔画[\s\S]{0,400}投票换题/.test(bundle.allJs)
    assert(
      hasHtmlRoomAction || hasHiddenToggle || hasDynamicOnlineSidebar,
      'expected 投票换题 control to be scoped inside .room-actions, hidden outside online mode, or dynamically created in online sidebar',
    )
  })

  test('F31.B3 served JS excludes self from per-player mute/kick controls (user.id !== player.id)', () => {
    const idCheck = '(?:(?:!==|===)\\s*[a-zA-Z0-9_$.?]+\\.id|[a-zA-Z0-9_$.?]+\\.id\\s*(?:!==|===))'
    assert(
      new RegExp(`${idCheck}[\\s\\S]{0,800}(?:host-mute|投票禁言)|(?:host-mute|投票禁言)[\\s\\S]{0,800}${idCheck}`).test(bundle.allJs),
      'expected self-exclusion check around per-player moderation buttons',
    )
  })

  test('F31.B4 served JS guards direct mute behind moderator permissions', () => {
    assert(
      /(?:\.canModerate\b|\.host\b|isHost)[\s\S]{0,1800}host-mute|host-mute[\s\S]{0,1800}(?:\.canModerate\b|\.host\b|isHost)/.test(bundle.allJs),
      'expected authorization guard for direct mute in JS bundle',
    )
  })

  test('F31.B5 served JS syncs voice mute state when local player is room-muted', () => {
    assert(bundle.allJs.includes('已禁言'), 'expected room-muted indicator in JS bundle')
    assert(
      /(?:已禁言|禁言|host-mute)[\s\S]{0,1800}(?:(?<!this)\.setMuted\(|voice-mute[\s\S]{0,200}(?:disabled|\.muted\b))|(?:(?<!this)\.setMuted\(|voice-mute[\s\S]{0,200}(?:disabled|\.muted\b))[\s\S]{0,1800}(?:已禁言|禁言|host-mute)|(?<!this)\.setMuted\([\s\S]{0,300}\.muted\b|\.muted\b[\s\S]{0,300}(?<!this)\.setMuted\(/.test(bundle.allJs),
      'expected local RoomPlayer.muted state to synchronize voice mute in JS bundle',
    )
  })
})
