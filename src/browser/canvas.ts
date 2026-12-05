import type { BoardCommand, BoardEvent } from '../shared/board.js'
import { draftMarkLimit, draftPointLimit } from '../shared/drafts.js'
import type { Mark, Pen, Point } from '../shared/protocol.js'
import type { DrawingStroke } from '../shared/stats.js'
import { DARK_PAPER, downloadMarksPng, LIGHT_PAPER, renderBoardMark } from './board-render.js'
import { brushWidths, LiveStrokeBuffer } from './brushes.js'
import { clampRatio, clampView } from './canvas-math.js'

const boardWidth = 800
const boardHeight = 600
const renderScale = 2
const canvasWidth = boardWidth * renderScale
const canvasHeight = boardHeight * renderScale
const maximumZoom = 4
const maxPoints = 2048
const batchSize = 64
const sendInterval = 20
const ackTimeout = 4000
const touchCommitDelay = 65
const remoteStrokeCacheLimit = 2
const remoteInkPreviewMinPoints = 32
const undoCheckpointMinMarks = 128
const undoCheckpointTail = 32

export type Guide = 'none' | 'thirds' | 'symmetry' | 'perspective'

interface Preview {
  mark: Mark
  timer: number
}

interface ProvisionalTouch {
  startX: number
  startY: number
  timer: number
}

interface Gesture {
  pointer: number
  pointerType: string
  mark: Mark
  pending: Point[]
  lastSent: number
  sentAnyPoints?: boolean
  provisional?: ProvisionalTouch
  recordCompletion?: (stroke: DrawingStroke) => void
}

interface Pan {
  pointer: number
  startX: number
  startY: number
  viewX: number
  viewY: number
}

type LocalUndoEntry =
  | { type: 'mark'; mark: Mark }
  | { type: 'clear'; marks: Mark[] }
  | { type: 'append'; marks: Mark[] }
  | { type: 'board'; before: Mark[]; after: Mark[] }

function makeCanvas(scale = renderScale) {
  const canvas = document.createElement('canvas')
  canvas.width = boardWidth * scale
  canvas.height = boardHeight * scale
  return canvas
}

function context(canvas: HTMLCanvasElement, willReadFrequently = true) {
  const ctx = canvas.getContext('2d', { willReadFrequently })
  if (!ctx) throw new Error('浏览器无法初始化画板')
  return ctx
}

function sameCompletedMark(left: Mark, right: Mark) {
  if (!left.complete || !right.complete || left.id !== right.id || left.owner !== right.owner ||
    left.points.length !== right.points.length || Object.keys(left.pen).length !== Object.keys(right.pen).length) return false
  for (const key of Object.keys(left.pen) as (keyof Pen)[]) {
    if (left.pen[key] !== right.pen[key] || !Object.hasOwn(right.pen, key)) return false
  }
  return left.points.every(([x, y, pressure], index) => {
    const point = right.points[index]
    return point[0] === x && point[1] === y && point[2] === pressure
  })
}

export function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function drawGuide(ctx: CanvasRenderingContext2D, guide: Guide) {
  if (guide === 'none') return
  const { width, height } = ctx.canvas
  ctx.save()
  ctx.strokeStyle = '#75a3cc'
  ctx.globalAlpha = 0.75
  ctx.lineWidth = renderScale
  ctx.setLineDash([5 * renderScale, 5 * renderScale])
  ctx.beginPath()
  if (guide === 'thirds' || guide === 'symmetry') {
    const positions = guide === 'thirds' ? [1 / 3, 2 / 3] : [1 / 2]
    for (const position of positions) {
      ctx.moveTo(position * width, 0)
      ctx.lineTo(position * width, height)
      ctx.moveTo(0, position * height)
      ctx.lineTo(width, position * height)
    }
  } else {
    ctx.moveTo(0, height / 2)
    ctx.lineTo(width, height / 2)
    for (const [x, y] of [[0, 0], [width / 2, 0], [width, 0], [width, height], [width / 2, height], [0, height]]) {
      ctx.moveTo(width / 2, height / 2)
      ctx.lineTo(x, y)
    }
  }
  ctx.stroke()
  ctx.restore()
}

export class DrawingCanvas {
  private readonly display: CanvasRenderingContext2D
  private readonly brushCursor: HTMLElement | undefined
  private ink: CanvasRenderingContext2D | undefined
  private settled: CanvasRenderingContext2D | undefined
  private undoCheckpoint: { surface: CanvasRenderingContext2D; count: number } | undefined
  private readonly liveStroke = new LiveStrokeBuffer()
  private readonly remoteStrokes = new Map<string, LiveStrokeBuffer>()
  private readonly marks = new Map<string, Mark>()
  private readonly previews = new Map<string, Preview>()
  private readonly localUndo: LocalUndoEntry[] = []
  private readonly localRedo: LocalUndoEntry[] = []
  private settledCount = 0
  private overlayMarks: Mark[] = []
  private boardDirty = true
  private inkDirty = true
  private overlayDirty = false
  private activeInOverlay = false
  private paperColor = LIGHT_PAPER
  private paperRgb = [255, 255, 255]
  private hover: { x: number; y: number } | undefined
  private penOnly = false
  private gesture: Gesture | undefined
  private pan: Pan | undefined
  private frame: number | undefined
  private pendingViewTransform = false
  private networkTimer: number | undefined
  private picker: ((color: string) => void) | undefined
  private pen: Pen = { brush: 'round', color: '#152633', width: 7 }
  private guide: Guide = 'none'
  private zoom = 1
  private notifiedZoomPercent = 100
  private viewX = 0
  private viewY = 0
  private settledView = { x: 0, y: 0, zoom: 1 }
  private viewSize = { width: boardWidth, height: boardHeight }
  private viewportFit: 'cover' | 'contain' = 'cover'
  private bounds: DOMRect | undefined
  private readonly resizeObserver: ResizeObserver | undefined
  private readonly touches = new Map<number, { x: number; y: number }>()
  private touchNavigation = false
  private hand = false
  private spaceHeld = false
  private shortcutsEnabled = true
  private local = false
  private enabled = false
  private active = false

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly send: (command: BoardCommand) => boolean,
    private readonly captureLocalStroke?: () => ((stroke: DrawingStroke) => void) | undefined,
  ) {
    canvas.width = canvasWidth
    canvas.height = canvasHeight
    this.display = context(canvas, false)
    canvas.style.touchAction = 'none'
    canvas.style.transformOrigin = '0 0'
    const parent = canvas.parentElement
    if (parent) {
      const cursor = document.createElement('span')
      cursor.className = 'board-brush-cursor'
      cursor.setAttribute('aria-hidden', 'true')
      cursor.hidden = true
      canvas.after(cursor)
      this.brushCursor = cursor
      parent.style.touchAction = 'none'
      parent.style.userSelect = 'none'
      ;(parent.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect = 'none'
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.invalidateViewport)
    }
    canvas.addEventListener('contextmenu', event => event.preventDefault())
    canvas.addEventListener('pointerdown', this.pointerDown)
    canvas.addEventListener('pointermove', this.pointerMove)
    canvas.addEventListener('pointerleave', () => {
      this.hover = undefined
      this.requestFrame()
    })
    canvas.addEventListener('pointerup', this.pointerUp)
    canvas.addEventListener('pointercancel', this.pointerCancel)
    canvas.addEventListener('lostpointercapture', this.pointerCancel)
    canvas.addEventListener('keydown', this.keyDown)
    canvas.addEventListener('keyup', event => { if (event.code === 'Space') this.releaseSpace() })
    canvas.addEventListener('blur', this.releaseSpace)
    this.setActive(true)
  }

  private stageElement(): HTMLElement {
    return this.canvas.parentElement ?? this.canvas
  }

  private readonly invalidateBounds = () => {
    this.bounds = undefined
  }

  private readonly invalidateViewport = () => {
    this.invalidateBounds()
    this.schedule(false)
  }

  private refreshBounds(): DOMRect {
    this.bounds = this.stageElement().getBoundingClientRect()
    const { width, height } = this.bounds
    if (width > 0 && height > 0) {
      // 用等比覆盖填满工作区，笔迹和导出仍使用同一张 4:3 逻辑画板。
      const scale = this.viewportFit === 'cover'
        ? Math.max(width / boardWidth, height / boardHeight)
        : Math.min(width / boardWidth, height / boardHeight)
      const next = { width: width / scale, height: height / scale }
      const previous = this.viewSize
      if (Math.abs(next.width - previous.width) > 1e-6 || Math.abs(next.height - previous.height) > 1e-6) {
        this.viewSize = next
        const pos = this.clampView(
          this.viewX + (next.width - previous.width) / 2,
          this.viewY + (next.height - previous.height) / 2,
        )
        this.viewX = pos.x
        this.viewY = pos.y
        this.commitViewTransform(false)
        this.hover = undefined
      }
    }
    return this.bounds
  }

  private getBounds(): DOMRect {
    return this.bounds && this.bounds.width > 0 && this.bounds.height > 0 ? this.bounds : this.refreshBounds()
  }

  setActive(active: boolean) {
    if (this.active === active) return
    this.active = active
    this.invalidateBounds()
    if (active) {
      if (this.canvas.width !== canvasWidth) this.canvas.width = canvasWidth
      if (this.canvas.height !== canvasHeight) this.canvas.height = canvasHeight
      this.resizeObserver?.observe(this.stageElement())
      window.addEventListener('resize', this.invalidateViewport)
      window.addEventListener('scroll', this.invalidateBounds, true)
      this.schedule()
      return
    }

    this.finishGesture(true)
    if (this.pan) this.finishPan(this.pan.pointer)
    const touchPointers = [...this.touches.keys()]
    this.touches.clear()
    this.touchNavigation = false
    for (const pointer of touchPointers) if (this.canvas.hasPointerCapture(pointer)) this.canvas.releasePointerCapture(pointer)
    this.commitViewTransform(false)
    this.hover = undefined
    if (this.brushCursor) this.brushCursor.hidden = true
    this.spaceHeld = false
    this.clearPicker()
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.resizeObserver?.disconnect()
    window.removeEventListener('resize', this.invalidateViewport)
    window.removeEventListener('scroll', this.invalidateBounds, true)
    for (const surface of [this.ink, this.settled, this.undoCheckpoint?.surface]) if (surface) surface.canvas.width = 0
    this.canvas.width = 0
    this.ink = undefined
    this.settled = undefined
    this.undoCheckpoint = undefined
    this.settledCount = 0
    this.invalidateSettled()
    this.liveStroke.release()
    this.clearRemoteStrokes()
  }

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      this.clearPicker()
      this.hover = undefined
      this.finishGesture(true)
    }
    this.updateCursorClass()
    this.requestFrame()
  }

  setPen(pen: Pen) {
    this.pen = { ...pen }
    this.clearPicker()
    this.updateCursorClass()
    this.requestFrame()
  }

  setDarkPaper(dark: boolean) {
    this.setPaperColor(dark ? DARK_PAPER : LIGHT_PAPER)
  }

  setPaperColor(color: string) {
    if (!/^#[0-9a-f]{6}$/i.test(color) || color.toLowerCase() === this.paperColor) return
    this.paperColor = color.toLowerCase()
    this.paperRgb = [1, 3, 5].map(offset => Number.parseInt(color.slice(offset, offset + 2), 16))
    this.stageElement().style.setProperty?.('--studio-paper', this.paperColor)
    document.documentElement.dataset.paper = this.paperColor === DARK_PAPER ? 'dark' : 'light'
  }

  getPaperColor() {
    return this.paperColor
  }

  setShortcutsEnabled(enabled: boolean) {
    this.shortcutsEnabled = enabled
    if (!enabled) this.releaseSpace()
  }

  setGuide(guide: Guide) {
    this.guide = guide
    this.schedule(false)
  }

  setViewportFit(fit: 'cover' | 'contain') {
    if (this.viewportFit === fit) return
    this.viewportFit = fit
    this.invalidateViewport()
    this.resetView()
  }

  setHandMode(enabled: boolean) {
    this.hand = enabled
    if (!enabled && this.pan) this.finishPan(this.pan.pointer)
    this.canvas.classList.toggle('is-hand', enabled)
    this.updateCursorClass()
    this.requestFrame()
  }

  isHandMode(): boolean {
    return this.hand
  }

  getZoom(): number {
    return this.zoom
  }

  canUndo(): boolean {
    return this.enabled && !this.gesture && (this.local ? this.localUndo.length > 0 : true)
  }

  canRedo(): boolean {
    return this.enabled && !this.gesture && (this.local ? this.localRedo.length > 0 : true)
  }

  private updateCursorClass() {
    const brushCursor = this.brushCursor && this.enabled && !this.hand && !this.picker && this.pen.brush !== 'fill'
    this.canvas.classList.toggle('is-brush-cursor', Boolean(brushCursor))
  }

  zoomBy(factor: number) {
    if (!Number.isFinite(factor) || factor <= 0) return
    this.getBounds()
    this.zoomAround(factor, this.viewSize.width / 2, this.viewSize.height / 2)
  }

  resetView() {
    if (this.pan) this.finishPan(this.pan.pointer)
    this.getBounds()
    this.zoom = 1
    this.setView((this.viewSize.width - boardWidth) / 2, (this.viewSize.height - boardHeight) / 2)
  }

  setLocal(local: boolean) {
    if (local === this.local) return
    this.finishGesture(true)
    this.local = local
    this.resetView()
    this.accept({ type: 'board', marks: [] })
  }

  pickColor(callback: (color: string) => void) {
    if (!this.enabled) return
    if (this.picker) {
      this.clearPicker()
      return
    }
    this.picker = callback
    this.canvas.classList.add('is-picking')
    this.updateCursorClass()
    this.requestFrame()
  }

  private clearPicker() {
    if (!this.picker) return
    this.picker = undefined
    this.canvas.classList.remove('is-picking')
    this.updateCursorClass()
    this.requestFrame()
  }

  accept(event: BoardEvent) {
    switch (event.type) {
      case 'board': {
        this.finishGesture(true, false)
        for (const id of this.previews.keys()) this.removePreview(id)
        this.clearRemoteStrokes()
        this.localUndo.length = 0
        this.localRedo.length = 0
        const incoming = new Map(event.marks.map(mark => [mark.id, mark]))
        const unchanged = this.reuseSettledPrefix(incoming)
        this.marks.clear()
        let index = 0
        for (const mark of incoming.values()) {
          this.marks.set(mark.id, index < unchanged ? mark : structuredClone(mark))
          index++
        }
        this.invalidateSettled(unchanged)
        break
      }
      case 'mark': {
        const mark = event.mark
        if (this.marks.has(mark.id)) this.invalidateSettled(this.settledPrefixBefore(mark.id))
        this.removeRemoteStroke(mark.id)
        this.marks.set(mark.id, structuredClone(mark))
        if (mark.complete) this.removePreview(mark.id)
        break
      }
      case 'points': {
        const mark = this.marks.get(event.id)
        if (!mark) return
        mark.points.push(...event.points)
        // 本地预览已含有发出的点，回执只更新服务器副本。
        if (this.previews.has(event.id)) return
        // 新点位不改变笔画顺序，只需更新正在绘制的叠层。
        this.overlayDirty = true
        this.schedule(false)
        return
      }
      case 'end': {
        const mark = this.marks.get(event.id)
        if (mark) mark.complete = true
        if (this.gesture?.mark.id === event.id) this.finishGesture(false, false)
        this.removePreview(event.id)
        break
      }
      case 'remove': {
        if (this.gesture?.mark.id === event.id) this.finishGesture(true, false)
        this.removePreview(event.id)
        const unchanged = this.settledPrefixBefore(event.id)
        this.marks.delete(event.id)
        this.invalidateSettled(unchanged)
        break
      }
    }
    this.schedule()
  }

  loadBoard(marks: Mark[]) {
    this.commitViewTransform(false)
    this.finishGesture(true, false)
    for (const id of this.previews.keys()) this.removePreview(id)
    if (!this.local) {
      this.accept({ type: 'board', marks })
      return
    }
    const next = structuredClone(marks)
    const before = structuredClone([...this.marks.values()])
    this.localUndo.push({ type: 'board', before, after: structuredClone(next) })
    this.localRedo.length = 0
    this.marks.clear()
    for (const mark of next) this.marks.set(mark.id, mark)
    this.invalidateSettled()
    this.schedule()
    this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  appendCompleted(marks: Mark[]) {
    if (!this.enabled || !this.local) throw new Error('当前画板不可编辑')
    if (!marks.length || marks.some(mark => !mark.complete || !mark.points.length || mark.points.length > maxPoints)) {
      throw new Error('画作没有可用笔迹')
    }
    this.finishActiveStroke()
    const totalPoints = marks.reduce((total, mark) => total + mark.points.length, 0)
      + [...this.marks.values()].reduce((total, mark) => total + mark.points.length, 0)
    if (this.marks.size + marks.length > draftMarkLimit || totalPoints > draftPointLimit) {
      throw new Error('画板剩余空间不足，无法放入完整画作')
    }
    if (new Set(marks.map(mark => mark.id)).size !== marks.length || marks.some(mark => this.marks.has(mark.id))) {
      throw new Error('画作含有重复笔迹，请重新生成')
    }
    const added = structuredClone(marks)
    for (const mark of added) this.marks.set(mark.id, mark)
    this.localUndo.push({ type: 'append', marks: added })
    this.localRedo.length = 0
    this.schedule()
    this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  clear() {
    if (!this.enabled) return
    this.finishGesture(true)
    if (!this.local) {
      this.send({ type: 'clear' })
      return
    }
    if (!this.marks.size) return
    this.localUndo.push({ type: 'clear', marks: structuredClone([...this.marks.values()]) })
    this.localRedo.length = 0
    this.marks.clear()
    this.invalidateSettled()
    this.schedule()
    this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  undo() {
    if (!this.enabled || this.gesture) return
    if (!this.local) {
      this.send({ type: 'undo' })
      return
    }
    const entry = this.localUndo.pop()
    if (!entry) return
    if (entry.type === 'clear') {
      for (const mark of entry.marks) this.marks.set(mark.id, structuredClone(mark))
    } else if (entry.type === 'append') {
      for (const mark of entry.marks) this.marks.delete(mark.id)
    } else if (entry.type === 'board') {
      this.marks.clear()
      for (const mark of entry.before) this.marks.set(mark.id, structuredClone(mark))
    } else {
      this.marks.delete(entry.mark.id)
    }
    this.localRedo.push(entry)
    this.invalidateSettled(entry.type === 'mark' || entry.type === 'append' ? this.marks.size : 0)
    this.schedule()
    this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  redo() {
    if (!this.enabled || this.gesture) return
    if (!this.local) {
      this.send({ type: 'redo' })
      return
    }
    const entry = this.localRedo.pop()
    if (!entry) return
    if (entry.type === 'clear') {
      this.marks.clear()
      this.invalidateSettled()
    } else if (entry.type === 'append') {
      for (const mark of entry.marks) this.marks.set(mark.id, structuredClone(mark))
    } else if (entry.type === 'board') {
      this.marks.clear()
      for (const mark of entry.after) this.marks.set(mark.id, structuredClone(mark))
      this.invalidateSettled()
    } else {
      this.marks.set(entry.mark.id, structuredClone(entry.mark))
    }
    this.localUndo.push(entry)
    this.schedule()
    this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  setPenOnly(enabled: boolean) {
    this.penOnly = enabled
  }

  finishActiveStroke() {
    if (this.gesture?.provisional) this.commitProvisionalTouch()
    this.finishGesture(false)
  }

  snapshot() {
    return structuredClone(this.displayMarks().filter(mark => mark.complete))
  }

  localMarkCount() {
    if (!this.local) return 0
    let count = 0
    for (const mark of this.marks.values()) if (mark.complete) count++
    return count
  }

  exportPng(background: 'white' | 'dark' | 'paper' = 'paper') {
    return downloadMarksPng(this.displayMarks(), '喵朵朵.png', background === 'paper' ? this.paperColor : background)
  }

  private displayMarks() {
    const ordered = Array.from(this.marks.values(), mark => this.previews.get(mark.id)?.mark ?? mark)
    for (const [id, preview] of this.previews) if (!this.marks.has(id)) ordered.push(preview.mark)
    return ordered
  }

  private reuseSettledPrefix(incoming: Map<string, Mark>) {
    const previous = this.marks.values()
    let count = 0
    for (const mark of incoming.values()) {
      if (count === this.settledCount) break
      const known = previous.next().value
      if (!known || !sameCompletedMark(known, mark)) break
      incoming.set(mark.id, known)
      count++
    }
    return count
  }

  private settledPrefixBefore(id: string) {
    let count = 0
    for (const key of this.marks.keys()) {
      if (count === this.settledCount || key === id) break
      count++
    }
    return count
  }

  private invalidateSettled(unchangedPrefix = 0) {
    const checkpoint = this.undoCheckpoint
    if (checkpoint && checkpoint.count > unchangedPrefix) checkpoint.count = 0
    if (this.settled && this.settledCount > unchangedPrefix) {
      this.settled.clearRect(0, 0, canvasWidth, canvasHeight)
      this.settledCount = checkpoint?.count ?? 0
      if (checkpoint?.count) this.settled.drawImage(checkpoint.surface.canvas, 0, 0)
    }
    this.overlayMarks = []
    this.activeInOverlay = false
    this.inkDirty = true
  }

  private schedule(inkDirty = true) {
    this.boardDirty = true
    this.inkDirty ||= inkDirty
    this.requestFrame()
  }

  private requestFrame() {
    if (!this.active || this.frame !== undefined) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      if (this.boardDirty) this.paint()
      if (this.pendingViewTransform) {
        this.pendingViewTransform = false
        this.applyViewTransform()
        this.notifyZoomChange()
      }
      this.paintCursor()
    })
  }

  private removeRemoteStroke(id: string) {
    this.remoteStrokes.get(id)?.release()
    this.remoteStrokes.delete(id)
  }

  private clearRemoteStrokes() {
    for (const stroke of this.remoteStrokes.values()) stroke.release()
    this.remoteStrokes.clear()
  }

  private paintUnsettled(ink: CanvasRenderingContext2D, mark: Mark, local: Mark | undefined, safeToCacheInk: boolean) {
    if (mark === local) {
      this.liveStroke.render(ink, mark, boardWidth)
      return
    }
    const brush = mark.pen.brush
    const longInk = safeToCacheInk && (brush === 'round' || brush === 'fine') && mark.points.length >= remoteInkPreviewMinPoints
    if (!mark.complete && !this.previews.has(mark.id) && (longInk || brush === 'watercolor' || brush === 'spray')) {
      let buffer = this.remoteStrokes.get(mark.id)
      if (!buffer && this.remoteStrokes.size < remoteStrokeCacheLimit) {
        buffer = new LiveStrokeBuffer()
        this.remoteStrokes.set(mark.id, buffer)
      }
      if (buffer) {
        buffer.render(ink, mark, boardWidth)
        return
      }
    }
    renderBoardMark(ink, mark, boardWidth)
  }

  private paint() {
    this.boardDirty = false
    this.getBounds()
    const settled = this.settled ??= context(makeCanvas(), false)
    const active = this.gesture?.mark
    const rebuildOverlay = this.inkDirty
    if (this.inkDirty) {
      this.inkDirty = false
      const ordered = this.displayMarks()
      const cachedCount = this.undoCheckpoint?.count ?? 0
      // 大草稿保留一份已完成底图。撤销末尾笔画时，只需重画底图之后的笔迹。
      const checkpointAt = ordered.length >= undoCheckpointMinMarks
        && (!cachedCount || ordered.length - cachedCount > undoCheckpointTail * 2)
        ? Math.max(this.settledCount, ordered.length - undoCheckpointTail) : -1
      while (this.settledCount < ordered.length) {
        const mark = ordered[this.settledCount]
        if (!mark.complete || this.previews.has(mark.id)) break
        if (this.settledCount === checkpointAt) {
          const checkpoint = this.undoCheckpoint ??= { surface: context(makeCanvas(), false), count: 0 }
          checkpoint.surface.clearRect(0, 0, canvasWidth, canvasHeight)
          checkpoint.surface.drawImage(settled.canvas, 0, 0)
          checkpoint.count = this.settledCount
        }
        renderBoardMark(settled, mark, boardWidth)
        this.settledCount++
      }
      const tail = ordered.slice(this.settledCount)
      const activeIndex = active ? tail.findIndex(mark => mark.id === active.id) : -1
      // 如果本地笔迹之后还有笔迹，按服务器顺序逐层合成，保证擦除、填充和遮挡一致。
      this.activeInOverlay = activeIndex >= 0 && activeIndex < tail.length - 1
      if (!this.activeInOverlay && activeIndex >= 0) tail.pop()
      this.overlayMarks = tail
      for (const id of this.remoteStrokes.keys()) {
        if (!tail.some(mark => mark.id === id && !mark.complete)) this.removeRemoteStroke(id)
      }
    }

    const hasOverlay = this.overlayMarks.length > 0
    if (hasOverlay && (rebuildOverlay || this.overlayDirty)) {
      const ink = this.ink ??= context(makeCanvas(), false)
      ink.clearRect(0, 0, canvasWidth, canvasHeight)
      ink.drawImage(settled.canvas, 0, 0)
      // 填充读取前方的像素。选区计算沿用标准笔迹，避免预览边缘影响填充。
      const lastFill = this.overlayMarks.findLastIndex(mark => mark.complete && mark.pen.brush === 'fill')
      for (const [index, mark] of this.overlayMarks.entries()) this.paintUnsettled(ink, mark, active, index > lastFill)
    }
    this.overlayDirty = false

    this.display.clearRect(0, 0, canvasWidth, canvasHeight)
    this.display.save()
    const scaleX = boardWidth / this.viewSize.width
    const scaleY = boardHeight / this.viewSize.height
    this.display.scale(scaleX, scaleY)
    this.display.translate(this.settledView.x * renderScale, this.settledView.y * renderScale)
    this.display.scale(this.settledView.zoom, this.settledView.zoom)
    this.display.drawImage(hasOverlay ? this.ink!.canvas : settled.canvas, 0, 0)
    if (active && !active.complete && !this.activeInOverlay) {
      this.liveStroke.render(this.display, active, boardWidth)
    }
    drawGuide(this.display, this.guide)

    this.display.restore()
  }

  private paintCursor() {
    const cursor = this.brushCursor
    if (!cursor) return
    const hover = this.hover
    if (!hover || !this.enabled || this.hand || this.spaceHeld || this.pan || this.picker || this.pen.brush === 'fill') {
      if (!cursor.hidden) cursor.hidden = true
      return
    }
    const bounds = this.getBounds()
    const scaleX = bounds.width / this.viewSize.width
    const scaleY = bounds.height / this.viewSize.height
    const diameter = Math.max(3, this.pen.width * brushWidths[this.pen.brush] * this.settledView.zoom)
    cursor.style.width = `${diameter * scaleX}px`
    cursor.style.height = `${diameter * scaleY}px`
    cursor.style.color = this.pen.brush === 'eraser' ? '#5a6477' : this.pen.color
    cursor.style.transform = `translate3d(${hover.x * scaleX}px, ${hover.y * scaleY}px, 0) translate(-50%, -50%)`
    if (cursor.hidden) cursor.hidden = false
  }

  private viewport(event: Pick<MouseEvent, 'clientX' | 'clientY'>, bounds: DOMRect) {
    return {
      x: (event.clientX - bounds.left) * this.viewSize.width / bounds.width,
      y: (event.clientY - bounds.top) * this.viewSize.height / bounds.height,
    }
  }

  private point(event: PointerEvent, bounds: DOMRect, pen = this.pen, lastPressure = 1): Point {
    const { x, y } = this.viewport(event, bounds)
    return [
      clampRatio((x - this.viewX) / (boardWidth * this.zoom)),
      clampRatio((y - this.viewY) / (boardHeight * this.zoom)),
      pen.pressure !== false && event.pointerType === 'pen' && event.type !== 'pointerup' ? clampRatio(event.pressure) : lastPressure,
    ]
  }

  private applyViewTransform() {
    this.hover = undefined
    const ds = this.zoom / this.settledView.zoom
    const tx = ((this.viewX - this.settledView.x * ds) / this.viewSize.width) * 100
    const ty = ((this.viewY - this.settledView.y * ds) / this.viewSize.height) * 100
    const atSettledView = Math.abs(ds - 1) < 1e-6 && Math.abs(tx) < 1e-6 && Math.abs(ty) < 1e-6
    const transform = atSettledView ? '' : `translate3d(${tx}%, ${ty}%, 0) scale(${ds})`
    if (this.canvas.style.transform !== transform) this.canvas.style.transform = transform
  }

  private commitViewTransform(schedulePaint = true) {
    const changed = this.settledView.x !== this.viewX ||
      this.settledView.y !== this.viewY ||
      this.settledView.zoom !== this.zoom ||
      Boolean(this.canvas.style.transform)
    this.pendingViewTransform = false
    this.canvas.style.transform = ''
    this.settledView = { x: this.viewX, y: this.viewY, zoom: this.zoom }
    if (changed && schedulePaint) this.schedule(false)
    this.notifyZoomChange()
  }

  private notifyZoomChange(force = false) {
    const percent = Math.round(this.zoom * 100)
    if (!force && percent === this.notifiedZoomPercent) return
    this.notifiedZoomPercent = percent
    this.canvas.dispatchEvent(new CustomEvent('zoomchange', { detail: { zoom: this.zoom } }))
  }

  private clampView(x: number, y: number) {
    return clampView(x, y, this.zoom, boardWidth, boardHeight, this.viewSize)
  }

  private setView(x: number, y: number, deferPaint = false) {
    const clamped = this.clampView(x, y)
    this.viewX = clamped.x
    this.viewY = clamped.y
    if (deferPaint) {
      this.pendingViewTransform = true
      this.requestFrame()
    } else {
      this.commitViewTransform(false)
      this.schedule(false)
    }
  }

  private zoomAround(factor: number, x: number, y: number) {
    if (this.gesture || this.pan || !Number.isFinite(factor) || factor <= 0) return
    const zoom = Math.min(maximumZoom, Math.max(1, this.zoom * factor))
    const ratio = zoom / this.zoom
    this.zoom = zoom
    this.setView(x - (x - this.viewX) * ratio, y - (y - this.viewY) * ratio)
  }

  private readonly releaseSpace = () => {
    if (!this.spaceHeld) return
    this.spaceHeld = false
    this.requestFrame()
  }

  private readonly keyDown = (event: KeyboardEvent) => {
    if (!this.shortcutsEnabled || event.isComposing) return
    if (event.code === 'Space') {
      event.preventDefault()
      this.spaceHeld = true
      this.requestFrame()
    } else if (!this.gesture && !this.pan) {
      const moves = new Map([['ArrowLeft', [30, 0]], ['ArrowRight', [-30, 0]], ['ArrowUp', [0, 30]], ['ArrowDown', [0, -30]]])
      const move = moves.get(event.key)
      if (!move) return
      event.preventDefault()
      this.setView(this.viewX + move[0], this.viewY + move[1])
      // 方向键沿用视图变更通知，界面可按显示的缩放比例跳过更新。
      this.notifyZoomChange(true)
    }
  }

  private touchGeometry(bounds: DOMRect) {
    const [first, second] = this.touches.values()
    if (!first || !second) return
    const a = this.viewport({ clientX: first.x, clientY: first.y }, bounds)
    const b = this.viewport({ clientX: second.x, clientY: second.y }, bounds)
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
      distance: Math.hypot(b.x - a.x, b.y - a.y),
    }
  }

  private startStroke(
    pointer: number,
    pointerType: string,
    point: Point,
    provisionalPos?: { x: number; y: number },
  ) {
    const mark: Mark = { id: makeId(), owner: '', pen: { ...this.pen }, points: [point], complete: false }
    let provisional: ProvisionalTouch | undefined
    if (!this.local) {
      if (provisionalPos) {
        const timer = window.setTimeout(() => this.commitProvisionalTouch(), touchCommitDelay)
        provisional = { startX: provisionalPos.x, startY: provisionalPos.y, timer }
      } else if (!this.send({ type: 'begin', id: mark.id, pen: mark.pen, point })) {
        return
      }
    }
    const recordCompletion = this.local ? this.captureLocalStroke?.() : undefined
    this.gesture = { pointer, pointerType, mark, pending: [], lastSent: performance.now(), provisional, recordCompletion }
    this.liveStroke.reset()
    if (this.local) {
      this.marks.set(mark.id, mark)
      this.localUndo.push({ type: 'mark', mark })
      this.localRedo.length = 0
    } else if (!provisional) {
      this.watchPreview(mark)
    }
    this.canvas.setPointerCapture(pointer)
    if (mark.pen.brush === 'fill' && pointerType !== 'touch') this.finishGesture(false)
    this.schedule()
  }

  private commitProvisionalTouch() {
    const gesture = this.gesture
    if (!gesture?.provisional) return
    clearTimeout(gesture.provisional.timer)
    gesture.provisional = undefined
    if (this.touchNavigation || this.touches.size > 1) {
      this.finishGesture(true, false)
      return
    }
    if (!this.local) {
      if (!this.send({ type: 'begin', id: gesture.mark.id, pen: gesture.mark.pen, point: gesture.mark.points[0] })) {
        this.finishGesture(true, false)
        return
      }
      this.watchPreview(gesture.mark)
      if (gesture.pending.length && this.networkTimer === undefined) {
        if (!this.flush(gesture)) this.finishGesture(true)
      }
    }
  }

  private readonly pointerDown = (event: PointerEvent) => {
    if (!this.active) return
    const bounds = this.refreshBounds()
    if (event.pointerType === 'touch') {
      if (this.gesture?.pointerType === 'pen') return
      this.hover = undefined
      this.requestFrame()
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (this.touches.size > 1) {
        event.preventDefault()
        if (this.gesture) {
          this.finishGesture(true, !this.gesture.provisional)
        }
        if (this.pan) this.finishPan(this.pan.pointer)
        this.touchNavigation = true
        for (const pointer of this.touches.keys()) this.canvas.setPointerCapture(pointer)
        return
      }
      this.canvas.setPointerCapture(event.pointerId)
    }
    if (this.gesture || this.pan || ![0, 1, 2].includes(event.button)) return
    if (this.hand || this.spaceHeld || event.button !== 0) {
      event.preventDefault()
      this.canvas.focus({ preventScroll: true })
      const { x, y } = this.viewport(event, bounds)
      this.pan = { pointer: event.pointerId, startX: x, startY: y, viewX: this.viewX, viewY: this.viewY }
      this.canvas.setPointerCapture(event.pointerId)
      this.requestFrame()
      return
    }
    if (!this.enabled || (this.penOnly && event.pointerType !== 'pen' && !this.picker)) return
    event.preventDefault()
    this.canvas.focus({ preventScroll: true })
    const point = this.point(event, bounds)
    if (this.picker) {
      const setColor = this.picker
      this.clearPicker()
      this.inkDirty = true
      this.paint()
      const x = Math.max(0, Math.min(canvasWidth - 1, Math.floor(point[0] * canvasWidth)))
      const y = Math.max(0, Math.min(canvasHeight - 1, Math.floor(point[1] * canvasHeight)))
      const source = this.overlayMarks.length ? this.ink! : this.settled!
      const color = source.getImageData(x, y, 1, 1).data
      const opacity = color[3] / 255
      const hex = this.paperRgb.map((channel, index) =>
        Math.round(channel * (1 - opacity) + color[index] * opacity).toString(16).padStart(2, '0'),
      ).join('')
      setColor('#' + hex)
      return
    }

    this.commitViewTransform(false)
    const provisionalPos = event.pointerType === 'touch' && this.pen.brush !== 'fill'
      ? this.viewport(event, bounds)
      : undefined
    this.startStroke(event.pointerId, event.pointerType, point, provisionalPos)
  }

  private readonly pointerMove = (event: PointerEvent) => {
    if (!this.active) return
    const bounds = this.getBounds()
    if (event.pointerType !== 'touch' && this.enabled && !this.pan && !this.canvas.style.transform) {
      this.hover = this.viewport(event, bounds)
      this.requestFrame()
    }
    if (this.touches.has(event.pointerId)) {
      const prior = this.touchGeometry(bounds)
      const pos = this.viewport(event, bounds)
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (this.touchNavigation) {
        const current = this.touchGeometry(bounds)
        if (prior && current && prior.distance > 0 && current.distance > 0) {
          const zoom = Math.min(maximumZoom, Math.max(1, this.zoom * current.distance / prior.distance))
          const ratio = zoom / this.zoom
          this.zoom = zoom
          this.setView(current.x - (prior.x - this.viewX) * ratio, current.y - (prior.y - this.viewY) * ratio, true)
        }
        return
      }
      if (this.gesture?.provisional && this.gesture.pointer === event.pointerId) {
        if (Math.hypot(pos.x - this.gesture.provisional.startX, pos.y - this.gesture.provisional.startY) > 4) {
          this.commitProvisionalTouch()
        }
      }
    }
    const pan = this.pan
    if (event.pointerId === pan?.pointer) {
      const { x, y } = this.viewport(event, bounds)
      this.setView(pan.viewX + x - pan.startX, pan.viewY + y - pan.startY, true)
      return
    }
    const gesture = this.gesture
    if (event.pointerId !== gesture?.pointer) return
    const coalesced = event.getCoalescedEvents?.() ?? []
    this.appendPoints(gesture, coalesced.length ? coalesced : [event], bounds)
  }

  private finishTouch(event: PointerEvent) {
    if (event.type === 'lostpointercapture' && this.canvas.hasPointerCapture(event.pointerId)) return false
    if (!this.touches.delete(event.pointerId)) return false
    const navigated = this.touchNavigation
    if (!this.touches.size) {
      this.touchNavigation = false
      if (navigated) this.commitViewTransform()
    }
    return navigated
  }

  private readonly pointerUp = (event: PointerEvent) => {
    if (this.gesture?.pointer === event.pointerId && this.gesture.provisional) {
      this.commitProvisionalTouch()
    }
    if (this.finishTouch(event)) return
    if (this.finishPan(event.pointerId)) return
    const gesture = this.gesture
    if (event.pointerId !== gesture?.pointer) return
    this.appendPoints(gesture, [event], this.getBounds())
    this.finishGesture(false)
  }

  private readonly pointerCancel = (event: PointerEvent) => {
    if (this.finishTouch(event)) return
    if (this.finishPan(event.pointerId)) return
    if (event.pointerId === this.gesture?.pointer) {
      this.finishGesture(true, !this.gesture.provisional)
    }
  }

  private finishPan(pointer: number) {
    if (this.pan?.pointer !== pointer) return false
    this.pan = undefined
    if (this.canvas.hasPointerCapture(pointer)) this.canvas.releasePointerCapture(pointer)
    this.commitViewTransform()
    this.requestFrame()
    return true
  }

  private appendPoints(gesture: Gesture, events: PointerEvent[], bounds = this.getBounds()) {
    if (gesture.mark.pen.brush === 'fill') return
    const lastEvent = events.at(-1)
    if (lastEvent?.shiftKey && (this.local || !gesture.sentAnyPoints)) {
      const [, , lastPressure] = gesture.mark.points.at(-1)!
      const point = this.point(lastEvent, bounds, gesture.mark.pen, lastPressure)
      gesture.mark.points.splice(1, gesture.mark.points.length - 1, point)
      this.liveStroke.reset()
      this.overlayDirty ||= this.activeInOverlay
      if (!this.local) {
        if (this.networkTimer !== undefined) {
          clearTimeout(this.networkTimer)
          this.networkTimer = undefined
        }
        gesture.pending = [point]
      }
      this.schedule(false)
      return
    }
    const sizeBefore = gesture.mark.points.length
    const minStep = Math.max(0.15, 0.5 / this.zoom)
    for (const event of events) {
      if (gesture.mark.points.length >= maxPoints) break
      const [x, y, pressure] = gesture.mark.points.at(-1)!
      const point = this.point(event, bounds, gesture.mark.pen, pressure)
      if (Math.hypot((point[0] - x) * boardWidth, (point[1] - y) * boardHeight) < minStep &&
        Math.abs(point[2] - pressure) < 0.025) continue
      gesture.mark.points.push(point)
      if (!this.local) gesture.pending.push(point)
    }
    if (gesture.mark.points.length === sizeBefore) return
    this.overlayDirty ||= this.activeInOverlay
    if (!gesture.provisional && gesture.pending.length && this.networkTimer === undefined) {
      const delay = Math.max(0, sendInterval - (performance.now() - gesture.lastSent))
      this.networkTimer = window.setTimeout(() => {
        this.networkTimer = undefined
        if (gesture !== this.gesture) return
        if (!this.flush(gesture)) this.finishGesture(true)
      }, delay)
    }
    this.schedule(false)
  }

  private flush(gesture: Gesture) {
    while (gesture.pending.length) {
      const points = gesture.pending.splice(0, batchSize)
      if (!this.send({ type: 'points', id: gesture.mark.id, points })) return false
      gesture.sentAnyPoints = true
    }
    gesture.lastSent = performance.now()
    if (!this.local) this.watchPreview(gesture.mark)
    return true
  }

  private finishGesture(cancel: boolean, notify = true) {
    const gesture = this.gesture
    if (!gesture) return
    this.gesture = undefined
    const wasProvisional = Boolean(gesture.provisional)
    if (gesture.provisional) {
      clearTimeout(gesture.provisional.timer)
      gesture.provisional = undefined
    }
    if (this.networkTimer !== undefined) {
      clearTimeout(this.networkTimer)
      this.networkTimer = undefined
    }

    const { mark } = gesture
    this.liveStroke.reset()
    if (this.local) {
      if (cancel) {
        this.marks.delete(mark.id)
        const last = this.localUndo.at(-1)
        if (last?.type === 'mark' && last.mark.id === mark.id) this.localUndo.pop()
      } else {
        mark.complete = true
        gesture.recordCompletion?.({ id: mark.id, brush: mark.pen.brush, color: mark.pen.color })
      }
    } else if (notify) {
      const saved = !cancel && !wasProvisional && this.flush(gesture) && this.send({ type: 'end', id: mark.id })
      if (saved) mark.complete = true
      else {
        this.removePreview(mark.id)
        if (!wasProvisional) this.send({ type: 'cancel', id: mark.id })
      }
    } else {
      this.removePreview(mark.id)
    }
    if (this.canvas.hasPointerCapture(gesture.pointer)) this.canvas.releasePointerCapture(gesture.pointer)
    this.schedule()
    if (this.local) this.canvas.dispatchEvent(new CustomEvent('boardchange'))
  }

  private watchPreview(mark: Mark) {
    const firstPreview = !this.previews.has(mark.id)
    this.removePreview(mark.id)
    const timer = window.setTimeout(() => {
      if (this.gesture?.mark.id === mark.id && this.marks.has(mark.id)) return
      if (this.gesture?.mark.id === mark.id) this.finishGesture(true)
      this.removePreview(mark.id)
      this.schedule()
    }, ackTimeout)
    this.previews.set(mark.id, { mark, timer })
    if (firstPreview) this.schedule()
  }

  private removePreview(id: string) {
    const preview = this.previews.get(id)
    if (preview) clearTimeout(preview.timer)
    this.previews.delete(id)
  }
}
