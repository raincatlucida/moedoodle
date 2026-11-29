import assert from 'node:assert/strict'
import { unlinkSync } from 'node:fs'
import { describe, test } from 'node:test'
import {
  createClient,
  fetchServedSite,
  makeLargeMarks,
  makeMarks,
  openWs,
  rawHttpGet,
  seedLegacyDatabase,
  startE2EHost,
  withCanvasDomShims,
  type AdminAuditEntryDto,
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

describe('Tier 4 — Real-World Application Scenarios', () => {
  test('Scenario 1: Artist Onboarding -> Profile & Brush Setup -> >16KB Submit -> Pending Survival Across Solo Auto-Saves -> Withdraw & Re-submit', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s1_admin', 'AdminPass123!')
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 2, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })

    const artist = createClient(env.origin)
    const user = await artist.register('s1_artist', 'Password123!', '新人画师')
    const prof = await artist.post<{ user?: UserSummaryDto; profile: PublicProfileDto }>('/api/profile', {
      name: '小猫画师',
      bio: '专攻蜡笔与填充画风',
      avatarEmoji: '🐱',
      avatarColor: '#ec4899',
      favoriteBrush: 'crayon',
      website: 'https://studio.example.com/cat',
      showOnline: true,
    })
    assert.equal(prof.status, 200)
    assert.equal(prof.data.user?.favoriteBrush, 'crayon')

    const me = await artist.get<{ user: UserSummaryDto }>('/api/me')
    assert.equal(me.data.user.avatarEmoji, '🐱')
    assert.equal(me.data.user.favoriteBrush, 'crayon')

    // Submit >16KB drawing
    const largeMarks = makeLargeMarks(26_000, { owner: user.id, includeCrayon: true, includeFill: true })
    const firstSub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '初稿大作',
      reason: '希望入选精选',
      answer: '彩虹猫',
      marks: largeMarks,
      tags: ['萌宠'],
      mode: 'solo',
    })
    assert.equal(firstSub.status, 201)

    // 5 solo auto-saves exceed maxSoloCloudReviews=2, pending submission must survive
    for (let i = 1; i <= 5; i++) {
      assert.equal((await artist.post('/api/reviews', { title: `练习_${i}`, answer: '草稿', marks: makeMarks(1) })).status, 201)
    }
    assert.equal((await artist.get(`/api/reviews/${firstSub.data.review.id}`)).status, 200)

    // Withdraw via mine=1 + DELETE, then re-submit refined work
    const mine1 = await artist.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?mine=1')
    assert(mine1.data.reviews.some(r => r.id === firstSub.data.review.id && r.submitted === 1))
    assert.equal((await artist.del(`/api/reviews/${firstSub.data.review.id}`)).status, 200)

    const resub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精修大作',
      reason: '修改细节后重投',
      answer: '彩虹猫',
      marks: largeMarks,
      tags: ['萌宠', '动漫'],
      mode: 'solo',
    })
    assert.equal(resub.status, 201)
    const mine2 = await artist.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?mine=1')
    assert(mine2.data.reviews.some(r => r.id === resub.data.review.id && r.submitted === 1))
    assert.equal(mine2.data.reviews.some(r => r.id === firstSub.data.review.id), false)
  })

  test('Scenario 2: Multiplayer Room Lifecycle: Join WS -> Live Rename & Avatar Sync -> Draw & Submit Room Mode -> Match Log Recorded', { timeout: 15_000 }, async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s2_admin', 'AdminPass123!')

    const p1 = createClient(env.origin)
    const p2 = createClient(env.origin)
    const u1 = await p1.register('s2_p1', 'Password123!', '画师一')
    const u2 = await p2.register('s2_p2', 'Password123!', '猜词二')
    await p1.post('/api/profile', { avatarEmoji: '🦊', avatarColor: '#3b82f6', favoriteBrush: 'marker' })
    await p2.post('/api/profile', { avatarEmoji: '🐸', avatarColor: '#10b981', favoriteBrush: 'round' })

    const roomRes = await p1.post<{ room: { id: string } }>('/api/rooms', {
      title: '热闹联机房',
      mode: 'guess',
      rounds: 1,
      seconds: 30,
      chooseWord: false,
    })
    assert.equal(roomRes.status, 201)
    const code = roomRes.data.room.id

    const ws1 = await openWs(t, env.origin, p1.cookie)
    const ws2 = await openWs(t, env.origin, p2.cookie)
    ws1.send({ type: 'join', room: code, password: '' })
    ws2.send({ type: 'join', room: code, password: '' })
    const joinedState = await ws2.waitFor<{ type: 'state'; state: RoomStateDto }>('state', e => e.state.players.length === 2)
    assert.equal(joinedState.state!.players.find(p => p.id === u1.id)?.avatarEmoji, '🦊')
    assert.equal(joinedState.state!.players.find(p => p.id === u2.id)?.avatarEmoji, '🐸')

    // Live rename propagates over WS
    await p1.post('/api/profile', { name: '灵魂画手One' })
    const renamed = await ws2.waitFor<{ type: 'state'; state: RoomStateDto }>(
      'state',
      e => e.state.players.some(p => p.id === u1.id && p.name === '灵魂画手One'),
    )
    assert(renamed)

    // Voice call signaling inside room (F27)
    ws1.send({ type: 'voice-join' })
    ws2.send({ type: 'voice-join' })
    await ws2.waitFor('voice-state', e => (e.members?.length ?? 0) === 2)
    ws1.send({ type: 'voice-signal', to: u2.id, signal: { type: 'offer', sdp: 'v=0\r\n' } })
    const s2Voice = await ws2.waitFor('voice-signal')
    assert.equal(s2Voice.from, u1.id)
    ws1.send({ type: 'voice-mute', muted: true })
    await ws2.waitFor('voice-state', e => e.members?.find(m => m.id === u1.id)?.muted === true)
    ws2.send({ type: 'voice-leave' })
    await ws1.waitFor('voice-state', e => (e.members?.length ?? 0) === 1)

    ws1.send({ type: 'start' })
    await ws1.selectWord()
    const drawState = await ws1.waitFor<{ type: 'state'; state: RoomStateDto }>('state', e => e.state.phase === 'drawing')
    const artistClient = drawState.state!.artist === u1.id ? p1 : p2
    const artistWs = drawState.state!.artist === u1.id ? ws1 : ws2
    const guessWs = drawState.state!.artist === u1.id ? ws2 : ws1
    let answer = drawState.state!.prompt!

    // Room voting & host mute/unmute lifecycle (F30): reroll word + host mute/unmute
    guessWs.send({ type: 'vote', action: 'reroll' })
    artistWs.send({ type: 'vote', action: 'reroll' })
    await artistWs.selectWord(1, 7000)
    const rerolled = await artistWs.waitFor<{ type: 'state'; state: RoomStateDto }>(
      'state',
      e => e.state.phase === 'drawing' && Boolean(e.state.prompt) && e.state.prompt !== answer,
    )
    answer = rerolled.state.prompt!

    ws1.send({ type: 'host-mute', target: u2.id, muted: true })
    await ws1.waitFor('state', e => e.state.players.find(p => p.id === u2.id)?.muted === true)
    ws2.send({ type: 'chat', text: 'should-be-blocked' })
    await ws2.waitFor('error')
    ws1.send({ type: 'host-mute', target: u2.id, muted: false })
    await ws1.waitFor('state', e => {
      const target = e.state.players.find(p => p.id === u2.id)
      return Boolean(target) && !target?.muted
    })

    // Artist draws a stroke in WS room
    const strokeId = crypto.randomUUID()
    artistWs.send({ type: 'begin', id: strokeId, pen: { brush: 'round', color: '#152633', width: 7 }, point: [0.2, 0.2, 0.8] })
    artistWs.send({ type: 'points', id: strokeId, points: [[0.4, 0.4, 0.8], [0.6, 0.5, 0.8]] })
    artistWs.send({ type: 'end', id: strokeId })
    await guessWs.waitFor('end', e => e.id === strokeId)

    // Submit room artwork preserving mode: 'guess'
    const sub = await artistClient.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '猜画精彩回合',
      reason: '神来之笔',
      answer,
      marks: makeMarks(2),
      mode: 'guess',
      tags: ['日常'],
    })
    assert.equal(sub.status, 201)
    assert.equal(sub.data.review.mode, 'guess')

    // Guesser solves -> reveal -> finished -> match log recorded
    guessWs.send({ type: 'chat', text: answer })
    await ws1.waitFor('state', e => e.state.phase === 'reveal')
    await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)

    const matches = await admin.get<{ matches: MatchLogEntryDto[] }>('/api/admin/matches?limit=10')
    assert.equal(matches.status, 200)
    assert(matches.data.matches.some(m => m.roomCode === code && m.completedRounds === 1))
  })

  test('Scenario 3: Moderation & Governance Loop: Submit -> Admin Filters Pending -> Rejects -> Audit Logged -> Resubmit -> Feature -> Gallery & Profile', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s3_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const u = await artist.register('s3_artist', 'Password123!', '投稿作者')

    const v1 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '初版投稿', reason: '请审阅', answer: '帆船', marks: makeMarks(1), tags: ['风景'],
    })
    assert.equal(v1.status, 201)

    const pend = await admin.get<{ reviews: ReviewSummaryDto[]; pendingCount: number }>('/api/admin/reviews?status=pending&q=' + encodeURIComponent('初版'))
    assert.equal(pend.data.pendingCount, 1)
    assert.equal(pend.data.reviews[0].id, v1.data.review.id)

    assert.equal((await admin.post('/api/admin/action', { type: 'review-reject', id: v1.data.review.id })).status, 200)
    const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?q=review-reject')
    assert(audit.data.entries.some(e => e.action === 'review-reject' && e.target === String(v1.data.review.id)))

    // Author updates & resubmits, admin features it
    const v2 = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '精修风景画', reason: '已完善细节', answer: '帆船', marks: makeMarks(3, { includeCrayon: true, includeFill: true }), tags: ['风景'],
    })
    assert.equal((await admin.post('/api/admin/action', { type: 'feature', id: v2.data.review.id, enabled: true })).status, 200)

    const gal = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[] }>(`/api/reviews?featured=1&authorId=${u.id}`)
    assert.equal(gal.data.reviews.length, 1)
    assert.equal(gal.data.reviews[0].id, v2.data.review.id)

    const pub = await createClient(env.origin).get<{ profile: PublicProfileDto }>(`/api/profile/${u.id}`)
    assert.equal(pub.data.profile.featuredCount, 1)
    assert.equal(pub.data.profile.featuredWorks?.[0].id, v2.data.review.id)
  })

  test('Scenario 4: Gallery Discovery -> Replay Inspection -> Remix into Practice -> Zoom/Pan & Touch Draw -> PNG/JSON Export -> Re-import & Submit', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s4_admin', 'AdminPass123!')
    const orig = createClient(env.origin)
    const uOrig = await orig.register('s4_orig', 'Password123!', '原作者')
    const remixer = createClient(env.origin)
    await remixer.register('s4_remixer', 'Password123!', '临摹画师')

    const origMarks = makeMarks(3, { includeCrayon: true, includeFill: true })
    const sub = await orig.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '临摹范本', reason: '欢迎临摹', answer: '灯塔', marks: origMarks, tags: ['风景'],
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    // Discover in gallery & inspect replay detail (incrementing views + liking)
    const found = await remixer.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?featured=1&q=' + encodeURIComponent('临摹范本'))
    assert.equal(found.data.reviews.length, 1)
    const targetId = found.data.reviews[0].id
    const detail = await remixer.get<{ review: ReviewDetailDto }>(`/api/reviews/${targetId}?view=1`)
    assert.equal(detail.data.review.authorId, uOrig.id)
    assert.equal(detail.data.review.marks.length, 3)
    const likeRes = await remixer.post<{ likes: number; liked: boolean }>(`/api/reviews/${targetId}/like`, {})
    assert.equal(likeRes.data.liked, true)

    // Client-side Remix -> Zoom/Pan (O(1)) -> Responsive Touch Draw -> PNG + JSON Roundtrip
    const remixedMarks = await withCanvasDomShims(async envShim => {
      const renderMod = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void
        downloadMarksPng: (m: MarkDto[], f: string, bg?: string) => void
      }
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const boardsMod = await import(LOCAL_BOARDS_MOD) as {
        exportBoard: (m: MarkDto[]) => void
        importBoard: (f: File) => Promise<MarkDto[]>
      }

      // Replay grid / PNG export with unified renderer (renders fill + crayon)
      const replayThumb = envShim.createCanvasElement(320, 240)
      renderMod.renderMarksToCanvas(replayThumb.getContext('2d')!, detail.data.review.marks, 800, '#ffffff')
      renderMod.downloadMarksPng(detail.data.review.marks, '范本.png', 'white')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)

      // Remix into practice DrawingCanvas
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(detail.data.review.marks)
      assert.equal(dc.canUndo(), true)
      envShim.flushRaf()

      // Smooth zoom & pan without re-rasterization
      envShim.resetMetrics()
      dc.zoomBy(1.8)
      dc.setHandMode(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 300, clientY: 300 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 250, clientY: 250 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 250, clientY: 250 }))
      envShim.flushRaf()
      assert.equal(envShim.metrics.pathOps, 0)
      assert.equal(envShim.metrics.getImageDataCalls, 0)

      // Immediate touch stroke with coalesced samples
      dc.setHandMode(false)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 120, clientY: 120 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 220,
        clientY: 180,
        coalesced: [{ clientX: 160, clientY: 140 }, { clientX: 220, clientY: 180 }],
      }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 220, clientY: 180 }))

      const snap = dc.snapshot() as MarkDto[]
      assert.equal(snap.length, 4)
      boardsMod.exportBoard(snap)
      const jsonBlob = envShim.metrics.exportedBlobs.at(-1)!.blob
      return await boardsMod.importBoard(new File([await jsonBlob.text()], 'remix.json', { type: 'application/json' }))
    })

    // Submit re-imported remixed work as new submission
    const newSub = await remixer.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '临摹二创灯塔', reason: '基于范本二次创作', answer: '灯塔', marks: remixedMarks, tags: ['风景'],
    })
    assert.equal(newSub.status, 201)
  })

  test('Scenario 5: Creator Identity Continuity: Legacy Pre-M1 Migration -> Account Rename -> authorId & Modal Accuracy', async t => {
    const env = await startE2EHost({}, t)
    await env.host.close()
    for (const s of ['', '-wal', '-shm']) { try { unlinkSync(env.dbPath + s) } catch { /* ignore */ } }
    seedLegacyDatabase(env.dbPath, [
      { title: '早期精选画作', answer: '蝴蝶', featured: 1, mode: 'solo', author: '初代名字', submitted: 1, tags: ['动漫'] },
    ])
    await env.reopen()

    const admin = createClient(env.origin)
    await admin.setupAdmin('s5_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const u = await artist.register('s5_artist', 'Password123!', '初代名字')

    // New work gets authorId
    const newWork = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '新版联动画作', reason: '精选', answer: '飞鸟', marks: makeMarks(1), tags: ['动漫'],
    })
    await admin.post('/api/admin/action', { type: 'feature', id: newWork.data.review.id, enabled: true })

    // Rename account -> newWork stays linked via authorId; legacy row remains readable in gallery
    await artist.post('/api/profile', { name: '全新笔名V2', avatarEmoji: '🦢' })

    const pub = await artist.get<{ profile: PublicProfileDto }>(`/api/profile/${u.id}`)
    assert.equal(pub.data.profile.name, '全新笔名V2')
    assert(pub.data.profile.featuredWorks?.some(w => w.id === newWork.data.review.id))

    const byAuthorId = await artist.get<{ reviews: ReviewSummaryDto[] }>(`/api/reviews?featured=1&authorId=${u.id}`)
    assert(byAuthorId.data.reviews.some(r => r.id === newWork.data.review.id))

    const allFeatured = await artist.get<{ reviews: ReviewSummaryDto[] }>('/api/reviews?featured=1')
    assert(allFeatured.data.reviews.some(r => r.title === '早期精选画作'))
  })

  test('Scenario 6: Pagination, Multi-Criteria Search & Ranking Flow Across 30+ Works', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s6_admin', 'AdminPass123!')
    const a1 = createClient(env.origin)
    const a2 = createClient(env.origin)
    const a3 = createClient(env.origin)
    const u1 = await a1.register('s6_a1', 'Password123!', '花鸟大师')
    await a2.register('s6_a2', 'Password123!', '水果达人')
    await a3.register('s6_a3', 'Password123!', '日常写生')

    const allIds: number[] = []
    for (const [client, prefix, tag] of [
      [a1, '花鸟', '动漫'],
      [a2, '鲜果', '水果'],
      [a3, '街角', '日常'],
    ] as const) {
      for (let i = 1; i <= 11; i++) {
        const res = await client.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
          title: `${prefix}_${i}`,
          reason: '画廊测试',
          answer: prefix,
          marks: makeMarks(1),
          tags: [tag],
        })
        assert.equal(res.status, 201)
        allIds.push(res.data.review.id)
      }
    }
    assert.equal((await admin.post('/api/admin/action', { type: 'review-batch-feature', ids: allIds, enabled: true })).status, 200)

    // Like & view specific items
    await a1.post(`/api/reviews/${allIds[2]}/like`, {})
    await a2.post(`/api/reviews/${allIds[2]}/like`, {})
    await a3.post(`/api/reviews/${allIds[2]}/like`, {})
    await a1.get(`/api/reviews/${allIds[5]}?view=1`)
    await a1.get(`/api/reviews/${allIds[5]}?view=1`)

    const p1 = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number; hasMore: boolean }>(
      '/api/reviews?featured=1&limit=12&offset=0',
    )
    assert.equal(p1.data.total, 33)
    assert.equal(p1.data.reviews.length, 12)
    assert.equal(p1.data.hasMore, true)

    const p3 = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; hasMore: boolean }>(
      '/api/reviews?featured=1&limit=12&offset=24',
    )
    assert.equal(p3.data.reviews.length, 9)
    assert.equal(p3.data.hasMore, false)

    const filtered = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[]; total: number }>(
      `/api/reviews?featured=1&tag=${encodeURIComponent('动漫')}&q=${encodeURIComponent('花鸟')}&authorId=${u1.id}&sort=likes`,
    )
    assert.equal(filtered.data.total, 11)
    assert.equal(filtered.data.reviews[0].id, allIds[2])

    const byViews = await createClient(env.origin).get<{ reviews: ReviewSummaryDto[] }>(
      '/api/reviews?featured=1&sort=views&limit=3',
    )
    assert.equal(byViews.data.reviews[0].id, allIds[5])
  })

  test('Scenario 7: Admin Observability & User Moderation Flow: Search Users, Ban/Unban, Words, Review Filter & Audit/Matches', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('s7_admin', 'AdminPass123!')
    const member = createClient(env.origin)
    const mUser = await member.register('s7_member', 'Password123!', '违规观察户')

    const sub = await member.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '待审画作Z', reason: '测试治理', answer: null, marks: makeMarks(1),
    })

    // Ban & Unban
    assert.equal((await admin.post('/api/admin/action', { type: 'ban', id: mUser.id, enabled: true })).status, 200)
    assert.equal((await member.get<{ user: UserSummaryDto | null }>('/api/me')).data.user, null)
    assert.equal((await admin.post('/api/admin/action', { type: 'ban', id: mUser.id, enabled: false })).status, 200)

    // Add word + reject review
    assert.equal((await admin.post('/api/admin/action', {
      type: 'word-add', word: '天文望远镜', category: '日常', aliases: ['望远镜'],
    })).status, 200)
    assert.equal((await admin.post('/api/admin/action', { type: 'review-reject', id: sub.data.review.id })).status, 200)

    const reviewsAfter = await admin.get<{ pendingCount: number; reviews: ReviewSummaryDto[] }>('/api/admin/reviews?status=pending')
    assert.equal(reviewsAfter.data.pendingCount, 0)

    const audit = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?limit=10&offset=0')
    assert(audit.data.total >= 4)
    assert(audit.data.entries.some(e => e.action === 'ban'))
    assert(audit.data.entries.some(e => e.action === 'word-add'))
    assert(audit.data.entries.some(e => e.action === 'review-reject'))

    const matches = await admin.get<{ matches: MatchLogEntryDto[]; total: number }>('/api/admin/matches?limit=10&offset=0')
    assert.equal(matches.status, 200)
    assert.equal(matches.data.total, 0)
  })

  test('Scenario 8: Built SPA Production Asset, Security Headers & Full Browser Contract Journey (F8–F31)', async t => {
    const env = await startE2EHost({}, t)
    const bundle = await fetchServedSite(env.origin)

    // Security & caching headers
    const csp = bundle.headers.get('content-security-policy') ?? ''
    assert(csp.includes("script-src 'self'"))
    assert(csp.includes("frame-ancestors 'none'"))
    assert.equal(bundle.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(bundle.headers.get('cache-control'), 'no-cache')
    for (const [assetPath, hdrs] of bundle.assetHeaders) {
      if (assetPath.includes('/assets/')) {
        assert.match(hdrs.get('cache-control') ?? '', /immutable/)
      }
    }
    const jsAsset = [...bundle.assetHeaders.keys()].find(p => p.includes('/assets/') && p.endsWith('.js'))!
    const jsEtag = bundle.assetHeaders.get(jsAsset)?.get('etag')
    assert(jsEtag, 'expected ETag on static JS asset')
    assert.equal(
      (await rawHttpGet(env.origin + jsAsset, {
        'If-None-Match': jsEtag!,
        'Accept-Encoding': 'gzip, deflate, br',
      })).status,
      304,
    )
    assert.equal(
      (await rawHttpGet(env.origin + jsAsset, {
        'If-None-Match': '"mismatch"',
        'Accept-Encoding': 'gzip, deflate, br',
      })).status,
      200,
    )
    assert.equal((await fetch(env.origin + '/assets/missing-e2e.js')).status, 404)

    // All required DOM IDs & tabs present in served HTML
    for (const id of [
      'hand-tool', 'zoom-out', 'zoom-in', 'import-board', 'export-board', 'export',
      'replay-png', 'replay-remix', 'replay-like', 'replay-author', 'replay-tags', 'replay-submit',
      'gallery-search', 'gallery-load-more', 'gallery-retry', 'profile-works', 'profile-works-status',
      'review-search', 'author-dialog', 'rooms-pagination', 'join-rooms-pagination',
      'voice-bar', 'voice-join', 'voice-mute', 'voice-leave', 'voice-members', 'voice-status',
    ]) {
      assert(bundle.html.includes(`id="${id}"`), `missing #${id} in served HTML`)
    }
    assert.match(bundle.html, /data-admin="audit"/)
    assert.match(bundle.html, /data-admin="matches"/)

    // Features #20–#32 HTML/CSS/JS contracts
    assert.match(bundle.html, /id="chat-island"[\s\S]*id="chat-panel"[\s\S]*id="voice-bar"[\s\S]*id="messages"[\s\S]*id="chat-form"/)
    assert(bundle.css.includes('.chat-island-panel'))
    assert(bundle.css.includes('#studio-scoreboard-toggle'))
    assert(bundle.css.includes('.layout-snap-guide'))
    const featuredTag = /<ul[^>]*id="featured-cards"[^>]*>/.exec(bundle.html)?.[0] ?? ''
    assert(featuredTag.length > 0 && !/\broom-list\b/.test(featuredTag))
    assert.match(bundle.css, /#featured-cards\{[^}]*display:\s*grid/)
    assert.equal(/featured-cards[\s\S]{0,1600}420[\s\S]{0,120}requestAnimationFrame/.test(bundle.allJs), false)
    assert(/[.#]rooms-pagination\b/.test(bundle.css))
    assert(/[.#]voice-bar\b/.test(bundle.css) && /[.#]voice-members\b/.test(bundle.css))
    for (const prefix of ['rooms', 'join-rooms']) {
      for (const control of ['search', 'mode', 'direct', 'clear', 'status', 'prev', 'next']) {
        assert(bundle.html.includes(`id="${prefix}-${control}"`))
      }
    }
    assert(bundle.html.includes('id="zoom-badge"'))
    assert(bundle.html.includes('id="invite"'))

    // All JS/CSS integration contracts verified together
    assert.equal(bundle.allJs.includes('auth-dialog'), false)
    assert.match(bundle.css, /\.admin-card-table tbody tr\s*\{[^}]*display:\s*grid\b/)
    assert.equal(bundle.allJs.includes('setSelectionRange'), false)
    for (const token of [
      'setHandMode', 'zoomBy', 'getZoom', 'resetView', 'canUndo', 'canRedo', 'loadBoard', 'selectBrush',
      'getCoalescedEvents', 'touchAction', 'shiftKey', 'ArrowLeft', 'ArrowRight', 'hashchange', 'author=',
      'admin/audit', 'admin/matches', 'admin/reviews', 'review-reject', 'mine=1', 'title-answer',
      'admin-users-table', 'admin-reviews-table', '暂无匹配成员', '导出 CSV', '导出 JSON',
      'featured-mini-card', 'voice-join', 'voice-signal', 'voice-state',
      '投票禁言', '解除禁言', '已禁言', 'host-mute', 'reroll', 'unmute',
    ]) {
      assert(bundle.allJs.includes(token), `missing ${token} in served JS`)
    }
    assert((bundle.html + '\n' + bundle.allJs).includes('投票换题'), 'missing 投票换题 in served bundle')
    assert((bundle.html + '\n' + bundle.allJs).includes('投票结束'), 'missing 投票结束 in served bundle')
    assert(/voters[\s\S]{0,200}needed|needed[\s\S]{0,200}voters/.test(bundle.allJs), 'missing vote progress UI (voters/needed)')
    assert(/replay[`"'][\s\S]{0,450}(?:[`"']Space[`"']|[`"'] [`"'])[\s\S]{0,200}ArrowLeft[\s\S]{0,200}ArrowRight/.test(bundle.allJs))
    assert(/touch-action:\s*none/.test(bundle.css))

    // Runtime behavioral sanity across F17 + F18 + F19 together
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (k: string) => void } }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      const tools = toolsMod.setupDrawingTools(dc, canvas)
      assert.equal(typeof tools.selectBrush, 'function')

      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean } }
      assert.equal(panel.querySelector('[data-remove-color]').disabled, true)
      assert.equal((elems.get('quick-palette') as { children: unknown[] }).children.slice(2).length, 16)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 140, clientY: 140 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 1)
    })
  })
})
