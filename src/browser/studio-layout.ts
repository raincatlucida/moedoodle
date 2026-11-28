export type StudioCardId = 'pen' | 'scoreboard' | 'chat' | 'dock'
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
  chatPinned: boolean
}

export const STUDIO_LAYOUT_STORAGE_KEY = 'moew-studio-layout-v1'
const STUDIO_CARD_IDS: readonly StudioCardId[] = ['pen', 'scoreboard', 'chat', 'dock']
const CARD_LABELS: Record<StudioCardId, string> = {
  pen: '画笔卡片',
  scoreboard: '记分板卡片',
  chat: '聊天岛',
  dock: '画布控制栏',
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
    if (parsed.floating && typeof parsed.floating === 'object' && !Array.isArray(parsed.floating)) {
      const floatingMap = parsed.floating as Record<string, unknown>
      for (const id of STUDIO_CARD_IDS) {
        const candidate = floatingMap[id] as Record<string, unknown> | null | undefined
        if (
          candidate
          && typeof candidate === 'object'
          && typeof candidate.x === 'number'
          && typeof candidate.y === 'number'
          && Number.isFinite(candidate.x)
          && Number.isFinite(candidate.y)
        ) {
          base.floating[id] = { x: Math.round(candidate.x), y: Math.round(candidate.y) }
        }
      }
    }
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

export function shouldChatExpandUpward(
  pillRect: { top: number; bottom: number },
  viewportHeight: number,
  estimatedPanelHeight = 340,
  margin = 12,
): boolean {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return false
  const spaceBelow = viewportHeight - pillRect.bottom - margin
  const spaceAbove = pillRect.top - margin
  return spaceBelow < estimatedPanelHeight && spaceAbove > spaceBelow
}

export function computeChatPanelShiftX(
  pillRect: { left: number; width: number },
  panelWidth: number,
  viewportWidth: number,
  margin = 8,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || panelWidth <= 0) return 0
  const center = pillRect.left + pillRect.width / 2
  const idealLeft = center - panelWidth / 2
  const maxLeft = Math.max(margin, viewportWidth - panelWidth - margin)
  const clampedLeft = Math.min(maxLeft, Math.max(margin, idealLeft))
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
  return Math.round(Math.min(cap, Math.max(120, available)))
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
  closeLayoutMenu: () => void
  isLayoutMenuOpen: () => boolean
  updateDrawerBadge: (opts: { hasVote?: boolean; penColor?: string }) => void
  resetAll: () => void
}

export interface StudioLayoutOptions {
  onBeforeOpenDrawer?: () => void
  onBeforeOpenLayoutMenu?: () => void
  onFeedback?: (message: string) => void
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
  const sidebar = document.getElementById('studio-sidebar')!
  const workbench = studioGrid.querySelector<HTMLElement>('.workbench')!
  const studioHeading = studio.querySelector<HTMLElement>('.studio-heading')!
  const chatIsland = document.getElementById('chat-island')!
  const chatIslandBar = chatIsland.querySelector<HTMLElement>('.chat-island-bar')!
  const chatPanel = document.getElementById('chat-panel')!
  const danmakuEl = document.getElementById('island-danmaku')!
  const penPanel = document.getElementById('pen-panel')!
  const roomSidebar = document.getElementById('room-sidebar')!
  const boardDock = document.getElementById('board-dock')!
  const dockHint = document.getElementById('studio-dock-hint')!
  const announcer = document.getElementById('layout-announcer')!

  const layoutBtn = document.getElementById('studio-layout-btn') as HTMLButtonElement
  const layoutMenu = document.getElementById('studio-layout-menu')!
  const layoutMenuTip = layoutMenu.querySelector<HTMLElement>('.layout-menu-tip')
  const sideLeftBtn = document.getElementById('layout-side-left') as HTMLButtonElement
  const sideRightBtn = document.getElementById('layout-side-right') as HTMLButtonElement
  const swapCardsBtn = document.getElementById('layout-swap-cards') as HTMLButtonElement
  const resetAllBtn = document.getElementById('layout-reset-all') as HTMLButtonElement

  const backdrop = document.getElementById('sidebar-backdrop')!
  const drawerToggle = document.getElementById('sidebar-drawer-toggle') as HTMLButtonElement
  const drawerTabBtn = document.getElementById('sidebar-drawer-tab') as HTMLButtonElement
  const drawerCloseBtn = document.getElementById('sidebar-drawer-close') as HTMLButtonElement
  const drawerSideToggle = document.getElementById('drawer-side-toggle') as HTMLButtonElement
  const mobileColorDot = document.getElementById('mobile-color-dot')
  const tabColorDot = drawerTabBtn.querySelector<HTMLElement>('.drawer-tab-color')

  const chatPinBtn = document.getElementById('chat-pin') as HTMLButtonElement

  const cardElements: Record<StudioCardId, HTMLElement> = {
    pen: penPanel,
    scoreboard: roomSidebar,
    chat: chatIsland,
    dock: boardDock,
  }
  const cardResetButtons: Record<StudioCardId, HTMLButtonElement> = {
    pen: document.getElementById('pen-reset-btn') as HTMLButtonElement,
    scoreboard: document.getElementById('scoreboard-reset-btn') as HTMLButtonElement,
    chat: document.getElementById('chat-dock-reset') as HTMLButtonElement,
    dock: document.getElementById('dock-reset-btn') as HTMLButtonElement,
  }

  let layout = readStoredLayout()
  let studioActive = false
  let replayActive = false
  let narrow = isNarrowStudioViewport(window.innerWidth, window.innerHeight)
  let drawerOpen = false
  let drawerTab: DrawerTab = 'all'
  let lastDrawerTrigger: HTMLElement | null = null
  let announceTimer = 0
  let zStackCounter = 18
  const floatingWidths: Partial<Record<StudioCardId, number>> = {}
  const activeDragCancellers: Array<() => void> = []
  let cancelDrawerSwipeRef = () => {}

  // Progressive enhancement: reveal drag handles once JS initializes
  document.querySelectorAll<HTMLElement>('[data-drag-handle]').forEach(handle => {
    handle.hidden = false
  })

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
      width: Math.round(vv?.width ?? window.innerWidth),
      height: Math.round(vv?.height ?? window.innerHeight),
    }
  }

  function setInertSiblings(inert: boolean) {
    workbench.inert = inert
    studioHeading.inert = inert
    chatIsland.inert = inert
    drawerTabBtn.inert = inert
  }

  function setDrawerTab(tab: DrawerTab) {
    drawerTab = tab
    sidebar.dataset.drawerTab = tab
    sidebar.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]').forEach(btn => {
      const selected = btn.dataset.drawerTab === tab
      btn.setAttribute('aria-selected', String(selected))
      btn.classList.toggle('is-active', selected)
    })
  }

  function syncLayoutMenuControls() {
    sideLeftBtn.setAttribute('aria-pressed', String(layout.sidebarSide === 'left'))
    sideRightBtn.setAttribute('aria-pressed', String(layout.sidebarSide === 'right'))
    resetAllBtn.disabled = isLayoutDefault(layout)
    chatPinBtn.setAttribute('aria-pressed', String(layout.chatPinned))
    chatPinBtn.textContent = layout.chatPinned ? '已固定' : '固定'
    drawerSideToggle.textContent = layout.sidebarSide === 'left' ? '移至右侧' : '移至左侧'
    if (layoutMenuTip) {
      layoutMenuTip.textContent = narrow
        ? '窄屏已自动收纳为侧边栏抽屉，可切换左右方向、调整卡片顺序，或向边缘滑动收起抽屉。'
        : '拖动卡片顶部 ⋮⋮ 或标题栏可自由调位，聚焦后支持方向键微调，双击 ⋮⋮ 单卡归位。'
    }
  }

  function closeLayoutMenu() {
    if (layoutMenu.hidden) return
    layoutMenu.hidden = true
    layoutBtn.setAttribute('aria-expanded', 'false')
  }

  function clearFloatingStyles(el: HTMLElement) {
    delete el.dataset.floating
    el.style.left = ''
    el.style.top = ''
    el.style.width = ''
    el.style.zIndex = ''
    el.style.transform = ''
  }

  function bringToFront(cardId: StudioCardId) {
    if (cardId === 'chat') return
    zStackCounter = Math.min(25, zStackCounter + 1)
    if (zStackCounter >= 25) {
      zStackCounter = 19
      for (const id of ['pen', 'scoreboard', 'dock'] as const) {
        if (cardElements[id].dataset.floating === 'true') {
          cardElements[id].style.zIndex = '18'
        }
      }
    }
    cardElements[cardId].style.zIndex = String(zStackCounter)
  }

  function positionChatPanel() {
    if (chatIsland.hidden) return
    const vp = getViewportSize()
    const pillRect = chatIslandBar.getBoundingClientRect()
    if (pillRect.width === 0 && pillRect.height === 0) return

    const upward = narrow ? false : shouldChatExpandUpward(pillRect, vp.height, 320)
    chatIsland.classList.toggle('expand-upward', upward)

    const panelWidth = Math.min(narrow ? vp.width - 16 : 430, vp.width - 16)
    const shiftX = narrow ? 0 : computeChatPanelShiftX(pillRect, panelWidth, vp.width, 8)
    const cap = narrow ? computeNarrowChatCap(vp.height) : 460
    const maxH = computeChatPanelMaxHeight(pillRect, vp.height, upward, cap, narrow ? 8 : 14)

    chatPanel.style.setProperty('--chat-panel-shift-x', `${shiftX}px`)
    chatPanel.style.setProperty('--chat-panel-max-h', `${maxH}px`)
    chatPanel.classList.toggle('is-compact', maxH <= 250)

    let danmakuWidth = Math.min(360, vp.width - 16)
    for (const child of Array.from(danmakuEl.children)) {
      const w = (child as HTMLElement).offsetWidth
      if (w > danmakuWidth) danmakuWidth = Math.min(w, vp.width - 16)
    }
    const danmakuShiftX = narrow ? 0 : computeChatPanelShiftX(pillRect, danmakuWidth, vp.width, 8)
    chatIsland.style.setProperty('--chat-danmaku-shift-x', `${danmakuShiftX}px`)
  }

  function cancelAllDrags() {
    for (const cancel of activeDragCancellers) cancel()
  }

  function applyLayout() {
    const vp = getViewportSize()
    const nextNarrow = isNarrowStudioViewport(window.innerWidth, window.innerHeight)
    const narrowChanged = nextNarrow !== narrow
    narrow = nextNarrow

    if (narrow || replayActive || !studioActive) {
      cancelAllDrags()
    }
    if (!narrow || replayActive || !studioActive) {
      cancelDrawerSwipeRef()
    }

    studio.classList.toggle('is-narrow-studio', narrow)
    studioGrid.classList.toggle('sidebar-left', layout.sidebarSide === 'left')
    studio.classList.toggle('drawer-side-left', layout.sidebarSide === 'left')
    sidebar.classList.toggle('order-scoreboard-first', layout.sidebarOrder[0] === 'scoreboard')

    if (!narrow) {
      if (drawerOpen) closeDrawer(false)
      sidebar.removeAttribute('role')
      sidebar.removeAttribute('aria-modal')
      sidebar.removeAttribute('aria-label')
      setInertSiblings(false)
      drawerTabBtn.hidden = true

      const allFloating = !replayActive && areAllSidebarCardsFloating(layout)
      studioGrid.classList.toggle('sidebar-empty', allFloating)

      for (const id of STUDIO_CARD_IDS) {
        const el = cardElements[id]
        const saved = layout.floating[id]
        if (saved && !replayActive) {
          el.dataset.floating = 'true'
          if ((id === 'pen' || id === 'scoreboard') && !el.style.width) {
            const w = floatingWidths[id] ?? 300
            el.style.width = `${Math.max(256, Math.min(340, w))}px`
          }
          const size = {
            width: el.offsetWidth || (id === 'chat' ? 280 : id === 'dock' ? 420 : 300),
            height: el.offsetHeight || (id === 'chat' ? 40 : id === 'dock' ? 44 : 260),
          }
          const clamped = clampCardPosition(saved, size, vp, { top: id === 'chat' ? 6 : 8 })
          layout.floating[id] = clamped
          el.style.left = `${clamped.x}px`
          el.style.top = `${clamped.y}px`
          cardResetButtons[id].hidden = false
        } else {
          clearFloatingStyles(el)
          cardResetButtons[id].hidden = true
        }
      }
    } else {
      studioGrid.classList.remove('sidebar-empty')
      for (const id of STUDIO_CARD_IDS) {
        clearFloatingStyles(cardElements[id])
        cardResetButtons[id].hidden = true
      }
      if (narrowChanged) {
        closeLayoutMenu()
      }
      if (drawerOpen) {
        sidebar.setAttribute('role', 'dialog')
        sidebar.setAttribute('aria-modal', 'true')
        sidebar.setAttribute('aria-label', '画笔与房间侧边栏')
      } else {
        sidebar.removeAttribute('role')
        sidebar.removeAttribute('aria-modal')
        sidebar.removeAttribute('aria-label')
      }
      drawerTabBtn.hidden = !studioActive || replayActive
    }

    syncLayoutMenuControls()
    positionChatPanel()
  }

  function openDrawer(tab?: DrawerTab, trigger?: HTMLElement | null) {
    if (!narrow || !studioActive || replayActive) return
    options.onBeforeOpenDrawer?.()
    closeLayoutMenu()
    if (tab) setDrawerTab(tab)
    lastDrawerTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : drawerToggle)
    drawerOpen = true
    sidebar.style.transform = ''
    sidebar.classList.add('is-drawer-open')
    sidebar.setAttribute('role', 'dialog')
    sidebar.setAttribute('aria-modal', 'true')
    sidebar.setAttribute('aria-label', '画笔与房间侧边栏')
    backdrop.hidden = false
    backdrop.style.opacity = ''
    setInertSiblings(true)
    drawerToggle.setAttribute('aria-expanded', 'true')
    drawerTabBtn.setAttribute('aria-expanded', 'true')
    drawerCloseBtn.focus({ preventScroll: true })
  }

  function closeDrawer(restoreFocus = true) {
    const wasOpen = drawerOpen
    cancelDrawerSwipeRef()
    drawerOpen = false
    sidebar.classList.remove('is-drawer-open')
    sidebar.style.transform = ''
    backdrop.hidden = true
    backdrop.style.opacity = ''
    sidebar.removeAttribute('role')
    sidebar.removeAttribute('aria-modal')
    sidebar.removeAttribute('aria-label')
    setInertSiblings(false)
    drawerToggle.setAttribute('aria-expanded', 'false')
    drawerTabBtn.setAttribute('aria-expanded', 'false')
    if (wasOpen && restoreFocus && lastDrawerTrigger && !lastDrawerTrigger.hidden) {
      lastDrawerTrigger.focus({ preventScroll: true })
    }
    lastDrawerTrigger = null
  }

  function resetCard(cardId: StudioCardId) {
    if (!layout.floating[cardId]) return
    delete layout.floating[cardId]
    writeStoredLayout(layout)
    applyLayout()
    announce(`${CARD_LABELS[cardId]}已归位`)
    options.onFeedback?.(`${CARD_LABELS[cardId]}已归位`)
  }

  function resetAll() {
    const pinned = layout.chatPinned
    layout = { ...defaultStudioLayout(), chatPinned: pinned }
    writeStoredLayout(layout)
    applyLayout()
    announce('全部卡片位置已重置')
    options.onFeedback?.('已恢复全部卡片默认位置')
  }

  function setSidebarSide(side: SidebarSide) {
    if (layout.sidebarSide === side) return
    layout.sidebarSide = side
    writeStoredLayout(layout)
    applyLayout()
    const desc = side === 'left' ? '左侧' : '右侧'
    announce(`侧边栏已切换至${desc}`)
    options.onFeedback?.(`侧边栏已切换至${desc}`)
  }

  function toggleSidebarOrder() {
    layout.sidebarOrder = swapSidebarOrder(layout.sidebarOrder)
    writeStoredLayout(layout)
    applyLayout()
    const first = layout.sidebarOrder[0] === 'pen' ? '画笔在上、记分板在下' : '记分板在上、画笔在下'
    announce(`已调整卡片顺序：${first}`)
    options.onFeedback?.(`已切换顺序：${first}`)
  }

  // Wire desktop drag & keyboard repositioning for each card
  function bindDraggableCard(cardId: StudioCardId, handleSelector: string, headerEl?: HTMLElement | null) {
    const card = cardElements[cardId]
    const handle = document.querySelector<HTMLButtonElement>(handleSelector)
    if (!handle) return

    if (headerEl) {
      headerEl.classList.add('is-drag-header')
    }
    const startTargets: HTMLElement[] = headerEl ? [handle, headerEl] : [handle]
    let activePointerId: number | null = null
    let captureTarget: HTMLElement | null = null
    let dragging = false
    let startClientX = 0
    let startClientY = 0
    let startLeft = 0
    let startTop = 0
    let currentLeft = 0
    let currentTop = 0
    let cardWidth = 0
    let cardHeight = 0
    let snapSide: SidebarSide | null = null

    function cleanupDragVisuals() {
      const pointerId = activePointerId
      const target = captureTarget
      activePointerId = null
      dragging = false
      snapSide = null
      captureTarget = null
      if (target) {
        target.classList.remove('dragging')
        if (pointerId !== null) {
          try {
            if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
          } catch { /* 某些合成事件不支持释放捕获 */ }
        }
      }
      handle?.classList.remove('dragging')
      card.classList.remove('is-dragging')
      card.style.transform = ''
      dockHint.hidden = true
      delete dockHint.dataset.side
    }

    activeDragCancellers.push(() => {
      if (activePointerId !== null || card.classList.contains('is-dragging')) {
        cleanupDragVisuals()
      }
    })

    function finishDrag(commit: boolean) {
      if (activePointerId === null) return
      const wasDragging = dragging
      const nextSnapSide = snapSide
      cleanupDragVisuals()

      if (!wasDragging) return
      if (!commit || narrow || replayActive) {
        applyLayout()
        return
      }

      if ((cardId === 'pen' || cardId === 'scoreboard') && nextSnapSide) {
        delete layout.floating[cardId]
        layout.sidebarSide = nextSnapSide
        writeStoredLayout(layout)
        applyLayout()
        const desc = nextSnapSide === 'left' ? '左侧栏' : '右侧栏'
        announce(`${CARD_LABELS[cardId]}已停靠至${desc}`)
        return
      }

      layout.floating[cardId] = { x: Math.round(currentLeft), y: Math.round(currentTop) }
      writeStoredLayout(layout)
      applyLayout()
      announce(`${CARD_LABELS[cardId]}已调整到新位置`)
    }

    for (const target of startTargets) {
      target.addEventListener('pointerdown', event => {
        if (narrow || replayActive || event.button !== 0) return
        const eventTarget = event.target as HTMLElement | null
        const control = eventTarget?.closest('button, input, select, textarea, a, summary')
        if (control && control !== handle) return

        const rect = card.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return

        activePointerId = event.pointerId
        captureTarget = target
        dragging = false
        snapSide = null
        startClientX = event.clientX
        startClientY = event.clientY
        startLeft = rect.left
        startTop = rect.top
        currentLeft = rect.left
        currentTop = rect.top
        cardWidth = Math.round(rect.width)
        cardHeight = Math.round(rect.height)
        if (cardId === 'pen' || cardId === 'scoreboard') {
          floatingWidths[cardId] = cardWidth
        }

        try { target.setPointerCapture(event.pointerId) } catch { /* 某些合成事件不支持捕获 */ }
      })

      target.addEventListener('pointermove', event => {
        if (activePointerId !== event.pointerId) return
        if (narrow || replayActive) {
          finishDrag(false)
          return
        }
        const dx = event.clientX - startClientX
        const dy = event.clientY - startClientY
        if (!dragging) {
          if (Math.hypot(dx, dy) < 4) return
          dragging = true
          handle.classList.add('dragging')
          target.classList.add('dragging')
          card.classList.add('is-dragging')
          card.dataset.floating = 'true'
          if (cardId === 'pen' || cardId === 'scoreboard') {
            card.style.width = `${Math.max(256, Math.min(340, cardWidth))}px`
          }
          card.style.left = `${Math.round(startLeft)}px`
          card.style.top = `${Math.round(startTop)}px`
          // Re-measure actual floating size (e.g. #board-dock shrinks from full-width flex to max-content)
          const measuredWidth = card.offsetWidth
          const measuredHeight = card.offsetHeight
          if (measuredWidth > 0) {
            if (startClientX > startLeft + measuredWidth) {
              startLeft = Math.max(8, startClientX - Math.round(measuredWidth / 2))
              card.style.left = `${Math.round(startLeft)}px`
            }
            cardWidth = measuredWidth
          }
          if (measuredHeight > 0) cardHeight = measuredHeight
          bringToFront(cardId)
          cardResetButtons[cardId].hidden = false
        }

        const vp = getViewportSize()
        const clamped = clampCardPosition(
          { x: startLeft + dx, y: startTop + dy },
          { width: cardWidth, height: cardHeight },
          vp,
          { top: cardId === 'chat' ? 6 : 8 },
        )
        currentLeft = clamped.x
        currentTop = clamped.y
        card.style.transform = `translate3d(${Math.round(clamped.x - startLeft)}px, ${Math.round(clamped.y - startTop)}px, 0)`

        if (cardId === 'pen' || cardId === 'scoreboard') {
          snapSide = shouldSnapToSidebar(
            { left: clamped.x, right: clamped.x + cardWidth, width: cardWidth },
            vp.width,
          )
          dockHint.hidden = !snapSide
          if (snapSide) dockHint.dataset.side = snapSide
          else delete dockHint.dataset.side
        } else if (cardId === 'chat') {
          positionChatPanel()
        }
      })

      target.addEventListener('pointerup', event => {
        if (activePointerId === event.pointerId) finishDrag(true)
      })
      target.addEventListener('pointercancel', event => {
        if (activePointerId === event.pointerId) finishDrag(false)
      })
      target.addEventListener('lostpointercapture', () => {
        if (activePointerId !== null) finishDrag(dragging)
      })
    }

    handle.addEventListener('dblclick', event => {
      event.preventDefault()
      resetCard(cardId)
    })

    handle.addEventListener('keydown', event => {
      if (narrow || replayActive) return
      if (event.key === 'Home') {
        event.preventDefault()
        resetCard(cardId)
        return
      }
      const wasFloating = Boolean(layout.floating[cardId])
      const rect = card.getBoundingClientRect()
      const vp = getViewportSize()
      let measureWidth = rect.width
      let measureHeight = rect.height
      if (!wasFloating && cardId === 'dock') {
        card.dataset.floating = 'true'
        measureWidth = card.offsetWidth || rect.width
        measureHeight = card.offsetHeight || rect.height
        delete card.dataset.floating
      }
      const insets = { top: cardId === 'chat' ? 6 : 8 }
      const stepped = stepCardPosition(
        { x: rect.left, y: rect.top },
        event.key,
        event.shiftKey,
        { width: measureWidth, height: measureHeight },
        vp,
        insets,
      )
      if (!stepped) return
      event.preventDefault()
      if (cardId === 'pen' || cardId === 'scoreboard') {
        floatingWidths[cardId] = Math.round(rect.width)
      }
      const otherFloating = STUDIO_CARD_IDS
        .filter(id => id !== cardId && layout.floating[id])
        .map(id => layout.floating[id]!)
      const next = wasFloating
        ? stepped
        : avoidCardOverlap(stepped, otherFloating, { width: measureWidth, height: measureHeight }, vp, insets)
      layout.floating[cardId] = next
      writeStoredLayout(layout)
      bringToFront(cardId)
      applyLayout()
      const dirMap: Record<string, string> = {
        ArrowLeft: '向左移动',
        ArrowRight: '向右移动',
        ArrowUp: '向上移动',
        ArrowDown: '向下移动',
      }
      announce(`${CARD_LABELS[cardId]}已${dirMap[event.key] ?? '移动'}`)
    })

    card.addEventListener('pointerdown', () => {
      if (!narrow && card.dataset.floating === 'true') bringToFront(cardId)
    })
  }

  bindDraggableCard('pen', '[data-drag-handle="pen"]', penPanel.querySelector<HTMLElement>('.section-head'))
  bindDraggableCard('scoreboard', '[data-drag-handle="scoreboard"]', roomSidebar.querySelector<HTMLElement>('.section-head'))
  bindDraggableCard('chat', '[data-drag-handle="chat"]', chatPanel.querySelector<HTMLElement>('.chat-panel-head'))
  bindDraggableCard('dock', '[data-drag-handle="dock"]', null)

  // Per-card reset & swap controls
  for (const id of STUDIO_CARD_IDS) {
    cardResetButtons[id].addEventListener('click', () => resetCard(id))
  }
  document.getElementById('pen-swap-btn')?.addEventListener('click', toggleSidebarOrder)
  document.getElementById('scoreboard-swap-btn')?.addEventListener('click', toggleSidebarOrder)

  // Layout menu controls
  layoutBtn.addEventListener('click', () => {
    const opening = layoutMenu.hidden
    if (opening) options.onBeforeOpenLayoutMenu?.()
    layoutMenu.hidden = !opening
    layoutBtn.setAttribute('aria-expanded', String(opening))
    if (opening) syncLayoutMenuControls()
  })
  sideLeftBtn.addEventListener('click', () => { setSidebarSide('left'); closeLayoutMenu() })
  sideRightBtn.addEventListener('click', () => { setSidebarSide('right'); closeLayoutMenu() })
  swapCardsBtn.addEventListener('click', () => { toggleSidebarOrder(); closeLayoutMenu() })
  resetAllBtn.addEventListener('click', () => { resetAll(); closeLayoutMenu() })

  document.addEventListener('pointerdown', event => {
    if (layoutMenu.hidden) return
    const target = event.target as Node
    if (!layoutMenu.contains(target) && !layoutBtn.contains(target)) {
      closeLayoutMenu()
    }
  })

  // Mobile / narrow drawer triggers & tabs
  drawerToggle.addEventListener('click', () => {
    if (drawerOpen) closeDrawer(true)
    else openDrawer(undefined, drawerToggle)
  })
  drawerTabBtn.addEventListener('click', () => {
    if (drawerOpen) closeDrawer(true)
    else openDrawer(undefined, drawerTabBtn)
  })
  drawerCloseBtn.addEventListener('click', () => closeDrawer(true))
  backdrop.addEventListener('click', () => closeDrawer(true))
  drawerSideToggle.addEventListener('click', () => {
    setSidebarSide(layout.sidebarSide === 'left' ? 'right' : 'left')
  })
  sidebar.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.drawerTab as DrawerTab
      setDrawerTab(tab)
    })
  })
  setDrawerTab('all')

  // Swipe-to-dismiss on open narrow drawer (excludes inputs/sliders)
  let swipePointerId: number | null = null
  let swipeStartX = 0
  let swipeStartY = 0
  let swipeActive = false
  let swipeOffset = 0
  let suppressClickTimer = 0

  function suppressNextSidebarClick() {
    clearTimeout(suppressClickTimer)
    const blockClick = (ev: MouseEvent) => {
      ev.preventDefault()
      ev.stopPropagation()
    }
    sidebar.addEventListener('click', blockClick, { capture: true, once: true })
    suppressClickTimer = window.setTimeout(() => {
      sidebar.removeEventListener('click', blockClick, { capture: true })
    }, 80)
  }

  function finishDrawerSwipe(commit: boolean) {
    const pointerId = swipePointerId
    const wasSwiping = swipeActive
    const offset = swipeOffset
    swipePointerId = null
    swipeActive = false
    swipeOffset = 0
    sidebar.classList.remove('is-swiping')
    if (pointerId !== null) {
      try {
        if (sidebar.hasPointerCapture(pointerId)) sidebar.releasePointerCapture(pointerId)
      } catch { /* 某些合成事件不支持释放捕获 */ }
    }
    if (!wasSwiping) return
    suppressNextSidebarClick()
    const threshold = Math.min(96, (sidebar.offsetWidth || 300) * 0.3)
    if (commit && drawerOpen && offset >= threshold) {
      closeDrawer(true)
    } else {
      sidebar.style.transform = ''
      backdrop.style.opacity = ''
    }
  }

  cancelDrawerSwipeRef = () => {
    if (swipePointerId !== null || swipeActive || sidebar.classList.contains('is-swiping')) {
      finishDrawerSwipe(false)
    }
  }

  sidebar.addEventListener('pointerdown', event => {
    if (!narrow || !drawerOpen || event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, select, textarea, .voice-members')) return
    swipePointerId = event.pointerId
    swipeStartX = event.clientX
    swipeStartY = event.clientY
    swipeActive = false
    swipeOffset = 0
  })

  sidebar.addEventListener('pointermove', event => {
    if (swipePointerId !== event.pointerId || !drawerOpen) return
    const dx = event.clientX - swipeStartX
    const dy = event.clientY - swipeStartY
    const closingDelta = layout.sidebarSide === 'left' ? -dx : dx
    if (!swipeActive) {
      if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) {
        swipePointerId = null
        return
      }
      if (closingDelta > 12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        swipeActive = true
        sidebar.classList.add('is-swiping')
        try { sidebar.setPointerCapture(event.pointerId) } catch { /* 某些合成事件不支持捕获 */ }
      } else {
        return
      }
    }
    const width = sidebar.offsetWidth || 300
    swipeOffset = Math.max(0, Math.min(width, closingDelta))
    const signed = layout.sidebarSide === 'left' ? -swipeOffset : swipeOffset
    sidebar.style.transform = `translate3d(${Math.round(signed)}px, 0, 0)`
    backdrop.style.opacity = String(Math.max(0, 1 - swipeOffset / width))
  })

  const onSwipeUp = (event: PointerEvent) => {
    if (swipePointerId === event.pointerId) finishDrawerSwipe(true)
  }
  const onSwipeCancel = (event: PointerEvent) => {
    if (swipePointerId === event.pointerId) finishDrawerSwipe(false)
  }
  sidebar.addEventListener('pointerup', onSwipeUp)
  sidebar.addEventListener('pointercancel', onSwipeCancel)
  sidebar.addEventListener('lostpointercapture', () => {
    if (swipePointerId !== null) finishDrawerSwipe(swipeActive)
  })
  window.addEventListener('pointerup', onSwipeUp)
  window.addEventListener('pointercancel', onSwipeCancel)

  // Re-clamp floating cards & update visualViewport height on resize / details toggle
  const onViewportChange = () => {
    const vv = window.visualViewport
    if (vv) {
      document.documentElement.style.setProperty('--studio-vvh', `${Math.round(vv.height)}px`)
    }
    if (studioActive) applyLayout()
  }
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('orientationchange', onViewportChange)
  window.visualViewport?.addEventListener('resize', onViewportChange)

  if (typeof ResizeObserver !== 'undefined') {
    const cardObserver = new ResizeObserver(() => {
      if (!studioActive || narrow) return
      const vp = getViewportSize()
      for (const id of STUDIO_CARD_IDS) {
        const saved = layout.floating[id]
        if (!saved) continue
        const el = cardElements[id]
        if (el.classList.contains('is-dragging') || el.hidden) continue
        const clamped = clampCardPosition(
          saved,
          { width: el.offsetWidth || 280, height: el.offsetHeight || 40 },
          vp,
          { top: id === 'chat' ? 6 : 8 },
        )
        if (clamped.x !== saved.x || clamped.y !== saved.y) {
          layout.floating[id] = clamped
          el.style.left = `${clamped.x}px`
          el.style.top = `${clamped.y}px`
        }
      }
      positionChatPanel()
    })
    cardObserver.observe(penPanel)
    cardObserver.observe(roomSidebar)
    cardObserver.observe(chatIsland)
    cardObserver.observe(boardDock)
  }

  applyLayout()

  return {
    syncLayout: applyLayout,
    positionChatPanel,
    openDrawer,
    closeDrawer,
    isDrawerOpen: () => drawerOpen,
    isNarrow: () => narrow,
    setStudioActive(active: boolean, isReplay: boolean) {
      studioActive = active
      replayActive = isReplay
      if (!active || isReplay) {
        closeDrawer(false)
        closeLayoutMenu()
      }
      applyLayout()
    },
    getChatPinned: () => layout.chatPinned,
    setChatPinned(pinned: boolean) {
      layout.chatPinned = pinned
      writeStoredLayout(layout)
      syncLayoutMenuControls()
      announce(pinned ? '已固定聊天岛展开' : '已取消固定聊天岛')
    },
    hasCustomChatPosition: () => Boolean(layout.floating.chat),
    closeLayoutMenu,
    isLayoutMenuOpen: () => !layoutMenu.hidden,
    updateDrawerBadge(opts: { hasVote?: boolean; penColor?: string }) {
      if (typeof opts.hasVote === 'boolean') {
        drawerToggle.classList.toggle('has-alert', opts.hasVote)
        drawerTabBtn.classList.toggle('has-alert', opts.hasVote)
      }
      if (opts.penColor) {
        if (mobileColorDot) mobileColorDot.style.backgroundColor = opts.penColor
        if (tabColorDot) tabColorDot.style.backgroundColor = opts.penColor
      }
    },
    resetAll,
  }
}
