import assert from 'node:assert/strict'
import test from 'node:test'
import { brushes, type Command, type Mark } from '../src/shared/protocol.js'
import type { DrawingStroke } from '../src/shared/stats.js'
import { penSchema } from '../src/shared/validation.js'
import { brushWidths, drawStroke, LiveStrokeBuffer } from '../src/browser/brushes.js'
import { clampRatio, clampView, toleranceFloodFill } from '../src/browser/canvas-math.js'
import {
  BOARD_H,
  BOARD_W,
  DARK_PAPER,
  downloadMarksPng,
  LIGHT_PAPER,
  renderBoardMark,
  renderMarksToCanvas,
  resolveBoardBackground,
  sanitizePngFilename,
} from '../src/browser/board-render.js'
import { DrawingCanvas } from '../src/browser/canvas.js'
import { defaultPalette, isDefaultPaletteColor, setupDrawingTools } from '../src/browser/drawing-tools.js'
import { createReplayController } from '../src/browser/replay.js'

test('clamps normalized coordinates and view pan bounds', () => {
  assert.equal(clampRatio(-0.2), 0)
  assert.equal(clampRatio(1.4), 1)
  assert.equal(clampRatio(0.123456), 0.1235)

  assert.deepEqual(clampView(50, -50, 1, 800, 600), { x: 0, y: 0 })
  assert.deepEqual(clampView(40, 20, 2, 800, 600), { x: 0, y: 0 })
  assert.deepEqual(clampView(-1000, -800, 2, 800, 600), { x: -800, y: -600 })
  assert.deepEqual(clampView(-240, -180, 2, 800, 600), { x: -240, y: -180 })
})

test('toleranceFloodFill fills anti-aliased fringe without leaking across dark border', () => {
  const width = 5
  const height = 5
  const data = new Uint8ClampedArray(width * height * 4)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4
      const isBorder = x === 2
      const isFringe = x === 1 && y === 2
      const value = isBorder ? 20 : isFringe ? 240 : 255
      data[off] = value
      data[off + 1] = value
      data[off + 2] = value
      data[off + 3] = 255
    }
  }

  const changed = toleranceFloodFill(data, width, height, 0, 0, '#305dba', 1)
  assert.deepEqual(changed, { x: 0, y: 0, width: 2, height: 5 })

  const leftOff = (2 * width + 1) * 4
  assert.deepEqual([data[leftOff], data[leftOff + 1], data[leftOff + 2]], [0x30, 0x5d, 0xba])

  const borderOff = (2 * width + 2) * 4
  assert.deepEqual([data[borderOff], data[borderOff + 1], data[borderOff + 2]], [20, 20, 20])

  const rightOff = (2 * width + 3) * 4
  assert.deepEqual([data[rightOff], data[rightOff + 1], data[rightOff + 2]], [255, 255, 255])
})

test('all brushes are registered in protocol, validation schema, and brushWidths', () => {
  for (const name of Object.keys(brushes)) {
    assert.equal(typeof brushWidths[name as keyof typeof brushes], 'number')
    const parsed = penSchema.safeParse({ brush: name, color: '#152633', width: 8 })
    assert.equal(parsed.success, true, `penSchema should accept brush "${name}"`)
  }
})

// ---------------------------------------------------------------------------
// Lightweight Pixel-Backed Canvas & DOM Harness for Node Tests
// ---------------------------------------------------------------------------

interface Poly {
  points: [number, number][]
}

class MockPath2D {
  static arcCalls = 0
  static lineCalls = 0
  subpaths: Poly[] = []
  private current: [number, number][] = []
  private cx = 0
  private cy = 0

  moveTo(x: number, y: number) {
    if (this.current.length) this.subpaths.push({ points: this.current })
    this.current = [[x, y]]
    this.cx = x
    this.cy = y
  }

  lineTo(x: number, y: number) {
    MockPath2D.lineCalls++
    if (!this.current.length) this.current.push([this.cx, this.cy])
    this.current.push([x, y])
    this.cx = x
    this.cy = y
  }

  arc(x: number, y: number, r: number, start: number, end: number, ccw = false) {
    MockPath2D.arcCalls++
    const steps = 12
    const sweep = ccw
      ? (end > start ? end - start - Math.PI * 2 : end - start)
      : (end < start ? end - start + Math.PI * 2 : end - start)
    for (let i = 0; i <= steps; i++) {
      const a = start + (sweep * i) / steps
      this.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r)
    }
  }

  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y)
    this.lineTo(x + w, y)
    this.lineTo(x + w, y + h)
    this.lineTo(x, y + h)
    this.closePath()
  }

  closePath() {
    if (this.current.length) {
      this.subpaths.push({ points: this.current })
      this.current = []
    }
  }

  finalize(): Poly[] {
    if (this.current.length) {
      this.subpaths.push({ points: this.current })
      this.current = []
    }
    return this.subpaths
  }
}

function parseHexRgba(color: string, alpha = 1): [number, number, number, number] {
  const hex = color.trim().toLowerCase()
  if (/^#[0-9a-f]{6}$/.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
      Math.round(alpha * 255),
    ]
  }
  if (/^#[0-9a-f]{8}$/.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
      Math.round((parseInt(hex.slice(7, 9), 16) / 255) * alpha * 255),
    ]
  }
  return [0, 0, 0, Math.round(alpha * 255)]
}

function pointInPolygon(px: number, py: number, pts: [number, number][]): boolean {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi
    if (intersect) inside = !inside
  }
  return inside
}

class Mock2DContext {
  canvas: MockCanvas
  pixels: Uint8ClampedArray | null
  fillStyle = '#000000'
  strokeStyle = '#000000'
  globalAlpha = 1
  globalCompositeOperation = 'source-over'
  lineWidth = 1
  shadowBlur = 0
  shadowColor = '#000000'
  font = ''
  textAlign = 'left'
  calls = {
    clearRect: 0,
    fillRect: 0,
    drawImage: 0,
    fill: 0,
    roundRect: 0,
    ellipse: 0,
    getImageData: 0,
    putImageData: 0,
  }
  drawImageSources: unknown[] = []
  drawImageCalls: { source: unknown; globalAlpha: number; sourceArea: number }[] = []
  clearRectAreas: number[] = []
  putImageDataAreas: number[] = []
  private currentPath = new MockPath2D()
  private transform: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0]
  private stateStack: {
    globalAlpha: number
    globalCompositeOperation: string
    fillStyle: string
    transform: [number, number, number, number, number, number]
  }[] = []

  constructor(canvas: MockCanvas, pixelBacked = false) {
    this.canvas = canvas
    this.pixels = pixelBacked ? new Uint8ClampedArray(canvas.width * canvas.height * 4) : null
  }

  save() {
    this.stateStack.push({
      globalAlpha: this.globalAlpha,
      globalCompositeOperation: this.globalCompositeOperation,
      fillStyle: this.fillStyle,
      transform: [...this.transform] as [number, number, number, number, number, number],
    })
  }
  restore() {
    const prev = this.stateStack.pop()
    if (prev) {
      this.globalAlpha = prev.globalAlpha
      this.globalCompositeOperation = prev.globalCompositeOperation
      this.fillStyle = prev.fillStyle
      this.transform = prev.transform
    }
  }
  private multiplyTransform(m: [number, number, number, number, number, number]) {
    const [a1, b1, c1, d1, e1, f1] = this.transform
    const [a2, b2, c2, d2, e2, f2] = m
    this.transform = [
      a1 * a2 + c1 * b2,
      b1 * a2 + d1 * b2,
      a1 * c2 + c1 * d2,
      b1 * c2 + d1 * d2,
      a1 * e2 + c1 * f2 + e1,
      b1 * e2 + d1 * f2 + f1,
    ]
  }
  private tx(x: number, y: number): [number, number] {
    const [a, b, c, d, e, f] = this.transform
    return [a * x + c * y + e, b * x + d * y + f]
  }
  setTransform(a = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    this.transform = [a, b, c, d, e, f]
  }
  translate(x: number, y: number) {
    this.multiplyTransform([1, 0, 0, 1, x, y])
  }
  scale(sx: number, sy: number) {
    this.multiplyTransform([sx, 0, 0, sy, 0, 0])
  }
  rotate(angle: number) {
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    this.multiplyTransform([cos, sin, -sin, cos, 0, 0])
  }
  setLineDash() {}
  beginPath() { this.currentPath = new MockPath2D() }
  moveTo(x: number, y: number) {
    const [px, py] = this.tx(x, y)
    this.currentPath.moveTo(px, py)
  }
  lineTo(x: number, y: number) {
    const [px, py] = this.tx(x, y)
    this.currentPath.lineTo(px, py)
  }
  arc(x: number, y: number, r: number, s: number, e: number, ccw = false) {
    const steps = 12
    const sweep = ccw
      ? (e > s ? e - s - Math.PI * 2 : e - s)
      : (e < s ? e - s + Math.PI * 2 : e - s)
    for (let i = 0; i <= steps; i++) {
      const a = s + (sweep * i) / steps
      this.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r)
    }
  }
  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y)
    this.lineTo(x + w, y)
    this.lineTo(x + w, y + h)
    this.lineTo(x, y + h)
    this.closePath()
  }
  closePath() { this.currentPath.closePath() }
  stroke() {}
  ellipse(cx: number, cy: number, rx: number, ry: number, rot = 0, start = 0, end = Math.PI * 2, ccw = false) {
    this.calls.ellipse++
    const steps = 16
    const cosR = Math.cos(rot)
    const sinR = Math.sin(rot)
    const sweep = ccw
      ? (end > start ? end - start - Math.PI * 2 : end - start)
      : (end < start ? end - start + Math.PI * 2 : end - start)
    for (let i = 0; i <= steps; i++) {
      const a = start + (sweep * i) / steps
      const lx = Math.cos(a) * rx
      const ly = Math.sin(a) * ry
      const px = cx + lx * cosR - ly * sinR
      const py = cy + lx * sinR + ly * cosR
      if (i === 0) this.moveTo(px, py)
      else this.lineTo(px, py)
    }
    this.closePath()
  }
  roundRect(x: number, y: number, w: number, h: number, _r?: number) {
    this.calls.roundRect++
    this.moveTo(x, y)
    this.lineTo(x + w, y)
    this.lineTo(x + w, y + h)
    this.lineTo(x, y + h)
    this.closePath()
  }

  clearRect(x: number, y: number, w: number, h: number) {
    this.calls.clearRect++
    this.clearRectAreas.push(w * h)
    if (!this.pixels) return
    const x0 = Math.max(0, Math.floor(x))
    const y0 = Math.max(0, Math.floor(y))
    const x1 = Math.min(this.canvas.width, Math.ceil(x + w))
    const y1 = Math.min(this.canvas.height, Math.ceil(y + h))
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const off = (py * this.canvas.width + px) * 4
        this.pixels[off] = 0
        this.pixels[off + 1] = 0
        this.pixels[off + 2] = 0
        this.pixels[off + 3] = 0
      }
    }
  }

  private blendPixel(off: number, sr: number, sg: number, sb: number, sa: number) {
    if (!this.pixels) return
    if (this.globalCompositeOperation === 'destination-out') {
      const keep = 1 - sa / 255
      this.pixels[off + 3] = Math.round(this.pixels[off + 3] * keep)
      if (this.pixels[off + 3] === 0) {
        this.pixels[off] = 0
        this.pixels[off + 1] = 0
        this.pixels[off + 2] = 0
      }
      return
    }
    if (this.globalCompositeOperation === 'destination-over') {
      const da = this.pixels[off + 3] / 255
      if (da >= 1) return
      const inv = 1 - da
      this.pixels[off] = Math.round(this.pixels[off] * da + sr * inv)
      this.pixels[off + 1] = Math.round(this.pixels[off + 1] * da + sg * inv)
      this.pixels[off + 2] = Math.round(this.pixels[off + 2] * da + sb * inv)
      this.pixels[off + 3] = Math.round((da + (sa / 255) * inv) * 255)
      return
    }
    // source-over
    const a = sa / 255
    if (a >= 1) {
      this.pixels[off] = sr
      this.pixels[off + 1] = sg
      this.pixels[off + 2] = sb
      this.pixels[off + 3] = 255
      return
    }
    const da = this.pixels[off + 3] / 255
    const outA = a + da * (1 - a)
    if (outA <= 0) return
    this.pixels[off] = Math.round((sr * a + this.pixels[off] * da * (1 - a)) / outA)
    this.pixels[off + 1] = Math.round((sg * a + this.pixels[off + 1] * da * (1 - a)) / outA)
    this.pixels[off + 2] = Math.round((sb * a + this.pixels[off + 2] * da * (1 - a)) / outA)
    this.pixels[off + 3] = Math.round(outA * 255)
  }

  fillRect(x: number, y: number, w: number, h: number) {
    this.calls.fillRect++
    if (!this.pixels) return
    const [r, g, b, a] = parseHexRgba(this.fillStyle, this.globalAlpha)
    const x0 = Math.max(0, Math.floor(x))
    const y0 = Math.max(0, Math.floor(y))
    const x1 = Math.min(this.canvas.width, Math.ceil(x + w))
    const y1 = Math.min(this.canvas.height, Math.ceil(y + h))
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.blendPixel((py * this.canvas.width + px) * 4, r, g, b, a)
      }
    }
  }

  fill(path?: MockPath2D) {
    this.calls.fill++
    if (!this.pixels) return
    const target = path ?? this.currentPath
    const polys = target.finalize()
    const [r, g, b, a] = parseHexRgba(this.fillStyle, this.globalAlpha)
    for (const poly of polys) {
      if (poly.points.length < 3) continue
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const [x, y] of poly.points) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
      const x0 = Math.max(0, Math.floor(minX))
      const y0 = Math.max(0, Math.floor(minY))
      const x1 = Math.min(this.canvas.width - 1, Math.ceil(maxX))
      const y1 = Math.min(this.canvas.height - 1, Math.ceil(maxY))
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          if (pointInPolygon(px + 0.5, py + 0.5, poly.points)) {
            this.blendPixel((py * this.canvas.width + px) * 4, r, g, b, a)
          }
        }
      }
    }
  }

  drawImage(source: unknown, ...rect: [number, number] | [number, number, number, number, number, number, number, number]) {
    this.calls.drawImage++
    this.drawImageSources.push(source)
    const sourceWidth = source instanceof MockCanvas ? source.width : 0
    const sourceHeight = source instanceof MockCanvas ? source.height : 0
    const [sx, sy, sw, sh, dx, dy, dw, dh] = rect.length === 8 ? rect : [
      0, 0, sourceWidth, sourceHeight, rect[0], rect[1], sourceWidth, sourceHeight,
    ]
    this.drawImageCalls.push({ source, globalAlpha: this.globalAlpha, sourceArea: sw * sh })
    if (!this.pixels || !(source instanceof MockCanvas) || !source.ctx?.pixels || this.globalAlpha <= 0) return
    const srcPixels = source.ctx.pixels
    const ox = Math.floor(dx)
    const oy = Math.floor(dy)
    for (let py = 0; py < dh; py++) {
      const ty = oy + py
      if (ty < 0 || ty >= this.canvas.height) continue
      const sourceY = sy + Math.floor(py * sh / dh)
      for (let px = 0; px < dw; px++) {
        const tx = ox + px
        if (tx < 0 || tx >= this.canvas.width) continue
        const sourceX = sx + Math.floor(px * sw / dw)
        const srcOff = (sourceY * source.width + sourceX) * 4
        const sa = srcPixels[srcOff + 3]
        if (sa === 0) continue
        this.blendPixel(
          (ty * this.canvas.width + tx) * 4,
          srcPixels[srcOff],
          srcPixels[srcOff + 1],
          srcPixels[srcOff + 2],
          sa * this.globalAlpha,
        )
      }
    }
  }

  getImageData(x: number, y: number, w: number, h: number) {
    this.calls.getImageData++
    const data = new Uint8ClampedArray(w * h * 4)
    if (this.pixels) {
      for (let row = 0; row < h; row++) {
        const sy = y + row
        if (sy < 0 || sy >= this.canvas.height) continue
        for (let col = 0; col < w; col++) {
          const sx = x + col
          if (sx < 0 || sx >= this.canvas.width) continue
          const src = (sy * this.canvas.width + sx) * 4
          const dst = (row * w + col) * 4
          data[dst] = this.pixels[src]
          data[dst + 1] = this.pixels[src + 1]
          data[dst + 2] = this.pixels[src + 2]
          data[dst + 3] = this.pixels[src + 3]
        }
      }
    }
    return { data, width: w, height: h }
  }

  putImageData(
    image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number,
    dirtyX = 0, dirtyY = 0, dirtyWidth = image.width, dirtyHeight = image.height,
  ) {
    this.calls.putImageData++
    this.putImageDataAreas.push(dirtyWidth * dirtyHeight)
    if (!this.pixels) return
    for (let row = dirtyY; row < dirtyY + dirtyHeight; row++) {
      const dy = y + row
      if (dy < 0 || dy >= this.canvas.height) continue
      for (let col = dirtyX; col < dirtyX + dirtyWidth; col++) {
        const dx = x + col
        if (dx < 0 || dx >= this.canvas.width) continue
        const src = (row * image.width + col) * 4
        const dst = (dy * this.canvas.width + dx) * 4
        this.pixels[dst] = image.data[src]
        this.pixels[dst + 1] = image.data[src + 1]
        this.pixels[dst + 2] = image.data[src + 2]
        this.pixels[dst + 3] = image.data[src + 3]
      }
    }
  }
}

class MockClassList {
  private readonly items = new Set<string>()
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.items.has(name)) { this.items.delete(name); return false }
      this.items.add(name)
      return true
    }
    if (force) this.items.add(name)
    else this.items.delete(name)
    return force
  }
  add(...names: string[]) { for (const n of names) this.items.add(n) }
  remove(...names: string[]) { for (const n of names) this.items.delete(n) }
  contains(name: string) { return this.items.has(name) }
}

class MockElement {
  id = ''
  tagName: string
  className = ''
  type = ''
  value = ''
  textContent = ''
  private _innerHTML = ''
  title = ''
  href = ''
  download = ''
  hidden = false
  disabled = false
  checked = false
  open = false
  tabIndex = 0
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  classList = new MockClassList()
  children: MockElement[] = []
  parentElement: MockElement | null = null
  listeners = new Map<string, ((event: unknown) => void)[]>()
  bounds = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }

  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase()
  }

  get innerHTML() {
    return this._innerHTML
  }

  set innerHTML(html: string) {
    this._innerHTML = html
    this.children = []
    if (!html.includes('data-reset-brush')) return
    const fieldset = new MockElement('fieldset')
    const makeChild = (tag: string, attr?: string, val = '') => {
      const child = new MockElement(tag)
      if (attr) child.setAttribute(attr, '')
      child.value = val
      fieldset.append(child)
      return child
    }
    makeChild('input', 'data-opacity', '100')
    makeChild('output', 'data-opacity-value', '100%')
    makeChild('input', 'data-strength', '100')
    makeChild('output', 'data-strength-value', '100%')
    makeChild('input', 'data-smoothing', '100')
    makeChild('input', 'data-pressure')
    makeChild('button', 'data-reset-brush')
    const preview = new MockCanvas()
    preview.setAttribute('data-brush-preview', '')
    fieldset.append(preview)
    makeChild('figcaption', 'data-brush-caption')
    makeChild('button', 'data-save-color')
    makeChild('button', 'data-remove-color')
    this.append(fieldset)
  }

  setAttribute(name: string, val: string) { this.attributes.set(name, String(val)) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  append(...nodes: MockElement[]) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }
  replaceChildren(...nodes: MockElement[]) {
    this.children = []
    this.append(...nodes)
  }
  after(...nodes: MockElement[]) {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    this.parentElement.children.splice(idx + 1, 0, ...nodes)
    for (const node of nodes) node.parentElement = this.parentElement
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter(c => c !== this)
    this.parentElement = null
  }
  closest(selector: string) {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1)
      let cur: MockElement | null = this
      while (cur) {
        if (cur.className.split(/\s+/).includes(cls)) return cur
        cur = cur.parentElement
      }
    }
    return null
  }
  querySelector<T = MockElement>(selector: string): T | null {
    return (this.querySelectorAll(selector)[0] as unknown as T) ?? null
  }
  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = []
    const match = (el: MockElement): boolean => {
      if (selector.startsWith('[') && selector.endsWith(']')) {
        const attr = selector.slice(1, -1)
        return el.attributes.has(attr)
      }
      return el.tagName.toLowerCase() === selector.toLowerCase()
    }
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (match(child)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  dispatchEvent(event: { type: string; [k: string]: unknown }) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event)
    return true
  }
  click() { this.dispatchEvent({ type: 'click', preventDefault() {} }) }
  focus() {}
  getBoundingClientRect() { return this.bounds }
}

class MockCanvas extends MockElement {
  width = 800
  height = 600
  ctxOptionsHistory: { willReadFrequently?: boolean }[] = []
  ctx: Mock2DContext | undefined
  captures = new Set<number>()
  rectCalls = 0
  pixelBacked: boolean

  constructor(pixelBacked = false) {
    super('canvas')
    this.pixelBacked = pixelBacked
  }

  getContext(_type: string, options?: { willReadFrequently?: boolean }) {
    this.ctxOptionsHistory.push(options ?? {})
    this.ctx ??= new Mock2DContext(this, this.pixelBacked)
    return this.ctx
  }
  setPointerCapture(id: number) { this.captures.add(id) }
  hasPointerCapture(id: number) { return this.captures.has(id) }
  releasePointerCapture(id: number) { this.captures.delete(id) }
  override getBoundingClientRect() {
    this.rectCalls++
    return this.bounds
  }
  toBlob(cb: (blob: Blob | null) => void, type = 'image/png') {
    cb(new Blob(['png'], { type }))
  }
  toDataURL() {
    return 'data:image/jpeg;base64,AA=='
  }
}

function installDomEnv(t: test.TestContext, options: { pixelBacked?: boolean } = {}) {
  const createdCanvases: MockCanvas[] = []
  const elements = new Map<string, MockElement>()
  const rafQueue: { id: number; fn: (now: number) => void }[] = []
  let nextRaf = 1
  const windowListeners = new Map<string, ((event: unknown) => void)[]>()
  const storage = new Map<string, string>()

  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevPath = Object.getOwnPropertyDescriptor(globalThis, 'Path2D')
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevUrlCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const prevUrlRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const prevRO = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
  const prevIO = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')
  const prevOption = Object.getOwnPropertyDescriptor(globalThis, 'Option')

  const body = new MockElement('body')
  const docListeners = new Map<string, ((event: unknown) => void)[]>()
  const docObj = {
    documentElement: { dataset: {} as Record<string, string> },
    body,
    activeElement: null as unknown,
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    dispatchEvent: (event: { type: string; [k: string]: unknown }) => {
      for (const fn of docListeners.get(event.type) ?? []) fn(event)
      return true
    },
    createElement: (tag: string) => {
      if (tag === 'canvas') {
        const c = new MockCanvas(Boolean(options.pixelBacked))
        createdCanvases.push(c)
        return c
      }
      return new MockElement(tag)
    },
  }
  const winObj = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    confirm: () => true,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = windowListeners.get(type) ?? []
      list.push(fn)
      windowListeners.set(type, list)
    },
    removeEventListener: () => undefined,
  }

  Object.defineProperty(globalThis, 'document', { configurable: true, value: docObj })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: winObj })
  Object.defineProperty(globalThis, 'Path2D', { configurable: true, value: MockPath2D })
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (fn: (now: number) => void) => {
      const id = nextRaf++
      rafQueue.push({ id, fn })
      return id
    },
  })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: (id: number) => {
      const idx = rafQueue.findIndex(item => item.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => { storage.set(key, val) },
    },
  })
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:mock-png' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  })
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  })
  Object.defineProperty(globalThis, 'Option', {
    configurable: true,
    value: class extends MockElement {
      constructor(text = '', value = '') {
        super('option')
        this.textContent = text
        this.value = value
      }
    },
  })

  t.after(() => {
    const restore = (key: string, desc: PropertyDescriptor | undefined, target: object = globalThis) => {
      if (desc) Object.defineProperty(target, key, desc)
      else Reflect.deleteProperty(target, key)
    }
    restore('document', prevDoc)
    restore('window', prevWin)
    restore('Path2D', prevPath)
    restore('requestAnimationFrame', prevRaf)
    restore('cancelAnimationFrame', prevCancelRaf)
    restore('localStorage', prevStorage)
    restore('ResizeObserver', prevRO)
    restore('IntersectionObserver', prevIO)
    restore('Option', prevOption)
    restore('createObjectURL', prevUrlCreate, URL)
    restore('revokeObjectURL', prevUrlRevoke, URL)
  })

  return {
    createdCanvases,
    elements,
    storage,
    docObj,
    flushRaf(now = 16) {
      const batch = rafQueue.splice(0, rafQueue.length)
      for (const item of batch) item.fn(now)
    },
  }
}

// ---------------------------------------------------------------------------
// Feature #8: board-render.ts
// ---------------------------------------------------------------------------

test('board-render renders strokes, completed fills, and eraser onto paper background across sizes', t => {
  const env = installDomEnv(t, { pixelBacked: true })

  assert.equal(resolveBoardBackground('dark'), DARK_PAPER)
  assert.equal(resolveBoardBackground('white'), LIGHT_PAPER)
  assert.equal(sanitizePngFilename('a/b:c*?.png'), 'a_b_c__.png')
  assert.equal(sanitizePngFilename('   '), 'moewdoodle.png')
  assert.equal(sanitizePngFilename('art.PNG'), 'art.png')

  const dividerId = '00000000-0000-4000-8000-000000000001'
  const fillId = '00000000-0000-4000-8000-000000000002'
  const eraserId = '00000000-0000-4000-8000-000000000003'
  const incompleteFillId = '00000000-0000-4000-8000-000000000004'

  const marks: Mark[] = [
    {
      id: dividerId,
      owner: '',
      pen: { brush: 'round', color: '#152633', width: 24, smoothing: 0, pressure: false },
      points: [[0.5, 0, 1], [0.5, 1, 1]],
      complete: true,
    },
    {
      id: fillId,
      owner: '',
      pen: { brush: 'fill', color: '#d84543', width: 1, opacity: 1 },
      points: [[0.2, 0.5, 1]],
      complete: true,
    },
    {
      id: incompleteFillId,
      owner: '',
      pen: { brush: 'fill', color: '#3b82f6', width: 1, opacity: 1 },
      points: [[0.8, 0.5, 1]],
      complete: false,
    },
    {
      id: eraserId,
      owner: '',
      pen: { brush: 'eraser', color: '#152633', width: 40, smoothing: 0, pressure: false },
      points: [[0.2, 0.2, 1], [0.25, 0.2, 1]],
      complete: true,
    },
    {
      id: '00000000-0000-4000-8000-000000000005',
      owner: '',
      pen: { brush: 'round', color: '#152633', width: 8 },
      points: [],
      complete: true,
    },
  ]

  for (const [w, h] of [[240, 180], [480, 360], [1200, 900]]) {
    const canvas = env.docObj.createElement('canvas') as MockCanvas
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    renderMarksToCanvas(ctx as unknown as CanvasRenderingContext2D, marks, BOARD_W, 'white')

    const px = (nx: number, ny: number) => {
      const x = Math.floor(nx * w)
      const y = Math.floor(ny * h)
      const off = (y * w + x) * 4
      return Array.from(ctx.pixels!.slice(off, off + 4))
    }

    // Left region filled red (#d84543)
    assert.deepEqual(px(0.2, 0.5), [0xd8, 0x45, 0x43, 255])
    // Right region untouched (incomplete fill ignored) -> opaque white
    assert.deepEqual(px(0.8, 0.5), [255, 255, 255, 255])
    // Erased region becomes opaque paper background (#ffffff), NOT transparent
    assert.deepEqual(px(0.2, 0.2), [255, 255, 255, 255])
  }

  // Zero-dimension canvas should not throw
  const zero = env.docObj.createElement('canvas') as MockCanvas
  zero.width = 0
  zero.height = 0
  renderMarksToCanvas(zero.getContext('2d') as unknown as CanvasRenderingContext2D, marks)

  // downloadMarksPng creates 1600x1200 canvas with dark background when requested
  const countBefore = env.createdCanvases.length
  downloadMarksPng(marks, 'dir/作品.PNG', 'dark')
  const exportCanvas = env.createdCanvases[countBefore]
  assert.equal(exportCanvas.width, BOARD_W * 2)
  assert.equal(exportCanvas.height, BOARD_H * 2)
  const off = (Math.floor(0.5 * exportCanvas.height) * exportCanvas.width + Math.floor(0.8 * exportCanvas.width)) * 4
  assert.deepEqual(Array.from(exportCanvas.ctx!.pixels!.slice(off, off + 4)), [0x17, 0x22, 0x35, 255])
})

// ---------------------------------------------------------------------------
// Feature #17, #18, #10: DrawingCanvas responsiveness, GPU zoom/pan & API
// ---------------------------------------------------------------------------

function makePointerEvent(type: string, opts: {
  pointerId?: number
  pointerType?: string
  button?: number
  clientX?: number
  clientY?: number
  pressure?: number
  shiftKey?: boolean
  coalesced?: PointerEvent[]
} = {}) {
  const base = {
    type,
    pointerId: opts.pointerId ?? 1,
    pointerType: opts.pointerType ?? 'mouse',
    button: opts.button ?? 0,
    clientX: opts.clientX ?? 100,
    clientY: opts.clientY ?? 100,
    pressure: opts.pressure ?? 0.5,
    shiftKey: opts.shiftKey ?? false,
    preventDefault() {},
    getCoalescedEvents: opts.coalesced ? () => opts.coalesced! : undefined,
  }
  return base as unknown as PointerEvent
}

test('drawing statistics get only genuine completed local strokes, including a fill once', t => {
  installDomEnv(t)
  const stage = new MockElement('div')
  const canvas = new MockCanvas()
  stage.append(canvas)
  const completed: Array<{ account: string; stroke: DrawingStroke }> = []
  let owner = 'one'
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true, () => {
    const account = owner
    return stroke => completed.push({ account, stroke })
  })
  painter.setLocal(true)
  painter.setEnabled(true)
  const send = (type: string, id: number) =>
    canvas.dispatchEvent(makePointerEvent(type, { pointerId: id }) as unknown as { type: string })

  send('pointerdown', 1)
  owner = 'two'
  send('pointerup', 1)
  painter.undo()
  painter.redo()
  painter.loadBoard(painter.snapshot())
  assert.equal(completed.length, 1)
  assert.equal(completed[0].account, 'one')
  send('pointerdown', 2)
  send('pointercancel', 2)
  painter.setPen({ brush: 'fill', color: '#0000ff', width: 4 })
  send('pointerdown', 3)
  send('pointerup', 3)
  painter.setLocal(false)
  send('pointerdown', 4)
  send('pointerup', 4)
  assert.deepEqual(completed.map(({ account, stroke }) => [account, stroke.brush]), [['one', 'round'], ['two', 'fill']])
})

test('Feature #17: touch draws with 0ms provisional ink, cancels cleanly on 2nd finger pinch, and uses cached bounds', t => {
  const env = installDomEnv(t)
  const stage = new MockElement('div')
  stage.bounds = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }
  let stageRectCalls = 0
  stage.getBoundingClientRect = () => {
    stageRectCalls++
    return stage.bounds
  }
  const canvas = new MockCanvas()
  stage.append(canvas)

  const sent: Command[] = []
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, cmd => {
    sent.push(cmd)
    return true
  })

  // touch-action & user-select applied directly without touching style.css
  assert.equal(canvas.style.touchAction, 'none')
  assert.equal(stage.style.touchAction, 'none')
  assert.equal(stage.style.userSelect, 'none')

  // Local mode: 0ms immediate provisional touch ink & 2nd finger cancels cleanly
  painter.setLocal(true)
  painter.setEnabled(true)
  env.flushRaf()

  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 140 }) as unknown as { type: string })
  env.flushRaf()
  // Ink painted on immediate next rAF (0ms delay)
  assert.ok(canvas.ctx!.calls.drawImage >= 1)

  // 2nd finger arrives -> cancels provisional stroke with zero undo pollution
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 240, clientY: 140 }) as unknown as { type: string })
  env.flushRaf()
  assert.deepEqual(painter.snapshot(), [])
  assert.equal(painter.canUndo(), false)
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 140 }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 12, pointerType: 'touch', clientX: 240, clientY: 140 }) as unknown as { type: string })

  // Online mode: 2nd finger pinch before 65ms/4px sends ZERO WS begin/cancel frames
  painter.setLocal(false)
  sent.length = 0
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 21, pointerType: 'touch', clientX: 200, clientY: 200 }) as unknown as { type: string })
  assert.equal(sent.length, 0)
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 22, pointerType: 'touch', clientX: 300, clientY: 200 }) as unknown as { type: string })
  assert.equal(sent.length, 0)
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 21, pointerType: 'touch', clientX: 200, clientY: 200 }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 22, pointerType: 'touch', clientX: 300, clientY: 200 }) as unknown as { type: string })

  // Coalesced events + cached bounds across 100 pointermove events (zero getBoundingClientRect thrash)
  painter.setLocal(true)
  const rectBefore = stageRectCalls
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 10, clientY: 10 }) as unknown as { type: string })
  const rectAfterDown = stageRectCalls
  assert.equal(rectAfterDown - rectBefore, 1)

  for (let i = 1; i <= 50; i++) {
    const c1 = makePointerEvent('pointermove', { pointerId: 1, clientX: 10 + i * 4, clientY: 10 + i * 2 })
    const c2 = makePointerEvent('pointermove', { pointerId: 1, clientX: 12 + i * 4, clientY: 12 + i * 2 })
    canvas.dispatchEvent(makePointerEvent('pointermove', {
      pointerId: 1,
      clientX: 12 + i * 4,
      clientY: 12 + i * 2,
      coalesced: [c1, c2],
    }) as unknown as { type: string })
    env.flushRaf()
  }
  assert.equal(stageRectCalls, rectAfterDown)
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 220, clientY: 120 }) as unknown as { type: string })
  env.flushRaf()
  const snap = painter.snapshot()
  assert.equal(snap.length, 1)
  assert.ok(snap[0].points.length >= 90)
})

test('pinch coalesces transforms and zoom displays, including a release before the next frame', t => {
  const env = installDomEnv(t)
  const canvas = new MockCanvas()
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  env.flushRaf()

  const zoomChanges: number[] = []
  canvas.addEventListener('zoomchange', event => zoomChanges.push((event as CustomEvent<{ zoom: number }>).detail.zoom))
  const pointer = (type: string, pointerId: number, clientX: number, pointerType = 'touch') => {
    canvas.dispatchEvent(makePointerEvent(type, { pointerId, pointerType, clientX, clientY: 300 }) as unknown as { type: string })
  }
  pointer('pointerdown', 1, 200)
  pointer('pointerdown', 2, 600)
  env.flushRaf()
  const drawsBeforePinch = canvas.ctx!.calls.drawImage

  for (let distance = 20; distance <= 80; distance += 20) {
    pointer('pointermove', 1, 200 - distance)
    pointer('pointermove', 2, 600 + distance)
  }
  assert.equal(Math.round(painter.getZoom() * 100), 140)
  assert.deepEqual(zoomChanges, [])
  assert.equal(canvas.style.transform, '')
  env.flushRaf()
  assert.deepEqual(zoomChanges.map(zoom => Math.round(zoom * 100)), [140])
  assert.match(canvas.style.transform, /^translate3d\(.*scale\(/)
  assert.equal(canvas.ctx!.calls.drawImage, drawsBeforePinch)

  pointer('pointermove', 1, 121)
  pointer('pointermove', 2, 681)
  env.flushRaf()
  assert.equal(zoomChanges.length, 1, 'translation at the same zoom should not rerender zoom controls')

  pointer('pointermove', 1, 100)
  pointer('pointermove', 2, 700)
  pointer('pointerup', 1, 100)
  pointer('pointerup', 2, 700)
  assert.equal(canvas.style.transform, '')
  env.flushRaf()
  assert.equal(canvas.style.transform, '')
  assert.deepEqual(zoomChanges.map(zoom => Math.round(zoom * 100)), [140, 150])

  pointer('pointerdown', 3, 400, 'mouse')
  pointer('pointerup', 3, 400, 'mouse')
  assert.deepEqual(painter.snapshot()[0]?.points[0]?.slice(0, 2), [0.5, 0.5])
})

test('moving the brush cursor without drawing leaves the rendered canvas untouched', t => {
  const env = installDomEnv(t)
  const stage = new MockElement()
  const canvas = new MockCanvas()
  stage.append(canvas)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  env.flushRaf()

  const { clearRect, drawImage } = canvas.ctx!.calls
  canvas.dispatchEvent(makePointerEvent('pointermove', { clientX: 120, clientY: 180 }) as unknown as { type: string })
  env.flushRaf()
  assert.equal(canvas.ctx!.calls.clearRect, clearRect)
  assert.equal(canvas.ctx!.calls.drawImage, drawImage)
  const cursor = stage.children.find(element => element.className === 'board-brush-cursor')!
  assert.equal(cursor.hidden, false)
  assert.match(cursor.style.transform, /120px, 180px/)

  painter.zoomBy(2)
  env.flushRaf()
  assert.equal(cursor.style.width, '14px')
  painter.setHandMode(true)
  env.flushRaf()
  assert.equal(cursor.hidden, true)
  painter.setHandMode(false)
  env.flushRaf()
  assert.equal(cursor.hidden, false)
  canvas.dispatchEvent({ type: 'pointerleave' })
  env.flushRaf()
  assert.equal(cursor.hidden, true)
})

test('undo on a large local board rerenders only the latest strokes and keeps the older ink', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  const marks: Mark[] = Array.from({ length: 160 }, (_, index) => ({
    id: `saved-stroke-${index}`,
    owner: '',
    pen: { brush: 'round', color: '#315291', width: 12 },
    points: [[0.25, 0.5, 1]],
    complete: true,
  }))
  painter.accept({ type: 'board', marks })
  env.flushRaf()

  const pointer = (type: string, clientX: number) =>
    canvas.dispatchEvent(makePointerEvent(type, { clientX, clientY: 300 }) as unknown as { type: string })
  painter.setPen({ brush: 'eraser', color: '#ffffff', width: 30 })
  pointer('pointerdown', 200)
  pointer('pointerup', 200)
  env.flushRaf()
  const center = () => [...canvas.ctx!.getImageData(400, 600, 1, 1).data]
  assert.deepEqual(center(), [0, 0, 0, 0])

  const renderedBeforeUndo = MockPath2D.arcCalls
  painter.undo()
  env.flushRaf()
  assert.deepEqual(center(), [0x31, 0x52, 0x91, 0xff])
  assert.ok(MockPath2D.arcCalls - renderedBeforeUndo <= 64, 'undo should only rerender the final batch of strokes')
  assert.deepEqual(painter.snapshot(), marks)

  painter.redo()
  env.flushRaf()
  assert.deepEqual(center(), [0, 0, 0, 0])
  painter.clear()
  env.flushRaf()
  painter.undo()
  env.flushRaf()
  assert.deepEqual(center(), [0, 0, 0, 0])
  assert.equal(painter.snapshot().length, 161)
  painter.setActive(false)
  assert.ok(env.createdCanvases.every(surface => surface.width === 0))
})

test('dense online boards reuse settled ink after a matching snapshot and an undo near the end', t => {
  const env = installDomEnv(t)
  const canvas = new MockCanvas()
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const history: Mark[] = Array.from({ length: 480 }, (_, index) => ({
    id: `dense-peer-${index}`, owner: 'peer',
    pen: {
      brush: index === 39 ? 'fill' : index % 3 === 0 ? 'round' : index % 3 === 1 ? 'watercolor' : 'eraser',
      color: '#315291', width: 7, smoothing: 0.75,
    },
    points: Array.from({ length: index === 39 ? 1 : 24 }, (_, point) => [
      (index % 12) / 13 + point / 180, 0.02 + (index % 37) / 40, 0.6 + (point % 4) / 10,
    ]),
    complete: true,
  }))
  const measure = (action: () => void) => {
    const arcsBefore = MockPath2D.arcCalls
    const start = performance.now()
    action()
    env.flushRaf()
    return { arcs: MockPath2D.arcCalls - arcsBefore, ms: Math.round(performance.now() - start) }
  }
  const loaded = measure(() => painter.accept({ type: 'board', marks: history }))
  const reloaded = measure(() => painter.accept({ type: 'board', marks: structuredClone(history) }))
  const tail = { ...history[2], id: 'dense-append' }
  const appended = measure(() => painter.accept({ type: 'mark', mark: tail }))
  const undone = measure(() => painter.accept({ type: 'remove', id: tail.id }))
  assert.deepEqual(painter.snapshot(), history)
  assert.ok(loaded.arcs > 1000)
  assert.equal(reloaded.arcs, 0, JSON.stringify({ loaded, reloaded, appended, undone }))
  assert.ok(undone.arcs < loaded.arcs / 4, JSON.stringify({ loaded, reloaded, appended, undone }))
})

test('a reconnect reconciles settled pixels when the same stroke ID has corrected data', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const original: Mark = {
    id: 'corrected-stroke', owner: 'peer', pen: { brush: 'round', color: '#152633', width: 14 },
    points: [[0.25, 0.5, 1]], complete: true,
  }
  const pixel = (x: number) => [...canvas.ctx!.getImageData(x, 600, 1, 1).data]
  painter.accept({ type: 'board', marks: [original] })
  env.flushRaf()
  assert.deepEqual(pixel(400), [0x15, 0x26, 0x33, 255])

  const corrected: Mark = { ...original, points: [[0.75, 0.5, 1]], pen: { ...original.pen, color: '#315291' } }
  painter.accept({ type: 'board', marks: [corrected] })
  env.flushRaf()
  assert.deepEqual(pixel(400), [0, 0, 0, 0])
  assert.deepEqual(pixel(1200), [0x31, 0x52, 0x91, 255])
  assert.deepEqual(painter.snapshot(), [corrected])
})

test('a local fill updates just the affected rectangle on a dense-size canvas', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = env.docObj.createElement('canvas') as MockCanvas
  canvas.width = 1600
  canvas.height = 1200
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, 1600, 1200)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(780, 585, 40, 30)
  renderBoardMark(ctx as unknown as CanvasRenderingContext2D, {
    id: 'bounded-fill', owner: 'self', pen: { brush: 'fill', color: '#315291', width: 1 },
    points: [[0.5, 0.5, 1]], complete: true,
  })
  assert.deepEqual([...ctx.getImageData(800, 600, 1, 1).data], [0x31, 0x52, 0x91, 255])
  assert.deepEqual([...ctx.getImageData(779, 600, 1, 1).data], [0, 0, 0, 255])
  assert.deepEqual(ctx.putImageDataAreas, [40 * 30])
})

test('new remote watercolor samples render only the changed part of an active stroke', t => {
  const env = installDomEnv(t)
  const canvas = new MockCanvas()
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const history: Mark[] = Array.from({ length: 160 }, (_, index) => ({
    id: `prior-stroke-${index}`, owner: 'peer', pen: { brush: 'round', color: '#315291', width: 7 },
    points: [[0.3, 0.7, 1]], complete: true,
  }))
  painter.accept({ type: 'board', marks: history })
  const points: Mark['points'] = Array.from({ length: 160 }, (_, index) => [0.1 + index * 0.004, 0.4, 0.7])
  painter.accept({ type: 'mark', mark: {
    id: 'remote-watercolor', owner: 'peer', pen: { brush: 'watercolor', color: '#315291', width: 7, smoothing: 0.75 },
    points, complete: false,
  } })
  env.flushRaf()
  const before = MockPath2D.arcCalls
  const renderer = painter as unknown as { displayMarks(): Mark[] }
  const collectMarks = t.mock.method(renderer, 'displayMarks')
  painter.accept({ type: 'points', id: 'remote-watercolor', points: [[0.74, 0.4, 0.65]] })
  env.flushRaf()
  const newArcs = MockPath2D.arcCalls - before
  assert.ok(newArcs > 0 && newArcs < 40, `single remote point painted ${newArcs} watercolor dabs`)
  assert.equal(collectMarks.mock.callCount(), 0, 'points do not alter the order of marks')
  painter.accept({ type: 'end', id: 'remote-watercolor' })
  env.flushRaf()
  assert.equal(painter.snapshot().at(-1)?.points.length, points.length + 1)
})

for (const brush of ['round', 'fine'] as const) {
  test(`remote ${brush} previews append to long strokes without rebuilding their entire path`, t => {
    const env = installDomEnv(t)
    const canvas = new MockCanvas()
    const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
    const points: Mark['points'] = Array.from({ length: 160 }, (_, index) => [0.1 + index * 0.004, 0.4, 0.7])
    const id = `remote-${brush}`
    const initial: Mark = { id, owner: 'peer', pen: { brush, color: '#315291', width: 7 }, points, complete: false }
    painter.accept({ type: 'mark', mark: initial })
    env.flushRaf()
    const before = MockPath2D.lineCalls

    const next: Mark['points'][number] = [0.74, 0.4, 0.65]
    painter.accept({ type: 'points', id, points: [next] })
    env.flushRaf()
    const lines = MockPath2D.lineCalls - before
    assert.ok(lines > 0 && lines < 120, `one point generated ${lines} path segments`)
    const previewSurfaces = env.createdCanvases.slice(2)
    assert.ok(previewSurfaces.length > 0)

    painter.accept({ type: 'end', id })
    env.flushRaf()
    assert.deepEqual(painter.snapshot(), [{ ...initial, points: [...points, next], complete: true }])
    assert.ok(previewSurfaces.every(surface => surface.width === 0))
  })
}

test('a reconnect snapshot replaces any cached preview for the same active stroke', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const points = (y: number): Mark['points'] => Array.from({ length: 44 }, (_, index) => [0.1 + index * 0.016, y, 0.7])
  const original: Mark = {
    id: 'reconnected-active-stroke', owner: 'peer', pen: { brush: 'watercolor', color: '#315291', width: 20 },
    points: points(0.3), complete: false,
  }
  const visibleAlpha = (y: number) => canvas.ctx!.getImageData(800, y, 1, 1).data[3]
  painter.accept({ type: 'board', marks: [original] })
  env.flushRaf()
  assert.ok(visibleAlpha(360) > 0)
  assert.equal(visibleAlpha(840), 0)

  const replacement = { ...original, points: points(0.7) }
  painter.accept({ type: 'board', marks: [replacement] })
  env.flushRaf()
  assert.equal(visibleAlpha(360), 0)
  assert.ok(visibleAlpha(840) > 0)
  painter.accept({ type: 'end', id: replacement.id })
  env.flushRaf()
  assert.deepEqual(painter.snapshot(), [{ ...replacement, complete: true }])
})

test('a buffered remote stroke keeps fill and eraser order through completion and reconnection', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const divider: Mark = {
    id: 'remote-divider', owner: 'peer', pen: { brush: 'round', color: '#152633', width: 12, pressure: false },
    points: Array.from({ length: 40 }, (_, index) => [0.5, index / 39, 1]), complete: false,
  }
  const fill: Mark = {
    id: 'remote-fill', owner: 'other', pen: { brush: 'fill', color: '#d84543', width: 1 },
    points: [[0.2, 0.5, 1]], complete: true,
  }
  const eraser: Mark = {
    id: 'remote-eraser', owner: 'other', pen: { brush: 'eraser', color: '#152633', width: 30, pressure: false },
    points: [[0.2, 0.2, 1], [0.3, 0.2, 1]], complete: true,
  }
  const pixels = () => [[320, 600], [1280, 600], [400, 240], [800, 600]]
    .map(([x, y]) => [...canvas.ctx!.getImageData(x, y, 1, 1).data])
  const expected = [[0xd8, 0x45, 0x43, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0x15, 0x26, 0x33, 255]]
  painter.accept({ type: 'mark', mark: divider })
  env.flushRaf()
  painter.accept({ type: 'mark', mark: fill })
  painter.accept({ type: 'mark', mark: eraser })
  env.flushRaf()
  assert.deepEqual(pixels(), expected)

  painter.accept({ type: 'end', id: divider.id })
  env.flushRaf()
  assert.deepEqual(pixels(), expected)
  const board = [{ ...divider, complete: true }, fill, eraser]
  assert.deepEqual(painter.snapshot(), board)
  painter.accept({ type: 'board', marks: board })
  env.flushRaf()
  assert.deepEqual(pixels(), expected)
})

test('later remote ink stays above an active local stroke in server draw order', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const commands: Command[] = []
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, command => { commands.push(command); return true })
  painter.setEnabled(true)
  painter.setPen({ brush: 'round', color: '#d84543', width: 20 })
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 400, clientY: 300 }) as unknown as { type: string })
  const local = commands.find(command => command.type === 'begin')!
  painter.accept({ type: 'mark', mark: { id: local.id, owner: 'self', pen: local.pen, points: [local.point], complete: false } })
  painter.accept({ type: 'mark', mark: {
    id: 'later-remote', owner: 'peer', pen: { brush: 'round', color: '#2783be', width: 20 },
    points: [[0.5, 0.5, 1]], complete: true,
  } })
  env.flushRaf()
  assert.deepEqual([...canvas.ctx!.getImageData(800, 600, 1, 1).data], [0x27, 0x83, 0xbe, 0xff])
  canvas.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 1, clientX: 400, clientY: 300 }) as unknown as { type: string })
})

test('large PNG exports yield and keep the board snapshot captured when requested', async t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const marks: Mark[] = Array.from({ length: 81 }, (_, index) => ({
    id: String(index), owner: '', pen: { brush: 'round', color: '#152633', width: 8 },
    points: [[0.5, 0.5, 1]], complete: true,
  }))
  let downloads = 0
  const exported = downloadMarksPng(marks, '批量导出', '#65a4c9', () => { downloads++ })
  assert.equal(downloads, 0)
  marks.length = 0
  await exported
  assert.equal(downloads, 1)
  const pixels = env.createdCanvases.at(-1)!.ctx!
  assert.deepEqual([...pixels.getImageData(800, 600, 1, 1).data], [0x15, 0x26, 0x33, 0xff])
  assert.deepEqual([...pixels.getImageData(0, 0, 1, 1).data], [0x65, 0xa4, 0xc9, 0xff])
})

test('hidden boards release backing canvases while custom paper remains available for picking and export', async t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const canvas = new MockCanvas(true)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setActive(false)
  painter.setLocal(true)
  painter.setEnabled(true)
  painter.setPaperColor('#65A4C9')
  painter.loadBoard([{
    id: 'persisted-studio-stroke', owner: '', pen: { brush: 'round', color: '#123456', width: 6 },
    points: [[0.7, 0.7, 1]], complete: true,
  }])
  env.flushRaf()
  assert.equal(canvas.width, 0)
  assert.equal(env.createdCanvases.length, 0)
  assert.equal(painter.snapshot().length, 1)

  painter.setActive(true)
  env.flushRaf()
  const settled = env.createdCanvases[0]
  assert.equal(canvas.width, 1600)
  assert.equal(settled.width, 1600)
  let sampled = ''
  painter.pickColor(color => { sampled = color })
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 }) as unknown as { type: string })
  assert.equal(painter.getPaperColor(), '#65a4c9')
  assert.equal(sampled, '#65a4c9')
  await painter.exportPng()
  assert.deepEqual([...env.createdCanvases.at(-1)!.ctx!.getImageData(0, 0, 1, 1).data], [0x65, 0xa4, 0xc9, 0xff])
  await painter.exportPng('white')
  assert.deepEqual([...env.createdCanvases.at(-1)!.ctx!.getImageData(0, 0, 1, 1).data], [255, 255, 255, 255])

  painter.setActive(false)
  assert.equal(settled.width, 0)
  assert.equal(canvas.width, 0)
  assert.equal(painter.snapshot().length, 1)
})

test('Feature #17: LiveStrokeBuffer renders long active strokes incrementally in O(1) per move', t => {
  const env = installDomEnv(t)
  const targetCanvas = env.docObj.createElement('canvas') as MockCanvas
  targetCanvas.width = 1600
  targetCanvas.height = 1200
  const targetCtx = targetCanvas.getContext('2d', { willReadFrequently: false })!

  for (const brush of ['round', 'marker', 'spray', 'crayon', 'pencil', 'fountain'] as const) {
    const live = new LiveStrokeBuffer()
    const mark: Mark = {
      id: `live-${brush}`,
      owner: '',
      pen: { brush, color: '#2783be', width: 10, opacity: 0.7 },
      points: [[0.05, 0.1, 0.6]],
      complete: false,
    }
    const perMoveCalls: number[] = []
    for (let i = 1; i <= 150; i++) {
      mark.points.push([0.05 + i * 0.005, 0.1 + Math.sin(i * 0.15) * 0.15, 0.6])
      const before = env.createdCanvases.reduce(
        (acc, c) => acc + (c.ctx?.calls.fill ?? 0) + (c.ctx?.calls.roundRect ?? 0),
        0,
      )
      live.render(targetCtx as unknown as CanvasRenderingContext2D, mark, 800)
      const after = env.createdCanvases.reduce(
        (acc, c) => acc + (c.ctx?.calls.fill ?? 0) + (c.ctx?.calls.roundRect ?? 0),
        0,
      )
      perMoveCalls.push(after - before)
    }
    const earlyMax = Math.max(...perMoveCalls.slice(20, 40))
    const lateAvg = perMoveCalls.slice(120).reduce((a, b) => a + b, 0) / 30
    assert.ok(lateAvg <= Math.max(earlyMax * 1.5, 12), `Expected O(1) incremental calls for ${brush}, got earlyMax=${earlyMax}, lateAvg=${lateAvg}`)
  }
})

test('full workspace keeps normalized board positions and pans to edges at 100%', t => {
  const env = installDomEnv(t)
  const stage = new MockElement('div')
  stage.bounds = { left: 100, top: 50, width: 1200, height: 500, right: 1300, bottom: 550 }
  const canvas = new MockCanvas()
  stage.append(canvas)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  env.flushRaf()

  const pointer = (type: string, clientX: number, clientY: number) => {
    canvas.dispatchEvent(makePointerEvent(type, { clientX, clientY }) as unknown as { type: string })
  }
  pointer('pointerdown', 115, 65)
  pointer('pointerup', 115, 65)
  assert.deepEqual(painter.snapshot()[0].points[0].slice(0, 2), [0.0125, 0.2389])

  painter.setHandMode(true)
  pointer('pointerdown', 700, 200)
  pointer('pointermove', 700, 445)
  pointer('pointerup', 700, 445)
  painter.setHandMode(false)
  pointer('pointerdown', 115, 65)
  pointer('pointerup', 115, 65)
  assert.deepEqual(painter.snapshot()[1].points[0].slice(0, 2), [0.0125, 0.0167])
})

test('local artwork appends as one edit and preserves earlier undo history and board limits', t => {
  installDomEnv(t)
  const stage = new MockElement('div')
  const canvas = new MockCanvas()
  stage.append(canvas)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  let changes = 0
  canvas.addEventListener('boardchange', () => { changes++ })

  const stroke = (id: string, points = 2): Mark => ({
    id, owner: 'artist', complete: true, pen: { brush: 'round', color: '#292738', width: 3 },
    points: Array.from({ length: points }, () => [0.5, 0.5, 1]),
  })
  const prior = stroke('prior')
  const artwork = [stroke('outline'), stroke('color')]
  painter.loadBoard([prior])
  painter.appendCompleted(artwork)
  assert.equal(changes, 2)
  assert.deepEqual(painter.snapshot(), [prior, ...artwork])
  painter.undo()
  assert.deepEqual(painter.snapshot(), [prior])
  painter.undo()
  assert.deepEqual(painter.snapshot(), [])
  painter.redo()
  painter.redo()
  assert.deepEqual(painter.snapshot(), [prior, ...artwork])

  painter.undo()
  const beforeRefused = changes
  assert.throws(() => painter.appendCompleted(Array.from({ length: 8 }, (_, i) => stroke(`large-${i}`, 2048))), /剩余空间不足/)
  assert.throws(() => painter.appendCompleted(Array.from({ length: 600 }, (_, i) => stroke(`many-${i}`))), /剩余空间不足/)
  assert.equal(changes, beforeRefused)
  assert.deepEqual(painter.snapshot(), [prior])
  assert.equal(painter.canRedo(), true)
  painter.appendCompleted([stroke('replacement')])
  assert.equal(painter.canRedo(), false)
  assert.deepEqual(painter.snapshot().map(mark => mark.id), ['prior', 'replacement'])
})

test('Feature #18 & #10: GPU transform zoom/pan avoids per-frame redraws, maps zoomed coords accurately, and loadBoard/undo/redo work', t => {
  const env = installDomEnv(t)
  const stage = new MockElement('div')
  stage.bounds = { left: 100, top: 50, width: 800, height: 600, right: 900, bottom: 650 }
  const canvas = new MockCanvas()
  stage.append(canvas)

  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  painter.setLocal(true)
  painter.setEnabled(true)
  env.flushRaf()

  // Invalid zoomBy factors ignored; valid factors clamped to [1, 4]
  let lastZoomEvent = -1
  canvas.addEventListener('zoomchange', (ev: unknown) => {
    lastZoomEvent = (ev as { detail?: { zoom?: number } }).detail?.zoom ?? -1
  })
  painter.zoomBy(0)
  painter.zoomBy(-2)
  painter.zoomBy(Number.NaN)
  assert.equal(painter.getZoom(), 1)
  painter.zoomBy(10)
  assert.equal(painter.getZoom(), 4)
  assert.equal(lastZoomEvent, 4)
  painter.resetView()
  assert.equal(painter.getZoom(), 1)
  assert.equal(lastZoomEvent, 1)
  assert.equal(canvas.style.transform, '')
  env.flushRaf()

  // Desktop wheel leaves the board view and its rendered buffer untouched.
  const drawsBeforeWheel = canvas.ctx!.calls.drawImage
  const clearsBeforeWheel = canvas.ctx!.calls.clearRect
  for (let i = 0; i < 6; i++) {
    canvas.dispatchEvent({
      type: 'wheel',
      ctrlKey: true,
      metaKey: false,
      deltaY: -40,
      deltaX: 0,
      deltaMode: 0,
      clientX: 500,
      clientY: 350,
      preventDefault() {},
    })
  }
  assert.equal(painter.getZoom(), 1)
  assert.equal(canvas.style.transform, '')
  assert.equal(canvas.ctx!.calls.drawImage, drawsBeforeWheel)
  assert.equal(canvas.ctx!.calls.clearRect, clearsBeforeWheel)

  // Hand mode pan via primary drag uses GPU CSS transform, settles on pointerup
  painter.zoomBy(2)
  painter.setHandMode(true)
  assert.equal(painter.isHandMode(), true)
  assert.equal(canvas.classList.contains('is-hand'), true)
  env.flushRaf()
  const drawsBeforePan = canvas.ctx!.calls.drawImage
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 500, clientY: 350 }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 560, clientY: 390 }) as unknown as { type: string })
  assert.equal(canvas.style.transform, '')
  env.flushRaf()
  assert.match(canvas.style.transform, /^translate3d\(.*scale\(/)
  assert.equal(canvas.ctx!.calls.drawImage, drawsBeforePan)
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 560, clientY: 390 }) as unknown as { type: string })
  env.flushRaf()
  assert.equal(canvas.style.transform, '')

  // Accurate coordinate mapping while zoomed at 2x
  painter.setHandMode(false)
  painter.resetView()
  painter.zoomBy(2)
  env.flushRaf()
  // At 2x zoom centered around (400, 300), viewX = -200, viewY = -150.
  // Screen center (left + 400, top + 300) -> board (400, 300) -> normalized (0.5, 0.5).
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 2, clientX: 500, clientY: 350 }) as unknown as { type: string })
  assert.equal(painter.localMarkCount(), 0)
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 2, clientX: 500, clientY: 350 }) as unknown as { type: string })
  assert.equal(painter.localMarkCount(), 1)
  const drawn = painter.snapshot()
  assert.equal(drawn.length, 1)
  assert.deepEqual(drawn[0].points[0].slice(0, 2), [0.5, 0.5])

  // loadBoard, canUndo, canRedo, undo/redo round-trip, and boardchange event
  let boardChangeCount = 0
  canvas.addEventListener('boardchange', () => { boardChangeCount++ })
  const importedMarks: Mark[] = [{
    id: '00000000-0000-4000-8000-000000000123',
    owner: '',
    pen: { brush: 'crayon', color: '#3b82f6', width: 9 },
    points: [[0.2, 0.2, 1], [0.4, 0.4, 1]],
    complete: true,
  }]
  painter.loadBoard(importedMarks)
  assert.equal(boardChangeCount, 1)
  assert.equal(painter.canUndo(), true)
  assert.equal(painter.canRedo(), false)
  assert.equal(painter.snapshot()[0].id, importedMarks[0].id)

  painter.undo()
  assert.equal(painter.canRedo(), true)
  assert.equal(painter.localMarkCount(), 1)
  assert.equal(painter.snapshot().length, 1)
  assert.equal(painter.snapshot()[0].id, drawn[0].id)

  painter.redo()
  assert.equal(painter.snapshot()[0].id, importedMarks[0].id)

  // Feature #24: Shift straight-line drawing commits 2-point straight line from anchor to endpoint
  painter.resetView()
  painter.clear()
  assert.equal(painter.localMarkCount(), 0)
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 3, clientX: 180, clientY: 110 }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 340, clientY: 230, shiftKey: true }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 500, clientY: 350, shiftKey: true }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 3, clientX: 500, clientY: 350, shiftKey: true }) as unknown as { type: string })
  const straight = painter.snapshot()
  assert.equal(straight.length, 1)
  assert.equal(straight[0].points.length, 2)
  assert.deepEqual(straight[0].points[0].slice(0, 2), [0.1, 0.1])
  assert.deepEqual(straight[0].points[1].slice(0, 2), [0.5, 0.5])
})

// ---------------------------------------------------------------------------
// Feature #19: defaultPalette protection & DrawingToolsController.selectBrush
// ---------------------------------------------------------------------------

test('Feature #19: protects defaultPalette colors from removal and exposes selectBrush', t => {
  const env = installDomEnv(t)

  // Match all 16 defaults case-insensitively and reject custom colors
  for (const hex of defaultPalette) {
    assert.equal(isDefaultPaletteColor(hex.toUpperCase()), true)
  }
  assert.equal(isDefaultPaletteColor(' #fff '), true)
  assert.equal(isDefaultPaletteColor('#123456'), false)
  assert.equal(isDefaultPaletteColor('not-a-color'), false)

  // Legacy localStorage missing defaults gets healed on readSettings()
  env.storage.set('moew-drawing-tools', JSON.stringify({
    paletteVersion: 2,
    palette: ['#123456'],
    color: '#152633',
  }))

  const toolsContainer = new MockElement('div')
  toolsContainer.className = 'tools'
  env.docObj.body.append(toolsContainer)

  const registerEl = (id: string, tag = 'button', parent?: MockElement) => {
    const el = new MockElement(tag)
    el.id = id
    env.elements.set(id, el)
    if (parent) parent.append(el)
    return el
  }

  const colorInput = registerEl('pen-color', 'input', toolsContainer)
  colorInput.value = '#152633'
  const widthInput = registerEl('pen-width', 'input', toolsContainer)
  widthInput.value = '7'
  registerEl('pen-width-value', 'output', toolsContainer)
  registerEl('pick', 'button', toolsContainer)
  registerEl('undo', 'button', toolsContainer)
  registerEl('redo', 'button', toolsContainer)
  const quickPalette = registerEl('quick-palette', 'div', toolsContainer)
  registerEl('brush-icons', 'div', toolsContainer)
  const moreBrushes = registerEl('more-brushes', 'details', toolsContainer)
  const moreIcons = registerEl('more-brush-icons', 'div', moreBrushes)

  const canvas = new MockCanvas()
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const tools = setupDrawingTools(painter, canvas as unknown as HTMLCanvasElement)
  const recentColors = quickPalette.children.filter(button => button.dataset.recentColor)
  assert.deepEqual(recentColors.map(button => button.getAttribute('aria-label')), ['上个颜色', '上上个颜色'])
  assert.ok(recentColors.every(button => button.disabled))

  const swatches = quickPalette.children.filter(b => !b.dataset.recentColor).map(b => b.value.toLowerCase())
  for (const hex of defaultPalette) {
    assert.ok(swatches.includes(hex.toLowerCase()), `Default color ${hex} must remain in palette`)
  }
  assert.ok(swatches.includes('#123456'))

  const removeBtn = env.docObj.body.querySelector<MockElement>('[data-remove-color]')!

  // Selecting default color disables remove button & refuses removal even on forced click
  assert.equal(removeBtn.disabled, true)
  assert.doesNotMatch(removeBtn.parentElement!.parentElement!.innerHTML, /默认颜色不可移除/)
  removeBtn.click()
  assert.ok(quickPalette.querySelectorAll('button').some(b => b.value.toLowerCase() === '#152633'))

  // Selecting custom color enables remove button and removes ONLY the custom color
  colorInput.value = '#123456'
  colorInput.dispatchEvent({ type: 'input' })
  assert.equal(removeBtn.disabled, false)
  removeBtn.click()
  assert.equal(quickPalette.querySelectorAll('button').some(b => b.value.toLowerCase() === '#123456'), false)
  assert.ok(quickPalette.querySelectorAll('button').length >= defaultPalette.length)

  // Color picker and recent shortcuts update the same distinct history.
  colorInput.value = '#ffffff'
  colorInput.dispatchEvent({ type: 'input' })
  assert.deepEqual(recentColors.map(button => button.value), ['#123456', '#152633'])
  recentColors[1].click()
  assert.equal(colorInput.value, '#152633')
  assert.deepEqual(recentColors.map(button => button.value), ['#ffffff', '#123456'])
  assert.deepEqual(JSON.parse(env.storage.get('moew-drawing-tools')!).recentColors, ['#ffffff', '#123456'])

  // Fountain lives in the overflow panel and stores strength per brush.
  moreBrushes.open = false
  const fountain = moreIcons.children.find(button => button.getAttribute('aria-label') === '压感钢笔')!
  fountain.click()
  assert.equal(moreBrushes.open, true)
  assert.equal(fountain.getAttribute('aria-pressed'), 'true')
  const strengthInput = env.docObj.body.querySelector<MockElement>('[data-strength]')!
  strengthInput.value = '35'
  strengthInput.dispatchEvent({ type: 'input' })
  tools.selectBrush('round')
  assert.equal(strengthInput.value, '100')
  tools.selectBrush('fountain')
  assert.equal(strengthInput.value, '35')
})

test('fountain and strength preserve legacy stroke appearance and agree across live and rendered boards', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const pen: Mark['pen'] = { brush: 'fountain', color: '#152633', width: 20, opacity: 0.8, smoothing: 0 }
  const mark: Mark = {
    id: 'fountain-strength', owner: '', pen, complete: false,
    points: [[0.1, 0.5, 0.2], [0.4, 0.5, 0.2], [0.6, 0.5, 1], [0.9, 0.5, 1]],
  }
  assert.equal(penSchema.safeParse({ ...pen, strength: -0.01 }).success, false)
  assert.equal(penSchema.safeParse({ ...pen, strength: 1.01 }).success, false)

  const canvasForTest = () => {
    const canvas = env.docObj.createElement('canvas') as MockCanvas
    canvas.width = 100
    canvas.height = 60
    return canvas.getContext('2d')! as unknown as CanvasRenderingContext2D
  }
  const active = canvasForTest()
  const rendered = canvasForTest()
  const current = { ...mark, pen: { ...pen, strength: 0.25 } }
  new LiveStrokeBuffer().render(active, current, 100)
  renderMarksToCanvas(rendered, [{ ...current, complete: true }], 100, 'transparent')
  for (const context of [active, rendered]) {
    assert.equal(context.getImageData(25, 30, 1, 1).data[3], 51)
    assert.equal(context.getImageData(25, 35, 1, 1).data[3], 0, 'light pressure creates a thin line')
    assert.equal(context.getImageData(75, 35, 1, 1).data[3], 51, 'heavy pressure creates a broad line')
  }

  const legacy = canvasForTest()
  const fullStrength = canvasForTest()
  const legacyPen = { brush: 'round', color: '#152633', width: 10 } as const
  drawStroke(legacy, { ...mark, pen: legacyPen }, 100)
  drawStroke(fullStrength, { ...mark, pen: { ...legacyPen, strength: 1 } }, 100)
  assert.deepEqual(legacy.getImageData(0, 0, 100, 60).data, fullStrength.getImageData(0, 0, 100, 60).data)

  const filled = canvasForTest()
  const fill: Mark = { ...current, pen: { ...current.pen, brush: 'fill' }, complete: true }
  renderMarksToCanvas(filled, [fill], 100, 'transparent')
  assert.equal(filled.getImageData(25, 30, 1, 1).data[3], 51)
})

// ---------------------------------------------------------------------------
// Feature #8 & #12: Replay controller contracts
// ---------------------------------------------------------------------------

test('Feature #8 & #12: replay supports profile/leaderboard origins, submit guard, PNG/Remix/Like/Author, and fill thumbnails', async t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  t.after(() => {
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch)
    else Reflect.deleteProperty(globalThis, 'fetch')
  })

  const ids = [
    'replay-round', 'replay-round-field', 'replay-play', 'replay-reset', 'replay-submit',
    'replay-pdf', 'replay-png', 'replay-remix', 'replay-like', 'replay-author', 'replay-tags',
    'replay-progress', 'replay-speed', 'replay-grid', 'round-status', 'room-mode',
    'round-overlay', 'board-dock', 'replay-controls', 'room-sidebar', 'studio-grid', 'leave',
    'review-more', 'review-source', 'review-search', 'review-period', 'review-favorites', 'review-favorites-field',
    'review-clear', 'review-retry', 'review-list', 'review-count', 'feedback',
  ]
  for (const id of ids) {
    const tag = id === 'replay-round' || id === 'replay-speed' || id === 'review-source' || id === 'review-period' ? 'select'
      : id === 'replay-progress' || id === 'review-search' || id === 'review-favorites' ? 'input'
      : 'button'
    const el = new MockElement(tag)
    el.id = id
    if (id === 'replay-speed') el.value = '1'
    env.elements.set(id, el)
  }

  let currentView = 'profile'
  let currentStudioMode: 'online' | 'practice' | 'solo' | 'replay' = 'replay'
  let remixed: { title: string; marks: Mark[] } | undefined
  let submittedPayload: { answer: string | null; marks: Mark[]; title?: string } | undefined
  let authorClicked: [string, string] | undefined
  let likeResult: [number, boolean, number] | undefined
  let likeStatus = 401
  const historyRequests: URLSearchParams[] = []
  let historyPageStatus = 503
  let favorited = false

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (url: string, request?: RequestInit) => {
      if (url.startsWith('/api/reviews?')) {
        const query = new URL(url, 'http://localhost').searchParams
        historyRequests.push(query)
        if (favorited) return Response.json({
          reviews: [{ id: 42, title: '云端较早', answer: '彩虹', createdAt: 1500, featured: 0, favorite: true }],
          total: 1, hasMore: false,
        })
        if (query.has('offset') && historyPageStatus === 503) return Response.json({ error: '暂时不可用' }, { status: 503 })
        const appended = query.has('offset')
        return Response.json({
          reviews: [appended
            ? { id: 42, title: '云端较早', answer: '彩虹', createdAt: 1500, featured: 0 }
            : { id: 43, title: '云端较新', answer: '彩虹', createdAt: 2000, featured: 0 }],
          total: 2,
          hasMore: !appended,
        })
      }
      if (url === '/api/reviews/42/favorite') {
        assert.equal(request?.method, 'PATCH')
        favorited = JSON.parse(String(request.body)).favorite
        return Response.json({ favorite: favorited })
      }
      if (url === '/api/reviews/42/like') {
        if (likeStatus === 401) {
          return new Response(JSON.stringify({ error: '请先登录后再点赞' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ likes: 4, liked: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.startsWith('/api/reviews/42')) {
        return new Response(JSON.stringify({
          review: {
            id: 42,
            title: '云端猫咪',
            answer: '猫咪',
            marks: [{
              id: '00000000-0000-4000-8000-000000000321',
              owner: 'u1',
              pen: { brush: 'fill', color: '#3b82f6', width: 1, opacity: 1 },
              points: [[0.5, 0.5, 1]],
              complete: true,
            }],
            createdAt: 1700000000000,
            author: '喵画师',
            authorId: '11111111-1111-4111-8111-111111111111',
            likes: 3,
            views: 10,
            tags: ['萌宠'],
            liked: false,
            featured: 1,
            submitted: 1,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    },
  })

  const stage = new MockElement('div')
  const canvas = new MockCanvas()
  stage.append(canvas)
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, () => true)
  const replay = createReplayController({
    painter,
    getView: () => currentView,
    getStudioMode: () => currentStudioMode,
    setStudioMode: m => { currentStudioMode = m },
    setupStudio: () => { currentView = 'studio' },
    setInvite: () => undefined,
    showProgress: () => undefined,
    setRoundStatus: text => { env.elements.get('round-status')!.textContent = text },
    restoreOnlineState: () => undefined,
    openSubmitDialog: payload => { submittedPayload = payload },
    getUser: () => ({ id: 'other-user', name: '其他用户', role: 'member' }),
    onRemix: rec => { remixed = rec },
    onAuthorClick: (id, name) => { authorClicked = [id, name] },
    onLikeToggle: (id, liked, likes) => { likeResult = [id, liked, likes] },
  })

  await replay.openCloud(42, 'profile')
  assert.equal(replay.getReturnTarget(), 'profile')
  assert.equal(env.elements.get('replay-submit')!.hidden, true)
  assert.equal(env.elements.get('replay-like')!.textContent, '♡ 3')
  assert.equal(env.elements.get('replay-author')!.textContent, '喵画师')
  assert.equal(env.elements.get('replay-author')!.disabled, false)
  assert.equal(env.elements.get('replay-tags')!.children.length, 1)

  // 401 graceful handling on like
  env.elements.get('replay-like')!.click()
  await new Promise(r => setTimeout(r, 10))
  assert.match(env.elements.get('feedback')!.textContent, /登录/)

  // 200 toggle like updates button & calls onLikeToggle
  likeStatus = 200
  env.elements.get('replay-like')!.click()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(env.elements.get('replay-like')!.textContent, '♥ 4')
  assert.deepEqual(likeResult, [42, true, 4])

  // Author & Remix actions
  env.elements.get('replay-author')!.click()
  assert.deepEqual(authorClicked, ['11111111-1111-4111-8111-111111111111', '喵画师'])
  env.elements.get('replay-remix')!.click()
  assert.equal(remixed?.marks.length, 1)

  // Leaderboard origin & multi-round fill thumbnail rendering
  currentView = 'leaderboard'
  await replay.openCloud(42, 'leaderboard')
  assert.equal(replay.getReturnTarget(), 'leaderboard')
  assert.equal(env.elements.get('replay-submit')!.hidden, true)
  // Forced click on hidden #replay-submit must be a no-op when submittable === false
  env.elements.get('replay-submit')!.click()
  await Promise.resolve()
  assert.equal(submittedPayload, undefined)

  replay.play({
    title: '多轮复盘',
    answer: '第一题',
    marks: [{
      id: '00000000-0000-4000-8000-000000000501',
      owner: '',
      pen: { brush: 'fill', color: '#379355', width: 1, opacity: 1 },
      points: [[0.5, 0.5, 1]],
      complete: true,
    }],
    createdAt: 1700000000000,
    records: [
      {
        answer: '第一题',
        marks: Array.from({ length: 5 }, (_, index) => ({
          id: `00000000-0000-4000-8000-00000000051${index}`,
          owner: '',
          pen: { brush: 'fill', color: '#379355', width: 1, opacity: 1 },
          points: [[0.5, 0.5, 1]] as [number, number, number][],
          complete: true,
        })),
      },
      {
        answer: '第二题',
        marks: [{
          id: '00000000-0000-4000-8000-000000000502',
          owner: '',
          pen: { brush: 'round', color: '#152633', width: 8 },
          points: [[0.2, 0.2, 1], [0.8, 0.8, 1]],
          complete: true,
        }],
      },
    ],
    submittable: true,
  })
  assert.equal(env.elements.get('replay-submit')!.hidden, false)
  assert.equal(env.elements.get('replay-author')!.hidden, true)
  env.elements.get('replay-submit')!.click()
  await Promise.resolve()
  assert.equal(submittedPayload?.marks.length, 5)
  const firstThumb = env.elements.get('replay-grid')!.children[0].children[0] as MockCanvas
  assert.equal(firstThumb.ctxOptionsHistory[0]?.willReadFrequently, true)
  // Fill mark in round 1 must paint green (#379355), not stay blank white!
  const midOff = (90 * 240 + 120) * 4
  assert.deepEqual(Array.from(firstThumb.ctx!.pixels!.slice(midOff, midOff + 4)), [0x37, 0x93, 0x55, 255])

  // PNG export from replay triggers downloadMarksPng
  const canvasesBeforePng = env.createdCanvases.length
  env.elements.get('replay-png')!.click()
  assert.equal(env.createdCanvases.length, canvasesBeforePng + 1)

  // Feature #24: Replay keyboard shortcuts (Space toggles play/pause, ArrowRight/ArrowLeft step marks)
  currentView = 'studio'
  currentStudioMode = 'replay'
  replay.play({
    title: '快捷键复盘',
    answer: '猫咪',
    marks: [
      {
        id: '00000000-0000-4000-8000-000000000601',
        owner: '',
        pen: { brush: 'round', color: '#152633', width: 8 },
        points: [[0.1, 0.1, 1], [0.2, 0.2, 1]],
        complete: true,
      },
      {
        id: '00000000-0000-4000-8000-000000000602',
        owner: '',
        pen: { brush: 'round', color: '#d84543', width: 8 },
        points: [[0.3, 0.3, 1], [0.4, 0.4, 1]],
        complete: true,
      },
    ],
    createdAt: 1700000000000,
  })
  assert.equal(env.elements.get('replay-play')!.textContent, '暂停')

  const keyEv = (key: string, code = key) => ({
    type: 'keydown',
    key,
    code,
    defaultPrevented: false,
    isComposing: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    target: env.docObj.body,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() {},
  })

  // Space pauses playback
  env.docObj.dispatchEvent(keyEv(' ', 'Space'))
  assert.equal(env.elements.get('replay-play')!.textContent, '播放')

  // ArrowRight steps forward 1 stroke; ArrowLeft steps back 1 stroke
  env.docObj.dispatchEvent(keyEv('ArrowRight'))
  assert.equal(env.elements.get('replay-progress')!.value, '1')
  assert.equal(painter.snapshot().length, 1)

  env.docObj.dispatchEvent(keyEv('ArrowRight'))
  assert.equal(env.elements.get('replay-progress')!.value, '2')
  assert.equal(painter.snapshot().length, 2)

  env.docObj.dispatchEvent(keyEv('ArrowLeft'))
  assert.equal(env.elements.get('replay-progress')!.value, '1')
  assert.equal(painter.snapshot().length, 1)

  // Focused input ignores replay shortcuts
  const focusedInput = new MockElement('input')
  env.docObj.activeElement = focusedInput
  const blockedEv = keyEv('ArrowRight')
  env.docObj.dispatchEvent(blockedEv)
  assert.equal(blockedEv.defaultPrevented, false)
  assert.equal(env.elements.get('replay-progress')!.value, '1')
  env.docObj.activeElement = null

  replay.stop()

  currentView = 'reviews'
  localStorage.setItem('moew-local-reviews', JSON.stringify([
    { id: 'local-1', title: '较早的多轮练习', createdAt: 1000, answer: '珠宝', marks: [], records: [{ answer: '彩虹', marks: [] }] },
    { id: 'local-2', title: '无关练习', createdAt: 5000, answer: '苹果', marks: [] },
  ]))
  env.elements.get('review-source')!.value = 'all'
  env.elements.get('review-search')!.value = ' 彩虹 '
  const titles = () => env.elements.get('review-list')!.children.map(row => row.children[0].children[0].textContent)
  await replay.loadReviews()
  assert.equal(historyRequests[0].get('q'), '彩虹')
  assert.equal(historyRequests[0].get('searchFields'), 'title-answer')
  assert.equal(historyRequests[0].get('history'), '1')
  assert.deepEqual(titles(), ['云端较新', '较早的多轮练习'])
  await replay.loadReviews(false)
  assert.equal(historyRequests[1].get('offset'), '1')
  assert.equal(env.elements.get('review-retry')!.hidden, false)
  assert.deepEqual(titles(), ['云端较新', '较早的多轮练习'])
  historyPageStatus = 200
  env.elements.get('review-retry')!.click()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(historyRequests[2].get('q'), '彩虹')
  assert.equal(historyRequests[2].get('offset'), '1')
  assert.deepEqual(titles(), ['云端较新', '云端较早', '较早的多轮练习'])
  assert.equal(env.elements.get('review-retry')!.hidden, true)
  assert.equal(env.elements.get('review-more')!.hidden, true)
  assert.equal(env.elements.get('review-count')!.textContent, '已加载 3 / 3')
  const olderCloudActions = env.elements.get('review-list')!.children[1].children[1].children
  olderCloudActions.find(action => action.textContent === '收藏并置顶')!.click()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(favorited, true)
  assert.deepEqual(titles(), ['云端较早', '较早的多轮练习'])
  env.elements.get('review-favorites')!.checked = true
  env.elements.get('review-period')!.value = 'month'
  await replay.loadReviews()
  assert.equal(historyRequests.at(-1)?.get('favorite'), 'only')
  assert.equal(historyRequests.at(-1)?.get('period'), 'month')
  assert.deepEqual(titles(), ['云端较早'])
})

// ---------------------------------------------------------------------------
// Regression tests for LiveStrokeBuffer & DrawingCanvas parity/edge cases
// ---------------------------------------------------------------------------

function diffPixelStats(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let diffPixels = 0
  let maxChannelDiff = 0
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(
      Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]),
      Math.abs(a[i + 3] - b[i + 3]),
    )
    if (d > 0) {
      diffPixels++
      if (d > maxChannelDiff) maxChannelDiff = d
    }
  }
  return { diffPixels, maxChannelDiff }
}

test('round and fine previews only copy the active stroke region and clear reused buffers', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const width = 240
  const height = 180
  function makeContext() {
    const canvas = env.docObj.createElement('canvas') as MockCanvas
    canvas.width = width
    canvas.height = height
    return canvas.getContext('2d')!
  }

  const target = makeContext()
  const buffer = new LiveStrokeBuffer()
  for (const brush of ['round', 'fine'] as const) {
    const mark: Mark = {
      id: brush, owner: '', complete: false,
      pen: { brush, color: '#33577a', width: 18, smoothing: .7 },
      points: Array.from({ length: 40 }, (_, index) => [index / 240, index % 2 ? .02 : .09, index % 3 ? 1 : .2]),
    }
    target.clearRect(0, 0, width, height)
    buffer.render(target as unknown as CanvasRenderingContext2D, mark, width)
    mark.points.push([.18, 0, 1])
    target.clearRect(0, 0, width, height)
    buffer.render(target as unknown as CanvasRenderingContext2D, mark, width)

    const targetBlit = target.drawImageCalls.at(-1)!
    const frame = (targetBlit.source as MockCanvas).ctx!
    const maxArea = width * height * .15
    assert.ok(targetBlit.sourceArea < maxArea, `${brush} preview copied ${targetBlit.sourceArea} pixels`)
    assert.ok(frame.drawImageCalls.at(-1)!.sourceArea < maxArea)
    assert.ok(frame.clearRectAreas.at(-1)! < maxArea)

    const reference = makeContext()
    new LiveStrokeBuffer().render(reference as unknown as CanvasRenderingContext2D, mark, width)
    assert.deepEqual(diffPixelStats(target.pixels!, reference.pixels!), { diffPixels: 0, maxChannelDiff: 0 })
  }
})

test('dense pressure strokes reuse completed sampling blocks and keep the unfinished tail identical', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  function makeContext() {
    const canvas = env.docObj.createElement('canvas') as MockCanvas
    canvas.width = 96
    canvas.height = 72
    return canvas.getContext('2d')!
  }
  const initial = Array.from({ length: 1803 }, (_, index): Mark['points'][number] => [
    .05 + .86 * index / 2048, .5 + .28 * Math.sin(index / 36), .5 + .45 * Math.cos(index / 15),
  ])
  let reads = 0
  const points = new Proxy(initial, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  const mark: Mark = {
    id: 'dense-pressure', owner: '', complete: false,
    pen: { brush: 'fountain', color: '#33577a', width: 3, smoothing: .7 },
    points,
  }
  const buffer = new LiveStrokeBuffer()
  const live = makeContext()
  buffer.render(live as unknown as CanvasRenderingContext2D, mark, 96)

  for (const count of [3, 4, 1, 8]) {
    for (let index = 0; index < count; index++) {
      const i = initial.length
      initial.push([.05 + .86 * i / 2048, .5 + .28 * Math.sin(i / 36), .5 + .45 * Math.cos(i / 15)])
    }
    reads = 0
    live.clearRect(0, 0, 96, 72)
    buffer.render(live as unknown as CanvasRenderingContext2D, mark, 96)
    assert.ok(reads < 40, `dense update re-read ${reads} raw points`)
    const reference = makeContext()
    drawStroke(reference as unknown as CanvasRenderingContext2D, { ...mark, points: initial }, 96)
    assert.deepEqual(diffPixelStats(live.pixels!, reference.pixels!), { diffPixels: 0, maxChannelDiff: 0 })
  }
})

test('self point echoes update authoritative ink without queuing an extra preview repaint', t => {
  const env = installDomEnv(t)
  const canvas = new MockCanvas()
  const sent: Command[] = []
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, command => {
    sent.push(command)
    return true
  })
  painter.setEnabled(true)
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 }) as unknown as { type: string })
  const begin = sent[0] as Extract<Command, { type: 'begin' }>
  painter.accept({ type: 'mark', mark: { id: begin.id, owner: 'self', pen: begin.pen, points: [begin.point], complete: false } })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 300, clientY: 160 }) as unknown as { type: string })
  env.flushRaf()
  const points = sent.find((command): command is Extract<Command, { type: 'points' }> => command.type === 'points')!
  const renders = canvas.ctx!.drawImageCalls.length
  painter.accept({ type: 'points', id: begin.id, points: points.points })
  env.flushRaf()
  assert.equal(canvas.ctx!.drawImageCalls.length, renders)
  painter.accept({ type: 'end', id: begin.id })
  env.flushRaf()
  assert.deepEqual(painter.snapshot()[0].points, [begin.point, ...points.points])
})

test('Regression: LiveStrokeBuffer resets globalAlpha=1 across marker->round and multi-frame pencil specksCommitted blits', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const w = 240
  const h = 180
  const target = env.docObj.createElement('canvas') as MockCanvas
  target.width = w
  target.height = h
  const targetCtx = target.getContext('2d', { willReadFrequently: false })!

  const live = new LiveStrokeBuffer()
  const markerMark: Mark = {
    id: 'reg-marker-1',
    owner: '',
    pen: { brush: 'marker', color: '#2783be', width: 10, opacity: 0.7, smoothing: 1 },
    points: [[0.1, 0.2, 0.8], [0.3, 0.25, 0.8], [0.5, 0.3, 0.8], [0.7, 0.35, 0.8]],
    complete: false,
  }
  live.render(targetCtx as unknown as CanvasRenderingContext2D, markerMark, 240)

  // Switch to round stroke after marker left frame.globalAlpha = 0.7 * 0.13
  targetCtx.clearRect(0, 0, w, h)
  const roundMark: Mark = {
    id: 'reg-round-1',
    owner: '',
    pen: { brush: 'round', color: '#d84543', width: 12, opacity: 1, smoothing: 1 },
    points: [[0.1, 0.5, 1]],
    complete: false,
  }
  for (const pt of [[0.3, 0.5, 1], [0.5, 0.5, 1], [0.7, 0.5, 1], [0.85, 0.5, 1]] as [number, number, number][]) {
    roundMark.points.push(pt)
    targetCtx.clearRect(0, 0, w, h)
    live.render(targetCtx as unknown as CanvasRenderingContext2D, roundMark, 240)
  }

  // Every committed -> frame blit during round must happen at globalAlpha === 1
  const roundRefCanvas = env.docObj.createElement('canvas') as MockCanvas
  roundRefCanvas.width = w
  roundRefCanvas.height = h
  const roundRefCtx = roundRefCanvas.getContext('2d')!
  drawStroke(roundRefCtx as unknown as CanvasRenderingContext2D, roundMark, 240)
  const roundDiff = diffPixelStats(targetCtx.pixels!, roundRefCtx.pixels!)
  assert.equal(roundDiff.diffPixels, 0, `round after marker should match drawStroke: ${JSON.stringify(roundDiff)}`)

  // Multi-frame pencil stroke: specksFrame must blit specksCommitted at globalAlpha === 1
  const pencilMark: Mark = {
    id: 'reg-pencil-1',
    owner: '',
    pen: { brush: 'pencil', color: '#152633', width: 10, opacity: 0.65, smoothing: 1 },
    points: [[0.1, 0.2, 0.7]],
    complete: false,
  }
  // Clear drawImage call logs on internal buffers after marker/round
  for (const c of env.createdCanvases) {
    if (c !== target && c !== roundRefCanvas && c.ctx) c.ctx.drawImageCalls.length = 0
  }
  for (const pt of [[0.2, 0.3, 0.8], [0.35, 0.4, 0.7], [0.5, 0.5, 0.9], [0.65, 0.55, 0.6], [0.8, 0.6, 0.85]] as [number, number, number][]) {
    pencilMark.points.push(pt)
    targetCtx.clearRect(0, 0, w, h)
    live.render(targetCtx as unknown as CanvasRenderingContext2D, pencilMark, 240)
  }

  // Internal offscreen buffers blitting *Committed -> *Frame must ALWAYS use globalAlpha === 1
  const internalBlits = env.createdCanvases
    .filter(c => c !== target && c !== roundRefCanvas && c.ctx)
    .flatMap(c => c.ctx!.drawImageCalls)
  assert.ok(internalBlits.length >= 4, 'Expected multiple committed->frame blits during multi-frame pencil stroke')
  for (const call of internalBlits) {
    assert.equal(call.globalAlpha, 1, `Committed buffer blit leaked globalAlpha=${call.globalAlpha}`)
  }
})

test('Regression: LiveStrokeBuffer matches one-shot & drawStroke on pressure curves (radii/taper) and smoothed pixel strokes', t => {
  const env = installDomEnv(t, { pixelBacked: true })
  const w = 240
  const h = 180

  const renderParity = (
    brush: 'round' | 'pencil' | 'pixel',
    pts: [number, number, number][],
    width = 12,
    maxAllowedOneShotDiff = 0,
    maxAllowedRefDiff = maxAllowedOneShotDiff,
  ) => {
    const incrCanvas = env.docObj.createElement('canvas') as MockCanvas
    incrCanvas.width = w
    incrCanvas.height = h
    const incrCtx = incrCanvas.getContext('2d')!
    const liveIncr = new LiveStrokeBuffer()
    const mark: Mark = {
      id: `parity-${brush}-${pts.length}`,
      owner: '',
      pen: { brush, color: '#152633', width, opacity: brush === 'pencil' ? 0.65 : 1, smoothing: 1, pressure: true },
      points: [],
      complete: false,
    }
    for (const pt of pts) {
      mark.points.push(pt)
      incrCtx.clearRect(0, 0, w, h)
      liveIncr.render(incrCtx as unknown as CanvasRenderingContext2D, mark, 240)
    }

    const oneShotCanvas = env.docObj.createElement('canvas') as MockCanvas
    oneShotCanvas.width = w
    oneShotCanvas.height = h
    const oneShotCtx = oneShotCanvas.getContext('2d')!
    const liveOneShot = new LiveStrokeBuffer()
    liveOneShot.render(oneShotCtx as unknown as CanvasRenderingContext2D, mark, 240)

    const incrState = liveIncr as unknown as { samples: { x: number; y: number; pressure: number }[]; radii: number[] }
    const oneShotState = liveOneShot as unknown as { samples: { x: number; y: number; pressure: number }[]; radii: number[] }
    assert.equal(incrState.samples.length, oneShotState.samples.length)
    assert.equal(incrState.radii.length, oneShotState.radii.length)
    let maxRadDiff = 0
    for (let i = 0; i < incrState.radii.length; i++) {
      maxRadDiff = Math.max(maxRadDiff, Math.abs(incrState.radii[i] - oneShotState.radii[i]))
    }
    assert.equal(maxRadDiff, 0, `${brush} incremental vs one-shot radii diverged: maxRadDiff=${maxRadDiff}`)

    const refCanvas = env.docObj.createElement('canvas') as MockCanvas
    refCanvas.width = w
    refCanvas.height = h
    const refCtx = refCanvas.getContext('2d')!
    drawStroke(refCtx as unknown as CanvasRenderingContext2D, mark, 240)

    const vsOneShot = diffPixelStats(incrCtx.pixels!, oneShotCtx.pixels!)
    const vsRef = diffPixelStats(incrCtx.pixels!, refCtx.pixels!)
    assert.ok(vsOneShot.diffPixels <= maxAllowedOneShotDiff, `${brush} incremental vs one-shot diff: ${JSON.stringify(vsOneShot)}`)
    assert.ok(vsRef.diffPixels <= maxAllowedRefDiff, `${brush} incremental vs drawStroke diff: ${JSON.stringify(vsRef)}`)
  }

  const pressure4: [number, number, number][] = [
    [0.1, 0.5, 0.2], [0.5, 0.5, 0.9], [0.6, 0.6, 0.2], [0.8, 0.5, 0.9],
  ]
  const pressure18: [number, number, number][] = Array.from({ length: 18 }, (_, i) => [
    0.08 + i * 0.048,
    0.5 + Math.sin(i * 0.55) * 0.25,
    0.15 + 0.8 * Math.abs(Math.cos(i * 0.7)),
  ])

  renderParity('round', pressure4, 14, 0)
  renderParity('round', pressure18, 14, 4)
  renderParity('pencil', pressure4, 12, 0, 48)
  renderParity('pencil', pressure18, 12, 8, 200)
  renderParity('pixel', [[0.1, 0.2, 1], [0.5, 0.8, 1], [0.9, 0.2, 1]], 10, 0)
  renderParity('pixel', pressure18, 10, 0)
})

test('Regression: LiveStrokeBuffer renders long marker/spray/watercolor strokes past 2000*spacing and matches translucent calligraphy', t => {
  const env = installDomEnv(t, { pixelBacked: true })

  // Long zig-zag stroke exceeding 2000 * spacing (width=4, logicalWidth=200 -> 400x300 canvas)
  const lw = 400
  const lh = 300
  const longPoints: [number, number, number][] = []
  for (let i = 0; i < 60; i++) {
    longPoints.push([i % 2 === 0 ? 0.05 : 0.95, 0.02 + (i / 59) * 0.96, 1])
  }

  for (const brush of ['marker', 'spray', 'watercolor'] as const) {
    const canvas = env.docObj.createElement('canvas') as MockCanvas
    canvas.width = lw
    canvas.height = lh
    const ctx = canvas.getContext('2d')!
    const live = new LiveStrokeBuffer()
    const mark: Mark = {
      id: `long-${brush}`,
      owner: '',
      pen: { brush, color: '#d84543', width: 4, opacity: 0.8, smoothing: 0 },
      points: [],
      complete: false,
    }
    for (const pt of longPoints) {
      mark.points.push(pt)
      ctx.clearRect(0, 0, lw, lh)
      live.render(ctx as unknown as CanvasRenderingContext2D, mark, 200)
    }

    // Count non-transparent pixels in bottom 15% of the canvas (around the final endpoint at y=0.98)
    let bottomInk = 0
    const yStart = Math.floor(lh * 0.85)
    for (let y = yStart; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        if (ctx.pixels![(y * lw + x) * 4 + 3] > 0) bottomInk++
      }
    }
    assert.ok(bottomInk > 0, `Long ${brush} stroke stopped before endpoint (bottom15% ink = ${bottomInk})`)
  }

  // Translucent calligraphy (opacity: 0.45) parity with drawStroke
  const cw = 240
  const ch = 180
  const calPoints: [number, number, number][] = Array.from({ length: 18 }, (_, i) => [
    0.1 + i * 0.045,
    0.5 + Math.sin(i * 0.5) * 0.22,
    0.35 + 0.55 * (i / 17),
  ])
  const liveCanvas = env.docObj.createElement('canvas') as MockCanvas
  liveCanvas.width = cw
  liveCanvas.height = ch
  const liveCtx = liveCanvas.getContext('2d')!
  const liveCal = new LiveStrokeBuffer()
  const calMark: Mark = {
    id: 'reg-calligraphy-translucent',
    owner: '',
    pen: { brush: 'calligraphy', color: '#2783be', width: 14, opacity: 0.45, smoothing: 1 },
    points: [],
    complete: false,
  }
  for (const pt of calPoints) {
    calMark.points.push(pt)
    liveCtx.clearRect(0, 0, cw, ch)
    liveCal.render(liveCtx as unknown as CanvasRenderingContext2D, calMark, 240)
  }

  const refCanvas = env.docObj.createElement('canvas') as MockCanvas
  refCanvas.width = cw
  refCanvas.height = ch
  const refCtx = refCanvas.getContext('2d')!
  drawStroke(refCtx as unknown as CanvasRenderingContext2D, calMark, 240)

  const calDiff = diffPixelStats(liveCtx.pixels!, refCtx.pixels!)
  assert.equal(calDiff.diffPixels, 0, `Translucent calligraphy live vs drawStroke diff: ${JSON.stringify(calDiff)}`)
})

test('Regression: DrawingCanvas online provisional setEnabled(false) emits 0 WS frames and online Shift stays consistent', async t => {
  const env = installDomEnv(t)
  const stage = new MockElement('div')
  stage.bounds = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }
  const canvas = new MockCanvas()
  stage.append(canvas)

  const sent: Command[] = []
  const painter = new DrawingCanvas(canvas as unknown as HTMLCanvasElement, cmd => {
    sent.push(cmd)
    return true
  })

  // 1. Online provisional touch cancelled via setEnabled(false) / setLocal(true) / clear() emits 0 WS cancel frames
  painter.setLocal(false)
  painter.setEnabled(true)
  env.flushRaf()

  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 31, pointerType: 'touch', clientX: 200, clientY: 200 }) as unknown as { type: string })
  assert.equal(sent.length, 0)
  painter.setEnabled(false)
  assert.equal(sent.length, 0)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(sent.length, 0, 'Provisional touch timer must be cleared on setEnabled(false)')

  painter.setEnabled(true)
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 32, pointerType: 'touch', clientX: 220, clientY: 220 }) as unknown as { type: string })
  painter.clear()
  assert.deepEqual(sent.map(c => c.type), ['clear'])
  sent.length = 0

  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 33, pointerType: 'touch', clientX: 240, clientY: 240 }) as unknown as { type: string })
  painter.setLocal(true)
  assert.equal(sent.length, 0)

  // 2. Online Shift held from start: holds intermediate flushes and emits exact 2-point straight line [p0, p_last]
  painter.setLocal(false)
  painter.setEnabled(true)
  sent.length = 0
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 41, clientX: 100, clientY: 100, shiftKey: true }) as unknown as { type: string })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'begin')

  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 41, clientX: 200, clientY: 150, shiftKey: true }) as unknown as { type: string })
  await new Promise(r => setTimeout(r, 35))
  assert.equal(sent.length, 1, 'Intermediate points must not flush while Shift straight-line mode is active')

  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 41, clientX: 400, clientY: 300, shiftKey: true }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 41, clientX: 400, clientY: 300, shiftKey: true }) as unknown as { type: string })

  assert.deepEqual(sent.map(c => c.type), ['begin', 'points', 'end'])
  const beginCmd = sent[0] as Extract<Command, { type: 'begin' }>
  const ptsCmd = sent[1] as Extract<Command, { type: 'points' }>
  assert.deepEqual(beginCmd.point.slice(0, 2), [0.125, 0.1667])
  assert.equal(ptsCmd.points.length, 1)
  assert.deepEqual(ptsCmd.points[0].slice(0, 2), [0.5, 0.5])

  // 3. Online Shift pressed AFTER points were already flushed does NOT retroactively splice local preview to 2 points
  sent.length = 0
  canvas.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 42, clientX: 80, clientY: 60, shiftKey: false }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 42, clientX: 160, clientY: 120, shiftKey: false }) as unknown as { type: string })
  await new Promise(r => setTimeout(r, 35))
  assert.ok(sent.some(c => c.type === 'points'), 'First curved point should be flushed after 20ms')

  canvas.dispatchEvent(makePointerEvent('pointermove', { pointerId: 42, clientX: 240, clientY: 180, shiftKey: true }) as unknown as { type: string })
  canvas.dispatchEvent(makePointerEvent('pointerup', { pointerId: 42, clientX: 320, clientY: 240, shiftKey: true }) as unknown as { type: string })

  const serverPoints = [
    (sent[0] as Extract<Command, { type: 'begin' }>).point,
    ...sent.filter((c): c is Extract<Command, { type: 'points' }> => c.type === 'points').flatMap(c => c.points),
  ]
  assert.ok(serverPoints.length >= 3, 'Already-flushed curve points must stay intact on server and local')
  assert.deepEqual(painter.snapshot().at(-1)?.points, serverPoints)
})
