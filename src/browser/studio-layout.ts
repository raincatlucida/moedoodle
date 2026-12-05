import { defaultStudioShortcuts, parseStudioShortcuts, renderShortcutEditor, type StudioShortcuts } from './studio-shortcuts.js'

export type StudioCardId = 'pen' | 'scoreboard' | 'chat' | 'dock' | 'mobilePen' | 'heading'
export type SidebarCardId = 'pen' | 'scoreboard'
export type SidebarSide = 'right' | 'left'
export type DrawerTab = 'all' | 'pen' | 'scoreboard'

export interface CardPosition {
  x: number
  y: number
}

export interface RectSize {
  width: number
  height: number
}

export interface ViewportInsets {
  top?: number
  right?: number
  bottom?: number
  left?: number
}

export interface StudioLayoutState {
  sidebarSide: SidebarSide
  sidebarOrder: [SidebarCardId, SidebarCardId]
  floating: Partial<Record<StudioCardId, CardPosition>>
  sizes?: Partial<Record<StudioCardId, RectSize>>
  narrowFloating?: Partial<Record<StudioCardId, CardPosition>>
  narrowSizes?: Partial<Record<StudioCardId, RectSize>>
  chatPinned: boolean
  shortcuts?: StudioShortcuts
}

export const STUDIO_LAYOUT_STORAGE_KEY = 'moew-studio-layout-v1'
const STUDIO_CARD_IDS: readonly StudioCardId[] = ['pen', 'scoreboard', 'chat', 'dock', 'mobilePen', 'heading']
const CARD_LABELS: Record<StudioCardId, string> = {
  pen: '画笔卡片',
  scoreboard: '记分板卡片',
  chat: '灵动岛',
  dock: '画布控制栏',
  mobilePen: '快捷栏',
  heading: '画室标题栏',
}
const CARD_MIN_SIZES: Record<StudioCardId, RectSize> = {
  pen: { width: 196, height: 124 },
  scoreboard: { width: 196, height: 120 },
  chat: { width: 162, height: 32 },
  dock: { width: 150, height: 46 },
  mobilePen: { width: 150, height: 42 },
  heading: { width: 230, height: 42 },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readCardPair<First extends string, Second extends string>(value: unknown, first: First, second: Second) {
  const result: Partial<Record<StudioCardId, Record<First | Second, number>>> = {}
  if (!isRecord(value)) return result
  for (const id of STUDIO_CARD_IDS) {
    const candidate = value[id]
    if (!isRecord(candidate)) continue
    const x = candidate[first]
    const y = candidate[second]
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      result[id] = { [first]: Math.round(x), [second]: Math.round(y) } as Record<First | Second, number>
    }
  }
  return result
}

export function defaultStudioLayout(): StudioLayoutState {
  return {
    sidebarSide: 'right',
    sidebarOrder: ['pen', 'scoreboard'],
    floating: {},
    chatPinned: false,
  }
}

export function isNarrowStudioViewport(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false
  return width <= 900 || (width <= 1024 && height <= 520)
}

export function parseStudioLayout(raw: string | null | undefined): StudioLayoutState {
  const base = defaultStudioLayout()
  if (!raw) return base
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base
    if (parsed.sidebarSide === 'left' || parsed.sidebarSide === 'right') {
      base.sidebarSide = parsed.sidebarSide
    }
    if (
      Array.isArray(parsed.sidebarOrder)
      && parsed.sidebarOrder.length === 2
      && ((parsed.sidebarOrder[0] === 'pen' && parsed.sidebarOrder[1] === 'scoreboard')
        || (parsed.sidebarOrder[0] === 'scoreboard' && parsed.sidebarOrder[1] === 'pen'))
    ) {
      base.sidebarOrder = [parsed.sidebarOrder[0], parsed.sidebarOrder[1]]
    }
    if (typeof parsed.chatPinned === 'boolean') {
      base.chatPinned = parsed.chatPinned
    }
    base.floating = readCardPair(parsed.floating, 'x', 'y')
    const sizes = readCardPair(parsed.sizes, 'width', 'height')
    const narrowFloating = readCardPair(parsed.narrowFloating, 'x', 'y')
    const narrowSizes = readCardPair(parsed.narrowSizes, 'width', 'height')
    if (Object.keys(sizes).length) base.sizes = sizes
    if (Object.keys(narrowFloating).length) base.narrowFloating = narrowFloating
    if (Object.keys(narrowSizes).length) base.narrowSizes = narrowSizes
    if (parsed.shortcuts !== undefined) base.shortcuts = parseStudioShortcuts(parsed.shortcuts)
  } catch {
    return base
  }
  return base
}

export function serializeStudioLayout(state: StudioLayoutState): string {
  return JSON.stringify(state)
}

export function clampCardPosition(
  pos: CardPosition,
  cardSize: RectSize,
  viewport: RectSize,
  insets: ViewportInsets = {},
): CardPosition {
  const margin = 8
  const minX = margin + Math.max(0, insets.left ?? 0)
  const minY = margin + Math.max(0, insets.top ?? 0)
  const safeWidth = Math.max(0, Number.isFinite(cardSize.width) ? cardSize.width : 0)
  const safeHeight = Math.max(0, Number.isFinite(cardSize.height) ? cardSize.height : 0)
  const vpW = Math.max(0, Number.isFinite(viewport.width) ? viewport.width : 0)
  const vpH = Math.max(0, Number.isFinite(viewport.height) ? viewport.height : 0)
  const maxX = Math.max(minX, vpW - safeWidth - margin - Math.max(0, insets.right ?? 0))
  const maxY = Math.max(minY, vpH - safeHeight - margin - Math.max(0, insets.bottom ?? 0))
  const rawX = Number.isFinite(pos.x) ? pos.x : minX
  const rawY = Number.isFinite(pos.y) ? pos.y : minY
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, rawX))),
    y: Math.round(Math.min(maxY, Math.max(minY, rawY))),
  }
}

export interface StudioCardRect extends CardPosition, RectSize {}

export function snapStudioCard(
  rect: StudioCardRect,
  peers: readonly StudioCardRect[],
  viewport: RectSize,
  insets: ViewportInsets = {},
  threshold = 10,
) {
  const position = clampCardPosition(rect, rect, viewport, insets)
  const min = clampCardPosition({ x: 0, y: 0 }, rect, viewport, insets)
  const max = clampCardPosition({ x: viewport.width, y: viewport.height }, rect, viewport, insets)
  function snapAxis(axis: 'x' | 'y', size: 'width' | 'height') {
    const origin = position[axis]
    let value = origin
    let guide: number | undefined
    let distance = threshold
    const offsets = [0, rect[size] / 2, rect[size]]
    const align = (line: number, offset: number) => {
      const candidate = Math.round(line - offset)
      const delta = Math.abs(candidate - origin)
      if (delta > distance || (guide !== undefined && delta === distance) || candidate < min[axis] || candidate > max[axis]) return
      value = candidate
      guide = line
      distance = delta
    }
    align(viewport[size] / 2, offsets[1])
    for (const peer of peers) {
      for (const line of [peer[axis], peer[axis] + peer[size] / 2, peer[axis] + peer[size]]) {
        for (const offset of offsets) align(line, offset)
      }
    }
    return { value, guide }
  }
  const horizontal = snapAxis('x', 'width')
  const vertical = snapAxis('y', 'height')
  return { ...rect, x: horizontal.value, y: vertical.value, xGuide: horizontal.guide, yGuide: vertical.guide }
}

export function stepCardPosition(
  pos: CardPosition,
  key: string,
  shiftKey: boolean,
  cardSize: RectSize,
  viewport: RectSize,
  insets?: ViewportInsets,
): CardPosition | null {
  const step = shiftKey ? 32 : 16
  let dx = 0
  let dy = 0
  if (key === 'ArrowLeft') dx = -step
  else if (key === 'ArrowRight') dx = step
  else if (key === 'ArrowUp') dy = -step
  else if (key === 'ArrowDown') dy = step
  else return null
  return clampCardPosition({ x: pos.x + dx, y: pos.y + dy }, cardSize, viewport, insets)
}

export function shouldSnapToSidebar(
  cardRect: { left: number; right: number; width: number },
  viewportWidth: number,
  snapThreshold = 44,
): SidebarSide | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return null
  if (cardRect.left <= snapThreshold) return 'left'
  if (viewportWidth - cardRect.right <= snapThreshold) return 'right'
  return null
}

function clampCardSize(size: RectSize, viewport: RectSize, minimum: RectSize, insets: ViewportInsets = {}): RectSize {
  return {
    width: Math.round(Math.min(Math.max(1, viewport.width - 16 - (insets.left ?? 0) - (insets.right ?? 0)), Math.max(minimum.width, size.width))),
    height: Math.round(Math.min(Math.max(1, viewport.height - 24 - (insets.top ?? 0) - (insets.bottom ?? 0)), Math.max(minimum.height, size.height))),
  }
}

export function resizeStudioCard(
  rect: StudioCardRect,
  change: CardPosition,
  viewport: RectSize,
  minimum: RectSize,
  insets: ViewportInsets = {},
): StudioCardRect {
  const maxWidth = Math.max(1, viewport.width - rect.x - 8 - (insets.right ?? 0))
  const maxHeight = Math.max(1, viewport.height - rect.y - 8 - (insets.bottom ?? 0))
  return {
    x: rect.x,
    y: rect.y,
    width: Math.round(Math.min(maxWidth, Math.max(minimum.width, rect.width + change.x))),
    height: Math.round(Math.min(maxHeight, Math.max(minimum.height, rect.height + change.y))),
  }
}

export function shouldChatExpandUpward(
  pillRect: { top: number; bottom: number },
  viewportHeight: number,
  estimatedPanelHeight = 340,
  margin = 12,
  insets: ViewportInsets = {},
): boolean {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return false
  const spaceBelow = viewportHeight - pillRect.bottom - Math.max(margin, insets.bottom ?? 0)
  const spaceAbove = pillRect.top - Math.max(margin, insets.top ?? 0)
  return spaceBelow < estimatedPanelHeight && spaceAbove > spaceBelow
}

export function computeChatPanelShiftX(
  pillRect: { left: number; width: number },
  panelWidth: number,
  viewportWidth: number,
  margin = 8,
  insets: ViewportInsets = {},
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || panelWidth <= 0) return 0
  const center = pillRect.left + pillRect.width / 2
  const idealLeft = center - panelWidth / 2
  const minLeft = Math.max(margin, insets.left ?? 0)
  const maxLeft = Math.max(minLeft, viewportWidth - panelWidth - Math.max(margin, insets.right ?? 0))
  const clampedLeft = Math.min(maxLeft, Math.max(minLeft, idealLeft))
  return Math.round(clampedLeft - idealLeft)
}

export function computeChatPanelMaxHeight(
  pillRect: { top: number; bottom: number },
  viewportHeight: number,
  upward: boolean,
  cap = 460,
  margin = 14,
): number {
  const available = (upward ? pillRect.top : viewportHeight - pillRect.bottom) - margin
  if (!Number.isFinite(available)) return cap
  return Math.round(Math.min(cap, Math.max(0, available)))
}

export function computeNarrowChatCap(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 460
  if (viewportHeight <= 560) return Math.max(160, Math.round(viewportHeight - 48))
  return Math.min(460, Math.round(viewportHeight * 0.68))
}

export function avoidCardOverlap(
  pos: CardPosition,
  occupied: readonly CardPosition[],
  cardSize: RectSize,
  viewport: RectSize,
  insets: ViewportInsets = {},
): CardPosition {
  let candidate = clampCardPosition(pos, cardSize, viewport, insets)
  for (let attempt = 0; attempt < 4; attempt++) {
    const collides = occupied.some(other => Math.abs(other.x - candidate.x) <= 16 && Math.abs(other.y - candidate.y) <= 16)
    if (!collides) break
    const shiftedDown = clampCardPosition({ x: candidate.x - 24, y: candidate.y + 24 }, cardSize, viewport, insets)
    if (shiftedDown.x !== candidate.x || shiftedDown.y !== candidate.y) {
      candidate = shiftedDown
    } else {
      candidate = clampCardPosition({ x: candidate.x + 24, y: candidate.y - 24 }, cardSize, viewport, insets)
    }
  }
  return candidate
}

export function swapSidebarOrder(order: readonly [SidebarCardId, SidebarCardId]): [SidebarCardId, SidebarCardId] {
  return [order[1], order[0]]
}

export function areAllSidebarCardsFloating(state: Pick<StudioLayoutState, 'floating'>): boolean {
  return Boolean(state.floating.pen && state.floating.scoreboard)
}

export function isLayoutDefault(state: StudioLayoutState): boolean {
  return (
    state.sidebarSide === 'right'
    && state.sidebarOrder[0] === 'pen'
    && state.sidebarOrder[1] === 'scoreboard'
    && Object.keys(state.floating).length === 0
    && Object.keys(state.sizes ?? {}).length === 0
    && Object.keys(state.narrowFloating ?? {}).length === 0
    && Object.keys(state.narrowSizes ?? {}).length === 0
  )
}

export interface StudioLayoutController {
  syncLayout: () => void
  positionChatPanel: () => void
  openDrawer: (tab?: DrawerTab, trigger?: HTMLElement | null) => void
  closeDrawer: (restoreFocus?: boolean) => void
  isDrawerOpen: () => boolean
  isNarrow: () => boolean
  setStudioActive: (active: boolean, isReplay: boolean) => void
  getChatPinned: () => boolean
  setChatPinned: (pinned: boolean) => void
  hasCustomChatPosition: () => boolean
  isEditingLayout: () => boolean
  isImmersive: () => boolean
  exitImmersion: () => boolean
  updateDrawerBadge: (opts: { hasVote?: boolean; penColor?: string }) => void
}

export interface StudioLayoutOptions {
  animationSpeed?: () => number
  onBeforeOpenDrawer?: () => void
  onBeforeOpenLayout?: () => void
  onImmersionChange?: (immersive: boolean) => void
  onChangeShortcuts?: (config: StudioShortcuts) => void
  onFeedback?: (message: string) => void
}

export function setupStudioFullscreen(
  document: Document,
  switchLayout: (next: boolean, restoreFocus?: boolean) => boolean,
  isImmersive: () => boolean,
) {
  const root = document.documentElement
  let ownsFullscreen = false
  let fullscreenRequest: Promise<void> | undefined
  let fullscreenExit: Promise<void> | undefined

  function exitNative() {
    if (!ownsFullscreen || document.fullscreenElement !== root || fullscreenExit) return
    fullscreenExit = document.exitFullscreen()
    void fullscreenExit.catch(() => {
      // 浏览器可在请求处理时自行退出，最终状态以 fullscreenchange 为准。
    }).finally(() => { fullscreenExit = undefined })
  }

  function enter() {
    if (fullscreenExit || !switchLayout(true)) return
    if (fullscreenRequest || document.fullscreenElement || !document.fullscreenEnabled || !root.requestFullscreen) return
    ownsFullscreen = true
    try {
      fullscreenRequest = root.requestFullscreen()
    } catch {
      // 保留已进入的网页全屏布局。
      ownsFullscreen = false
      return
    }
    void fullscreenRequest.then(() => {
      if (!isImmersive()) exitNative()
    }).catch(() => { ownsFullscreen = false }).finally(() => { fullscreenRequest = undefined })
  }

  function exit(restoreFocus = true) {
    if (!switchLayout(false, restoreFocus)) return false
    exitNative()
    return true
  }

  document.addEventListener('fullscreenchange', () => {
    if (!ownsFullscreen) return
    if (document.fullscreenElement === root) {
      if (!isImmersive()) exitNative()
      return
    }
    ownsFullscreen = false
    switchLayout(false)
  })
  return { enter, exit }
}

function readStoredLayout(): StudioLayoutState {
  try {
    return parseStudioLayout(localStorage.getItem(STUDIO_LAYOUT_STORAGE_KEY))
  } catch {
    return defaultStudioLayout()
  }
}

function writeStoredLayout(state: StudioLayoutState) {
  try {
    localStorage.setItem(STUDIO_LAYOUT_STORAGE_KEY, serializeStudioLayout(state))
  } catch { /* 存储不可用时仅保留本次会话布局。 */ }
}

export function setupStudioLayout(options: StudioLayoutOptions = {}): StudioLayoutController {
  const studio = document.getElementById('studio')!
  const studioGrid = document.getElementById('studio-grid')!
  const boardStage = studioGrid.querySelector<HTMLElement>('.board-stage')!
  const studioHeading = studio.querySelector<HTMLElement>('.studio-heading')!
  const chatIsland = document.getElementById('chat-island')!
  const chatIslandShell = chatIsland.querySelector<HTMLElement>('.chat-island-shell')!
  const chatIslandBar = chatIslandShell.querySelector<HTMLElement>('.chat-island-bar')!
  const safeAreaProbe = document.createElement('span')
  safeAreaProbe.className = 'studio-safe-area'
  safeAreaProbe.setAttribute('aria-hidden', 'true')
  chatIsland.before(safeAreaProbe)
  const clock = document.getElementById('clock')!
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const minigameControls = document.getElementById('minigame-controls')!
  const chatPanel = document.getElementById('chat-panel')!
  const penPanel = document.getElementById('pen-panel')!
  const roomSidebar = document.getElementById('room-sidebar')!
  const boardDock = document.getElementById('board-dock')!
  const mobilePen = document.getElementById('mobile-pen-island')!
  const announcer = document.getElementById('layout-announcer')!

  const layoutBtn = document.getElementById('studio-layout-btn') as HTMLButtonElement
  const editor = document.getElementById('studio-layout-editor') as HTMLDialogElement
  const editLayer = document.getElementById('layout-preview')!
  const editorToolbar = document.getElementById('layout-editor-toolbar')!
  const editorTools = editorToolbar.parentElement!
  const editorSettings = document.getElementById('layout-editor-settings')!
  const editorSettingsToggle = document.getElementById('layout-editor-settings-toggle') as HTMLButtonElement
  const activeCardSelect = document.getElementById('layout-active-card') as HTMLSelectElement
  const restoreCardBtn = document.getElementById('layout-reset-card') as HTMLButtonElement
  const shortcutEditor = document.getElementById('layout-shortcut-editor')!
  const sidebarOrder = document.getElementById('layout-sidebar-order')!
  const sideLeftBtn = document.getElementById('layout-side-left') as HTMLButtonElement
  const sideRightBtn = document.getElementById('layout-side-right') as HTMLButtonElement
  const swapCardsBtn = document.getElementById('layout-swap-cards') as HTMLButtonElement
  const resetAllBtn = document.getElementById('layout-reset-all') as HTMLButtonElement
  const doneBtn = document.getElementById('studio-layout-done') as HTMLButtonElement
  const cancelBtn = document.getElementById('layout-cancel') as HTMLButtonElement

  const penToggle = document.getElementById('studio-pen-panel-toggle') as HTMLButtonElement
  const penClose = document.getElementById('studio-pen-panel-close') as HTMLButtonElement
  const scoreboardToggle = document.getElementById('studio-scoreboard-toggle') as HTMLButtonElement
  const scoreboardClose = document.getElementById('studio-scoreboard-close') as HTMLButtonElement
  const enterImmersion = document.getElementById('studio-enter-immersion') as HTMLButtonElement
  const exitImmersion = document.getElementById('studio-exit-immersion') as HTMLButtonElement

  const chatPinBtn = document.getElementById('chat-pin') as HTMLButtonElement

  const cardElements: Record<StudioCardId, HTMLElement> = {
    pen: penPanel,
    scoreboard: roomSidebar,
    chat: chatIsland,
    dock: boardDock,
    mobilePen,
    heading: studioHeading,
  }
  let layout = readStoredLayout()
  let draft: StudioLayoutState | undefined
  let studioActive = false
  let replayActive = false
  let immersive = false
  let narrow = isNarrowStudioViewport(window.innerWidth, window.innerHeight)
  let drawerOpen = false
  let scoreboardOpen = false
  let scoreboardTimer = 0
  let lastDrawerTrigger: HTMLElement | null = null
  let announceTimer = 0
  let geometryFrame: number | undefined
  let needsLayout = false
  let viewportChanged = false
  let islandChanged = false
  let islandTarget: DOMRect | undefined
  let islandAnimation: Animation | undefined
  let islandSafeArea: ViewportInsets = {}
  let safeAreaMeasurement = ''

  function announce(text: string) {
    clearTimeout(announceTimer)
    announcer.textContent = text
    announceTimer = window.setTimeout(() => {
      if (announcer.textContent === text) announcer.textContent = ''
    }, 1200)
  }

  function getViewportSize(): RectSize {
    const vv = window.visualViewport
    return {
      width: Math.floor(vv?.width ?? window.innerWidth),
      height: Math.round(vv?.height ?? window.innerHeight),
    }
  }

  function getViewportOrigin(): CardPosition {
    const viewport = window.visualViewport
    return { x: viewport?.offsetLeft ?? 0, y: viewport?.offsetTop ?? 0 }
  }

  function syncRuntimeControls() {
    chatPinBtn.setAttribute('aria-pressed', String(layout.chatPinned))
    chatPinBtn.textContent = layout.chatPinned ? '已固定' : '固定'
  }

  function clearFloatingStyles(el: HTMLElement) {
    delete el.dataset.floating
    delete el.dataset.sized
    el.style.left = ''
    el.style.top = ''
    el.style.width = ''
    el.style.height = ''
    el.style.removeProperty('--studio-chat-height')
    el.style.zIndex = ''
    el.style.transform = ''
  }

  function stopIslandAnimation() {
    islandAnimation?.cancel()
    islandAnimation = undefined
    chatIslandBar.classList.remove('is-resizing')
    chatIsland.style.removeProperty('--studio-island-width')
  }

  function canAnimateIsland() {
    return studioActive && !replayActive && !draft && !chatIsland.hidden && chatPanel.hidden && chatIsland.dataset.sized !== 'true'
      && chatIsland.dataset.fit !== 'narrow'
      && !reduceMotion.matches && !document.documentElement.classList.contains('reduced-motion')
      && typeof chatIslandBar.animate === 'function'
  }

  function queueIslandResize() {
    if (!studioActive || gesture) return
    // 同一帧内保持上次宽度，等新文字和徽标更新完再测量目标。
    if (islandTarget && !islandAnimation && canAnimateIsland()) {
      chatIsland.style.setProperty('--studio-island-width', `${islandTarget.width}px`)
    }
    requestGeometry('island')
  }

  function refreshIslandSize() {
    const previousTarget = islandTarget
    const from = islandAnimation ? chatIslandBar.getBoundingClientRect() : previousTarget
    // 测量自然宽度时盖过正在插值的宽度，保留动画时间轴以便忽略同宽更新。
    if (islandAnimation) chatIslandBar.style.setProperty('width', '100%', 'important')
    chatIsland.style.removeProperty('--studio-island-width')
    let target = chatIslandShell.getBoundingClientRect()
    const floating = chatIsland.dataset.floating === 'true'
    const saved = floating ? positions(draft ?? layout).chat : undefined
    if (saved && target.width) {
      const origin = getViewportOrigin()
      placeFloatingCard(chatIsland, { x: saved.x - origin.x, y: saved.y - origin.y }, target, getViewportSize(), origin)
      target = chatIslandShell.getBoundingClientRect()
    }
    if (islandAnimation) chatIslandBar.style.removeProperty('width')
    islandTarget = target.width ? target : undefined

    if (!from || !islandTarget || !canAnimateIsland()) {
      stopIslandAnimation()
      return
    }
    if (target.width === previousTarget?.width && target.left === previousTarget.left) {
      if (islandAnimation) chatIsland.style.setProperty('--studio-island-width', `${target.width}px`)
      return
    }
    stopIslandAnimation()
    if (Math.abs(target.width - from.width) < 1 && Math.abs(target.left - from.left) < 1) return

    // 只动岛身，外壳和它下方的控件使用最终布局，画布无需逐帧重排。
    chatIsland.style.setProperty('--studio-island-width', `${target.width}px`)
    const startLeft = floating || immersive ? target.left : target.left + (target.width - from.width) / 2
    chatIslandBar.classList.add('is-resizing')
    const animation = chatIslandBar.animate([
      { width: `${from.width}px`, transform: `translateX(${from.left - startLeft}px)` },
      { width: `${target.width}px`, transform: 'translateX(0)' },
    ], { duration: 180 / (options.animationSpeed?.() ?? 1), easing: 'cubic-bezier(.22, .61, .36, 1)', fill: 'backwards' })
    islandAnimation = animation
    animation.onfinish = () => {
      if (islandAnimation !== animation) return
      islandAnimation = undefined
      chatIslandBar.classList.remove('is-resizing')
      if (!islandChanged) chatIsland.style.removeProperty('--studio-island-width')
    }
  }

  function measureChatPanel() {
    if (chatIsland.hidden) {
      studio.style.removeProperty('--studio-island-clearance')
      return
    }
    const vp = getViewportSize()
    const origin = getViewportOrigin()
    const measured = chatIslandShell.getBoundingClientRect()
    const pillRect = { left: measured.left - origin.x, width: measured.width, top: measured.top - origin.y, bottom: measured.bottom - origin.y, height: measured.height }
    if (pillRect.width === 0 && pillRect.height === 0) return

    const floating = chatIsland.dataset.floating === 'true'
    const fitsIsland = chatIsland.dataset.fit === 'narrow'
    const upward = shouldChatExpandUpward(pillRect, vp.height, 320, 12, islandSafeArea)
    chatIsland.classList.toggle('expand-upward', upward)
    const gap = window.innerHeight <= 460 ? 5 : 8
    const edgeInset = upward ? islandSafeArea.top ?? 0 : islandSafeArea.bottom ?? 0
    const available = computeChatPanelMaxHeight(pillRect, vp.height, upward, vp.height, gap * 2 + edgeInset)
    // 控制区在胶囊外浮动；始终给聊天面板预留一部分可用空间。
    const controlsCap = Math.min(160, available - Math.min(72, Math.floor(available / 3)))
    const controlsRect = minigameControls.hidden || !chatPanel.hidden ? null : minigameControls.getBoundingClientRect()
    const controlsHeight = controlsRect ? Math.min(Math.ceil(controlsRect.height), controlsCap) : 0
    const actionClearance = controlsHeight ? controlsHeight + gap : 0
    const controlsShiftX = floating && controlsRect && !fitsIsland
      ? computeChatPanelShiftX(pillRect, controlsRect.width, vp.width, 8, islandSafeArea)
      : 0
    chatIsland.style.setProperty('--minigame-controls-shift-x', `${controlsShiftX}px`)
    chatIsland.style.setProperty('--minigame-controls-max-h', `${controlsCap}px`)
    chatIsland.style.setProperty('--chat-action-clearance', `${actionClearance}px`)
    if (immersive || floating) studio.style.removeProperty('--studio-island-clearance')
    else studio.style.setProperty('--studio-island-clearance', `${Math.ceil(measured.bottom) + (upward ? 0 : actionClearance) + 8}px`)

    const safeWidth = Math.max(1, vp.width - Math.max(8, islandSafeArea.left ?? 0) - Math.max(8, islandSafeArea.right ?? 0))
    const defaultAnchor = !floating && chatIsland.dataset.sized !== 'true'
    const panelWidth = defaultAnchor || fitsIsland ? pillRect.width : Math.min(Math.max(pillRect.width, 430), safeWidth)
    const shiftX = defaultAnchor || fitsIsland ? 0 : computeChatPanelShiftX(pillRect, panelWidth, vp.width, 8, islandSafeArea)
    const widePanel = panelWidth >= 540
    const cap = widePanel ? 320 : narrow ? computeNarrowChatCap(vp.height) : 460
    const maxH = computeChatPanelMaxHeight(pillRect, vp.height, upward, cap, (narrow ? 8 : 14) + edgeInset)

    chatIsland.style.setProperty('--chat-panel-width', `${panelWidth}px`)
    chatIsland.style.setProperty('--chat-panel-shift-x', `${shiftX}px`)
    chatPanel.style.setProperty('--chat-panel-max-h', `${maxH}px`)
    chatPanel.classList.toggle('is-compact', maxH <= 250)
    chatPanel.classList.toggle('is-wide', widePanel)

    const danmakuWidth = Math.min(360, safeWidth)
    const danmakuShiftX = fitsIsland ? 0 : computeChatPanelShiftX(pillRect, danmakuWidth, vp.width, 8, islandSafeArea)
    chatIsland.style.setProperty('--chat-danmaku-shift-x', `${danmakuShiftX}px`)
    const belowDefaultTitle = !immersive && !upward && !floating && studioHeading.dataset.floating !== 'true'
    const railGap = belowDefaultTitle ? Math.max(6, Math.ceil(studioHeading.getBoundingClientRect().bottom - measured.bottom - actionClearance + 4)) : 6
    chatIsland.style.setProperty('--chat-danmaku-gap', `${railGap}px`)
  }

  function requestGeometry(scope: 'chat' | 'island' | 'layout' | 'viewport') {
    needsLayout ||= scope === 'layout' || scope === 'viewport'
    viewportChanged ||= scope === 'viewport'
    islandChanged ||= scope === 'island'
    if (geometryFrame !== undefined) return
    geometryFrame = requestAnimationFrame(() => {
      geometryFrame = undefined
      const refreshLayout = needsLayout
      const refreshViewport = viewportChanged
      const refreshIsland = islandChanged
      needsLayout = viewportChanged = islandChanged = false
      if (refreshViewport && window.visualViewport) {
        document.documentElement.style.setProperty('--studio-vvh', `${Math.round(window.visualViewport.height)}px`)
      }
      if (!studioActive) return
      if (refreshViewport) finishPreviewGesture(false)
      if (refreshLayout) applyLayout()
      else {
        if (refreshIsland) refreshIslandSize()
        measureChatPanel()
      }
    })
  }

  function positions(state: StudioLayoutState) {
    return narrow ? state.narrowFloating ??= {} : state.floating
  }

  function sizes(state: StudioLayoutState) {
    return narrow ? state.narrowSizes ??= {} : state.sizes ??= {}
  }

  function cardAvailable(id: StudioCardId) {
    return id !== 'pen' && id !== 'scoreboard' || Boolean(draft) || (id === 'pen' ? drawerOpen : scoreboardOpen)
  }

  function applyCardSize(id: StudioCardId, size?: RectSize) {
    const el = cardElements[id]
    if (size) el.dataset.sized = 'true'
    else delete el.dataset.sized
    el.style.width = size ? `${size.width}px` : ''
    if (id === 'chat') {
      if (size) el.style.setProperty('--studio-chat-height', `${size.height}px`)
      else el.style.removeProperty('--studio-chat-height')
      return
    }
    el.style.height = size ? `${size.height}px` : ''
  }

  function cardInsets(id: StudioCardId): ViewportInsets {
    if (id !== 'chat') return { top: 6 }
    return {
      left: Math.max(0, (islandSafeArea.left ?? 0) - 8),
      right: Math.max(0, (islandSafeArea.right ?? 0) - 8),
      top: Math.max(6, (islandSafeArea.top ?? 0) - 8),
      bottom: Math.max(0, (islandSafeArea.bottom ?? 0) - 8),
    }
  }

  function placeFloatingCard(el: HTMLElement, position: CardPosition, size: RectSize, viewport: RectSize, origin: CardPosition) {
    const fitted = clampCardPosition(position, size, viewport, el === chatIsland ? cardInsets('chat') : { top: 6 })
    el.style.left = `${fitted.x + origin.x}px`
    el.style.top = `${fitted.y + origin.y}px`
  }

  function applyLayout() {
    stopIslandAnimation()
    const state = draft ?? layout
    const viewport = getViewportSize()
    const origin = getViewportOrigin()
    const measurement = `${viewport.width}:${viewport.height}:${immersive}`
    if (studioActive && safeAreaMeasurement !== measurement) {
      safeAreaMeasurement = measurement
      const safe = getComputedStyle(safeAreaProbe)
      islandSafeArea = {
        top: Number.parseFloat(safe.paddingTop) || 0,
        right: Number.parseFloat(safe.paddingRight) || 0,
        bottom: Number.parseFloat(safe.paddingBottom) || 0,
        left: Number.parseFloat(safe.paddingLeft) || 0,
      }
    }
    narrow = isNarrowStudioViewport(window.innerWidth, window.innerHeight)
    const interactive = studioActive && !replayActive
    const fullTools = interactive && !immersive
    if (!fullTools) {
      closeDrawer(false)
      closeScoreboard(false)
    }

    studio.classList.toggle('is-narrow-studio', narrow)
    studio.classList.toggle('is-immersive', immersive)
    chatIsland.dataset.fit = viewport.width <= 600 ? 'narrow' : 'content'
    studio.style.setProperty('--studio-visible-width', `${viewport.width}px`)
    studio.style.setProperty('--studio-visible-height', `${viewport.height}px`)
    studio.style.setProperty('--studio-visible-left', `${origin.x}px`)
    studio.style.setProperty('--studio-visible-top', `${origin.y}px`)
    studio.style.setProperty('--studio-visible-bottom', `${Math.max(0, window.innerHeight - viewport.height - origin.y)}px`)
    penToggle.hidden = !fullTools
    scoreboardToggle.hidden = !fullTools
    penPanel.hidden = !fullTools || !cardAvailable('pen')
    roomSidebar.hidden = !fullTools || !cardAvailable('scoreboard')
    enterImmersion.hidden = !fullTools
    exitImmersion.hidden = !interactive || !immersive
    mobilePen.hidden = !interactive
    boardStage.inert = Boolean(draft)

    const savedPositions = positions(state)
    const savedSizes = sizes(state)
    for (const id of STUDIO_CARD_IDS) {
      const el = cardElements[id]
      const popup = id === 'pen' || id === 'scoreboard'
      const saved = savedPositions[id]
      if (!fullTools || !cardAvailable(id) || (!saved && !popup)) {
        clearFloatingStyles(el)
        continue
      }
      el.dataset.floating = 'true'
      const savedSize = savedSizes[id]
      applyCardSize(id, savedSize ? clampCardSize(savedSize, viewport, CARD_MIN_SIZES[id], id === 'chat' ? cardInsets(id) : undefined) : undefined)
      const size = { width: el.offsetWidth, height: el.offsetHeight }
      const preferred = saved ?? {
        x: state.sidebarSide === 'left' ? 0 : viewport.width,
        y: state.sidebarOrder[0] === id ? studioHeading.getBoundingClientRect().bottom - origin.y + 8 : viewport.height,
      }
      const current = { x: preferred.x - (saved ? origin.x : 0), y: preferred.y - (saved ? origin.y : 0) }
      placeFloatingCard(el, current, size, viewport, origin)
    }

    syncRuntimeControls()
    const island = studioActive ? chatIslandShell.getBoundingClientRect() : undefined
    islandTarget = island?.width ? island : undefined
    measureChatPanel()
    if (draft) renderPreview()
  }

  function openDrawer(_tab?: DrawerTab, trigger?: HTMLElement | null) {
    if (!studioActive || replayActive || immersive || draft) return
    options.onBeforeOpenDrawer?.()
    closeScoreboard(false)
    lastDrawerTrigger = trigger ?? penToggle
    drawerOpen = true
    penToggle.setAttribute('aria-expanded', 'true')
    applyLayout()
    penClose.focus({ preventScroll: true })
  }

  function closeDrawer(restoreFocus = true) {
    const wasOpen = drawerOpen
    drawerOpen = false
    penPanel.hidden = !draft
    penToggle.setAttribute('aria-expanded', 'false')
    if (wasOpen && restoreFocus && lastDrawerTrigger && !lastDrawerTrigger.hidden) {
      lastDrawerTrigger.focus({ preventScroll: true })
    }
    lastDrawerTrigger = null
  }

  function closeScoreboard(restoreFocus: boolean) {
    const wasOpen = scoreboardOpen
    clearTimeout(scoreboardTimer)
    scoreboardOpen = false
    roomSidebar.hidden = !draft
    scoreboardToggle.setAttribute('aria-expanded', 'false')
    if (wasOpen && restoreFocus) scoreboardToggle.focus({ preventScroll: true })
  }

  function scheduleScoreboardClose() {
    clearTimeout(scoreboardTimer)
    if (!scoreboardOpen || roomSidebar.matches(':hover') || roomSidebar.contains(document.activeElement)) return
    scoreboardTimer = window.setTimeout(() => closeScoreboard(false), 4000)
  }

  function setImmersive(next: boolean, restoreFocus = true) {
    if (next === immersive || (next && (!studioActive || replayActive || draft))) return false
    immersive = next
    options.onImmersionChange?.(next)
    applyLayout()
    if (restoreFocus) (next ? exitImmersion : enterImmersion).focus({ preventScroll: true })
    return true
  }

  const fullscreen = setupStudioFullscreen(document, setImmersive, () => immersive)

  interface PreviewGesture {
    id: StudioCardId
    target: HTMLButtonElement
    pointer: number
    origin: CardPosition
    initial: StudioCardRect
    next: StudioCardRect
    resize: boolean
    moved: boolean
  }

  const previewCards = new Map<StudioCardId, {
    card: HTMLElement
    move: HTMLButtonElement
    rect: StudioCardRect
  }>()
  let gesture: PreviewGesture | undefined
  const snapX = document.getElementById('layout-snap-x')!
  const snapY = document.getElementById('layout-snap-y')!

  function paintSnapGuides(x?: number, y?: number) {
    const origin = getViewportOrigin()
    snapX.hidden = x === undefined
    snapY.hidden = y === undefined
    if (x !== undefined) snapX.style.left = `${x + origin.x}px`
    if (y !== undefined) snapY.style.top = `${y + origin.y}px`
  }

  function paintPreviewCard(card: HTMLElement, rect: StudioCardRect) {
    card.style.setProperty('--preview-x', `${rect.x}px`)
    card.style.setProperty('--preview-y', `${rect.y}px`)
    card.style.setProperty('--preview-width', `${rect.width}px`)
    card.style.setProperty('--preview-height', `${rect.height}px`)
  }

  function placeEditorTools(rect: StudioCardRect) {
    const { width, height } = getViewportSize()
    const origin = getViewportOrigin()
    const centerX = origin.x + width / 2
    const defaultY = origin.y + height * .42
    editorTools.style.setProperty('--layout-editor-left', `${centerX}px`)
    editorTools.style.setProperty('--layout-editor-width', `${width}px`)
    editorTools.style.setProperty('--layout-editor-height', `${height}px`)
    const halfWidth = editorToolbar.offsetWidth / 2
    const halfHeight = editorToolbar.offsetHeight / 2
    const overlaps = rect.x < centerX + halfWidth && rect.x + rect.width > centerX - halfWidth
      && rect.y < defaultY + halfHeight && rect.y + rect.height > defaultY - halfHeight
    const top = overlaps ? origin.y + height * (rect.y + rect.height / 2 > defaultY ? .22 : .72) : defaultY
    editorTools.style.setProperty('--layout-editor-top', `${Math.round(top)}px`)
    editorTools.classList.toggle('is-low', top > origin.y + height / 2)
  }

  function setEditorSettings(open: boolean) {
    editorSettings.hidden = !open
    editorSettingsToggle.setAttribute('aria-expanded', String(open))
  }

  function selectPreviewCard(id: StudioCardId) {
    if (!draft) return
    activeCardSelect.value = id
    for (const [cardId, { card, move }] of previewCards) {
      card.classList.toggle('is-selected', cardId === id)
      move.setAttribute('aria-pressed', String(cardId === id))
    }
    restoreCardBtn.disabled = !positions(draft)[id]
    const active = previewCards.get(id)
    if (active) placeEditorTools(active.rect)
  }

  function renderPreview() {
    if (!draft || !editor.open || gesture) return
    const available: StudioCardId[] = []
    for (const [id, controls] of previewCards) {
      const el = id === 'chat' ? chatIslandBar : cardElements[id]
      const rect = el.getBoundingClientRect()
      const visible = cardAvailable(id) && Boolean(rect.width && rect.height)
      controls.card.hidden = !visible
      if (!visible) continue
      available.push(id)
      controls.rect = { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
      paintPreviewCard(controls.card, controls.rect)
    }

    const selected = activeCardSelect.value as StudioCardId
    if (available.join(',') !== Array.from(activeCardSelect.options, option => option.value).join(',')) {
      activeCardSelect.replaceChildren(...available.map(id => new Option(CARD_LABELS[id], id)))
    }
    const next = available.includes(selected) ? selected : available[0]
    if (next) selectPreviewCard(next)
    sideLeftBtn.setAttribute('aria-pressed', String(draft.sidebarSide === 'left'))
    sideRightBtn.setAttribute('aria-pressed', String(draft.sidebarSide === 'right'))
    sidebarOrder.textContent = draft.sidebarOrder[0] === 'pen' ? '画笔在上' : '记分板在上'
  }

  function applyPreviewEdit(id: StudioCardId, rect: StudioCardRect, resize: boolean) {
    if (!draft) return
    const savedPositions = positions(draft)
    const savedSizes = sizes(draft)
    savedPositions[id] = { x: rect.x, y: rect.y }
    if (resize) savedSizes[id] = { width: rect.width, height: rect.height }
    applyLayout()
    announce(`${CARD_LABELS[id]}已${resize ? '调整大小' : '移动'}`)
  }

  function updatedPreviewRect(id: StudioCardId, initial: StudioCardRect, dx: number, dy: number, resize: boolean, snap = false): StudioCardRect {
    const viewport = getViewportSize()
    const origin = getViewportOrigin()
    const insets = cardInsets(id)
    const size = clampCardSize(initial, viewport, { width: 1, height: 1 }, id === 'chat' ? insets : undefined)
    const start = { x: initial.x - origin.x, y: initial.y - origin.y }
    let next: StudioCardRect
    if (resize) {
      const position = clampCardPosition(start, size, viewport, insets)
      next = resizeStudioCard({ ...size, ...position }, { x: dx, y: dy }, viewport, CARD_MIN_SIZES[id], id === 'chat' ? insets : undefined)
    } else {
      const candidate = { ...size, x: start.x + dx, y: start.y + dy }
      if (snap) {
        const peers = [...previewCards].flatMap(([key, peer]) => key === id || peer.card.hidden ? [] : [{
          ...peer.rect, x: peer.rect.x - origin.x, y: peer.rect.y - origin.y,
        }])
        const snapped = snapStudioCard(candidate, peers, viewport, insets)
        paintSnapGuides(snapped.xGuide, snapped.yGuide)
        next = snapped
      } else {
        next = { ...size, ...clampCardPosition(candidate, size, viewport, insets) }
      }
    }
    return { ...next, x: next.x + origin.x, y: next.y + origin.y }
  }

  function finishPreviewGesture(commit: boolean) {
    if (!gesture) return
    const previous = gesture
    gesture = undefined
    paintSnapGuides()
    if (previous.target.hasPointerCapture(previous.pointer)) previous.target.releasePointerCapture(previous.pointer)
    if (previous.moved) {
      const island = cardElements[previous.id]
      island.style.transform = ''
      island.classList.remove('is-layout-moving')
    }
    if (commit && previous.moved) applyPreviewEdit(previous.id, previous.next, previous.resize)
    else if (previous.moved) applyLayout()
  }

  function restorePreviewCard(id: StudioCardId) {
    if (!draft) return
    delete positions(draft)[id]
    delete sizes(draft)[id]
    applyLayout()
    announce(`${CARD_LABELS[id]}已归位`)
  }

  for (const id of STUDIO_CARD_IDS) {
    const card = document.createElement('div')
    card.className = 'layout-edit-card'
    card.dataset.layoutCard = id
    const move = document.createElement('button')
    move.className = 'card-drag-handle'
    move.title = '移动' + CARD_LABELS[id]
    move.setAttribute('aria-label', move.title)
    const resize = document.createElement('button')
    resize.className = 'card-resize-handle'
    resize.title = '调整' + CARD_LABELS[id] + '大小'
    resize.setAttribute('aria-label', resize.title)
    card.append(move, resize)
    editLayer.append(card)
    const controls = { card, move, rect: { x: 0, y: 0, width: 0, height: 0 } }
    previewCards.set(id, controls)

    for (const [target, resizing] of [[move, false], [resize, true]] as const) {
      target.type = 'button'
      target.addEventListener('focus', () => selectPreviewCard(id))
      target.addEventListener('click', () => selectPreviewCard(id))
      target.addEventListener('pointerdown', event => {
        if (!draft || gesture || event.button !== 0) return
        selectPreviewCard(id)
        gesture = {
          id, target, pointer: event.pointerId,
          origin: { x: event.clientX, y: event.clientY },
          initial: controls.rect, next: controls.rect,
          resize: resizing, moved: false,
        }
        target.setPointerCapture(event.pointerId)
      })
      target.addEventListener('pointermove', event => {
        if (gesture?.pointer !== event.pointerId || gesture.target !== target) return
        const dx = event.clientX - gesture.origin.x
        const dy = event.clientY - gesture.origin.y
        if (!gesture.moved && Math.hypot(dx, dy) < 4) return
        const { initial } = gesture
        const island = cardElements[id]
        if (!gesture.moved) {
          gesture.moved = true
          island.dataset.floating = 'true'
          island.classList.add('is-layout-moving')
          island.style.left = `${initial.x}px`
          island.style.top = `${initial.y}px`
          applyCardSize(id, initial)
        }
        const next = updatedPreviewRect(id, initial, dx, dy, resizing, true)
        gesture.next = next
        if (resizing) applyCardSize(id, next)
        island.style.transform = `translate3d(${next.x - initial.x}px, ${next.y - initial.y}px, 0)`
        paintPreviewCard(card, next)
      })
      target.addEventListener('pointerup', event => {
        if (gesture?.pointer === event.pointerId && gesture.target === target) finishPreviewGesture(true)
      })
      for (const type of ['pointercancel', 'lostpointercapture'] as const) {
        target.addEventListener(type, event => {
          if (gesture?.pointer === event.pointerId && gesture.target === target) finishPreviewGesture(false)
        })
      }
      target.addEventListener('keydown', event => {
        if (!draft || gesture) return
        if (event.key === 'Home') {
          event.preventDefault()
          restorePreviewCard(id)
          return
        }
        const delta = event.shiftKey ? 32 : 16
        const dx = event.key === 'ArrowLeft' ? -delta : event.key === 'ArrowRight' ? delta : 0
        const dy = event.key === 'ArrowUp' ? -delta : event.key === 'ArrowDown' ? delta : 0
        if (!dx && !dy) return
        event.preventDefault()
        applyPreviewEdit(id, updatedPreviewRect(id, controls.rect, dx, dy, resizing), resizing)
      })
    }
  }

  function refreshShortcutEditor() {
    if (!draft) return
    renderShortcutEditor(shortcutEditor, draft.shortcuts ?? defaultStudioShortcuts(), config => {
      if (draft) draft.shortcuts = config
    })
  }

  function closeEditor(save: boolean, restoreFocus = true) {
    if (!draft) return
    finishPreviewGesture(false)
    if (save) {
      layout = draft
      writeStoredLayout(layout)
      options.onChangeShortcuts?.(layout.shortcuts ?? defaultStudioShortcuts())
    }
    draft = undefined
    editor.close()
    applyLayout()
    if (restoreFocus && !layoutBtn.hidden) layoutBtn.focus({ preventScroll: true })
    if (save) options.onFeedback?.('布局已保存')
  }

  layoutBtn.addEventListener('click', () => {
    if (!studioActive || replayActive || immersive || draft) return
    options.onBeforeOpenLayout?.()
    closeDrawer(false)
    closeScoreboard(false)
    draft = structuredClone(layout)
    setEditorSettings(false)
    refreshShortcutEditor()
    editor.showModal()
    applyLayout()
    doneBtn.focus({ preventScroll: true })
  })
  enterImmersion.addEventListener('click', fullscreen.enter)
  exitImmersion.addEventListener('click', () => { fullscreen.exit() })
  doneBtn.addEventListener('click', () => closeEditor(true))
  cancelBtn.addEventListener('click', () => closeEditor(false))
  editorSettingsToggle.addEventListener('click', () => setEditorSettings(Boolean(editorSettings.hidden)))
  editor.addEventListener('cancel', event => {
    event.preventDefault()
    closeEditor(false)
  })
  activeCardSelect.addEventListener('change', () => selectPreviewCard(activeCardSelect.value as StudioCardId))
  restoreCardBtn.addEventListener('click', () => restorePreviewCard(activeCardSelect.value as StudioCardId))
  for (const [button, side] of [[sideLeftBtn, 'left'], [sideRightBtn, 'right']] as const) {
    button.addEventListener('click', () => {
      if (!draft) return
      draft.sidebarSide = side
      applyLayout()
    })
  }
  swapCardsBtn.addEventListener('click', () => {
    if (!draft) return
    draft.sidebarOrder = swapSidebarOrder(draft.sidebarOrder)
    applyLayout()
  })
  resetAllBtn.addEventListener('click', () => {
    if (!draft) return
    finishPreviewGesture(false)
    draft = { ...defaultStudioLayout(), chatPinned: layout.chatPinned }
    refreshShortcutEditor()
    applyLayout()
    announce('已恢复默认布局草稿')
  })

  penToggle.addEventListener('click', () => {
    if (drawerOpen) closeDrawer(true)
    else openDrawer()
  })
  penClose.addEventListener('click', () => closeDrawer(true))
  scoreboardToggle.addEventListener('click', event => {
    if (scoreboardOpen) { closeScoreboard(true); return }
    closeDrawer(false)
    scoreboardOpen = true
    scoreboardToggle.setAttribute('aria-expanded', 'true')
    applyLayout()
    if (event.detail === 0) scoreboardClose.focus({ preventScroll: true })
    scheduleScoreboardClose()
  })
  scoreboardClose.addEventListener('click', () => closeScoreboard(true))
  roomSidebar.addEventListener('pointerenter', () => clearTimeout(scoreboardTimer))
  roomSidebar.addEventListener('pointerleave', scheduleScoreboardClose)
  roomSidebar.addEventListener('focusin', () => clearTimeout(scoreboardTimer))
  roomSidebar.addEventListener('focusout', () => queueMicrotask(scheduleScoreboardClose))
  roomSidebar.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeScoreboard(true) }
  })
  studio.addEventListener('pointerdown', event => {
    const target = event.target as Node | null
    if (target && drawerOpen && !penPanel.contains(target) && !penToggle.contains(target)) closeDrawer(false)
    if (target && scoreboardOpen && !roomSidebar.contains(target) && !scoreboardToggle.contains(target)) closeScoreboard(false)
  })
  const onViewportChange = () => { requestGeometry('viewport') }
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('orientationchange', onViewportChange)
  window.visualViewport?.addEventListener('resize', onViewportChange)
  window.visualViewport?.addEventListener('scroll', onViewportChange)

  const onReducedMotionChange = () => {
    if (islandAnimation && !canAnimateIsland()) queueIslandResize()
  }
  reduceMotion.addEventListener('change', onReducedMotionChange)
  if (typeof MutationObserver !== 'undefined') {
    const islandObserver = new MutationObserver(records => {
      if (records.some(record => record.target === document.documentElement)) onReducedMotionChange()
      if (records.some(record => {
        if (record.target === document.documentElement) return false
        if (record.type === 'attributes') {
          return record.oldValue !== (record.target as Element).getAttribute(record.attributeName!)
        }
        // 数字使用固定宽度，仅计时器的显隐需要重新测量。
        return !clock.contains(record.target)
      })) queueIslandResize()
    })
    islandObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    islandObserver.observe(chatIslandBar, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true,
      attributeFilter: ['hidden', 'aria-expanded', 'disabled'],
    })
  }

  if (typeof ResizeObserver !== 'undefined') {
    const cardObserver = new ResizeObserver(entries => {
      if (!studioActive || gesture) return
      if (draft || entries.some(({ target }) => target !== chatIslandShell && target !== minigameControls)) {
        requestGeometry('layout')
      } else if (entries.some(({ target, contentRect }) => target === chatIslandShell
        && (contentRect.width !== (islandTarget?.width ?? 0) || contentRect.height !== (islandTarget?.height ?? 0)))) {
        queueIslandResize()
      } else if (entries.some(({ target }) => target === minigameControls)) {
        requestGeometry('chat')
      }
    })
    for (const card of Object.values(cardElements)) {
      cardObserver.observe(card === chatIsland ? chatIslandShell : card)
    }
    cardObserver.observe(minigameControls)
  }

  applyLayout()
  options.onChangeShortcuts?.(layout.shortcuts ?? defaultStudioShortcuts())

  return {
    syncLayout: applyLayout,
    positionChatPanel: () => { requestGeometry('chat') },
    openDrawer,
    closeDrawer,
    isDrawerOpen: () => drawerOpen,
    isNarrow: () => narrow,
    setStudioActive(active: boolean, isReplay: boolean) {
      studioActive = active
      replayActive = isReplay
      if (!active || isReplay) {
        closeDrawer(false)
        closeEditor(false, false)
        if (fullscreen.exit(false)) return
      }
      applyLayout()
    },
    getChatPinned: () => layout.chatPinned,
    setChatPinned(pinned: boolean) {
      layout.chatPinned = pinned
      writeStoredLayout(layout)
      syncRuntimeControls()
    },
    hasCustomChatPosition: () => !immersive && Boolean(positions(layout).chat),
    isEditingLayout: () => Boolean(draft),
    isImmersive: () => immersive,
    exitImmersion: fullscreen.exit,
    updateDrawerBadge(opts: { hasVote?: boolean; penColor?: string }) {
      if (typeof opts.hasVote === 'boolean') {
        scoreboardToggle.classList.toggle('has-alert', opts.hasVote)
      }
      if (opts.penColor) {
        penToggle.style.setProperty('--active-pen-color', opts.penColor)
      }
    },
  }
}
