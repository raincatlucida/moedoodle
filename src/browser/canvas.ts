import type { Command, Mark, Pen, Point, RoomEvent } from '../shared/protocol.js'
import { downloadMarksPng } from './board-render.js'
import { brushWidths, drawStroke, LiveStrokeBuffer } from './brushes.js'
import { clampRatio, clampView, toleranceFloodFill } from './canvas-math.js'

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
const wheelSettleDelay = 90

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

function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function floodFill(ctx: CanvasRenderingContext2D, point: Point, color: string, opacity: number) {
  const { width, height } = ctx.canvas
  const x = Math.max(0, Math.min(width - 1, Math.floor(point[0] * width)))
  const y = Math.max(0, Math.min(height - 1, Math.floor(point[1] * height)))
  const image = ctx.getImageData(0, 0, width, height)
  if (toleranceFloodFill(image.data, width, height, x, y, color, opacity)) {
    ctx.putImageData(image, 0, 0)
  }
}

function drawMark(ctx: CanvasRenderingContext2D, mark: Mark) {
  if (!mark.points.length) return
  if (mark.pen.brush === 'fill') {
    if (mark.complete) floodFill(ctx, mark.points[0], mark.pen.color, mark.pen.opacity ?? 1)
    return
  }
  drawStroke(ctx, mark, boardWidth)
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
  private readonly ink = context(makeCanvas(), false)
  private readonly settled = context(makeCanvas(), false)
  private readonly liveStroke = new LiveStrokeBuffer()
  private readonly marks = new Map<string, Mark>()
  private readonly previews = new Map<string, Preview>()
  private readonly localUndo: LocalUndoEntry[] = []
  private readonly localRedo: LocalUndoEntry[] = []
  private settledCount = 0
  private hasInkOverlay = false
  private inkDirty = true
  private darkPaper = false
  private hover: { x: number; y: number } | undefined
  private penOnly = false
  private gesture: Gesture | undefined
  private pan: Pan | undefined
  private frame: number | undefined
  private networkTimer: number | undefined
  private settleTimer: number | undefined
  private picker: ((color: string) => void) | undefined
  private pen: Pen = { brush: 'round', color: '#152633', width: 7 }
  private guide: Guide = 'none'
  private zoom = 1
  private viewX = 0
  private viewY = 0
  private settledView = { x: 0, y: 0, zoom: 1 }
  private bounds: DOMRect | undefined
  private readonly resizeObserver: ResizeObserver | undefined
  private readonly touches = new Map<number, { x: number; y: number }>()
  private touchNavigation = false
  private hand = false
  private spaceHeld = false
  private shortcutsEnabled = true
  private local = false
  private enabled = false

  constructor(private readonly canvas: HTMLCanvasElement, private readonly send: (command: Command) => boolean) {
    canvas.width = canvasWidth
    canvas.height = canvasHeight
    this.display = context(canvas, false)
    canvas.style.touchAction = 'none'
    const parent = canvas.parentElement
    if (parent) {
      parent.style.touchAction = 'none'
      parent.style.userSelect = 'none'
      ;(parent.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect = 'none'
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.invalidateBounds)
      this.resizeObserver.observe(this.stageElement())
    }
    window.addEventListener('resize', this.invalidateBounds)
    window.addEventListener('scroll', this.invalidateBounds, true)
    canvas.addEventListener('contextmenu', event => event.preventDefault())
    canvas.addEventListener('pointerdown', this.pointerDown)
    canvas.addEventListener('pointermove', this.pointerMove)
    canvas.addEventListener('pointerleave', () => {
      this.hover = undefined
      this.schedule(false)
    })
    canvas.addEventListener('pointerup', this.pointerUp)
    canvas.addEventListener('pointercancel', this.pointerCancel)
    canvas.addEventListener('lostpointercapture', this.pointerCancel)
    canvas.addEventListener('wheel', this.wheel, { passive: false })
    canvas.addEventListener('keydown', this.keyDown)
    canvas.addEventListener('keyup', event => { if (event.code === 'Space') this.spaceHeld = false })
    canvas.addEventListener('blur', () => { this.spaceHeld = false })
  }

  private stageElement(): HTMLElement {
    return this.canvas.parentElement ?? this.canvas
  }

  private readonly invalidateBounds = () => {
    this.bounds = undefined
  }

  private refreshBounds(): DOMRect {
    this.bounds = this.stageElement().getBoundingClientRect()
    return this.bounds
  }

  private getBounds(): DOMRect {
    return this.bounds && this.bounds.width > 0 && this.bounds.height > 0 ? this.bounds : this.refreshBounds()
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
    this.schedule(false)
  }

  setPen(pen: Pen) {
    this.pen = { ...pen }
    this.clearPicker()
    this.updateCursorClass()
    this.schedule(false)
  }

  setDarkPaper(dark: boolean) {
    if (this.darkPaper === dark) return
    this.darkPaper = dark
    document.documentElement.dataset.paper = dark ? 'dark' : 'light'
    this.schedule(false)
  }

  setShortcutsEnabled(enabled: boolean) {
    this.shortcutsEnabled = enabled
    if (!enabled) this.spaceHeld = false
  }

  setGuide(guide: Guide) {
    this.guide = guide
    this.schedule(false)
  }

  setHandMode(enabled: boolean) {
    this.hand = enabled
    if (!enabled && this.pan) this.finishPan(this.pan.pointer)
    this.canvas.classList.toggle('is-hand', enabled)
    this.updateCursorClass()
    this.schedule(false)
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
    const brushCursor = this.enabled && !this.hand && !this.picker && this.pen.brush !== 'fill'
    this.canvas.classList.toggle('is-brush-cursor', brushCursor)
  }

  zoomBy(factor: number) {
    if (!Number.isFinite(factor) || factor <= 0) return
    this.zoomAround(factor, boardWidth / 2, boardHeight / 2)
  }

  resetView() {
    if (this.pan) this.finishPan(this.pan.pointer)
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer)
      this.settleTimer = undefined
    }
    this.zoom = 1
    this.setView(0, 0)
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
    this.schedule(false)
  }

  private clearPicker() {
    if (!this.picker) return
    this.picker = undefined
    this.canvas.classList.remove('is-picking')
    this.updateCursorClass()
  }

  accept(event: RoomEvent) {
    switch (event.type) {
      case 'board':
        this.finishGesture(true, false)
        for (const id of this.previews.keys()) this.removePreview(id)
        this.localUndo.length = 0
        this.localRedo.length = 0
        this.marks.clear()
        for (const mark of event.marks) this.marks.set(mark.id, structuredClone(mark))
        this.invalidateSettled()
        break
      case 'mark': {
        const mark = event.mark
        this.marks.set(mark.id, structuredClone(mark))
        if (mark.complete) this.removePreview(mark.id)
        break
      }
      case 'points':
        this.marks.get(event.id)?.points.push(...event.points)
        break
      case 'end': {
        const mark = this.marks.get(event.id)
        if (mark) mark.complete = true
        if (this.gesture?.mark.id === event.id) this.finishGesture(false, false)
        this.removePreview(event.id)
        break
      }
      case 'remove':
        if (this.gesture?.mark.id === event.id) this.finishGesture(true, false)
        this.removePreview(event.id)
        this.marks.delete(event.id)
        this.invalidateSettled()
        break
      default:
        return
    }
    this.schedule()
  }

  loadBoard(marks: Mark[]) {
    this.commitViewTransform(false)
    this.finishGesture(true, false)
    for (const id of this.previews.keys()) this.removePreview(id)
    const next = structuredClone(marks)
    if (!this.local) {
      this.accept({ type: 'board', marks: next })
      return
    }
    const before = structuredClone([...this.marks.values()])
    this.localUndo.push({ type: 'board', before, after: structuredClone(next) })
    this.localRedo.length = 0
    this.marks.clear()
    for (const mark of next) this.marks.set(mark.id, mark)
    this.invalidateSettled()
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
    } else if (entry.type === 'board') {
      this.marks.clear()
      for (const mark of entry.before) this.marks.set(mark.id, structuredClone(mark))
    } else {
      this.marks.delete(entry.mark.id)
    }
    this.localRedo.push(entry)
    this.invalidateSettled()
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

  exportPng(background: 'white' | 'dark' = 'white') {
    downloadMarksPng(this.displayMarks(), '喵朵朵.png', background)
  }

  private displayMarks() {
    const ordered = Array.from(this.marks.values(), mark => this.previews.get(mark.id)?.mark ?? mark)
    for (const [id, preview] of this.previews) if (!this.marks.has(id)) ordered.push(preview.mark)
    return ordered
  }

  private invalidateSettled() {
    this.settled.clearRect(0, 0, canvasWidth, canvasHeight)
    this.settledCount = 0
    this.ink.clearRect(0, 0, canvasWidth, canvasHeight)
    this.hasInkOverlay = false
  }

  private schedule(inkDirty = true) {
    this.inkDirty ||= inkDirty
    if (this.frame !== undefined) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      this.paint()
    })
  }

  private paint() {
    if (this.inkDirty) {
      this.inkDirty = false
      const ordered = this.displayMarks()
      while (this.settledCount < ordered.length) {
        const mark = ordered[this.settledCount]
        if (!mark.complete || this.previews.has(mark.id)) break
        drawMark(this.settled, mark)
        this.settledCount++
      }
      const activeId = this.gesture && !this.gesture.mark.complete ? this.gesture.mark.id : undefined
      const hasOtherUnsettled = ordered.slice(this.settledCount).some(mark => mark.id !== activeId)
      if (hasOtherUnsettled) {
        this.ink.clearRect(0, 0, canvasWidth, canvasHeight)
        this.ink.drawImage(this.settled.canvas, 0, 0)
        for (let index = this.settledCount; index < ordered.length; index++) {
          const mark = ordered[index]
          if (mark.id !== activeId) drawMark(this.ink, mark)
        }
        this.hasInkOverlay = true
      } else {
        this.hasInkOverlay = false
      }
    }

    this.display.clearRect(0, 0, canvasWidth, canvasHeight)
    this.display.save()
    this.display.translate(this.settledView.x * renderScale, this.settledView.y * renderScale)
    this.display.scale(this.settledView.zoom, this.settledView.zoom)
    this.display.drawImage(this.hasInkOverlay ? this.ink.canvas : this.settled.canvas, 0, 0)
    if (this.gesture && !this.gesture.mark.complete) {
      this.liveStroke.render(this.display, this.gesture.mark, boardWidth)
    }
    drawGuide(this.display, this.guide)
    this.display.restore()

    if (this.hover && this.enabled && !this.hand && !this.spaceHeld && !this.pan && !this.picker && this.pen.brush !== 'fill') {
      const radius = Math.max(1.5, this.pen.width * brushWidths[this.pen.brush] * this.settledView.zoom / 2) * renderScale
      const cx = this.hover.x * renderScale
      const cy = this.hover.y * renderScale
      this.display.save()
      this.display.beginPath()
      this.display.arc(cx, cy, radius, 0, Math.PI * 2)
      this.display.lineWidth = 2.2 * renderScale
      this.display.strokeStyle = '#ffffffcc'
      this.display.stroke()
      this.display.beginPath()
      this.display.arc(cx, cy, radius, 0, Math.PI * 2)
      this.display.lineWidth = 1.1 * renderScale
      this.display.strokeStyle = this.pen.brush === 'eraser' ? '#5a6477' : '#121826cc'
      this.display.stroke()
      this.display.beginPath()
      this.display.arc(cx, cy, 1.4 * renderScale, 0, Math.PI * 2)
      this.display.fillStyle = this.pen.brush === 'eraser' ? '#5a6477' : this.pen.color
      this.display.fill()
      this.display.restore()
    }
  }

  private viewport(event: Pick<MouseEvent, 'clientX' | 'clientY'>, bounds: DOMRect) {
    return {
      x: (event.clientX - bounds.left) * boardWidth / bounds.width,
      y: (event.clientY - bounds.top) * boardHeight / bounds.height,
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
    if (this.hover) {
      this.hover = undefined
      this.paint()
    }
    const ds = this.zoom / this.settledView.zoom
    const tx = ((this.viewX - this.settledView.x * ds) / boardWidth) * 100
    const ty = ((this.viewY - this.settledView.y * ds) / boardHeight) * 100
    if (Math.abs(ds - 1) < 1e-6 && Math.abs(tx) < 1e-6 && Math.abs(ty) < 1e-6) {
      this.canvas.style.transform = ''
      return
    }
    this.canvas.style.transformOrigin = '0 0'
    this.canvas.style.transform = `translate3d(${tx}%, ${ty}%, 0) scale(${ds})`
  }

  private commitViewTransform(schedulePaint = true) {
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer)
      this.settleTimer = undefined
    }
    const changed = this.settledView.x !== this.viewX ||
      this.settledView.y !== this.viewY ||
      this.settledView.zoom !== this.zoom ||
      Boolean(this.canvas.style.transform)
    this.canvas.style.transform = ''
    this.settledView = { x: this.viewX, y: this.viewY, zoom: this.zoom }
    if (changed && schedulePaint) this.schedule(false)
  }

  private scheduleViewSettle() {
    if (this.settleTimer !== undefined) clearTimeout(this.settleTimer)
    this.settleTimer = window.setTimeout(() => {
      this.settleTimer = undefined
      this.commitViewTransform()
    }, wheelSettleDelay)
  }

  private setView(x: number, y: number, deferPaint = false) {
    const clamped = clampView(x, y, this.zoom, boardWidth, boardHeight)
    this.viewX = clamped.x
    this.viewY = clamped.y
    this.canvas.dispatchEvent(new CustomEvent('zoomchange', { detail: { zoom: this.zoom } }))
    if (deferPaint) {
      this.applyViewTransform()
    } else {
      if (this.settleTimer !== undefined) {
        clearTimeout(this.settleTimer)
        this.settleTimer = undefined
      }
      this.canvas.style.transform = ''
      this.settledView = { x: this.viewX, y: this.viewY, zoom: this.zoom }
      this.schedule(false)
    }
  }

  private zoomAround(factor: number, x: number, y: number, deferPaint = false) {
    if (this.gesture || this.pan || !Number.isFinite(factor) || factor <= 0) return
    const zoom = Math.min(maximumZoom, Math.max(1, this.zoom * factor))
    const ratio = zoom / this.zoom
    this.zoom = zoom
    this.setView(x - (x - this.viewX) * ratio, y - (y - this.viewY) * ratio, deferPaint)
  }

  private readonly wheel = (event: WheelEvent) => {
    if (this.gesture || this.pan) return
    const bounds = this.refreshBounds()
    const { x, y } = this.viewport(event, bounds)
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      this.zoomAround(Math.exp(-event.deltaY * 0.015), x, y, true)
      this.scheduleViewSettle()
      return
    }
    if (document.activeElement !== this.canvas) return
    const coarseWheel = event.deltaMode !== 0 || (event.deltaX === 0 && Math.abs(event.deltaY) >= 50)
    event.preventDefault()
    if (coarseWheel && event.deltaY !== 0) {
      this.zoomAround(event.deltaY < 0 ? 1.1 : 1 / 1.1, x, y, true)
    } else {
      this.setView(
        this.viewX - event.deltaX * boardWidth / bounds.width,
        this.viewY - event.deltaY * boardHeight / bounds.height,
        true,
      )
    }
    this.scheduleViewSettle()
  }

  private readonly keyDown = (event: KeyboardEvent) => {
    if (!this.shortcutsEnabled || event.isComposing) return
    if (event.code === 'Space') {
      event.preventDefault()
      this.spaceHeld = true
    } else if (!this.gesture && !this.pan) {
      const moves = new Map([['ArrowLeft', [30, 0]], ['ArrowRight', [-30, 0]], ['ArrowUp', [0, 30]], ['ArrowDown', [0, -30]]])
      const move = moves.get(event.key)
      if (!move) return
      event.preventDefault()
      this.setView(this.viewX + move[0], this.viewY + move[1])
    }
  }

  private touchGeometry() {
    const [first, second] = this.touches.values()
    if (!first || !second) return
    return {
      x: (first.x + second.x) / 2, y: (first.y + second.y) / 2,
      distance: Math.hypot(second.x - first.x, second.y - first.y),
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
    this.gesture = { pointer, pointerType, mark, pending: [], lastSent: performance.now(), provisional }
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
    const bounds = this.refreshBounds()
    if (event.pointerType === 'touch') {
      if (this.gesture?.pointerType === 'pen') return
      this.hover = undefined
      this.touches.set(event.pointerId, this.viewport(event, bounds))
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
      const source = this.hasInkOverlay ? this.ink : this.settled
      const color = source.getImageData(x, y, 1, 1).data
      const paper = this.darkPaper ? [23, 34, 53] : [255, 255, 255]
      const opacity = color[3] / 255
      const hex = paper.map((channel, index) =>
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
    const bounds = this.getBounds()
    if (event.pointerType !== 'touch' && this.enabled && !this.pan && !this.canvas.style.transform) {
      this.hover = this.viewport(event, bounds)
      this.schedule(false)
    }
    if (this.touches.has(event.pointerId)) {
      const prior = this.touchGeometry()
      const pos = this.viewport(event, bounds)
      this.touches.set(event.pointerId, pos)
      if (this.touchNavigation) {
        const current = this.touchGeometry()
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
    this.removePreview(mark.id)
    const timer = window.setTimeout(() => {
      if (this.gesture?.mark.id === mark.id && this.marks.has(mark.id)) return
      if (this.gesture?.mark.id === mark.id) this.finishGesture(true)
      this.removePreview(mark.id)
      this.schedule()
    }, ackTimeout)
    this.previews.set(mark.id, { mark, timer })
  }

  private removePreview(id: string) {
    const preview = this.previews.get(id)
    if (preview) clearTimeout(preview.timer)
    this.previews.delete(id)
  }
}
