import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { formatBanRemaining } from '../src/browser/account-ban.js'
import {
  buildAdminAuditQuery,
  buildAdminMatchesQuery,
  buildAdminReviewsQuery,
  buildAdminUsersQuery,
  clampPageOffset,
  formatAdminActionLabel,
  getAdminReviewBadge,
  sanitizeCsvCell,
  serializeCsvRows,
  serializeJsonRows,
} from '../src/browser/admin.js'
import { AccountBannedLoginError, api } from '../src/browser/api.js'
import { watchListSearch } from '../src/browser/list-search.js'
import {
  buildGalleryQuery,
  escapeHtml,
  filterPublicRooms,
  formatVoteSummary,
  getPlayerMuteControlState,
  getRoomVoteButtonVisibility,
  getSelfMuteUiState,
  getSelfPlayer,
  getVoteBannerState,
  getWorkStatusLabel,
  hashRoutes,
  isPlayerMuted,
  isSelfMuteSystemNotice,
  paginateRooms,
  parseAuthorHash,
  parseHashRoute,
  safeHexColor,
  sanitizeHttpUrl,
  serializeAuthorHash,
  serializeHashRoute,
} from '../src/browser/main.js'
import {
  areAllSidebarCardsFloating,
  avoidCardOverlap,
  clampCardPosition,
  computeChatPanelMaxHeight,
  computeChatPanelShiftX,
  computeNarrowChatCap,
  defaultStudioLayout,
  isLayoutDefault,
  isNarrowStudioViewport,
  parseStudioLayout,
  resizeStudioCard,
  serializeStudioLayout,
  setupStudioFullscreen,
  shouldChatExpandUpward,
  shouldSnapToSidebar,
  snapStudioCard,
  stepCardPosition,
  swapSidebarOrder,
  type StudioLayoutState,
} from '../src/browser/studio-layout.js'
import type { RoomPlayer, RoomState, RoomSummary } from '../src/shared/protocol.js'
import { defaultStudioShortcuts, parseStudioShortcuts } from '../src/browser/studio-shortcuts.js'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('studio fullscreen falls back on browser rejection and follows a native Escape', async () => {
  const doc = Object.assign(new EventTarget(), { fullscreenEnabled: true, fullscreenElement: null as object | null })
  let layout = false
  let requests = 0
  const root = {
    async requestFullscreen() {
      if (++requests === 1) throw new Error('Fullscreen disabled by the embedding browser')
      doc.fullscreenElement = root
      doc.dispatchEvent(new Event('fullscreenchange'))
    },
  }
  const fullscreen = setupStudioFullscreen(Object.assign(doc, {
    documentElement: root,
    async exitFullscreen() { throw new Error('This test uses the native Escape action') },
  }) as unknown as Document, next => {
    if (layout === next) return false
    layout = next
    return true
  }, () => layout)

  fullscreen.enter()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 1)
  assert.equal(layout, true)
  assert.equal(doc.fullscreenElement, null)
  assert.equal(fullscreen.exit(), true)
  assert.equal(layout, false)

  fullscreen.enter()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(layout, true)
  assert.equal(doc.fullscreenElement, root)
  doc.fullscreenElement = null
  doc.dispatchEvent(new Event('fullscreenchange'))
  assert.equal(layout, false)
})

test('a pending fullscreen request is released when the player leaves the studio', async () => {
  const doc = Object.assign(new EventTarget(), { fullscreenEnabled: true, fullscreenElement: null as object | null })
  let layout = false
  let restoreFocus = true
  let enterNative!: () => void
  let requestsToExit = 0
  const root = {
    requestFullscreen() {
      return new Promise<void>(resolve => {
        enterNative = () => {
          doc.fullscreenElement = root
          doc.dispatchEvent(new Event('fullscreenchange'))
          resolve()
        }
      })
    },
  }
  const fullscreen = setupStudioFullscreen(Object.assign(doc, {
    documentElement: root,
    async exitFullscreen() {
      requestsToExit++
      doc.fullscreenElement = null
      doc.dispatchEvent(new Event('fullscreenchange'))
    },
  }) as unknown as Document, (next, focus = true) => {
    if (layout === next) return false
    layout = next
    restoreFocus = focus
    return true
  }, () => layout)

  fullscreen.enter()
  assert.equal(layout, true)
  assert.equal(fullscreen.exit(false), true)
  assert.equal(layout, false)
  assert.equal(restoreFocus, false)
  enterNative()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requestsToExit, 1)
  assert.equal(doc.fullscreenElement, null)
  assert.equal(layout, false)
  assert.equal(restoreFocus, false)
})

test('studio shortcuts preserve order, validate pins, and retain the three live controls', () => {
  assert.deepEqual(parseStudioShortcuts(undefined), defaultStudioShortcuts())
  assert.deepEqual(parseStudioShortcuts({
    order: ['pinnedColor', 'color', 'color', 'unknown', 'previousColor', 'pinnedBrush'],
    pinnedColor: '#AABBCC', pinnedBrush: 'fountain',
  }), {
    order: ['pinnedColor', 'color', 'previousColor', 'pinnedBrush', 'brush'],
    pinnedColor: '#aabbcc', pinnedBrush: 'fountain',
  })
  assert.deepEqual(parseStudioShortcuts({
    order: ['pinnedColor', 'pinnedBrush'],
    pinnedBrush: 'toString', pinnedColor: 'transparent',
  }), defaultStudioShortcuts())
})

test('moderation login errors expose typed ban details and format the remaining duration', async t => {
  const ban = { reason: '违反画室规则', expiresAt: 61_000 }
  const response = { error: '账号已封禁', code: 'account_banned', ban }
  t.mock.method(globalThis, 'fetch', async () => Response.json(response, { status: 403 }))
  await assert.rejects(api('auth/login', 'POST', {}), (error: unknown) =>
    error instanceof AccountBannedLoginError && error.ban.expiresAt === ban.expiresAt && error.ban.reason === ban.reason)
  await assert.rejects(api('admin/action', 'POST', {}), (error: unknown) =>
    error instanceof Error && !(error instanceof AccountBannedLoginError))
  assert.equal(formatBanRemaining(null, 0), '永久封禁')
  assert.equal(formatBanRemaining(ban.expiresAt, 0), '1 分钟 1 秒')
  assert.equal(formatBanRemaining(ban.expiresAt, ban.expiresAt), '封禁已到期，可以重新登录')
})

test('scoped list searches wait for composition to finish and stop after leaving a tab', () => {
  const field = new EventTarget() as HTMLInputElement
  const controller = new AbortController()
  const updates: string[] = []
  watchListSearch(field, () => updates.push('load'), 0, {
    signal: controller.signal,
    before: () => updates.push('invalidate'),
  })
  field.dispatchEvent(new Event('compositionstart'))
  field.dispatchEvent(new Event('input'))
  assert.deepEqual(updates, [])
  field.dispatchEvent(new Event('compositionend'))
  assert.deepEqual(updates, ['invalidate', 'load'])
  controller.abort()
  field.dispatchEvent(new Event('input'))
  field.dispatchEvent(new Event('search'))
  assert.deepEqual(updates, ['invalidate', 'load'])
})

test('API reads can be cancelled with a caller-provided signal', async t => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_path: string, options: RequestInit) => {
    assert.equal(options.signal, controller.signal)
    options.signal?.throwIfAborted()
    return Response.json({ ok: true })
  })
  assert.deepEqual(await api('admin/users', 'GET', undefined, controller.signal), { ok: true })
  controller.abort()
  await assert.rejects(api('admin/users', 'GET', undefined, controller.signal), { name: 'AbortError' })
})

test('hash route and author deep-link parsing/serialization preserve ?room= query params', () => {
  for (const route of hashRoutes) {
    assert.equal(parseHashRoute(serializeHashRoute(route)), route)
  }
  assert.equal(parseHashRoute(' #Gallery '), 'gallery')
  assert.equal(parseHashRoute('ADMIN'), 'admin')
  assert.equal(parseHashRoute('#studio'), null)
  assert.equal(parseHashRoute('#unknown'), null)
  assert.equal(parseHashRoute(''), null)

  const url = new URL('https://example.com/?room=ABC234#gallery')
  assert.equal(url.searchParams.get('room'), 'ABC234')
  assert.equal(parseHashRoute(url.hash), 'gallery')
  url.hash = serializeHashRoute('profile')
  assert.equal(url.searchParams.get('room'), 'ABC234')
  assert.equal(url.hash, '#profile')

  const uuid = '12345678-1234-4123-8123-123456789abc'
  assert.equal(parseAuthorHash(serializeAuthorHash(uuid)), uuid)
  assert.equal(parseAuthorHash(serializeAuthorHash('user_custom_123')), 'user_custom_123')
  assert.equal(parseAuthorHash('#author=u1'), 'u1')
  assert.equal(parseHashRoute(serializeAuthorHash(uuid)), null)
  assert.equal(parseAuthorHash('#author=../evil'), null)
  assert.equal(parseAuthorHash('#author=%2e%2e%2fevil'), null)
  assert.equal(parseAuthorHash('#author=<script>'), null)
  assert.equal(parseAuthorHash('#author=%ZZ'), null)
  assert.equal(parseAuthorHash('#author='), null)
})

test('sanitizeHttpUrl, safeHexColor, and escapeHtml reject unsafe inputs', () => {
  assert.equal(sanitizeHttpUrl(' https://moewdoodle.example/artist?id=1 '), 'https://moewdoodle.example/artist?id=1')
  assert.equal(sanitizeHttpUrl('http://localhost:8095/test'), 'http://localhost:8095/test')
  assert.equal(sanitizeHttpUrl('https://moewdoodle.example/@artist'), 'https://moewdoodle.example/@artist')
  assert.equal(sanitizeHttpUrl('http://user@evil.com'), '')
  assert.equal(sanitizeHttpUrl('https://admin:secret@evil.com/login'), '')
  assert.equal(sanitizeHttpUrl('https://google.com@evil.com'), '')
  assert.equal(sanitizeHttpUrl('http://:secret@evil.com'), '')
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '')
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), '')
  assert.equal(sanitizeHttpUrl('vbscript:msgbox(1)'), '')
  assert.equal(sanitizeHttpUrl('/relative/path'), '')
  assert.equal(sanitizeHttpUrl('   '), '')

  assert.equal(safeHexColor('#Ab12Ef'), '#Ab12Ef')
  assert.equal(safeHexColor(' #0d84ff '), '#0d84ff')
  assert.equal(safeHexColor('red'), '#3b82f6')
  assert.equal(safeHexColor('#123;background:url(x)'), '#3b82f6')

  assert.equal(
    escapeHtml(`<a href="x" title='y'>Tom & Jerry</a>`),
    '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;Tom &amp; Jerry&lt;/a&gt;',
  )
})

test('buildGalleryQuery and getWorkStatusLabel format gallery queries and badges', () => {
  assert.equal(
    buildGalleryQuery({ sort: 'latest', tag: '全部', q: '   ', offset: -5 }),
    'reviews?featured=1&sort=latest&offset=0&limit=24',
  )
  assert.equal(
    buildGalleryQuery({ sort: 'likes', tag: '萌宠', q: ' 小猫 ', offset: 24, limit: 12 }),
    'reviews?featured=1&sort=likes&tag=%E8%90%8C%E5%AE%A0&q=%E5%B0%8F%E7%8C%AB&offset=24&limit=12',
  )
  assert.equal(
    buildGalleryQuery({ sort: 'latest', tag: '全部', q: '', period: 'week', activityId: 5, offset: 0 }),
    'reviews?featured=1&sort=latest&period=week&activityId=5&offset=0&limit=24',
  )

  assert.equal(getWorkStatusLabel({ featured: 1, submitted: 1 }), '已精选')
  assert.equal(getWorkStatusLabel({ featured: 1, submitted: 0 }), '已精选')
  assert.equal(getWorkStatusLabel({ featured: 0, submitted: 1 }), '待审核')
  assert.equal(getWorkStatusLabel({ featured: 0, submitted: 0 }), '云端存档')
})

test('filterPublicRooms and paginateRooms handle search, page boundaries, and shrinking lists', () => {
  const rooms: RoomSummary[] = Array.from({ length: 7 }, (_, i) => ({
    id: `RM000${i + 2}`,
    title: i === 6 ? '猫咪茶绘屋' : `画室 ${i + 1}`,
    mode: i % 2 === 0 ? 'guess' : 'together',
    count: i + 1,
    capacity: i === 3 ? 4 : 8,
    locked: i === 1,
    visibility: 'public',
  }))

  assert.equal(filterPublicRooms(rooms, '').length, 7)
  assert.deepEqual(filterPublicRooms(rooms, 'rm0008').map(r => r.id), ['RM0008'])
  assert.deepEqual(filterPublicRooms(rooms, '茶绘').map(r => r.id), ['RM0003', 'RM0005', 'RM0007', 'RM0008'])
  assert.deepEqual(filterPublicRooms(rooms, '猫咪').map(r => r.id), ['RM0008'])
  assert.deepEqual(filterPublicRooms(rooms, '', 'together', true).map(r => r.id), ['RM0007'])
  assert.deepEqual(filterPublicRooms(rooms, '猫咪', 'guess', true).map(r => r.id), ['RM0008'])
  assert.deepEqual(filterPublicRooms(rooms, '猫咪', 'together', true), [])

  const emptyPage = paginateRooms([], 2, 6)
  assert.deepEqual(emptyPage, { items: [], page: 0, totalPages: 1, total: 0 })

  const sixRooms = paginateRooms(rooms.slice(0, 6), 0, 6)
  assert.equal(sixRooms.totalPages, 1)
  assert.equal(sixRooms.items.length, 6)

  const page0 = paginateRooms(rooms, 0, 6)
  assert.equal(page0.totalPages, 2)
  assert.equal(page0.page, 0)
  assert.equal(page0.items.length, 6)

  const page1 = paginateRooms(rooms, 1, 6)
  assert.equal(page1.totalPages, 2)
  assert.equal(page1.page, 1)
  assert.equal(page1.items.length, 1)
  assert.equal(page1.items[0].id, 'RM0008')

  const clampedAfterShrink = paginateRooms(rooms.slice(0, 5), 3, 6)
  assert.equal(clampedAfterShrink.page, 0)
  assert.equal(clampedAfterShrink.totalPages, 1)
  assert.equal(clampedAfterShrink.items.length, 5)

  assert.equal(paginateRooms(rooms, -2, 6).page, 0)
  assert.equal(paginateRooms(rooms, Number.NaN, 6).page, 0)
})

test('admin queries preserve independent filters and current-page offsets', () => {
  assert.equal(
    buildAdminUsersQuery({ q: ' cat+1@example.test ', role: 'member', ban: 'active', sort: 'login' }, 25),
    'admin/users?role=member&ban=active&sort=login&limit=25&offset=25&q=cat%2B1%40example.test',
  )
  assert.equal(
    buildAdminReviewsQuery({ status: 'pending', q: ' 橘猫 ', limit: 100, offset: 0 }),
    'admin/reviews?status=pending&q=%E6%A9%98%E7%8C%AB&limit=100&offset=0',
  )
  assert.equal(buildAdminReviewsQuery({ status: 'featured', activityId: 5 }), 'admin/reviews?status=featured&activityId=5')
  assert.equal(
    buildAdminReviewsQuery({ status: 'pending', activityId: 5, mode: 'guess', period: 'week' }),
    'admin/reviews?status=pending&mode=guess&period=week&activityId=5',
  )
  assert.equal(
    buildAdminAuditQuery({ q: 'review-reject', action: 'review-reject', period: 'today', limit: 50, offset: 50 }),
    'admin/audit?action=review-reject&period=today&limit=50&offset=50&q=review-reject',
  )
  assert.equal(
    buildAdminMatchesQuery({ q: '茶绘', period: 'month', limit: 50, offset: 0 }),
    'admin/matches?period=month&limit=50&offset=0&q=%E8%8C%B6%E7%BB%98',
  )
})

test('admin labels and export helpers preserve audit and review details', () => {
  assert.equal(formatAdminActionLabel('review-reject'), '驳回投稿')
  assert.equal(formatAdminActionLabel('custom-action'), 'custom-action')

  assert.equal(getAdminReviewBadge({ featured: 1, submitted: 1 }), '已精选')
  assert.equal(getAdminReviewBadge({ featured: 0, submitted: 1 }), '待审核')
  assert.equal(getAdminReviewBadge({ featured: 0, submitted: 0 }), '未投稿')

  const csv = serializeCsvRows([
    ['名称', '说明'],
    ['小猫', '含"引号",和逗号'],
  ])
  assert.ok(csv.startsWith('\uFEFF'))
  assert.ok(csv.includes('"含""引号"",和逗号"'))
  assert.equal(JSON.parse(serializeJsonRows([{ id: 1, ok: true }]))[0].id, 1)

  const formulaPayloads = [
    "=cmd|'/C calc'!A0",
    '=HYPERLINK("http://evil.com","click")',
    '+1+1',
    '-1+1',
    '@SUM(1+1)',
    '\t=1+1',
    '\r=1+1',
  ]
  for (const payload of formulaPayloads) {
    assert.equal(sanitizeCsvCell(payload), `'${payload}`)
  }
  const formulaCsv = serializeCsvRows([formulaPayloads])
  assert.ok(formulaCsv.includes(`"'=cmd|'/C calc'!A0"`))
  assert.ok(formulaCsv.includes(`"'=HYPERLINK(""http://evil.com"",""click"")"`))
  assert.ok(formulaCsv.includes(`"'+1+1"`))
  assert.ok(formulaCsv.includes(`"'-1+1"`))
  assert.ok(formulaCsv.includes(`"'@SUM(1+1)"`))
  assert.ok(formulaCsv.includes(`"'\t=1+1"`))
  assert.ok(formulaCsv.includes(`"'\r=1+1"`))

  assert.equal(clampPageOffset(100, 80, 100), 0)
  assert.equal(clampPageOffset(200, 150, 50), 100)
  assert.equal(clampPageOffset(150, 120, 50), 100)
  assert.equal(clampPageOffset(50, 80, 50), 50)
  assert.equal(clampPageOffset(100, 0, 50), 0)
})

test('index.html, main.ts, admin.ts, studio-layout.ts, and style.css satisfy all DOM, layout, voice, chat, and CSS contracts', async () => {
  const [html, mainSrc, adminSrc, layoutSrc, cssSrc] = await Promise.all([
    readFile(resolve(rootDir, 'index.html'), 'utf8'),
    readFile(resolve(rootDir, 'src/browser/main.ts'), 'utf8'),
    readFile(resolve(rootDir, 'src/browser/admin.ts'), 'utf8'),
    readFile(resolve(rootDir, 'src/browser/studio-layout.ts'), 'utf8'),
    readFile(resolve(rootDir, 'src/browser/style.css'), 'utf8'),
  ])

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]))

  const requiredIds = [
    // #board-dock & #replay-controls
    'hand-tool', 'zoom-out', 'zoom-reset', 'zoom-in', 'import-board-file', 'import-board', 'export-board', 'export', 'undo', 'redo',
    'replay-author', 'replay-tags', 'replay-like', 'replay-submit', 'replay-remix', 'replay-png', 'replay-pdf',
    // Chat island + voice, movable floating panels, invite & voting
    'chat-island', 'chat-panel', 'chat-pin', 'chat-collapse', 'chat-voice-pill',
    'voice-bar', 'voice-mode-button', 'voice-options', 'voice-leave', 'voice-members', 'voice-status',
    'settings-voice-threshold', 'settings-voice-meter',
    'messages', 'chat-form', 'chat-input', 'chat-send', 'copy-invite', 'chat-toggle', 'island-danmaku',
    'studio-layout-btn', 'studio-layout-editor', 'layout-side-left', 'layout-side-right', 'layout-swap-cards', 'layout-reset-all',
    'studio-enter-immersion', 'studio-exit-immersion',
    'layout-announcer', 'layout-snap-x', 'layout-snap-y',
    'studio-pen-panel-toggle', 'studio-pen-panel-close', 'studio-scoreboard-toggle', 'studio-scoreboard-close',
    'mobile-undo', 'mobile-redo', 'mobile-solo-next',
    'layout-preview', 'layout-active-card', 'layout-reset-card', 'layout-shortcut-editor', 'layout-editor-toolbar', 'layout-editor-settings-toggle',
    'layout-cancel', 'studio-layout-done', 'mobile-pen-island', 'leave-studio-dialog',
    'pen-panel', 'room-sidebar', 'scoreboard-panel',
    'vote-banner', 'vote-banner-text', 'vote-banner-progress', 'vote-follow', 'vote-reroll', 'vote-end',
    // Lobby (#21, #22, #23)
    'featured-cards', 'rooms-search', 'rooms-pagination', 'rooms-prev', 'rooms-page-info', 'rooms-next',
    // Social, Gallery, Profile, Author modal
    'gallery-search', 'gallery-clear-filters', 'gallery-load-more', 'gallery-count',
    'profile-works', 'profile-works-count', 'author-dialog', 'author-dialog-title', 'author-dialog-body',
  ]
  for (const id of requiredIds) {
    assert.ok(htmlIds.has(id), `index.html missing required id="${id}"`)
  }
  assert.equal(htmlIds.has('studio-sidebar'), false)
  assert.equal(htmlIds.has('sidebar-backdrop'), false)
  assert.equal(htmlIds.has('mobile-pen-toggle'), false)
  assert.match(html, /<section id="pen-panel"[\s\S]*id="board-secondary-tools"/)
  assert.match(html, /<div id="board-dock"[\s\S]*id="room-settings"[\s\S]*id="solo-next"/)
  assert.ok(html.indexOf('id="leave"') < html.indexOf('id="room-title"'))

  for (const tab of ['rooms', 'users', 'words', 'reviews', 'audit', 'matches', 'data', 'settings']) {
    assert.ok(html.includes(`data-admin="${tab}"`), `index.html missing admin tab data-admin="${tab}"`)
  }

  // Verify every static ID lookup in main.ts exists in index.html
  const dynamicMainIds = new Set(['submit-tags'])
  for (const match of mainSrc.matchAll(/\b(?:el|button|form|dialog|input|select|bind|submit)\(\s*['"]([a-z0-9-]+)['"]/g)) {
    const id = match[1]
    if (!dynamicMainIds.has(id)) {
      assert.ok(htmlIds.has(id), `main.ts references missing HTML id="${id}"`)
    }
  }

  // Verify static ID lookups in admin.ts exist in index.html
  const dynamicAdminIds = new Set(['managed-words'])
  for (const match of adminSrc.matchAll(/\b(?:el|button|form|dialog|input|select|bind|submit)\(\s*['"]([a-z0-9-]+)['"]/g)) {
    const id = match[1]
    if (!dynamicAdminIds.has(id)) {
      assert.ok(htmlIds.has(id), `admin.ts references missing HTML id="${id}"`)
    }
  }

  // Verify static ID lookups in studio-layout.ts exist in index.html
  for (const match of layoutSrc.matchAll(/getElementById\(\s*['"]([a-z0-9-]+)['"]\s*\)/g)) {
    const id = match[1]
    assert.ok(htmlIds.has(id), `studio-layout.ts references missing HTML id="${id}"`)
  }

  // Verify chat + voice placement on #chat-island & scoreboard controls inside #room-sidebar
  const chatIslandStart = html.indexOf('<div id="chat-island"')
  const studioHeadingStart = html.indexOf('<div class="studio-heading"')
  const chatIslandSlice = html.slice(chatIslandStart, studioHeadingStart)
  assert.ok(chatIslandSlice.includes('id="chat-panel"'), '#chat-panel must live inside #chat-island')
  assert.ok(chatIslandSlice.includes('id="voice-bar"'), '#voice-bar must live inside #chat-panel on #chat-island')
  assert.ok(chatIslandSlice.includes('id="messages"'), '#messages must live inside #chat-panel on #chat-island')
  assert.ok(chatIslandSlice.includes('id="chat-input"'), '#chat-input must live inside #chat-panel on #chat-island')
  assert.ok(chatIslandSlice.includes('id="chat-send"'), '#chat-send must live inside #chat-panel on #chat-island')
  assert.ok(chatIslandSlice.includes('id="chat-pin"'), '#chat-pin must live inside #chat-panel on #chat-island')
  assert.ok(chatIslandSlice.includes('id="chat-collapse"'), '#chat-collapse must live inside #chat-panel on #chat-island')
  for (const id of [
    'round-status', 'clock', 'round-progress', 'connection', 'island-notice', 'room-reconnect',
    'island-vote-count', 'vote-banner', 'vote-follow', 'phase-start', 'round-choices', 'round-results', 'phase-review',
  ]) {
    assert.ok(chatIslandSlice.includes(`id="${id}"`), `#${id} must live inside #chat-island`)
    assert.equal([...html.matchAll(new RegExp(`id="${id}"`, 'g'))].length, 1, `#${id} must be rendered once`)
  }

  const roomSidebarStart = html.indexOf('<aside id="room-sidebar"')
  const roomSidebarSlice = html.slice(roomSidebarStart, html.indexOf('</aside>', roomSidebarStart))
  assert.equal(roomSidebarSlice.includes('id="chat-panel"'), false, '#chat-panel must not be nested inside #room-sidebar')
  assert.ok(roomSidebarSlice.includes('id="vote-reroll"'), '#vote-reroll must be inside #room-sidebar')
  assert.ok(roomSidebarSlice.includes('id="vote-end"'), '#vote-end must be inside #room-sidebar')

  assert.equal(html.includes('class="board-heading"'), false, 'the board must not show a duplicate round status')

  assert.equal(mainSrc.includes('auth-dialog'), false)
  assert.equal(mainSrc.includes('chat-close'), false)
  assert.equal(html.includes('chat-close'), false)
  assert.ok(html.includes('viewport-fit=cover'), 'viewport meta must include viewport-fit=cover for mobile safe areas')

  // Lobby #featured-cards must not carry .room-list and loadHome must render statically without rAF loop
  assert.ok(!/<ul id="featured-cards"[^>]*room-list/.test(html), '#featured-cards must not have room-list class')
  const loadHomeSlice = mainSrc.slice(mainSrc.indexOf('async function loadHome()'), mainSrc.indexOf('function setupStudio('))
  const thumbnailSlice = mainSrc.slice(mainSrc.indexOf('function cloudThumbnail('), mainSrc.indexOf('async function loadHome()'))
  assert.ok(loadHomeSlice.includes('cloudThumbnail('))
  assert.ok(thumbnailSlice.includes('renderMarksToCanvas('))
  assert.equal((loadHomeSlice + thumbnailSlice).includes('requestAnimationFrame'), false)

  // Practice undo-safe clear, submit mode, voice integration, voting & self-mute sync, a11y
  assert.ok(mainSrc.includes('painter.loadBoard([])'))
  assert.ok(mainSrc.includes('mode: submission.mode'))
  assert.ok(mainSrc.includes('reviews/submit-image'))
  assert.ok(mainSrc.includes('RoomVoiceClient'))
  assert.ok(mainSrc.includes("event.type === 'voice-state'"))
  assert.ok(mainSrc.includes("event.type === 'voice-signal'"))
  assert.ok(mainSrc.includes('voiceClient.leave()'))
  assert.ok(mainSrc.includes("'host-mute'"))
  assert.ok(mainSrc.includes('投票禁言'))
  assert.ok(mainSrc.includes('解除禁言'))
  assert.ok(mainSrc.includes('已禁言'))
  assert.ok(mainSrc.includes('voiceClient.setMuted(true)'))
  assert.ok(mainSrc.includes('thumb.tabIndex = 0'))
  assert.ok(mainSrc.includes("thumb.setAttribute('role', 'button')"))
  assert.ok(mainSrc.includes('if (dlg.open) dlg.close()'))

  // Admin fixes
  assert.ok(adminSrc.includes("'review-reject'"))
  assert.ok(adminSrc.includes('clampPageOffset(userOffset, data.total, pageLimit)'))
  assert.ok(adminSrc.includes('clampPageOffset(reviewOffset, data.total, pageLimit)'))
  assert.ok(adminSrc.includes('clampPageOffset(state.offset, data.total, pageLimit)'))
  assert.ok(cssSrc.includes('.admin-card-table tbody tr'))

  // CSS contracts
  assert.equal(cssSrc.includes('var(--border)'), false)
  assert.equal(cssSrc.includes('var(--surface-2'), false)
  assert.equal(cssSrc.includes('min-width: 170px'), false)
  assert.equal(cssSrc.includes('width: 160px'), false)
  assert.equal(cssSrc.includes('overflow: hidden !important'), false)
  assert.ok(cssSrc.includes('#featured-cards {\n  display: grid;'))
  assert.ok(cssSrc.includes('grid-template-columns: minmax(0, 1fr);'))
  assert.ok(cssSrc.includes('.voice-bar {'))
  assert.ok(cssSrc.includes('.chat-island-panel {'))
  assert.match(cssSrc, /\.chat-island-panel\s*\{[^}]*top: calc\(100% - 1px\)/)
  assert.match(cssSrc, /\.chat-island\.expand-upward \.chat-island-panel\s*\{[^}]*bottom: calc\(100% - 1px\)/)
  assert.ok(cssSrc.includes('.card-drag-handle {'))
  assert.ok(cssSrc.includes('.layout-snap-guide {'))
  assert.ok(cssSrc.includes('@media (max-width: 900px)'))
  assert.ok(cssSrc.includes('.vote-banner {'))
  assert.ok(cssSrc.includes('.player-muted-badge {'))
  assert.ok(cssSrc.includes('.player-mute-vote-btn {'))
  assert.ok(cssSrc.includes('.player-row-controls {'))
  assert.match(cssSrc, /#pen-panel, #room-sidebar\s*\{[^}]*position: fixed;[^}]*overflow: auto;/)
  assert.match(cssSrc, /\.studio-grid\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\);/)
  assert.ok(cssSrc.includes('--chat-danmaku-shift-x'), 'danmaku must clamp horizontal shift inside viewport')
  assert.match(cssSrc, /@keyframes danmakuScroll\s*{\s*from\s*{\s*transform: translateX\(var\(--danmaku-track-width\)\);\s*}\s*to\s*{\s*transform: translateX\(-100%\);/)
  assert.ok(cssSrc.includes('.chat-island-panel.is-compact'), 'compact chat island panel styling must protect #chat-form on short viewports')
  assert.match(html, /<dialog id="studio-layout-editor"[^>]*>/, 'layout controls must block ordinary studio input while editing')
  assert.match(cssSrc, /dialog\.studio-layout-editor\[open\][^}]*background: transparent/, 'the live studio must remain visible under layout controls')
  assert.equal(cssSrc.includes('--drawer-closed-offset'), false)

  const setupStudioSlice = mainSrc.slice(mainSrc.indexOf('function setupStudio('), mainSrc.indexOf('function updateTools('))
  assert.ok(setupStudioSlice.includes("button('save-review').disabled = false"))
  assert.ok(setupStudioSlice.includes("button('phase-start').disabled = false"))
  assert.ok(setupStudioSlice.includes("button('room-settings').disabled = false"))

  const setStudioModeSlice = mainSrc.slice(mainSrc.indexOf('setStudioMode: mode =>'), mainSrc.indexOf('restoreOnlineState:'))
  assert.ok(setStudioModeSlice.includes('renderVoteBanner(null)'))
  assert.ok(setStudioModeSlice.includes("button('chat-toggle').disabled = true"), 'replay should keep a read-only status island')
})

test('vote UI helpers compute visibility, vote banner state, per-player mute controls, and self-mute UI', () => {
  const players: RoomPlayer[] = [
    { id: 'u1', name: '房主猫', online: true, score: 10, guessed: false, muted: false },
    { id: 'u2', name: '小橘', online: true, score: 6, guessed: false, muted: true },
    { id: 'u3', name: '旁观者', online: true, score: 0, guessed: false, spectator: true },
  ]
  const baseRoom: Pick<RoomState, 'room' | 'phase' | 'artist' | 'players' | 'vote'> = {
    room: { id: 'ABC234', title: '测试房', mode: 'guess', count: 3, capacity: 8, locked: false, visibility: 'public' },
    phase: 'drawing',
    artist: 'u1',
    players,
    vote: null,
  }

  assert.equal(getSelfPlayer(baseRoom, 'u2')?.id, 'u2')
  assert.equal(getSelfPlayer(baseRoom, 'missing'), undefined)
  assert.equal(getSelfPlayer(null, 'u1'), undefined)
  assert.equal(isPlayerMuted(players[1]), true)
  assert.equal(isPlayerMuted(players[0]), false)
  assert.equal(isPlayerMuted(undefined), false)

  // Artist during drawing: cannot see skip, CAN see reroll/end/restart
  assert.deepEqual(getRoomVoteButtonVisibility(baseRoom, 'u1'), {
    skip: false,
    reroll: true,
    end: true,
    restart: true,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  // Non-artist guesser during drawing: sees all 4
  assert.deepEqual(getRoomVoteButtonVisibility(baseRoom, 'u2'), {
    skip: true,
    reroll: true,
    end: true,
    restart: true,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  // Spectator sees none
  assert.deepEqual(getRoomVoteButtonVisibility(baseRoom, 'u3'), {
    skip: false,
    reroll: false,
    end: false,
    restart: false,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  // Phase checks: choosing, reveal, lobby, finished, and non-guess mode
  assert.deepEqual(getRoomVoteButtonVisibility({ ...baseRoom, phase: 'choosing' }, 'u2'), {
    skip: false,
    reroll: true,
    end: true,
    restart: true,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  assert.deepEqual(getRoomVoteButtonVisibility({ ...baseRoom, phase: 'reveal' }, 'u2'), {
    skip: false,
    reroll: false,
    end: true,
    restart: true,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  assert.deepEqual(getRoomVoteButtonVisibility({ ...baseRoom, phase: 'lobby' }, 'u2'), {
    skip: false,
    reroll: false,
    end: false,
    restart: false,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  assert.deepEqual(getRoomVoteButtonVisibility({
    ...baseRoom,
    room: { ...baseRoom.room, mode: 'together' },
  }, 'u2'), {
    skip: false,
    reroll: false,
    end: false,
    restart: false,
    skipVoted: false,
    rerollVoted: false,
    endVoted: false,
    restartVoted: false,
  })
  // Active vote marks alreadyVoted on matching button
  assert.equal(getRoomVoteButtonVisibility({
    ...baseRoom,
    vote: { kind: 'reroll', action: 'reroll', initiatorId: 'u1', voters: ['u1'], needed: 2 },
  }, 'u1').rerollVoted, true)

  // formatVoteSummary covers all 7 vote kinds
  assert.equal(formatVoteSummary({ kind: 'skip' }), '投票跳过')
  assert.equal(formatVoteSummary({ kind: 'restart' }), '投票重开')
  assert.equal(formatVoteSummary({ kind: 'reroll' }), '投票换题')
  assert.equal(formatVoteSummary({ kind: 'end' }), '投票结束对局')
  assert.equal(formatVoteSummary({ kind: 'kick', targetName: '小橘' }), '投票移出 小橘')
  assert.equal(formatVoteSummary({ kind: 'mute', targetName: '小橘' }), '投票禁言 小橘')
  assert.equal(formatVoteSummary({ kind: 'unmute', targetName: '小橘' }), '投票解除禁言 小橘')

  // getVoteBannerState handles hidden, followable, alreadyVoted, and excluded target/artist/spectator
  assert.equal(getVoteBannerState(baseRoom, 'u1').visible, false)
  assert.deepEqual(
    getVoteBannerState({
      ...baseRoom,
      vote: { kind: 'mute', action: 'mute', targetId: 'u2', targetName: '小橘', initiatorId: 'u1', voters: ['u1'], needed: 2 },
    }, 'u3'),
    {
      visible: true,
      kind: 'mute',
      targetId: 'u2',
      summary: '投票禁言 小橘',
      progressText: '1/2 票',
      count: 1,
      needed: 2,
      alreadyVoted: false,
      canVote: true,
      buttonLabel: '跟投',
    },
  )
  assert.equal(
    getVoteBannerState({
      ...baseRoom,
      vote: { kind: 'mute', action: 'mute', targetId: 'u2', targetName: '小橘', initiatorId: 'u1', voters: ['u1'], needed: 2 },
    }, 'u1').buttonLabel,
    '已投票',
  )
  assert.equal(
    getVoteBannerState({
      ...baseRoom,
      vote: { kind: 'mute', action: 'mute', targetId: 'u2', targetName: '小橘', initiatorId: 'u1', voters: ['u1'], needed: 2 },
    }, 'u2').buttonLabel,
    '无法参与',
  )
  assert.equal(
    getVoteBannerState({
      ...baseRoom,
      vote: { kind: 'skip', action: 'skip', initiatorId: 'u2', voters: ['u2'], needed: 1 },
    }, 'u1').canVote,
    false,
  )
  assert.equal(
    getVoteBannerState({
      ...baseRoom,
      vote: { kind: 'reroll', action: 'reroll', initiatorId: 'u1', voters: ['u1'], needed: 2 },
    }, 'u3').buttonLabel,
    '无法参与',
  )

  // getPlayerMuteControlState
  assert.equal(getPlayerMuteControlState(players[0], 'u1', 'u1').isSelf, true)
  assert.equal(getPlayerMuteControlState(players[0], 'u1', 'u1').canVoteMute, false)
  assert.deepEqual(
    getPlayerMuteControlState(players[1], 'u1', 'u1', { kind: 'unmute', targetId: 'u2', voters: ['u1'] }),
    {
      isSelf: false,
      isMuted: true,
      showMutedBadge: true,
      canVoteMute: true,
      voteKind: 'unmute',
      voteLabel: '解除禁言',
      voteAlreadyCast: true,
      canHostMute: true,
      hostMuteLabel: '房主解禁',
      hostTargetMuted: false,
    },
  )
  assert.deepEqual(
    getPlayerMuteControlState(players[0], 'u2', 'u1'),
    {
      isSelf: false,
      isMuted: false,
      showMutedBadge: false,
      canVoteMute: true,
      voteKind: 'mute',
      voteLabel: '投票禁言',
      voteAlreadyCast: false,
      canHostMute: false,
      hostMuteLabel: '房主禁言',
      hostTargetMuted: true,
    },
  )

  // getSelfMuteUiState
  assert.deepEqual(
    getSelfMuteUiState({ online: true, roomJoined: true, selfMuted: true, voiceJoined: true, voiceJoining: false, voiceMuted: false }),
    {
      chatDisabled: true,
      chatPlaceholder: '你已被禁言，暂时无法发言或猜词',
      voiceJoinDisabled: true,
      voiceMuteDisabled: true,
      voiceMuteLabel: '已被禁言',
      voiceMutedClass: true,
      shouldForceVoiceMute: true,
    },
  )
  assert.deepEqual(
    getSelfMuteUiState({ online: true, roomJoined: true, selfMuted: false, voiceJoined: true, voiceJoining: false, voiceMuted: false }),
    {
      chatDisabled: false,
      chatPlaceholder: '猜答案或发弹幕',
      voiceJoinDisabled: true,
      voiceMuteDisabled: false,
      voiceMuteLabel: '静音',
      voiceMutedClass: false,
      shouldForceVoiceMute: false,
    },
  )
  assert.deepEqual(
    getSelfMuteUiState({ online: true, roomJoined: false, selfMuted: false, voiceJoined: false, voiceJoining: false, voiceMuted: false }),
    {
      chatDisabled: false,
      chatPlaceholder: '猜答案或发弹幕',
      voiceJoinDisabled: true,
      voiceMuteDisabled: true,
      voiceMuteLabel: '静音',
      voiceMutedClass: false,
      shouldForceVoiceMute: false,
    },
  )

  // Missing/empty selfId & viewerId guards
  for (const emptyId of [undefined, null, ''] as const) {
    assert.deepEqual(getRoomVoteButtonVisibility(baseRoom, emptyId), {
      skip: false,
      reroll: false,
      end: false,
      restart: false,
      skipVoted: false,
      rerollVoted: false,
      endVoted: false,
      restartVoted: false,
    })
    assert.deepEqual(getPlayerMuteControlState(players[0], emptyId, 'u1'), {
      isSelf: false,
      isMuted: false,
      showMutedBadge: false,
      canVoteMute: false,
      voteKind: 'mute',
      voteLabel: '投票禁言',
      voteAlreadyCast: false,
      canHostMute: false,
      hostMuteLabel: '房主禁言',
      hostTargetMuted: true,
    })
    assert.deepEqual(getPlayerMuteControlState(players[1], emptyId, 'u1', { kind: 'unmute', targetId: 'u2', voters: ['u1'] }), {
      isSelf: false,
      isMuted: true,
      showMutedBadge: true,
      canVoteMute: false,
      voteKind: 'unmute',
      voteLabel: '解除禁言',
      voteAlreadyCast: false,
      canHostMute: false,
      hostMuteLabel: '房主解禁',
      hostTargetMuted: false,
    })
  }

  // Exact boundary check for self mute/unmute system notices (prevents substring collision)
  assert.equal(isSelfMuteSystemNotice('猫 已被投票禁言。', '猫'), true)
  assert.equal(isSelfMuteSystemNotice('猫 已被投票解除禁言。', '猫'), true)
  assert.equal(isSelfMuteSystemNotice('房主已禁言 猫。', '猫'), true)
  assert.equal(isSelfMuteSystemNotice('房主已解除 猫 的禁言。', '猫'), true)
  assert.equal(isSelfMuteSystemNotice('小猫 已被投票禁言。', '猫'), false)
  assert.equal(isSelfMuteSystemNotice('小猫 已被投票解除禁言。', '猫'), false)
  assert.equal(isSelfMuteSystemNotice('房主已禁言 小猫。', '猫'), false)
  assert.equal(isSelfMuteSystemNotice('房主已解除 小猫 的禁言。', '猫'), false)
  assert.equal(isSelfMuteSystemNotice('房主已禁言 a b。', 'b'), false)
  assert.equal(isSelfMuteSystemNotice('猫 已被投票禁言。', undefined), false)
})

test('studio-layout pure helpers validate persistence, clamp positions, snap edges, flip chat island, and detect narrow viewports', () => {
  // Persistence & sanitization
  assert.deepEqual(parseStudioLayout(null), defaultStudioLayout())
  assert.deepEqual(parseStudioLayout('not-json'), defaultStudioLayout())
  assert.deepEqual(parseStudioLayout('[]'), defaultStudioLayout())
  assert.deepEqual(
    parseStudioLayout(JSON.stringify({
      sidebarSide: 'left',
      sidebarOrder: ['scoreboard', 'pen'],
      chatPinned: true,
      floating: {
        pen: { x: 40.6, y: 120.2 },
        chat: { x: Number.NaN, y: 50 },
        unknown: { x: 10, y: 10 },
      },
    })),
    {
      sidebarSide: 'left',
      sidebarOrder: ['scoreboard', 'pen'],
      chatPinned: true,
      floating: { pen: { x: 41, y: 120 } },
    },
  )
  // Duplicate order falls back safely
  assert.deepEqual(
    parseStudioLayout(JSON.stringify({ sidebarOrder: ['pen', 'pen'], sidebarSide: 'top' })).sidebarOrder,
    ['pen', 'scoreboard'],
  )
  const roundTripped = parseStudioLayout(serializeStudioLayout({
    sidebarSide: 'left',
    sidebarOrder: ['scoreboard', 'pen'],
    floating: { dock: { x: 120, y: 600 } },
    chatPinned: true,
  }))
  assert.deepEqual(roundTripped, {
    sidebarSide: 'left',
    sidebarOrder: ['scoreboard', 'pen'],
    floating: { dock: { x: 120, y: 600 } },
    chatPinned: true,
  })
  const mobileLayout: StudioLayoutState = {
    ...defaultStudioLayout(),
    floating: { mobilePen: { x: 40, y: 500 } },
    narrowFloating: { mobilePen: { x: 16, y: 360 } },
    narrowSizes: { dock: { width: 200, height: 100 } },
    shortcuts: {
      order: ['previousColor', 'brush', 'color', 'pinnedBrush', 'pinnedColor'],
      pinnedBrush: 'fountain',
      pinnedColor: '#121826',
    },
  }
  assert.deepEqual(parseStudioLayout(serializeStudioLayout(mobileLayout)), mobileLayout)
  assert.deepEqual(parseStudioLayout(JSON.stringify({ ...mobileLayout, mobilePenEdge: 'left' })), mobileLayout)
  assert.deepEqual(parseStudioLayout(serializeStudioLayout({
    ...mobileLayout,
    shortcuts: { order: ['previousColor'], pinnedColor: 'invalid' },
  })).shortcuts, { order: ['previousColor', 'brush', 'color'] })
  assert.equal(isLayoutDefault(mobileLayout), false)

  // Narrow / mobile viewport detection
  assert.equal(isNarrowStudioViewport(360, 740), true)
  assert.equal(isNarrowStudioViewport(390, 844), true)
  assert.equal(isNarrowStudioViewport(900, 700), true)
  assert.equal(isNarrowStudioViewport(901, 700), false)
  assert.equal(isNarrowStudioViewport(844, 390), true)
  assert.equal(isNarrowStudioViewport(1024, 520), true)
  assert.equal(isNarrowStudioViewport(1025, 520), false)
  assert.equal(isNarrowStudioViewport(1440, 900), false)
  assert.equal(isNarrowStudioViewport(0, 700), false)
  assert.equal(isNarrowStudioViewport(Number.NaN, 700), false)

  // Viewport clamping & oversized card safety
  assert.deepEqual(
    clampCardPosition({ x: -100, y: -50 }, { width: 300, height: 240 }, { width: 1280, height: 800 }),
    { x: 8, y: 8 },
  )
  assert.deepEqual(
    clampCardPosition({ x: 2000, y: 1500 }, { width: 300, height: 240 }, { width: 1280, height: 800 }),
    { x: 972, y: 552 },
  )
  assert.deepEqual(
    clampCardPosition({ x: 500, y: 500 }, { width: 600, height: 900 }, { width: 400, height: 500 }, { left: 10, top: 20 }),
    { x: 18, y: 28 },
  )

  // Keyboard stepping
  assert.deepEqual(
    stepCardPosition({ x: 100, y: 100 }, 'ArrowLeft', false, { width: 300, height: 200 }, { width: 1280, height: 800 }),
    { x: 84, y: 100 },
  )
  assert.deepEqual(
    stepCardPosition({ x: 100, y: 100 }, 'ArrowDown', true, { width: 300, height: 200 }, { width: 1280, height: 800 }),
    { x: 100, y: 132 },
  )
  assert.equal(
    stepCardPosition({ x: 100, y: 100 }, 'Enter', false, { width: 300, height: 200 }, { width: 1280, height: 800 }),
    null,
  )

  // Sidebar edge snap detection
  assert.equal(shouldSnapToSidebar({ left: 20, right: 320, width: 300 }, 1440), 'left')
  assert.equal(shouldSnapToSidebar({ left: 1110, right: 1410, width: 300 }, 1440), 'right')
  assert.equal(shouldSnapToSidebar({ left: 400, right: 700, width: 300 }, 1440), null)

  const viewport = { width: 800, height: 600 }
  assert.deepEqual(
    snapStudioCard({ x: 344, y: 253, width: 100, height: 100 }, [], viewport),
    { x: 350, y: 250, width: 100, height: 100, xGuide: 400, yGuide: 300 },
  )
  assert.deepEqual(
    snapStudioCard({ x: 109, y: 231, width: 80, height: 60 }, [{ x: 100, y: 150, width: 140, height: 80 }], viewport),
    { x: 100, y: 230, width: 80, height: 60, xGuide: 100, yGuide: 230 },
  )
  assert.deepEqual(
    snapStudioCard({ x: -80, y: 640, width: 100, height: 70 }, [{ x: 1, y: 598, width: 100, height: 80 }], viewport),
    { x: 8, y: 522, width: 100, height: 70, xGuide: undefined, yGuide: undefined },
  )
  assert.deepEqual(
    resizeStudioCard({ x: 425, y: 370, width: 170, height: 140 }, { x: 800, y: 500 }, viewport, { width: 150, height: 42 }),
    { x: 425, y: 370, width: 367, height: 222 },
  )

  // Chat island upward flip & horizontal edge clamping
  assert.equal(shouldChatExpandUpward({ top: 10, bottom: 48 }, 900), false)
  assert.equal(shouldChatExpandUpward({ top: 820, bottom: 858 }, 900), true)
  assert.equal(computeChatPanelShiftX({ left: 620, width: 200 }, 430, 1440), 0)
  // Right edge: pill at [1200..1400], center=1300, idealLeft=1085, maxLeft=1002 => shift=-83
  assert.equal(computeChatPanelShiftX({ left: 1200, width: 200 }, 430, 1440), -83)
  // Left edge: pill at [8..208], center=108, idealLeft=-107, clampedLeft=8 => shift=+115
  assert.equal(computeChatPanelShiftX({ left: 8, width: 200 }, 430, 1440), 115)
  assert.equal(computeChatPanelMaxHeight({ top: 10, bottom: 48 }, 900, false, 460), 460)
  assert.equal(computeChatPanelMaxHeight({ top: 10, bottom: 48 }, 360, false, 460), 298)
  assert.equal(computeChatPanelMaxHeight({ top: 260, bottom: 298 }, 900, true, 460), 246)
  assert.equal(computeChatPanelMaxHeight({ top: 80, bottom: 125 }, 180, false), 41)
  // Short narrow viewport / mobile soft keyboard uses full available height instead of starving the form
  assert.equal(computeNarrowChatCap(260), 212)
  assert.equal(computeNarrowChatCap(390), 342)
  assert.equal(computeNarrowChatCap(844), 460)
  // Keyboard-detaching a second card cascades away from an occupied floating coordinate
  assert.deepEqual(
    avoidCardOverlap(
      { x: 1000, y: 100 },
      [{ x: 1000, y: 100 }],
      { width: 300, height: 240 },
      { width: 1440, height: 900 },
    ),
    { x: 976, y: 124 },
  )
  assert.deepEqual(
    avoidCardOverlap(
      { x: 500, y: 100 },
      [{ x: 1000, y: 100 }],
      { width: 300, height: 240 },
      { width: 1440, height: 900 },
    ),
    { x: 500, y: 100 },
  )

  // Order & default helpers
  assert.deepEqual(swapSidebarOrder(['pen', 'scoreboard']), ['scoreboard', 'pen'])
  assert.equal(areAllSidebarCardsFloating({ floating: { pen: { x: 10, y: 10 } } }), false)
  assert.equal(areAllSidebarCardsFloating({ floating: { pen: { x: 10, y: 10 }, scoreboard: { x: 20, y: 20 } } }), true)
  assert.equal(isLayoutDefault(defaultStudioLayout()), true)
  assert.equal(isLayoutDefault({ ...defaultStudioLayout(), sidebarSide: 'left' }), false)
  assert.equal(isLayoutDefault({ ...defaultStudioLayout(), floating: { chat: { x: 20, y: 20 } } }), false)
})
