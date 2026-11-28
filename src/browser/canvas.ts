import type { Command, Mark, Pen, Point, RoomEvent } from '../shared/protocol.js'
import { brushWidths, drawStroke } from './brushes.js'

const boardWidth = 800
const boardHeight = 600
const maximumZoom = 4
const darkPaper = '#172235'
const lightInk = '#152633'
const darkInk = '#eaf2ff'
const maxPoints = 2048
const batchSize = 64
const sendInterval = 20
const ackTimeout = 4000

export type Guide = 'none' | 'thirds' | 'symmetry' | 'perspective'

interface Preview {
  mark: Mark
  timer: number
}

interface Gesture {
  pointer: number
  pointerType: string
  mark: Mark
  pending: Point[]
  lastSent: number
}

interface Pan {
  pointer: number
  startX: number
  startY: number
  viewX: number
  viewY: number
}

function makeCanvas(scale = 1) {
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
  // getRandomValues 也支持普通 HTTP 的局域网部署。
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function clampRatio(value: number) {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000
}

function floodFill(ctx: CanvasRenderingContext2D, point: Point, color: string, opacity: number) {
  const { width, height } = ctx.canvas
  const x = Math.min(width - 1, Math.floor(point[0] * width))
  const y = Math.min(height - 1, Math.floor(point[1] * height))
  const image = ctx.getImageData(0, 0, width, height)
  const pixels = new Uint32Array(image.data.buffer)
  const target = pixels[y * width + x]
  const source = image.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)
  const baseAlpha = source[3] / 255
  const alpha = opacity + baseAlpha * (1 - opacity)
  const blend = (channel: number, previous: number) => Math.round((channel * opacity + previous * baseAlpha * (1 - opacity)) / alpha)
  const r = Number.parseInt(color.slice(1, 3), 16)
  const g = Number.parseInt(color.slice(3, 5), 16)
  const b = Number.parseInt(color.slice(5, 7), 16)
  // ImageData 的顺序始终为 RGBA，通过同样的字节顺序创建目标像素值。
  const replacement = new Uint32Array(Uint8Array.of(blend(r, source[0]), blend(g, source[1]), blend(b, source[2]), Math.round(alpha * 255)).buffer)[0]
  if (target === replacement) return

  const stack = [y * width + x]
  while (stack.length) {
    const seed = stack.pop()!
    if (pixels[seed] !== target) continue
    const rowStart = Math.floor(seed / width) * width
    const rowEnd = rowStart + width - 1
    let left = seed
    while (left > rowStart && pixels[left - 1] === target) left--
    let right = seed
    while (right < rowEnd && pixels[right + 1] === target) right++

    let above = false
    let below = false
    for (let pixel = left; pixel <= right; pixel++) {
      pixels[pixel] = replacement
      const matchAbove = pixel >= width && pixels[pixel - width] === target
      if (matchAbove && !above) stack.push(pixel - width)
      above = matchAbove
      const matchBelow = pixel < pixels.length - width && pixels[pixel + width] === target
      if (matchBelow && !below) stack.push(pixel + width)
      below = matchBelow
    }
  }
  ctx.putImageData(image, 0, 0)
}

function themedMark(mark: Mark, dark: boolean) {
  const original = mark.pen.color.toLowerCase()
  const adaptsToPaper = [lightInk, darkInk, '#101826'].includes(original) && mark.pen.brush !== 'eraser'
  const color = adaptsToPaper ? (dark ? darkInk : original === darkInk ? lightInk : original) : mark.pen.color
  return color === mark.pen.color ? mark : { ...mark, pen: { ...mark.pen, color } }
}

function drawMark(ctx: CanvasRenderingContext2D, mark: Mark) {
  const points = mark.points
  if (!points.length) return
  if (mark.pen.brush === 'fill') {
    if (mark.complete) floodFill(ctx, points[0], mark.pen.color, mark.pen.opacity ?? 1)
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
  ctx.lineWidth = 1
  ctx.setLineDash([5, 5])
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
  private readonly ink = context(makeCanvas())
  private readonly settled = context(makeCanvas())
  private readonly marks = new Map<string, Mark>()
  private readonly previews = new Map<string, Preview>()
  private readonly localRedo: Mark[] = []
  private settledCount = 0
  private inkDirty = true
  private darkCanvas = false
  private hover: { x: number; y: number } | undefined
  private penOnly = false
  private gesture: Gesture | undefined
  private pan: Pan | undefined
  private frame: number | undefined
  private networkTimer: number | undefined
  private picker: ((color: string) => void) | undefined
  private pen: Pen = { brush: 'round', color: '#202430', width: 7 }
  private guide: Guide = 'none'
  private zoom = 1
  private viewX = 0
  private viewY = 0
  private readonly touches = new Map<number, { x: number; y: number }>()
  private touchNavigation = false
  private hand = false
  private spaceHeld = false
  private shortcutsEnabled = true
  private local = false
  private enabled = false

  constructor(private readonly canvas: HTMLCanvasElement, private readonly send: (command: Command) => boolean) {
    canvas.width = boardWidth
    canvas.height = boardHeight
    this.display = context(canvas, false)
    canvas.style.touchAction = 'none'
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

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      this.picker = undefined
      this.hover = undefined
      this.finishGesture(true)
    }
    this.schedule(false)
  }

  setPen(pen: Pen) {
    this.pen = { ...pen }
    this.picker = undefined
    this.schedule(false)
  }

  setDarkCanvas(dark: boolean) {
    if (this.darkCanvas === dark) return
    this.darkCanvas = dark
    this.invalidateSettled()
    this.schedule()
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
    this.schedule(false)
  }

  zoomBy(factor: number) {
    this.zoomAround(factor, boardWidth / 2, boardHeight / 2)
  }

  resetView() {
    if (this.pan) this.finishPan(this.pan.pointer)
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
    if (this.enabled) this.picker = callback
  }

  accept(event: RoomEvent) {
    switch (event.type) {
      case 'board':
        this.finishGesture(true, false)
        for (const id of this.previews.keys()) this.removePreview(id)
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

  clear() {
    if (!this.enabled) return
    if (this.local) this.accept({ type: 'board', marks: [] })
    else this.send({ type: 'clear' })
  }

  undo() {
    if (!this.enabled || this.gesture) return
    if (!this.local) {
      this.send({ type: 'undo' })
      return
    }
    const mark = Array.from(this.marks.values()).at(-1)
    if (mark) {
      this.localRedo.push(mark)
      this.accept({ type: 'remove', id: mark.id })
    }
  }

  redo() {
    if (!this.enabled || this.gesture) return
    if (!this.local) {
      this.send({ type: 'redo' })
      return
    }
    const mark = this.localRedo.pop()
    if (mark) this.accept({ type: 'mark', mark })
  }

  setPenOnly(enabled: boolean) {
    this.penOnly = enabled
  }

  nudge(x: number, y: number) {
    this.setView(this.viewX + x, this.viewY + y)
  }

  snapshot() {
    return structuredClone(this.displayMarks().filter(mark => mark.complete))
  }

  exportPng(background: 'white' | 'dark' = 'white') {
    const output = makeCanvas(2)
    const rendered = context(output)
    const dark = background === 'dark'
    for (const mark of this.displayMarks()) drawMark(rendered, themedMark(mark, dark))
    rendered.globalCompositeOperation = 'destination-over'
    rendered.fillStyle = dark ? darkPaper : '#ffffff'
    rendered.fillRect(0, 0, output.width, output.height)
    output.toBlob(blob => {
      if (!blob) return
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = '喵朵朵.png'
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }, 'image/png')
  }

  private displayMarks() {
    const ordered = Array.from(this.marks.values(), mark => this.previews.get(mark.id)?.mark ?? mark)
    for (const [id, preview] of this.previews) if (!this.marks.has(id)) ordered.push(preview.mark)
    return ordered
  }

  private invalidateSettled() {
    this.settled.clearRect(0, 0, boardWidth, boardHeight)
    this.settledCount = 0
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
        drawMark(this.settled, themedMark(mark, this.darkCanvas))
        this.settledCount++
      }
      this.ink.clearRect(0, 0, boardWidth, boardHeight)
      this.ink.drawImage(this.settled.canvas, 0, 0)
      for (let index = this.settledCount; index < ordered.length; index++) drawMark(this.ink, themedMark(ordered[index], this.darkCanvas))
    }

    this.display.clearRect(0, 0, boardWidth, boardHeight)
    this.display.save()
    this.display.translate(this.viewX, this.viewY)
    this.display.scale(this.zoom, this.zoom)
    this.display.drawImage(this.ink.canvas, 0, 0)
    drawGuide(this.display, this.guide)
    this.display.restore()

    if (this.hover && this.enabled && !this.hand && !this.spaceHeld && !this.pan && !this.picker && this.pen.brush !== 'fill') {
      const radius = Math.min(60, Math.max(2, this.pen.width * brushWidths[this.pen.brush] * this.zoom / 2))
      this.display.save()
      this.display.beginPath()
      this.display.arc(this.hover.x, this.hover.y, radius, 0, Math.PI * 2)
      this.display.lineWidth = 1.2
      this.display.strokeStyle = this.pen.brush === 'eraser' ? '#8d98ad' : this.pen.color
      this.display.globalAlpha = 0.65
      this.display.stroke()
      this.display.restore()
    }
  }

  private viewport(event: Pick<MouseEvent, 'clientX' | 'clientY'>, bounds: DOMRect) {
    return { x: (event.clientX - bounds.left) * boardWidth / bounds.width,
      y: (event.clientY - bounds.top) * boardHeight / bounds.height }
  }

  private point(event: PointerEvent, bounds: DOMRect, pen = this.pen, lastPressure = 1): Point {
    const { x, y } = this.viewport(event, bounds)
    return [clampRatio((x - this.viewX) / (boardWidth * this.zoom)),
      clampRatio((y - this.viewY) / (boardHeight * this.zoom)),
      pen.pressure !== false && event.pointerType === 'pen' && event.type !== 'pointerup' ? clampRatio(event.pressure) : lastPressure]
  }

  private setView(x: number, y: number) {
    const centerX = boardWidth * (1 - this.zoom) / 2
    const centerY = boardHeight * (1 - this.zoom) / 2
    this.viewX = centerX + Math.max(-boardWidth * 0.75, Math.min(boardWidth * 0.75, x - centerX))
    this.viewY = centerY + Math.max(-boardHeight * 0.75, Math.min(boardHeight * 0.75, y - centerY))
    this.schedule(false)
  }

  private zoomAround(factor: number, x: number, y: number) {
    if (this.gesture || this.pan) return
    const zoom = Math.min(maximumZoom, Math.max(1, this.zoom * factor))
    const ratio = zoom / this.zoom
    this.zoom = zoom
    this.setView(x - (x - this.viewX) * ratio, y - (y - this.viewY) * ratio)
  }

  private readonly wheel = (event: WheelEvent) => {
    if (this.gesture || this.pan) return
    const bounds = this.canvas.getBoundingClientRect()
    const { x, y } = this.viewport(event, bounds)
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      this.zoomAround(Math.exp(-event.deltaY * 0.015), x, y)
      return
    }
    if (document.activeElement !== this.canvas) return
    const coarseWheel = event.deltaMode !== 0 || (event.deltaX === 0 && Math.abs(event.deltaY) >= 50)
    event.preventDefault()
    if (coarseWheel && event.deltaY !== 0) this.zoomAround(event.deltaY < 0 ? 1.1 : 1 / 1.1, x, y)
    else this.setView(this.viewX - event.deltaX * boardWidth / bounds.width,
      this.viewY - event.deltaY * boardHeight / bounds.height)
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
    return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2,
      distance: Math.hypot(second.x - first.x, second.y - first.y) }
  }

  private readonly pointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      if (this.gesture?.pointerType === 'pen') return
      this.hover = undefined
      this.touches.set(event.pointerId, this.viewport(event, this.canvas.getBoundingClientRect()))
      if (this.touches.size > 1) {
        event.preventDefault()
        this.finishGesture(true)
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
      const { x, y } = this.viewport(event, this.canvas.getBoundingClientRect())
      this.pan = { pointer: event.pointerId, startX: x, startY: y, viewX: this.viewX, viewY: this.viewY }
      this.canvas.setPointerCapture(event.pointerId)
      return
    }
    if (!this.enabled || (this.penOnly && event.pointerType !== 'pen' && !this.picker)) return
    event.preventDefault()
    this.canvas.focus({ preventScroll: true })
    const point = this.point(event, this.canvas.getBoundingClientRect())
    if (this.picker) {
      const setColor = this.picker
      this.picker = undefined
      this.paint()
      const x = Math.min(boardWidth - 1, Math.floor(point[0] * boardWidth))
      const y = Math.min(boardHeight - 1, Math.floor(point[1] * boardHeight))
      const color = this.ink.getImageData(x, y, 1, 1).data
      const paper = this.darkCanvas ? [23, 34, 53] : [255, 255, 255]
      const opacity = color[3] / 255
      const hex = paper.map((channel, index) =>
        Math.round(channel * (1 - opacity) + color[index] * opacity).toString(16).padStart(2, '0'),
      ).join('')
      setColor('#' + hex)
      return
    }

    const mark: Mark = { id: makeId(), owner: '', pen: { ...this.pen }, points: [point], complete: false }
    if (!this.local && !this.send({ type: 'begin', id: mark.id, pen: mark.pen, point })) return
    this.gesture = { pointer: event.pointerId, pointerType: event.pointerType, mark, pending: [], lastSent: performance.now() }
    if (this.local) {
      this.marks.set(mark.id, mark)
      this.localRedo.length = 0
    } else this.watchPreview(mark)
    this.canvas.setPointerCapture(event.pointerId)
    if (mark.pen.brush === 'fill' && event.pointerType !== 'touch') this.finishGesture(false)
    this.schedule()
  }

  private readonly pointerMove = (event: PointerEvent) => {
    const bounds = this.canvas.getBoundingClientRect()
    if (event.pointerType !== 'touch' && this.enabled) {
      this.hover = this.viewport(event, bounds)
      this.schedule(false)
    }
    if (this.touches.has(event.pointerId)) {
      const prior = this.touchGeometry()
      this.touches.set(event.pointerId, this.viewport(event, bounds))
      if (this.touchNavigation) {
        const current = this.touchGeometry()
        if (prior && current && prior.distance > 0 && current.distance > 0) {
          const zoom = Math.min(maximumZoom, Math.max(1, this.zoom * current.distance / prior.distance))
          const ratio = zoom / this.zoom
          this.zoom = zoom
          this.setView(current.x - (prior.x - this.viewX) * ratio, current.y - (prior.y - this.viewY) * ratio)
        }
        return
      }
    }
    const pan = this.pan
    if (event.pointerId === pan?.pointer) {
      const { x, y } = this.viewport(event, bounds)
      this.setView(pan.viewX + x - pan.startX, pan.viewY + y - pan.startY)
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
    if (!this.touches.size) this.touchNavigation = false
    return navigated
  }

  private readonly pointerUp = (event: PointerEvent) => {
    if (this.finishTouch(event)) return
    if (this.finishPan(event.pointerId)) return
    const gesture = this.gesture
    if (event.pointerId !== gesture?.pointer) return
    this.appendPoints(gesture, [event])
    this.finishGesture(false)
  }

  private readonly pointerCancel = (event: PointerEvent) => {
    if (this.finishTouch(event)) return
    if (this.finishPan(event.pointerId)) return
    if (event.pointerId === this.gesture?.pointer) this.finishGesture(true)
  }

  private finishPan(pointer: number) {
    if (this.pan?.pointer !== pointer) return false
    this.pan = undefined
    if (this.canvas.hasPointerCapture(pointer)) this.canvas.releasePointerCapture(pointer)
    return true
  }

  private appendPoints(gesture: Gesture, events: PointerEvent[], bounds = this.canvas.getBoundingClientRect()) {
    if (gesture.mark.pen.brush === 'fill') return
    const sizeBefore = gesture.mark.points.length
    for (const event of events) {
      if (gesture.mark.points.length >= maxPoints) break
      const [x, y, pressure] = gesture.mark.points.at(-1)!
      const point = this.point(event, bounds, gesture.mark.pen, pressure)
      if (Math.hypot((point[0] - x) * boardWidth, (point[1] - y) * boardHeight) < 0.5 &&
        Math.abs(point[2] - pressure) < 0.025) continue
      gesture.mark.points.push(point)
      if (!this.local) gesture.pending.push(point)
    }
    if (gesture.mark.points.length === sizeBefore) return
    if (gesture.pending.length && this.networkTimer === undefined) {
      const delay = Math.max(0, sendInterval - (performance.now() - gesture.lastSent))
      this.networkTimer = window.setTimeout(() => {
        this.networkTimer = undefined
        if (gesture !== this.gesture) return
        if (!this.flush(gesture)) this.finishGesture(true)
      }, delay)
    }
    this.schedule()
  }

  private flush(gesture: Gesture) {
    while (gesture.pending.length) {
      const points = gesture.pending.splice(0, batchSize)
      if (!this.send({ type: 'points', id: gesture.mark.id, points })) return false
    }
    gesture.lastSent = performance.now()
    if (!this.local) this.watchPreview(gesture.mark)
    return true
  }

  private finishGesture(cancel: boolean, notify = true) {
    const gesture = this.gesture
    if (!gesture) return
    this.gesture = undefined
    if (this.networkTimer !== undefined) {
      clearTimeout(this.networkTimer)
      this.networkTimer = undefined
    }

    const { mark } = gesture
    if (this.local) {
      if (cancel) this.marks.delete(mark.id)
      else mark.complete = true
    } else if (notify) {
      const saved = !cancel && this.flush(gesture) && this.send({ type: 'end', id: mark.id })
      if (saved) mark.complete = true
      else {
        this.removePreview(mark.id)
        this.send({ type: 'cancel', id: mark.id })
      }
    } else this.removePreview(mark.id)
    if (this.canvas.hasPointerCapture(gesture.pointer)) this.canvas.releasePointerCapture(gesture.pointer)
    this.schedule()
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
