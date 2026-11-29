import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { formatAdminActionLabel, serializeCsvRows, serializeJsonRows } from '../../src/browser/admin.js'
import { filterPublicRooms, paginateRooms } from '../../src/browser/main.js'
import type { RoomSummary } from '../../src/shared/protocol.js'
import {
  createClient,
  fetchServedSite,
  makeLargeMarks,
  makeMarks,
  openWs,
  rawHttpGet,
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
} from './helpers.js'

const BOARD_RENDER_MOD = '../../src/browser/board-render.js'
const CANVAS_MOD = '../../src/browser/canvas.js'
const LOCAL_BOARDS_MOD = '../../src/browser/local-boards.js'
const DRAWING_TOOLS_MOD = '../../src/browser/drawing-tools.js'
const VOICE_MOD = '../../src/browser/voice.js'

describe('Tier 3 — Cross-Feature Pairwise Combinations (Backend + Browser)', () => {
  test('T3.01 (F1+F2) >16KB solo submission survives solo auto-save eviction beyond maxSoloCloudReviews', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_01_admin', 'AdminPass123!')
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 2, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })

    const artist = createClient(env.origin)
    const u = await artist.register('t3_01_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '大图待审',
      reason: '精细大作',
      answer: '孔雀',
      marks: makeLargeMarks(22_000, { owner: u.id, includeCrayon: true, includeFill: true }),
      mode: 'solo',
    })
    assert.equal(sub.status, 201)

    for (let i = 0; i < 4; i++) {
      assert.equal((await artist.post('/api/reviews', { title: `draft_${i}`, answer: null, marks: makeMarks(1) })).status, 201)
    }
    const check = await artist.get<{ review: ReviewDetailDto }>(`/api/reviews/${sub.data.review.id}`)
    assert.equal(check.status, 200)
    assert(check.data.review.marks.length > 10)
  })

  test('T3.02 (F1+F3+F4) >16KB together-mode submission featured and found via SQL tag+q+authorId', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_02_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const u = await artist.register('t3_02_art', 'Password123!', '联机大神')

    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '茶绘星空大图',
      reason: '共画合作',
      answer: '银河',
      marks: makeLargeMarks(20_000, { owner: u.id }),
      mode: 'together',
      tags: ['风景'],
    })
    assert.equal(sub.status, 201)
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    const res = await artist.get<{ reviews: ReviewSummaryDto[]; total: number }>(
      `/api/reviews?featured=1&tag=${encodeURIComponent('风景')}&q=${encodeURIComponent('银河')}&authorId=${encodeURIComponent(u.id)}`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.total, 1)
    assert.equal(res.data.reviews[0].mode, 'together')
    assert.equal(res.data.reviews[0].authorId, u.id)
  })

  test('T3.03 (F1+F5) >16KB submission appears in mine=1 and is withdrawn via DELETE', async t => {
    const env = await startE2EHost({}, t)
    const artist = createClient(env.origin)
    const u = await artist.register('t3_03_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '可撤回大图',
      reason: '测试撤回',
      answer: null,
      marks: makeLargeMarks(20_000, { owner: u.id }),
    })
    assert.equal(sub.status, 201)

    const mine1 = await artist.get<{ reviews: ReviewSummaryDto[]; total: number }>('/api/reviews?mine=1')
    assert.equal(mine1.data.total, 1)
    assert.equal(mine1.data.reviews[0].submitted, 1)

    const del = await artist.del(`/api/reviews/${sub.data.review.id}`)
    assert.equal(del.status, 200)
    const mine2 = await artist.get<{ reviews: ReviewSummaryDto[]; total: number }>('/api/reviews?mine=1')
    assert.equal(mine2.data.total, 0)
  })

  test('T3.04 (F2+F7) review-rejected solo work becomes evictable by trimReviews on next solo auto-save', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_04_admin', 'AdminPass123!')
    await admin.post('/api/admin/settings', {
      maxRooms: 50, maxCloudReviews: 50, maxSoloCloudReviews: 1, maxLocalReviews: 10, showRooms: true, showFeatured: true,
    })

    const artist = createClient(env.origin)
    await artist.register('t3_04_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '驳回后清理',
      reason: '待审',
      answer: null,
      marks: makeMarks(1),
    })
    assert.equal((await admin.post('/api/admin/action', { type: 'review-reject', id: sub.data.review.id })).status, 200)
    await artist.post('/api/reviews', { title: '新存档', answer: null, marks: makeMarks(1) })
    assert.equal((await artist.get(`/api/reviews/${sub.data.review.id}`)).status, 404)
  })

  test('T3.05 (F3+F6+F14) author rename preserves authorId link across featuredWorks and gallery authorId filter', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_05_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const u = await artist.register('t3_05_art', 'Password123!', '旧笔名')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '改名前代表作',
      reason: '精选',
      answer: '枫叶',
      marks: makeMarks(2),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

    await artist.post('/api/profile', { name: '新笔名Pro', avatarEmoji: '🦊' })
    const pub = await artist.get<{ profile: PublicProfileDto }>(`/api/profile/${u.id}`)
    assert.equal(pub.status, 200)
    assert.equal(pub.data.profile.name, '新笔名Pro')
    assert.equal(pub.data.profile.featuredCount, 1)
    assert.equal(pub.data.profile.featuredWorks?.length, 1)

    const gal = await artist.get<{ reviews: ReviewSummaryDto[]; total: number }>(`/api/reviews?featured=1&authorId=${u.id}`)
    assert.equal(gal.data.total, 1)
    assert.equal(gal.data.reviews[0].id, sub.data.review.id)
  })

  test('T3.06 (F3+F4) likes and view increments re-rank paginated sort=likes and sort=views queries', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_06_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.register('t3_06_art', 'Password123!')
    const ids: number[] = []
    for (let i = 1; i <= 4; i++) {
      const s = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: `排行_${i}`, reason: 'r', answer: null, marks: makeMarks(1), tags: ['动漫'],
      })
      ids.push(s.data.review.id)
    }
    await admin.post('/api/admin/action', { type: 'review-batch-feature', ids, enabled: true })
    await admin.post(`/api/reviews/${ids[1]}/like`, {})
    await artist.post(`/api/reviews/${ids[1]}/like`, {})
    await artist.get(`/api/reviews/${ids[2]}?view=1`)
    await artist.get(`/api/reviews/${ids[2]}?view=1`)

    const byLikes = await artist.get<{ reviews: ReviewSummaryDto[]; hasMore: boolean }>(
      '/api/reviews?featured=1&sort=likes&tag=' + encodeURIComponent('动漫') + '&limit=2&offset=0',
    )
    assert.equal(byLikes.data.reviews[0].id, ids[1])
    assert.equal(byLikes.data.hasMore, true)

    const byViews = await artist.get<{ reviews: ReviewSummaryDto[] }>(
      '/api/reviews?featured=1&sort=views&limit=1&offset=0',
    )
    assert.equal(byViews.data.reviews[0].id, ids[2])
  })

  test('T3.07 (F5+F7) withdrawing pending submission updates admin /api/admin/reviews pendingCount', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_07_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    await artist.register('t3_07_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '撤回联动后台', reason: 'r', answer: null, marks: makeMarks(1),
    })

    const before = await admin.get<{ pendingCount: number }>('/api/admin/reviews?status=pending')
    assert.equal(before.data.pendingCount, 1)
    assert.equal((await artist.del(`/api/reviews/${sub.data.review.id}`)).status, 200)
    const after = await admin.get<{ pendingCount: number }>('/api/admin/reviews?status=pending')
    assert.equal(after.data.pendingCount, 0)
  })

  test('T3.08 (F6+F1) profile update -> live WS RoomState.players sync -> room mode submit preserved', async t => {
    const env = await startE2EHost({}, t)
    const hostUser = createClient(env.origin)
    await hostUser.register('t3_08_host', 'Password123!', '房主')
    await hostUser.post('/api/profile', {
      avatarEmoji: '🐯', avatarColor: '#f97316', favoriteBrush: 'marker', website: 'https://host.example.com',
    })
    const room = await hostUser.post<{ room: { id: string } }>('/api/rooms', { title: '联动画室', mode: 'host' })
    const ws = await openWs(t, env.origin, hostUser.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    const st = await ws.waitFor<{ type: 'state'; state: RoomStateDto }>('state')
    assert.equal(st.state!.players[0].avatarEmoji, '🐯')

    await hostUser.post('/api/profile', { name: '画室主人' })
    const renamed = await ws.waitFor<{ type: 'state'; state: RoomStateDto }>('state', e => e.state.players[0].name === '画室主人')
    assert.equal(renamed.state!.players[0].name, '画室主人')

    const sub = await hostUser.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '仅房主模式作品', reason: '展示', answer: null, marks: makeMarks(2), mode: 'host',
    })
    assert.equal(sub.status, 201)
    assert.equal(sub.data.review.mode, 'host')
  })

  test('T3.09 (F6+F7) admin ban terminates active WS session and records admin_audit', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_09_admin', 'AdminPass123!')
    const member = createClient(env.origin)
    const u = await member.register('t3_09_mem', 'Password123!')
    const room = await member.post<{ room: { id: string } }>('/api/rooms', { title: '封禁测试', mode: 'together' })
    const ws = await openWs(t, env.origin, member.cookie)
    ws.send({ type: 'join', room: room.data.room.id, password: '' })
    await ws.waitFor('state')

    const closed = ws.waitForClose()
    await admin.post('/api/admin/action', { type: 'ban', id: u.id, enabled: true })
    const closeInfo = await closed
    assert.equal(closeInfo.code, 4003)

    const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit?q=ban')
    assert(audit.data.entries.some(e => e.action === 'ban' && e.target === u.id))
  })

  test('T3.10 (F7+F4+F6) admin review-reject removes featured work from gallery & public profile featuredWorks', async t => {
    const env = await startE2EHost({}, t)
    const admin = createClient(env.origin)
    await admin.setupAdmin('t3_10_admin', 'AdminPass123!')
    const artist = createClient(env.origin)
    const u = await artist.register('t3_10_art', 'Password123!')
    const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
      title: '下架验证', reason: 'r', answer: null, marks: makeMarks(1),
    })
    await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
    await admin.post('/api/admin/action', { type: 'review-reject', id: sub.data.review.id })

    const gal = await artist.get<{ total: number }>('/api/reviews?featured=1')
    assert.equal(gal.data.total, 0)
    const pub = await artist.get<{ profile: PublicProfileDto }>(`/api/profile/${u.id}`)
    assert.equal(pub.data.profile.featuredCount, 0)
    assert.equal(pub.data.profile.featuredWorks?.length, 0)
  })

  test('T3.11 (F8+F11) exportBoard -> importBoard -> renderMarksToCanvas round-trips crayon + fill marks', async () => {
    await withCanvasDomShims(async envShim => {
      const boards = await import(LOCAL_BOARDS_MOD) as {
        exportBoard: (m: MarkDto[]) => void
        importBoard: (f: File) => Promise<MarkDto[]>
      }
      const render = await import(BOARD_RENDER_MOD) as {
        renderMarksToCanvas: (c: unknown, m: MarkDto[], s?: number, bg?: string) => void
      }
      const marks = makeMarks(3, { includeCrayon: true, includeFill: true })
      boards.exportBoard(marks)
      const exportedBlob = envShim.metrics.exportedBlobs[0].blob
      const imported = await boards.importBoard(new File([await exportedBlob.text()], 're.json', { type: 'application/json' }))

      const canvas = envShim.createCanvasElement(320, 240)
      envShim.resetMetrics()
      render.renderMarksToCanvas(canvas.getContext('2d')!, imported, 800, '#ffffff')
      assert(envShim.metrics.fills > 0)
      assert(envShim.metrics.putImageDataCalls > 0)
    })
  })

  test('T3.12 (F8+F9) board-render downloadMarksPng dark background matches DrawingCanvas.exportPng("dark")', async () => {
    await withCanvasDomShims(async envShim => {
      const render = await import(BOARD_RENDER_MOD) as { downloadMarksPng: (m: MarkDto[], f: string, bg?: string) => void }
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const marks = makeMarks(2, { includeFill: true })
      render.downloadMarksPng(marks, 'replay.png', '#172235')
      const dc = new canvasMod.DrawingCanvas(envShim.createCanvasElement(), () => true)
      dc.setLocal(true)
      dc.loadBoard(marks)
      dc.exportPng('dark')
      assert.equal(envShim.metrics.exportedBlobs.length, 2)
      assert.equal(envShim.metrics.exportedBlobs[0].blob.type, 'image/png')
      assert.equal(envShim.metrics.exportedBlobs[1].blob.type, 'image/png')
    })
  })

  test('T3.13 (F10+F11) importBoard -> DrawingCanvas.loadBoard -> setHandMode -> zoomBy -> undo/redo', async () => {
    await withCanvasDomShims(async envShim => {
      const boards = await import(LOCAL_BOARDS_MOD) as { importBoard: (f: File) => Promise<MarkDto[]> }
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const marks = makeMarks(2)
      const imported = await boards.importBoard(new File([JSON.stringify({ version: 1, marks })], 'b.json', { type: 'application/json' }))
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(imported)
      dc.setHandMode(true)
      dc.zoomBy(1.5)
      assert.equal(canvas.classList.contains('is-hand'), true)
      assert.equal(dc.canUndo(), true)
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      assert.equal(dc.canRedo(), true)
      dc.redo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
    })
  })

  test('T3.14 (F10+F12) Remix loadBoard -> draw additional stroke -> step-by-step undo & redo', async () => {
    await withCanvasDomShims(async envShim => {
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(2))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 100 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 160, clientY: 160 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 160, clientY: 160 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 3)

      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
      dc.undo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 0)
      dc.redo()
      assert.equal((dc.snapshot() as MarkDto[]).length, 2)
    })
  })

  test('T3.15 (F13+F19) setupDrawingTools selectBrush(favoriteBrush) + custom color save/remove + default color lock', async () => {
    await withCanvasDomShims(async envShim => {
      const elems = envShim.setDrawingToolsElements()
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const toolsMod = await import(DRAWING_TOOLS_MOD) as { setupDrawingTools: (p: unknown, c: unknown) => { selectBrush?: (k: string) => void } }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      const ctrl = toolsMod.setupDrawingTools(dc, canvas)
      assert.equal(typeof ctrl.selectBrush, 'function')
      ctrl.selectBrush!('calligraphy')

      const colorInput = elems.get('pen-color') as { value: string; dispatchEvent: (e: { type: string }) => void }
      const panel = envShim.afterSiblings[0] as { querySelector: (s: string) => { disabled: boolean; click: () => void } }
      const saveBtn = panel.querySelector('[data-save-color]')
      const removeBtn = panel.querySelector('[data-remove-color]')

      colorInput.value = '#334455'
      colorInput.dispatchEvent({ type: 'input' })
      saveBtn.click()
      assert.equal(removeBtn.disabled, false)

      colorInput.value = '#152633'
      colorInput.dispatchEvent({ type: 'input' })
      assert.equal(removeBtn.disabled, true)

      colorInput.value = '#334455'
      colorInput.dispatchEvent({ type: 'input' })
      removeBtn.click()
      assert.equal((elems.get('quick-palette') as { children: unknown[] }).children.slice(2).length, 16)
    })
  })

  test('T3.16 (F17+F10) immediate touch stroke with coalesced samples integrates with undo/redo', async () => {
    await withCanvasDomShims(async envShim => {
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)

      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 80, clientY: 80 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 160,
        clientY: 120,
        coalesced: [{ clientX: 100, clientY: 90 }, { clientX: 130, clientY: 105 }, { clientX: 160, clientY: 120 }],
      }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 160, clientY: 120 }))
      assert.equal(dc.canUndo(), true)
      assert((dc.snapshot() as MarkDto[])[0].points.length >= 4)
      dc.undo()
      assert.equal(dc.canRedo(), true)
      dc.redo()
      assert((dc.snapshot() as MarkDto[])[0].points.length >= 4)
    })
  })

  test('T3.17 (F17+F18) stroke on populated board -> rapid zoomBy & hand pan (O(1)) -> resume drawing immediately', async () => {
    await withCanvasDomShims(async envShim => {
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.setEnabled(true)
      dc.loadBoard(makeMarks(80, { includeFill: true }))
      envShim.flushRaf()

      // Zoom & pan must NOT re-rasterize
      envShim.resetMetrics()
      dc.zoomBy(2)
      dc.setHandMode(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 300, clientY: 300 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 250, clientY: 260 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 250, clientY: 260 }))
      envShim.flushRaf()
      assert.equal(envShim.metrics.pathOps, 0)
      assert.equal(envShim.metrics.getImageDataCalls, 0)

      // Exit hand mode & draw immediately with touch
      dc.setHandMode(false)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 200, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 240 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 240 }))
      assert.equal((dc.snapshot() as MarkDto[]).length, 81)
    })
  })

  test('T3.18 (F18+F9) zoomed & panned populated board exports full uncropped PNG', async () => {
    await withCanvasDomShims(async envShim => {
      const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
      const canvas = envShim.createCanvasElement()
      const dc = new canvasMod.DrawingCanvas(canvas, () => true)
      dc.setLocal(true)
      dc.loadBoard(makeMarks(15, { includeCrayon: true, includeFill: true }))
      dc.zoomBy(2.5)
      dc.setHandMode(true)
      canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 400, clientY: 300 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 300, clientY: 200 }))
      canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 300, clientY: 200 }))
      dc.exportPng('white')
      assert.equal(envShim.metrics.exportedBlobs.length, 1)
      assert.equal((dc.snapshot() as MarkDto[]).length, 15)
    })
  })

  describe('T3.19–T3.20 Served Bundle Cross-Feature Wiring', () => {
    let env: E2EHost
    let bundle: Awaited<ReturnType<typeof fetchServedSite>>
    before(async () => {
      env = await startE2EHost()
      bundle = await fetchServedSite(env.origin)
    })
    after(async () => { await env.close() })

    test('T3.19 (F14+F15+F16) served SPA wires profile-works, author-dialog, gallery-search/load-more, hash routing, and admin tabs', () => {
      for (const token of [
        'profile-works', 'author-dialog', 'gallery-search', 'gallery-load-more',
        'hashchange', 'admin/reviews', 'admin/audit', 'admin/matches', 'review-reject',
      ]) {
        assert(bundle.allJs.includes(token), `missing ${token} in served SPA bundle`)
      }
      assert(bundle.allJs.includes('admin-users-table') && bundle.allJs.includes('暂无匹配成员'))
      assert.match(bundle.css, /\.admin-card-table tbody tr\s*\{[^}]*display:\s*grid\b/)
    })

    test('T3.20 (F12+F13+F19) served SPA wires replay-remix, replay-submit guard, user-link avatar sync, and selectBrush', () => {
      for (const token of ['replay-remix', 'loadBoard', 'replay-submit', 'user-link', 'favoriteBrush', 'selectBrush']) {
        assert(bundle.allJs.includes(token), `missing ${token} in served SPA bundle`)
      }
      assert.equal(bundle.allJs.includes('auth-dialog'), false)
    })

    test('T3.21 (F20+WS) chat island DOM contracts combine with live WS guess/chat broadcasts', async t => {
      assert.match(bundle.html, /id="chat-island"[\s\S]*id="chat-panel"[\s\S]*id="messages"[\s\S]*id="chat-form"/)
      assert(bundle.css.includes('.chat-island-panel'))

      const wsHost = await startE2EHost({}, t)
      const p1 = createClient(wsHost.origin)
      const p2 = createClient(wsHost.origin)
      await p1.register('t3_21_p1', 'Password123!', '房主甲')
      await p2.register('t3_21_p2', 'Password123!', '猜词乙')
      const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
        title: '组合聊天房', mode: 'guess', rounds: 1, seconds: 30, chooseWord: false,
      })
      const ws1 = await openWs(t, wsHost.origin, p1.cookie)
      const ws2 = await openWs(t, wsHost.origin, p2.cookie)
      ws1.send({ type: 'join', room: room.data.room.id, password: '' })
      ws2.send({ type: 'join', room: room.data.room.id, password: '' })
      await ws1.waitFor('state', e => e.state.players.length === 2)
      ws1.send({ type: 'start' })
      await ws1.selectWord()
      const drawState = await ws1.waitFor('state', e => e.state.phase === 'drawing')

      const guesserWs = drawState.state.artist === (await p1.get<{ user: { id: string } }>('/api/me')).data.user.id ? ws2 : ws1
      guesserWs.send({ type: 'chat', text: '测试聊天消息' })
      const chatEvt = await ws1.waitFor('message', e => e.line?.text === '测试聊天消息')
      assert(chatEvt.line)

      guesserWs.send({ type: 'chat', text: drawState.state.prompt! })
      await ws1.waitFor('state', e => e.state.phase === 'reveal')
    })

    test('T3.22 (F21+F22+F8) non-overlapping #featured-cards grid + static renderMarksToCanvas + /api/home', async t => {
      const featTag = /<ul[^>]*id="featured-cards"[^>]*>/.exec(bundle.html)?.[0] ?? ''
      assert(featTag.length > 0 && !/\broom-list\b/.test(featTag))
      assert.match(bundle.css, /#featured-cards\{[^}]*display:\s*grid/)
      assert.equal(/featured-cards[\s\S]{0,1600}420[\s\S]{0,120}requestAnimationFrame/.test(bundle.allJs), false)

      const homeHost = await startE2EHost({}, t)
      const admin = createClient(homeHost.origin)
      await admin.setupAdmin('t3_22_admin', 'AdminPass123!')
      const artist = createClient(homeHost.origin)
      await artist.register('t3_22_art', 'Password123!')
      for (let i = 1; i <= 4; i++) {
        const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
          title: `静态网格_${i}`, reason: 'r', answer: null, marks: makeMarks(3, { includeCrayon: true, includeFill: true }),
        })
        await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })
      }
      const home = await createClient(homeHost.origin).get<{ featured: ReviewSummaryDto[] }>('/api/home')
      assert.equal(home.data.featured.length, 4)

      await withCanvasDomShims(async envShim => {
        const render = await import(BOARD_RENDER_MOD) as {
          renderMarksToCanvas: (ctx: unknown, marks: MarkDto[], size?: number, bg?: string) => void
        }
        const detail = await createClient(homeHost.origin).get<{ review: ReviewDetailDto }>(`/api/reviews/${home.data.featured[0].id}`)
        const canvas = envShim.createCanvasElement(320, 240)
        envShim.resetMetrics()
        render.renderMarksToCanvas(canvas.getContext('2d', { willReadFrequently: true })!, detail.data.review.marks, 800, '#ffffff')
        assert(envShim.metrics.fills > 0 && envShim.metrics.putImageDataCalls > 0)
        assert.equal(envShim.flushRaf(), 0)
      })
    })

    test('T3.23 (F23+Rooms) lobby #rooms-pagination contracts integrate with multi-page room creation & closing', async t => {
      assert.match(bundle.html, /id="rooms"[\s\S]*id="rooms-pagination"/)
      assert.match(bundle.html, /id="join-rooms"[\s\S]*id="join-rooms-pagination"/)
      assert(/[.#]rooms-pagination\b/.test(bundle.css))

      const roomHost = await startE2EHost({}, t)
      const admin = createClient(roomHost.origin)
      await admin.setupAdmin('t3_23_admin', 'AdminPass123!')
      const u1 = createClient(roomHost.origin)
      const u2 = createClient(roomHost.origin)
      await u1.register('t3_23_u1', 'Password123!')
      await u2.register('t3_23_u2', 'Password123!')
      const createdIds: string[] = []
      for (let i = 1; i <= 5; i++) {
        const r1 = await u1.post<{ room: { id: string } }>('/api/rooms', { title: `房间A_${i}`, mode: 'together', visibility: 'public' })
        const r2 = await u2.post<{ room: { id: string } }>('/api/rooms', { title: `房间B_${i}`, mode: 'guess', visibility: 'public' })
        createdIds.push(r1.data.room.id, r2.data.room.id)
      }
      await u1.post('/api/rooms', { title: '私密房间', mode: 'together', visibility: 'invite' })
      const { rooms } = (await admin.get<{ rooms: RoomSummary[] }>('/api/rooms')).data
      const lastPage = paginateRooms(rooms, 1)
      assert.equal(lastPage.total, 10)
      assert.equal(lastPage.totalPages, 2)
      assert.equal(lastPage.items.length, 4)
      assert.equal(paginateRooms(filterPublicRooms(rooms, '房间B', 'guess', true), 1).items.length, 5)

      for (const id of createdIds.slice(0, 8)) {
        assert.equal((await admin.post('/api/admin/action', { type: 'room-close', id })).status, 200)
      }
      const { rooms: remaining } = (await admin.get<{ rooms: RoomSummary[] }>('/api/rooms')).data
      assert.deepEqual(paginateRooms(remaining, lastPage.page), { items: remaining, page: 0, totalPages: 1, total: 2 })
      assert.deepEqual(filterPublicRooms(remaining, '房间B', 'guess', true).map(room => room.id), [createdIds[9]])
    })

    test('T3.24 (F24+F10+F8) Shift-constrained stroke + zoom/resetView + high-res downloadMarksPng + undo/redo', async () => {
      assert(/replay[`"'][\s\S]{0,450}(?:[`"']Space[`"']|[`"'] [`"'])[\s\S]{0,200}ArrowLeft[\s\S]{0,200}ArrowRight/.test(bundle.allJs))
      assert(bundle.allJs.includes('shiftKey'))
      await withCanvasDomShims(async envShim => {
        const canvasMod = await import(CANVAS_MOD) as { DrawingCanvas: new (c: unknown, s: () => boolean) => Record<string, (...a: unknown[]) => unknown> }
        const renderMod = await import(BOARD_RENDER_MOD) as {
          downloadMarksPng: (m: MarkDto[], f: string, bg?: string, size?: number) => void
        }
        const canvas = envShim.createCanvasElement()
        const dc = new canvasMod.DrawingCanvas(canvas, () => true)
        dc.setLocal(true)
        dc.setEnabled(true)

        dc.zoomBy(2)
        assert((dc.getZoom() as number) > 1.9)
        dc.resetView()
        assert.equal(dc.getZoom(), 1)

        canvas.dispatchEvent(envShim.createPointerEvent('pointerdown', { clientX: 100, clientY: 150, shiftKey: true }))
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 200, clientY: 180, shiftKey: true }))
        canvas.dispatchEvent(envShim.createPointerEvent('pointermove', { clientX: 260, clientY: 140, shiftKey: true }))
        canvas.dispatchEvent(envShim.createPointerEvent('pointerup', { clientX: 300, clientY: 162, shiftKey: true }))
        const snap = dc.snapshot() as MarkDto[]
        assert.equal(snap.length, 1)
        assert.equal(snap[0].points.length, 2)

        renderMod.downloadMarksPng(snap, 'shift-line.png', '#ffffff', 1600)
        assert.equal(envShim.metrics.exportedBlobs.length, 1)

        dc.undo()
        assert.equal(dc.canRedo(), true)
        dc.redo()
        assert.equal((dc.snapshot() as MarkDto[]).length, 1)
      })
    })

    test('T3.25 (F25+F14+F15) #author=<id> deep-link + gallery Remix/author + lobby room filter & #rooms-pagination', async t => {
      assert(bundle.allJs.includes('author='))
      assert.match(bundle.html, /在线画室[\s\S]*<input[\s\S]*id="rooms"[\s\S]*id="rooms-pagination"/)
      assert(bundle.allJs.includes('zoom-badge') && bundle.allJs.includes('resetView'))

      const hostEnv = await startE2EHost({}, t)
      const admin = createClient(hostEnv.origin)
      await admin.setupAdmin('t3_25_admin', 'AdminPass123!')
      const artist = createClient(hostEnv.origin)
      const u = await artist.register('t3_25_art', 'Password123!', '深链画师')
      const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: '深链精选作', reason: 'r', answer: null, marks: makeMarks(2), tags: ['风景'],
      })
      await admin.post('/api/admin/action', { type: 'feature', id: sub.data.review.id, enabled: true })

      const pub = await createClient(hostEnv.origin).get<{ profile: PublicProfileDto }>(`/api/profile/${u.id}`)
      assert.equal(pub.status, 200)
      assert.equal(pub.data.profile.featuredWorks?.length, 1)
    })

    test('T3.26 (F26+F7) Admin audit/matches search + review status summary + CSV/JSON export contracts', async t => {
      assert(bundle.allJs.includes('admin/audit') && bundle.allJs.includes('admin/matches'))
      assert(bundle.allJs.includes('导出 CSV') && bundle.allJs.includes('导出 JSON'))

      const hostEnv = await startE2EHost({}, t)
      const admin = createClient(hostEnv.origin)
      await admin.setupAdmin('t3_26_admin', 'AdminPass123!')
      const artist = createClient(hostEnv.origin)
      await artist.register('t3_26_art', 'Password123!')
      const sub = await artist.post<{ review: ReviewSummaryDto }>('/api/reviews/submit', {
        title: '治理导出作', reason: 'r', answer: null, marks: makeMarks(1),
      })
      await admin.post('/api/admin/action', { type: 'review-reject', id: sub.data.review.id })

      const audit = await admin.get<{ entries: AdminAuditEntryDto[]; total: number }>('/api/admin/audit?q=review-reject')
      assert.equal(audit.status, 200)
      const rejected = audit.data.entries.find(e => e.action === 'review-reject' && e.target === String(sub.data.review.id))
      assert(rejected)
      const csv = serializeCsvRows([['操作人 ID', '动作', '目标'], [rejected.actor, formatAdminActionLabel(rejected.action), rejected.target ?? '']])
      assert.equal(csv, `\uFEFF"操作人 ID","动作","目标"\n"${rejected.actor}","驳回投稿","${sub.data.review.id}"`)
      assert.deepEqual(JSON.parse(serializeJsonRows(audit.data.entries)), audit.data.entries)
      const revSummary = await admin.get<{ pendingCount: number; featuredCount: number }>('/api/admin/reviews?status=all')
      assert.equal(revSummary.data.pendingCount, 0)
    })

    test('T3.27 (F27+F6+WS) Profile rename syncs alongside voice-join, targeted voice-signal relay, voice-mute, and disconnect cleanup', async t => {
      const wsHost = await startE2EHost({}, t)
      const p1 = createClient(wsHost.origin)
      const p2 = createClient(wsHost.origin)
      const u1 = await p1.register('t3_27_p1', 'Password123!', '语音一')
      const u2 = await p2.register('t3_27_p2', 'Password123!', '语音二')
      const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '语音组合房', mode: 'together' })

      const ws1 = await openWs(t, wsHost.origin, p1.cookie)
      const ws2 = await openWs(t, wsHost.origin, p2.cookie)
      ws1.send({ type: 'join', room: room.data.room.id, password: '' })
      ws2.send({ type: 'join', room: room.data.room.id, password: '' })
      await ws1.waitFor('state', e => e.state.players.length === 2)

      await p1.post('/api/profile', { name: '麦霸新名' })
      await ws2.waitFor('state', e => e.state.players.some(p => p.id === u1.id && p.name === '麦霸新名'))

      ws1.send({ type: 'voice-join' })
      ws2.send({ type: 'voice-join' })
      await ws2.waitFor('voice-state', e => (e.members?.length ?? 0) === 2)

      ws1.send({ type: 'voice-signal', to: u2.id, signal: { type: 'offer', sdp: 'v=0\r\n' } })
      const sig = await ws2.waitFor('voice-signal')
      assert.equal(sig.from, u1.id)

      ws1.send({ type: 'voice-mute', muted: true })
      await ws2.waitFor('voice-state', e => e.members?.find(m => m.id === u1.id)?.muted === true)

      ws1.ws.close()
      const afterClose = await ws2.waitFor('voice-state', e => !e.members?.some(m => m.id === u1.id))
      assert.equal(afterClose.members?.length, 1)
    })

    test('T3.28 (F28+F20+Voice) Chat island #chat-panel houses #voice-bar on one screen + RoomVoiceClient lifecycle', async () => {
      assert.match(bundle.html, /id="chat-island"[\s\S]*id="chat-panel"[\s\S]*id="voice-bar"/)
      for (const id of ['voice-join', 'voice-mute', 'voice-leave', 'voice-members', 'voice-status']) {
        assert(bundle.html.includes(`id="${id}"`), `missing #${id} in served HTML`)
      }
      assert(/[.#]voice-bar\b/.test(bundle.css) && /[.#]voice-members\b/.test(bundle.css))
      assert(bundle.allJs.includes('voice-signal') && bundle.allJs.includes('voice-state'))

      const mod = await import(VOICE_MOD) as {
        RoomVoiceClient: new (opts: { send: (cmd: unknown) => boolean }) => Record<string, (...a: unknown[]) => unknown>
      }
      const client = new mod.RoomVoiceClient({ send: () => true })
      assert.equal(client.isJoined(), false)
      client.destroy()
    })

    test('T3.29 (F29+F4+WS) WAL/indexes + ETag 304 caching + concurrent gallery reads during live WS broadcasts', async t => {
      const assetPath = [...bundle.assetHeaders.keys()].find(p => p.includes('/assets/') && p.endsWith('.js'))!
      const etag = bundle.assetHeaders.get(assetPath)?.get('etag')
      assert(etag, 'expected ETag on static asset')
      assert.equal(
        (await rawHttpGet(env.origin + assetPath, {
          'If-None-Match': etag!,
          'Accept-Encoding': 'gzip, deflate, br',
        })).status,
        304,
      )

      const hostEnv = await startE2EHost({}, t)
      const p1 = createClient(hostEnv.origin)
      const p2 = createClient(hostEnv.origin)
      await p1.register('t3_29_p1', 'Password123!')
      await p2.register('t3_29_p2', 'Password123!')
      const room = await p1.post<{ room: { id: string } }>('/api/rooms', { title: '压测联动', mode: 'together' })
      const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
      const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
      ws1.send({ type: 'join', room: room.data.room.id, password: '' })
      ws2.send({ type: 'join', room: room.data.room.id, password: '' })
      await ws2.waitFor('state', e => e.state.players.length === 2)

      const [, , gal] = await Promise.all([
        (async () => {
          ws1.send({ type: 'chat', text: 'concurrent_msg' })
          await ws2.waitFor('message', e => e.line?.text === 'concurrent_msg')
        })(),
        fetch(hostEnv.origin + '/api/home').then(r => assert.equal(r.status, 200)),
        createClient(hostEnv.origin).get('/api/reviews?featured=1&sort=likes&limit=12&offset=0'),
      ])
      assert.equal(gal.status, 200)
    })

    test('T3.30 (F30+F27+F7) Voice join + Vote mute blocks chat & voice -> Reroll new word -> Host unmute -> Vote end -> Match log', async t => {
      const hostEnv = await startE2EHost({}, t)
      const admin = createClient(hostEnv.origin)
      await admin.setupAdmin('t3_30_admin', 'AdminPass123!')
      const p1 = createClient(hostEnv.origin)
      const p2 = createClient(hostEnv.origin)
      const p3 = createClient(hostEnv.origin)
      const u1 = await p1.register('t3_30_p1', 'Password123!')
      const u2 = await p2.register('t3_30_p2', 'Password123!')
      const u3 = await p3.register('t3_30_p3', 'Password123!')
      const room = await p1.post<{ room: { id: string } }>('/api/rooms', {
        title: '投票语音联动房', mode: 'guess', rounds: 3, seconds: 60, chooseWord: false, category: '动物',
      })

      const ws1 = await openWs(t, hostEnv.origin, p1.cookie)
      const ws2 = await openWs(t, hostEnv.origin, p2.cookie)
      const ws3 = await openWs(t, hostEnv.origin, p3.cookie)
      for (const ws of [ws1, ws2, ws3]) ws.send({ type: 'join', room: room.data.room.id, password: '' })
      await ws1.waitFor('state', e => e.state.players.length === 3)

      // p3 joins voice unmuted, then p1+p2 vote mute p3
      ws3.send({ type: 'voice-join' })
      await ws1.waitFor('voice-state', e => Boolean(e.members?.some(m => m.id === u3.id && !m.muted)))
      ws1.send({ type: 'vote', action: 'mute', target: u3.id })
      ws2.send({ type: 'vote', action: 'mute', target: u3.id })
      const mutedState = await ws1.waitFor('state', e => e.state.players.find(p => p.id === u3.id)?.muted === true)
      const v3 = mutedState.state.voice?.find(m => m.id === u3.id)
      assert(!v3 || v3.muted === true)

      // Start match, capture initial word, reroll to a fresh word
      ws1.send({ type: 'start' })
      await ws1.selectWord()
      const s1 = await ws1.waitFor('state', e => e.state.phase === 'drawing')
      const s2 = await ws2.waitFor('state', e => e.state.phase === 'drawing')
      const s3 = await ws3.waitFor('state', e => e.state.phase === 'drawing')
      const artistId = s1.state.artist!
      const artistWs = artistId === u1.id ? ws1 : artistId === u2.id ? ws2 : ws3
      const oldWord = (artistId === u1.id ? s1 : artistId === u2.id ? s2 : s3).state.prompt!
      const nonArtists = [ws1, ws2, ws3].filter(w => w !== artistWs)
      nonArtists[0].send({ type: 'vote', action: 'reroll' })
      nonArtists[1].send({ type: 'vote', action: 'reroll' })
      await artistWs.selectWord(1, 7000)
      const rerolled = await artistWs.waitFor(
        'state',
        e => e.state.phase === 'drawing' && Boolean(e.state.prompt) && e.state.prompt !== oldWord,
      )
      assert.notEqual(rerolled.state.prompt, oldWord)

      // Host unmutes p3 -> p3 can chat again
      ws1.send({ type: 'host-mute', target: u3.id, muted: false })
      await ws1.waitFor('state', e => {
        const target = e.state.players.find(p => p.id === u3.id)
        return Boolean(target) && !target?.muted
      })
      ws3.send({ type: 'chat', text: 't3-30-unmuted-ok' })
      await ws1.waitFor('message', e => e.line?.text === 't3-30-unmuted-ok')

      // Majority vote end -> finished -> match log recorded
      ws1.send({ type: 'vote', action: 'end' })
      ws2.send({ type: 'vote', action: 'end' })
      await ws1.waitFor('state', e => e.state.phase === 'finished', 7000)
      const matches = await admin.get<{ matches: MatchLogEntryDto[] }>('/api/admin/matches?limit=10')
      assert(matches.data.matches.some(m => m.roomCode === room.data.room.id))
    })

    test('T3.31 (F31+F30+F28) Studio voting UI strings & handlers align with M5 vote/mute WS contracts', () => {
      const combined = bundle.html + '\n' + bundle.allJs
      for (const label of ['投票换题', '投票结束', '投票禁言', '解除禁言', '已禁言']) {
        assert(combined.includes(label), `missing M6 label ${label} in served bundle`)
      }
      assert(/type:\s*["'`]vote["'`]/.test(bundle.allJs) && /\btarget\b/.test(bundle.allJs), 'missing vote payload with target in served JS')
      for (const action of ['reroll', 'end', 'mute', 'unmute']) {
        assert(
          new RegExp(`["'\`]${action}["'\`]`).test(bundle.allJs),
          `missing M5 vote action ${action} in served JS`,
        )
      }
      assert(/type:\s*["'`]host-mute["'`]/.test(bundle.allJs), 'missing host-mute WS command in served JS')
      assert(/voters[\s\S]{0,200}needed|needed[\s\S]{0,200}voters/.test(bundle.allJs))
      assert(
        /(?:已禁言|禁言|host-mute)[\s\S]{0,1800}(?:(?<!this)\.setMuted\(|voice-mute[\s\S]{0,200}(?:disabled|\.muted\b))|(?:(?<!this)\.setMuted\(|voice-mute[\s\S]{0,200}(?:disabled|\.muted\b))[\s\S]{0,1800}(?:已禁言|禁言|host-mute)|(?<!this)\.setMuted\([\s\S]{0,300}\.muted\b|\.muted\b[\s\S]{0,300}(?<!this)\.setMuted\(/.test(bundle.allJs),
        'missing room-muted -> voice-mute sync in served JS',
      )
    })
  })
})
