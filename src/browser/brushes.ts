import type { Mark, Pen } from '../shared/protocol.js'

export const brushWidths: Record<Pen['brush'], number> = {
  round: 1, pencil: 0.72, marker: 1.45, watercolor: 1.75, spray: 1.85,
  glow: 1, fine: 0.28, crayon: 1.15, calligraphy: 1.25, pixel: 1, fountain: 0.85, eraser: 1, fill: 1,
}

export function penInkOpacity(pen: Pen) {
  return (pen.opacity ?? (pen.brush === 'pencil' ? 0.65 : 1)) * (pen.strength ?? 1)
}

interface Sample {
  x: number
  y: number
  pressure: number
  distance: number
}

type CanvasRegion = [x: number, y: number, width: number, height: number]

const densePointThreshold = 1800
const denseBlockSize = 8

function interpolate(start: Sample, end: Sample, amount: number): Sample {
  return {
    x: start.x + (end.x - start.x) * amount,
    y: start.y + (end.y - start.y) * amount,
    pressure: start.pressure + (end.pressure - start.pressure) * amount,
    distance: 0,
  }
}

function strokePoint([x, y, pressure]: Mark['points'][number], width: number, height: number, usePressure: boolean): Sample {
  return { x: x * width, y: y * height, pressure: usePressure ? pressure : 1, distance: 0 }
}

// 只在固定块内选取代表点，确保实时笔迹与回放使用同一采样结果。
function appendDenseBlock(raw: Sample[], point: (index: number) => Sample, from: number, end: number) {
  const first = point(from)
  const last = point(end)
  let representative: Sample | undefined
  let deviation = 0
  for (let index = from + 1; index < end; index++) {
    const candidate = point(index)
    const expected = interpolate(first, last, (index - from) / (end - from))
    const error = Math.hypot(candidate.x - expected.x, candidate.y - expected.y) +
      Math.abs(candidate.pressure - expected.pressure) * 6
    if (error > deviation) {
      deviation = error
      representative = candidate
    }
  }
  if (representative) raw.push(representative)
  raw.push(last)
}

function appendSmoothCurve(index: number, point: (index: number) => Sample, smoothing: number, append: (sample: Sample) => void) {
  const previous = point(index - 1)
  const control = point(index)
  const next = point(index + 1)
  const start = index === 1 ? previous : interpolate(previous, control, 0.5)
  const end = interpolate(control, next, 0.5)
  const curvature = Math.hypot((start.x + end.x) / 2 - control.x, (start.y + end.y) / 2 - control.y)
  const steps = curvature < 0.2 ? 2 : Math.min(16, Math.max(4, Math.ceil(Math.sqrt(curvature * 2.5))))
  for (let step = 1; step <= steps; step++) {
    const t = step / steps
    const smooth = interpolate(interpolate(start, control, t), interpolate(control, end, t), t)
    if (smoothing === 1) append(smooth)
    else {
      const sharp = t <= 0.5 ? interpolate(start, control, t * 2) : interpolate(control, end, (t - 0.5) * 2)
      append(interpolate(sharp, smooth, smoothing))
    }
  }
}

function strokeSamples(mark: Mark, width: number, height: number, dense: boolean) {
  const toSample = (point: Mark['points'][number]) => strokePoint(point, width, height, mark.pen.pressure !== false)
  const raw = dense ? [toSample(mark.points[0])] : mark.points.map(toSample)
  if (dense) {
    const readPoint = (index: number) => toSample(mark.points[index])
    for (let from = 0; from < mark.points.length - 1; from += denseBlockSize) {
      appendDenseBlock(raw, readPoint, from, Math.min(from + denseBlockSize, mark.points.length - 1))
    }
  }
  if (raw.length < 2) return raw
  const samples = [raw[0]]

  function lineTo(point: Sample) {
    const previous = samples.at(-1)!
    const length = Math.hypot(point.x - previous.x, point.y - previous.y)
    if (length < 0.05) {
      previous.pressure = point.pressure
      return
    }
    point.distance = previous.distance + length
    samples.push(point)
  }

  const smoothing = mark.pen.smoothing ?? 1
  if (!smoothing) {
    for (const point of raw.slice(1)) lineTo(point)
    return samples
  }

  const readRaw = (index: number) => raw[index]
  for (let index = 1; index < raw.length - 1; index++) appendSmoothCurve(index, readRaw, smoothing, lineTo)
  lineTo(raw.at(-1)!)
  return samples
}

function dab(path: Path2D, x: number, y: number, radius: number) {
  path.moveTo(x + radius, y)
  path.arc(x, y, radius, 0, 2 * Math.PI)
  path.closePath()
}

function inkPath(samples: Sample[], radii: number[]) {
  const path = new Path2D()
  if (samples.length === 1) {
    dab(path, samples[0].x, samples[0].y, radii[0])
    return path
  }

  const normals = samples.slice(1).map((sample, index) => {
    const dx = sample.x - samples[index].x
    const dy = sample.y - samples[index].y
    const length = Math.max(1e-6, Math.hypot(dx, dy))
    return { x: -dy / length, y: dx / length }
  })

  function ribbon(start: number, end: number) {
    const edges: { x: number; y: number }[] = []
    for (let index = start; index <= end; index++) {
      const before = normals[Math.max(start, index - 1)]
      const after = normals[Math.min(end - 1, index)]
      const projection = Math.max(1, 1 + before.x * after.x + before.y * after.y)
      const radius = radii[index] / projection
      edges.push({ x: (before.x + after.x) * radius, y: (before.y + after.y) * radius })
    }
    function edge(index: number, side: number) {
      const sample = samples[index]
      const offset = edges[index - start]
      return [sample.x + offset.x * side, sample.y + offset.y * side] as const
    }
    path.moveTo(...edge(start, 1))
    for (let index = start + 1; index <= end; index++) path.lineTo(...edge(index, 1))
    const endNormal = normals[end - 1]
    const endAngle = Math.atan2(endNormal.y, endNormal.x)
    path.arc(samples[end].x, samples[end].y, radii[end], endAngle, endAngle - Math.PI, true)
    for (let index = end - 1; index >= start; index--) path.lineTo(...edge(index, -1))
    const startNormal = normals[start]
    const startAngle = Math.atan2(-startNormal.y, -startNormal.x)
    path.arc(samples[start].x, samples[start].y, radii[start], startAngle, startAngle - Math.PI, true)
    path.closePath()
  }

  let start = 0
  for (let index = 1; index < normals.length; index++) {
    const previous = normals[index - 1]
    const current = normals[index]
    if (previous.x * current.x + previous.y * current.y < -0.4) {
      ribbon(start, index)
      start = index
    }
  }
  ribbon(start, samples.length - 1)
  return path
}

function noise(index: number, channel: number) {
  let value = Math.imul(index + 1, 374761393) ^ Math.imul(channel + 1, 668265263)
  value = Math.imul(value ^ (value >>> 13), 1274126177)
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296
}

function paperTooth(gx: number, gy: number) {
  let value = Math.imul(gx | 0, 1597334677) ^ Math.imul(gy | 0, 3812015801)
  value = Math.imul(value ^ (value >>> 15), 2246822519)
  return ((value ^ (value >>> 13)) >>> 0) / 4294967296
}

function graphite(samples: Sample[], radii: number[], scale: number) {
  const specks = [new Path2D(), new Path2D(), new Path2D()]
  const total = samples.at(-1)!.distance
  const spacing = 0.95 * scale
  let grain = 0
  let segment = 0
  do {
    const distance = grain * spacing
    while (segment < samples.length - 2 && samples[segment + 1].distance < distance) segment++
    const start = samples[segment]
    const end = samples[segment + 1] ?? start
    const t = end.distance > start.distance ? (distance - start.distance) / (end.distance - start.distance) : 0
    const point = interpolate(start, end, t)
    const radius = radii[segment] + ((radii[segment + 1] ?? radii[segment]) - radii[segment]) * t
    const particlesPerStep = Math.max(3, Math.min(8, Math.ceil(radius / (1.1 * scale))))
    for (let particle = 0; particle < particlesPerStep; particle++) {
      const seed = grain * 8 + particle
      const angle = noise(seed, 1) * 2 * Math.PI
      // 中心加权分布让铅笔芯集中且边缘自然虚化，避免硬边管状感。
      const radial = ((noise(seed, 2) + noise(seed, 5)) * 0.5) * radius
      const px = point.x + Math.cos(angle) * radial
      const py = point.y + Math.sin(angle) * radial
      const tooth = paperTooth(Math.round(px / (0.85 * scale)), Math.round(py / (0.85 * scale)))
      if (tooth > 0.36 + point.pressure * 0.56) continue
      const size = (0.22 + 0.34 * noise(seed, 3)) * scale
      const shade = Math.min(2, Math.floor(point.pressure * 1.9 + (1 - tooth) * 1.1))
      specks[shade].rect(px - size, py - size, size * 2, size * 2)
    }
    grain++
  } while (grain * spacing <= total)
  return specks
}

function paintTexture(
  ctx: CanvasRenderingContext2D,
  brush: 'marker' | 'watercolor' | 'spray' | 'crayon' | 'pixel',
  samples: Sample[],
  base: number,
  opacity: number,
  scale: number,
  complete: boolean,
) {
  const length = samples.at(-1)!.distance
  const spacingFactor = brush === 'spray' ? 0.38 : brush === 'marker' ? 0.065 : 0.095
  // 固定步长保证喷枪/水彩/马克笔在持续绘制时不发生整体颗粒跳动。
  const spacing = Math.max(1.4 * scale, base * spacingFactor)
  const maxSteps = brush === 'spray' ? 1200 : 2000
  const steps = Math.min(maxSteps, Math.max(1, Math.ceil(length / spacing) + 1))
  const particles = new Path2D()
  const pigment = new Path2D()
  let segment = 0
  for (let index = 0; index < steps; index++) {
    const distance = steps === 1 ? 0 : index * length / (steps - 1)
    while (segment < samples.length - 2 && samples[segment + 1].distance < distance) segment++
    const start = samples[segment]
    const end = samples[segment + 1] ?? start
    const progress = end.distance > start.distance ? (distance - start.distance) / (end.distance - start.distance) : 0
    const point = interpolate(start, end, progress)
    const width = base * (0.35 + 0.65 * point.pressure)

    if (brush === 'marker') {
      ctx.save()
      ctx.translate(point.x, point.y)
      ctx.rotate(-Math.PI / 6)
      ctx.beginPath()
      ctx.roundRect(-width * 0.5, -width * 0.24, width, width * 0.48, Math.min(width * 0.18, 2 * scale))
      ctx.globalAlpha = opacity * 0.13
      ctx.fill()
      ctx.restore()
    } else if (brush === 'watercolor') {
      const jitter = (noise(index, 0) - 0.5) * width * 0.12
      const radius = Math.max(1.25 * scale, width * 0.56)
      dab(particles, point.x + jitter, point.y - jitter * 0.6, radius)
      if (index % 2 === 0) dab(pigment, point.x, point.y, radius * 0.78)
    } else {
      const radius = Math.max(2 * scale, width * 0.85)
      const dotRadius = Math.min(1.6 * scale, Math.max(0.7 * scale, width * 0.07))
      for (let particle = 0; particle < 9; particle++) {
        const seed = index * 9 + particle
        const angle = noise(seed, 0) * 2 * Math.PI
        const distance = noise(seed, 1) ** 2 * radius
        dab(particles, point.x + Math.cos(angle) * distance, point.y + Math.sin(angle) * distance, dotRadius)
      }
    }
  }
  if (brush === 'watercolor') {
    if (complete) {
      ctx.shadowBlur = Math.min(16 * scale, base * 0.28)
      ctx.shadowColor = ctx.fillStyle as string
    }
    ctx.globalAlpha = opacity * 0.22
    ctx.fill(particles)
    ctx.shadowBlur = 0
    ctx.globalAlpha = opacity * 0.15
    ctx.fill(pigment)
  } else if (brush === 'spray') {
    ctx.globalAlpha = opacity * 0.44
    ctx.fill(particles)
  } else if (brush === 'crayon') {
    const grain = new Path2D()
    for (const [index, point] of samples.entries()) {
      const radius = Math.max(1.2 * scale, base * 0.54 * (0.52 + 0.48 * point.pressure))
      const count = 8
      for (let g = 0; g < count; g++) {
        const seed = index * count + g
        const angle = noise(seed, 0) * Math.PI * 2
        const dist = (noise(seed, 1) ** 0.75) * radius
        const dotR = Math.max(0.65 * scale, radius * (0.18 + 0.22 * noise(seed, 2)))
        dab(grain, point.x + Math.cos(angle) * dist, point.y + Math.sin(angle) * dist, dotR)
      }
    }
    ctx.globalAlpha = opacity * 0.54
    ctx.fill(grain)
  } else if (brush === 'pixel') {
    const cell = Math.max(2 * scale, base * 0.85)
    ctx.globalAlpha = opacity
    let lastKey = ''
    for (const point of samples) {
      const gx = Math.floor(point.x / cell) * cell
      const gy = Math.floor(point.y / cell) * cell
      const key = `${gx},${gy}`
      if (key === lastKey) continue
      lastKey = key
      ctx.fillRect(gx, gy, cell, cell)
    }
  }
}

export function drawStroke(ctx: CanvasRenderingContext2D, mark: Mark, logicalWidth = 800) {
  if (!mark.points.length || mark.pen.brush === 'fill') return
  const opacity = penInkOpacity(mark.pen)
  if (opacity === 0) return
  const { width, height } = ctx.canvas
  const { brush, color } = mark.pen
  const scale = width / logicalWidth
  const dense = mark.points.length > densePointThreshold
  const samples = strokeSamples(mark, width, height, dense)
  const total = samples.at(-1)!.distance
  const widthScale = brushWidths[brush]
  const base = mark.pen.width * scale * widthScale
  const respondsToPressure = mark.pen.pressure !== false
  const taperLength = Math.min(total * 0.24, 18 * scale, base * 1.8)
  if (taperLength > 0 && respondsToPressure && brush !== 'eraser') {
    const thresholds = mark.complete ? [taperLength, total - taperLength] : [taperLength]
    for (const distance of thresholds) {
      const nextIndex = samples.findIndex(sample => sample.distance > distance)
      if (nextIndex < 1) continue
      const previous = samples[nextIndex - 1]
      if (distance - previous.distance < 0.01) continue
      const next = samples[nextIndex]
      const point = interpolate(previous, next, (distance - previous.distance) / (next.distance - previous.distance))
      samples.splice(nextIndex, 0, { ...point, distance })
    }
  }
  const endDistance = mark.complete ? total : Infinity
  const radii = samples.map(sample => sampleRadius(sample, base, scale, taperLength, respondsToPressure, brush, endDistance))

  ctx.save()
  ctx.globalCompositeOperation = brush === 'eraser' ? 'destination-out' : 'source-over'
  ctx.fillStyle = color
  if (brush === 'marker' || brush === 'watercolor' || brush === 'spray' || brush === 'crayon' || brush === 'pixel') {
    paintTexture(ctx, brush, samples, base, opacity, scale, mark.complete)
    ctx.restore()
    return
  }
  if (brush === 'calligraphy') {
    ctx.globalAlpha = opacity
    const nibAngle = -Math.PI / 4
    const cosN = Math.cos(nibAngle)
    const sinN = Math.sin(nibAngle)
    const stepSize = Math.max(1.2 * scale, 2 * scale)
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]
      const prev = samples[Math.max(0, i - 1)]
      const next = samples[Math.min(samples.length - 1, i + 1)]
      const dx = next.x - prev.x
      const dy = next.y - prev.y
      const len = Math.hypot(dx, dy)
      const dirFactor = len > 0.01 ? Math.abs((dx / len) * cosN + (dy / len) * sinN) : 0.65
      const rMajor = radii[i] * (0.55 + 0.75 * (1 - dirFactor * 0.65))
      const rMinor = Math.max(0.45 * scale, rMajor * 0.32)
      const segLen = i > 0 ? Math.hypot(s.x - prev.x, s.y - prev.y) : 0
      const steps = segLen > stepSize ? Math.min(24, Math.ceil(segLen / stepSize)) : 1
      for (let step = 1; step <= steps; step++) {
        const t = steps === 1 ? 1 : step / steps
        const px = prev.x + (s.x - prev.x) * t
        const py = prev.y + (s.y - prev.y) * t
        ctx.beginPath()
        ctx.ellipse(px, py, rMajor, rMinor, nibAngle, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    ctx.restore()
    return
  }
  const body = inkPath(samples, radii)
  if (brush === 'pencil') {
    ctx.globalAlpha = opacity * 0.16
    ctx.fill(body)
    ctx.globalAlpha = opacity * 0.24
    ctx.fill(inkPath(samples, radii.map(radius => radius * 0.55)))
    const layers = graphite(samples, radii, scale)
    for (const [index, layer] of layers.entries()) {
      ctx.globalAlpha = opacity * [0.22, 0.46, 0.78][index]
      ctx.fill(layer)
    }
  } else if (brush === 'glow') {
    ctx.globalAlpha = opacity * 0.28
    if (mark.complete) {
      ctx.shadowColor = color
      ctx.shadowBlur = Math.min(45 * scale, Math.max(5 * scale, base * 1.25))
    }
    ctx.fill(body)
    ctx.shadowBlur = 0
    ctx.globalAlpha = opacity * 0.82
    ctx.fill(body)
    ctx.fillStyle = '#ffffff'
    ctx.globalAlpha = opacity * 0.73
    ctx.fill(inkPath(samples, radii.map(radius => radius * 0.38)))
  } else {
    ctx.globalAlpha = opacity
    ctx.fill(body)
  }
  ctx.restore()
}

function createBuffer(width: number, height: number): CanvasRenderingContext2D {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: false })
  if (!ctx) throw new Error('浏览器无法初始化笔刷缓冲')
  return ctx
}

function sampleRadius(
  sample: Sample,
  base: number,
  scale: number,
  taperLength: number,
  respondsToPressure: boolean,
  brush: Pen['brush'],
  endDistance = Infinity,
) {
  if (!respondsToPressure) return Math.max(0.30 * scale, base / 2)
  const fountain = brush === 'fountain'
  // 钢笔在轻触时留下细线，按重后柔性笔尖逐渐张开。
  const pressure = fountain ? 0.08 + 0.92 * sample.pressure ** 1.4 : 0.13 + 0.87 * sample.pressure ** 0.82
  let taper = 1
  if (taperLength > 0 && brush !== 'eraser') {
    const progress = Math.min(1, sample.distance / taperLength, (endDistance - sample.distance) / taperLength)
    taper = fountain ? 0.46 + 0.54 * progress : 0.68 + 0.32 * progress
  }
  return Math.max(0.30 * scale, base * pressure * taper / 2)
}

function drawCalligraphySegment(
  ctx: CanvasRenderingContext2D,
  samples: Sample[],
  radii: number[],
  from: number,
  to: number,
  scale: number,
) {
  const nibAngle = -Math.PI / 4
  const cosN = Math.cos(nibAngle)
  const sinN = Math.sin(nibAngle)
  const stepSize = Math.max(1.2 * scale, 2 * scale)
  for (let i = from; i <= to; i++) {
    const s = samples[i]
    const prev = samples[Math.max(0, i - 1)]
    const next = samples[Math.min(samples.length - 1, i + 1)]
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    const len = Math.hypot(dx, dy)
    const dirFactor = len > 0.01 ? Math.abs((dx / len) * cosN + (dy / len) * sinN) : 0.65
    const rMajor = radii[i] * (0.55 + 0.75 * (1 - dirFactor * 0.65))
    const rMinor = Math.max(0.45 * scale, rMajor * 0.32)
    const segLen = i > 0 ? Math.hypot(s.x - prev.x, s.y - prev.y) : 0
    const steps = segLen > stepSize ? Math.min(24, Math.ceil(segLen / stepSize)) : 1
    for (let step = 1; step <= steps; step++) {
      const t = steps === 1 ? 1 : step / steps
      const px = prev.x + (s.x - prev.x) * t
      const py = prev.y + (s.y - prev.y) * t
      ctx.beginPath()
      ctx.ellipse(px, py, rMajor, rMinor, nibAngle, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}

/**
 * Incremental live-stroke renderer for active gestures.
 * Processes newly added raw points in O(1) per frame, caches finalized
 * Bezier segments/particles into GPU-backed offscreen buffers at full alpha,
 * and composites onto the target display context with zero double-alpha seams.
 */
export class LiveStrokeBuffer {
  private markId: string | undefined
  private width = 0
  private height = 0
  private dense = false
  private rawCount = 0
  private inkBounds: { minX: number; minY: number; maxX: number; maxY: number } | undefined
  private stableRawCount = 0
  private denseBlockEnd = 0
  private readonly denseRaw: Sample[] = []
  private readonly samples: Sample[] = []
  private radii: number[] = []
  private tailStartSampleIdx = 0
  private tailPrevPressure = 1
  private taperSplitInserted = false
  private committedSampleEnd = 0
  private committedStep = 0
  private stepSegment = 0
  private committedGrain = 0
  private grainSegment = 0
  private committedCrayon = 0
  private committedCalligraphy = 0
  private pixelCursor = 0
  private readonly pixelKeys = new Set<string>()
  private committed: CanvasRenderingContext2D | undefined
  private frame: CanvasRenderingContext2D | undefined
  private auxCommitted: CanvasRenderingContext2D | undefined
  private auxFrame: CanvasRenderingContext2D | undefined
  private specksCommitted: CanvasRenderingContext2D | undefined
  private specksFrame: CanvasRenderingContext2D | undefined

  release() {
    for (const context of [this.committed, this.frame, this.auxCommitted, this.auxFrame, this.specksCommitted, this.specksFrame]) {
      if (context) context.canvas.width = 0
    }
    this.committed = undefined
    this.frame = undefined
    this.auxCommitted = undefined
    this.auxFrame = undefined
    this.specksCommitted = undefined
    this.specksFrame = undefined
    this.width = 0
    this.height = 0
    this.reset()
  }

  reset() {
    this.markId = undefined
    this.dense = false
    this.rawCount = 0
    this.inkBounds = undefined
    this.stableRawCount = 0
    this.denseBlockEnd = 0
    this.denseRaw.length = 0
    this.samples.length = 0
    this.radii.length = 0
    this.tailStartSampleIdx = 0
    this.tailPrevPressure = 1
    this.taperSplitInserted = false
    this.committedSampleEnd = 0
    this.committedStep = 0
    this.stepSegment = 0
    this.committedGrain = 0
    this.grainSegment = 0
    this.committedCrayon = 0
    this.committedCalligraphy = 0
    this.pixelCursor = 0
    this.pixelKeys.clear()
    if (this.committed) {
      this.committed.globalAlpha = 1
      this.committed.clearRect(0, 0, this.width, this.height)
    }
    if (this.frame) {
      this.frame.globalAlpha = 1
      this.frame.clearRect(0, 0, this.width, this.height)
    }
    if (this.auxCommitted) {
      this.auxCommitted.globalAlpha = 1
      this.auxCommitted.clearRect(0, 0, this.width, this.height)
    }
    if (this.auxFrame) {
      this.auxFrame.globalAlpha = 1
      this.auxFrame.clearRect(0, 0, this.width, this.height)
    }
    if (this.specksCommitted) {
      this.specksCommitted.globalAlpha = 1
      this.specksCommitted.clearRect(0, 0, this.width, this.height)
    }
    if (this.specksFrame) {
      this.specksFrame.globalAlpha = 1
      this.specksFrame.clearRect(0, 0, this.width, this.height)
    }
  }

  private ensureBuffers(width: number, height: number, brush: Pen['brush']) {
    if (this.width !== width || this.height !== height) {
      this.reset()
      this.width = width
      this.height = height
      this.committed = undefined
      this.frame = undefined
      this.auxCommitted = undefined
      this.auxFrame = undefined
      this.specksCommitted = undefined
      this.specksFrame = undefined
    }
    this.committed ??= createBuffer(width, height)
    this.frame ??= createBuffer(width, height)
    if (brush === 'watercolor' || brush === 'pencil' || brush === 'glow') {
      this.auxCommitted ??= createBuffer(width, height)
      this.auxFrame ??= createBuffer(width, height)
    }
    if (brush === 'pencil') {
      this.specksCommitted ??= createBuffer(width, height)
      this.specksFrame ??= createBuffer(width, height)
    }
  }

  private appendSample(point: Sample) {
    const previous = this.samples.at(-1)!
    const length = Math.hypot(point.x - previous.x, point.y - previous.y)
    if (length < 0.05) {
      previous.pressure = point.pressure
      return
    }
    point.distance = previous.distance + length
    this.samples.push(point)
  }

  private extendInkBounds(points: Mark['points']) {
    const [x, y] = points[this.rawCount]
    const bounds = this.inkBounds ??= { minX: x, minY: y, maxX: x, maxY: y }
    for (let index = this.rawCount; index < points.length; index++) {
      const [px, py] = points[index]
      bounds.minX = Math.min(bounds.minX, px)
      bounds.minY = Math.min(bounds.minY, py)
      bounds.maxX = Math.max(bounds.maxX, px)
      bounds.maxY = Math.max(bounds.maxY, py)
    }
  }

  private inkRegion(width: number, height: number, base: number, scale: number): CanvasRegion | undefined {
    if (!this.inkBounds) return
    const { minX, minY, maxX, maxY } = this.inkBounds
    // 平滑点始终在原始坐标范围内。为墨迹轮廓的连接、圆头和抗锯齿留出余量。
    const padding = Math.max(0.6 * scale, base) + 2
    const left = Math.max(0, Math.floor(minX * width - padding))
    const top = Math.max(0, Math.floor(minY * height - padding))
    const right = Math.min(width, Math.ceil(maxX * width + padding))
    const bottom = Math.min(height, Math.ceil(maxY * height + padding))
    return [left, top, right - left, bottom - top]
  }

  private syncSamples(mark: Mark, width: number, height: number) {
    const totalPoints = mark.points.length
    const dense = totalPoints > densePointThreshold
    if (this.markId !== mark.id || this.dense !== dense || totalPoints < this.rawCount) {
      this.reset()
      this.markId = mark.id
      this.dense = dense
    }
    if (totalPoints === this.rawCount) return
    if (mark.pen.brush === 'round' || mark.pen.brush === 'fine') this.extendInkBounds(mark.points)

    const toSample = (index: number) => strokePoint(mark.points[index], width, height, mark.pen.pressure !== false)
    let readRaw = toSample
    let stableCount = totalPoints
    let rawLength = totalPoints
    if (dense) {
      if (!this.denseRaw.length) this.denseRaw.push(toSample(0))
      while (this.denseBlockEnd + denseBlockSize < totalPoints) {
        const end = this.denseBlockEnd + denseBlockSize
        appendDenseBlock(this.denseRaw, toSample, this.denseBlockEnd, end)
        this.denseBlockEnd = end
      }
      const tail: Sample[] = []
      if (this.denseBlockEnd < totalPoints - 1) {
        appendDenseBlock(tail, toSample, this.denseBlockEnd, totalPoints - 1)
      }
      stableCount = this.denseRaw.length
      rawLength = stableCount + tail.length
      readRaw = index => ({ ...(index < stableCount ? this.denseRaw[index] : tail[index - stableCount]) })
    }

    if (this.rawCount === 0) {
      this.samples.push(readRaw(0))
      this.tailStartSampleIdx = 1
      this.tailPrevPressure = this.samples[0].pressure
    }

    // 末段的代表点和贝塞尔曲线会随输入变化，先还原到上一个稳定采样点。
    this.samples.length = this.tailStartSampleIdx
    this.samples.at(-1)!.pressure = this.tailPrevPressure
    const smoothing = mark.pen.smoothing ?? 1
    const lookahead = smoothing ? 1 : 0
    const append = (sample: Sample) => this.appendSample(sample)
    const sampleInput = (index: number) => {
      if (smoothing) appendSmoothCurve(index, readRaw, smoothing, append)
      else append(readRaw(index))
    }
    for (let index = Math.max(1, this.stableRawCount - lookahead); index < stableCount - lookahead; index++) {
      sampleInput(index)
    }

    this.tailStartSampleIdx = this.samples.length
    this.tailPrevPressure = this.samples.at(-1)!.pressure
    for (let index = Math.max(1, stableCount - lookahead); index < rawLength - lookahead; index++) {
      sampleInput(index)
    }
    if (smoothing && rawLength > 1) append(readRaw(rawLength - 1))
    this.stableRawCount = stableCount
    this.rawCount = totalPoints
  }

  render(target: CanvasRenderingContext2D, mark: Mark, logicalWidth = 800) {
    if (!mark.points.length || mark.pen.brush === 'fill') return
    const opacity = penInkOpacity(mark.pen)
    if (opacity === 0) return
    const { width, height } = target.canvas
    const { brush, color } = mark.pen
    const scale = width / logicalWidth
    const prevTailStartSampleIdx = this.tailStartSampleIdx
    this.ensureBuffers(width, height, brush)
    this.syncSamples(mark, width, height)
    if (!this.samples.length) return

    const total = this.samples.at(-1)!.distance
    const widthScale = brushWidths[brush]
    const base = mark.pen.width * scale * widthScale
    const respondsToPressure = mark.pen.pressure !== false
    const maxTaper = respondsToPressure && brush !== 'eraser' ? Math.min(18 * scale, base * 1.8) : 0
    const taperLength = Math.min(total * 0.24, maxTaper)
    const taperLocked = maxTaper === 0 || total >= maxTaper / 0.24

    if (taperLocked && !this.taperSplitInserted && maxTaper > 0) {
      const nextIndex = this.samples.findIndex(sample => sample.distance > maxTaper)
      if (nextIndex >= 1 && nextIndex < this.tailStartSampleIdx) {
        this.taperSplitInserted = true
        const previous = this.samples[nextIndex - 1]
        if (maxTaper - previous.distance >= 0.01) {
          const next = this.samples[nextIndex]
          const split = interpolate(previous, next, (maxTaper - previous.distance) / (next.distance - previous.distance))
          this.samples.splice(nextIndex, 0, { ...split, distance: maxTaper })
          if (nextIndex <= this.tailStartSampleIdx) this.tailStartSampleIdx++
          if (nextIndex < this.pixelCursor) this.pixelCursor++
        }
        this.radii.length = 0
      }
    }

    if (!taperLocked) {
      this.radii.length = 0
      for (let i = 0; i < this.samples.length; i++) {
        this.radii.push(sampleRadius(this.samples[i], base, scale, taperLength, respondsToPressure, brush))
      }
    } else {
      const keepLen = Math.max(0, prevTailStartSampleIdx - 1)
      if (this.radii.length > keepLen) this.radii.length = keepLen
      while (this.radii.length < this.samples.length) {
        this.radii.push(sampleRadius(this.samples[this.radii.length], base, scale, maxTaper, respondsToPressure, brush))
      }
    }

    const safeEnd = taperLocked ? Math.max(0, this.tailStartSampleIdx - 1) : 0
    const committed = this.committed!
    const frame = this.frame!

    target.save()
    if (brush === 'pixel') {
      const cell = Math.max(2 * scale, base * 0.85)
      const pixelCommitEnd = this.tailStartSampleIdx
      if (this.pixelCursor < pixelCommitEnd) {
        committed.fillStyle = color
        committed.globalAlpha = 1
        while (this.pixelCursor < pixelCommitEnd) {
          const point = this.samples[this.pixelCursor++]
          const gx = Math.floor(point.x / cell) * cell
          const gy = Math.floor(point.y / cell) * cell
          const key = `${gx},${gy}`
          if (this.pixelKeys.has(key)) continue
          this.pixelKeys.add(key)
          committed.fillRect(gx, gy, cell, cell)
        }
      }
      frame.clearRect(0, 0, width, height)
      frame.globalAlpha = 1
      if (this.pixelCursor > 0) frame.drawImage(committed.canvas, 0, 0)
      if (this.pixelCursor < this.samples.length) {
        frame.fillStyle = color
        frame.globalAlpha = 1
        const tailKeys = new Set<string>()
        for (let i = this.pixelCursor; i < this.samples.length; i++) {
          const point = this.samples[i]
          const gx = Math.floor(point.x / cell) * cell
          const gy = Math.floor(point.y / cell) * cell
          const key = `${gx},${gy}`
          if (this.pixelKeys.has(key) || tailKeys.has(key)) continue
          tailKeys.add(key)
          frame.fillRect(gx, gy, cell, cell)
        }
      }
      target.globalAlpha = opacity
      target.drawImage(frame.canvas, 0, 0)
      target.restore()
      return
    }

    if (brush === 'marker' || brush === 'watercolor' || brush === 'spray') {
      const spacingFactor = brush === 'spray' ? 0.38 : brush === 'marker' ? 0.065 : 0.095
      const spacing = Math.max(1.4 * scale, base * spacingFactor)
      const committedDist = safeEnd > 0 ? this.samples[safeEnd].distance : -1
      const stepSample = (index: number, segStart: number) => {
        const distance = index * spacing
        let seg = segStart
        while (seg < this.samples.length - 2 && this.samples[seg + 1].distance < distance) seg++
        const start = this.samples[seg]
        const end = this.samples[seg + 1] ?? start
        const progress = end.distance > start.distance ? (distance - start.distance) / (end.distance - start.distance) : 0
        const point = interpolate(start, end, progress)
        return { point, width: base * (0.35 + 0.65 * point.pressure), seg }
      }

      if (brush === 'marker') {
        committed.fillStyle = color
        committed.globalAlpha = opacity * 0.13
        while (this.committedStep * spacing <= committedDist) {
          const { point, width: w, seg } = stepSample(this.committedStep, this.stepSegment)
          this.stepSegment = seg
          committed.save()
          committed.translate(point.x, point.y)
          committed.rotate(-Math.PI / 6)
          committed.beginPath()
          committed.roundRect(-w * 0.5, -w * 0.24, w, w * 0.48, Math.min(w * 0.18, 2 * scale))
          committed.fill()
          committed.restore()
          this.committedStep++
        }
        frame.clearRect(0, 0, width, height)
        frame.globalAlpha = 1
        if (this.committedStep > 0) frame.drawImage(committed.canvas, 0, 0)
        frame.fillStyle = color
        frame.globalAlpha = opacity * 0.13
        let seg = this.stepSegment
        for (let idx = this.committedStep; idx * spacing <= total; idx++) {
          const res = stepSample(idx, seg)
          seg = res.seg
          frame.save()
          frame.translate(res.point.x, res.point.y)
          frame.rotate(-Math.PI / 6)
          frame.beginPath()
          frame.roundRect(-res.width * 0.5, -res.width * 0.24, res.width, res.width * 0.48, Math.min(res.width * 0.18, 2 * scale))
          frame.fill()
          frame.restore()
        }
        target.globalAlpha = 1
        target.drawImage(frame.canvas, 0, 0)
        target.restore()
        return
      }

      if (brush === 'spray') {
        if (committedDist >= 0 && this.committedStep * spacing <= committedDist) {
          const path = new Path2D()
          while (this.committedStep * spacing <= committedDist) {
            const { point, width: w, seg } = stepSample(this.committedStep, this.stepSegment)
            this.stepSegment = seg
            const radius = Math.max(2 * scale, w * 0.85)
            const dotRadius = Math.min(1.6 * scale, Math.max(0.7 * scale, w * 0.07))
            for (let particle = 0; particle < 9; particle++) {
              const seed = this.committedStep * 9 + particle
              const angle = noise(seed, 0) * 2 * Math.PI
              const distance = noise(seed, 1) ** 2 * radius
              dab(path, point.x + Math.cos(angle) * distance, point.y + Math.sin(angle) * distance, dotRadius)
            }
            this.committedStep++
          }
          committed.fillStyle = color
          committed.globalAlpha = 1
          committed.fill(path)
        }
        frame.clearRect(0, 0, width, height)
        frame.globalAlpha = 1
        if (this.committedStep > 0) frame.drawImage(committed.canvas, 0, 0)
        const tail = new Path2D()
        let seg = this.stepSegment
        let hasTail = false
        for (let idx = this.committedStep; idx * spacing <= total; idx++) {
          hasTail = true
          const res = stepSample(idx, seg)
          seg = res.seg
          const radius = Math.max(2 * scale, res.width * 0.85)
          const dotRadius = Math.min(1.6 * scale, Math.max(0.7 * scale, res.width * 0.07))
          for (let particle = 0; particle < 9; particle++) {
            const seed = idx * 9 + particle
            const angle = noise(seed, 0) * 2 * Math.PI
            const distance = noise(seed, 1) ** 2 * radius
            dab(tail, res.point.x + Math.cos(angle) * distance, res.point.y + Math.sin(angle) * distance, dotRadius)
          }
        }
        if (hasTail) {
          frame.fillStyle = color
          frame.globalAlpha = 1
          frame.fill(tail)
        }
        target.globalAlpha = opacity * 0.44
        target.drawImage(frame.canvas, 0, 0)
        target.restore()
        return
      }

      // watercolor
      const auxCommitted = this.auxCommitted!
      const auxFrame = this.auxFrame!
      if (committedDist >= 0 && this.committedStep * spacing <= committedDist) {
        const particles = new Path2D()
        const pigment = new Path2D()
        let hasPigment = false
        while (this.committedStep * spacing <= committedDist) {
          const { point, width: w, seg } = stepSample(this.committedStep, this.stepSegment)
          this.stepSegment = seg
          const jitter = (noise(this.committedStep, 0) - 0.5) * w * 0.12
          const radius = Math.max(1.25 * scale, w * 0.56)
          dab(particles, point.x + jitter, point.y - jitter * 0.6, radius)
          if (this.committedStep % 2 === 0) {
            hasPigment = true
            dab(pigment, point.x, point.y, radius * 0.78)
          }
          this.committedStep++
        }
        committed.fillStyle = color
        committed.globalAlpha = 1
        committed.fill(particles)
        if (hasPigment) {
          auxCommitted.fillStyle = color
          auxCommitted.globalAlpha = 1
          auxCommitted.fill(pigment)
        }
      }
      frame.clearRect(0, 0, width, height)
      auxFrame.clearRect(0, 0, width, height)
      frame.globalAlpha = 1
      auxFrame.globalAlpha = 1
      if (this.committedStep > 0) {
        frame.drawImage(committed.canvas, 0, 0)
        auxFrame.drawImage(auxCommitted.canvas, 0, 0)
      }
      const tailParticles = new Path2D()
      const tailPigment = new Path2D()
      let seg = this.stepSegment
      let hasTailParticles = false
      let hasTailPigment = false
      for (let idx = this.committedStep; idx * spacing <= total; idx++) {
        hasTailParticles = true
        const res = stepSample(idx, seg)
        seg = res.seg
        const jitter = (noise(idx, 0) - 0.5) * res.width * 0.12
        const radius = Math.max(1.25 * scale, res.width * 0.56)
        dab(tailParticles, res.point.x + jitter, res.point.y - jitter * 0.6, radius)
        if (idx % 2 === 0) {
          hasTailPigment = true
          dab(tailPigment, res.point.x, res.point.y, radius * 0.78)
        }
      }
      if (hasTailParticles) {
        frame.fillStyle = color
        frame.globalAlpha = 1
        frame.fill(tailParticles)
      }
      if (hasTailPigment) {
        auxFrame.fillStyle = color
        auxFrame.globalAlpha = 1
        auxFrame.fill(tailPigment)
      }
      target.globalAlpha = opacity * 0.22
      target.drawImage(frame.canvas, 0, 0)
      target.globalAlpha = opacity * 0.15
      target.drawImage(auxFrame.canvas, 0, 0)
      target.restore()
      return
    }

    if (brush === 'crayon') {
      if (safeEnd > this.committedCrayon) {
        const grain = new Path2D()
        for (let idx = this.committedCrayon; idx < safeEnd; idx++) {
          const point = this.samples[idx]
          const radius = Math.max(1.2 * scale, base * 0.54 * (0.52 + 0.48 * point.pressure))
          for (let g = 0; g < 8; g++) {
            const seed = idx * 8 + g
            const angle = noise(seed, 0) * Math.PI * 2
            const dist = (noise(seed, 1) ** 0.75) * radius
            const dotR = Math.max(0.65 * scale, radius * (0.18 + 0.22 * noise(seed, 2)))
            dab(grain, point.x + Math.cos(angle) * dist, point.y + Math.sin(angle) * dist, dotR)
          }
        }
        committed.fillStyle = color
        committed.globalAlpha = 1
        committed.fill(grain)
        this.committedCrayon = safeEnd
      }
      frame.clearRect(0, 0, width, height)
      frame.globalAlpha = 1
      if (this.committedCrayon > 0) frame.drawImage(committed.canvas, 0, 0)
      const tail = new Path2D()
      for (let idx = this.committedCrayon; idx < this.samples.length; idx++) {
        const point = this.samples[idx]
        const radius = Math.max(1.2 * scale, base * 0.54 * (0.52 + 0.48 * point.pressure))
        for (let g = 0; g < 8; g++) {
          const seed = idx * 8 + g
          const angle = noise(seed, 0) * Math.PI * 2
          const dist = (noise(seed, 1) ** 0.75) * radius
          const dotR = Math.max(0.65 * scale, radius * (0.18 + 0.22 * noise(seed, 2)))
          dab(tail, point.x + Math.cos(angle) * dist, point.y + Math.sin(angle) * dist, dotR)
        }
      }
      frame.fillStyle = color
      frame.globalAlpha = 1
      frame.fill(tail)
      target.globalAlpha = opacity * 0.54
      target.drawImage(frame.canvas, 0, 0)
      target.restore()
      return
    }

    if (brush === 'calligraphy') {
      if (safeEnd > this.committedCalligraphy) {
        committed.fillStyle = color
        committed.globalAlpha = opacity
        drawCalligraphySegment(committed, this.samples, this.radii, this.committedCalligraphy, safeEnd - 1, scale)
        this.committedCalligraphy = safeEnd
      }
      frame.clearRect(0, 0, width, height)
      frame.globalAlpha = 1
      if (this.committedCalligraphy > 0) frame.drawImage(committed.canvas, 0, 0)
      frame.fillStyle = color
      frame.globalAlpha = opacity
      drawCalligraphySegment(frame, this.samples, this.radii, this.committedCalligraphy, this.samples.length - 1, scale)
      target.globalAlpha = 1
      target.drawImage(frame.canvas, 0, 0)
      target.restore()
      return
    }

    // 连续墨迹笔刷（圆笔、针管笔、钢笔、橡皮、发光笔和铅笔）。
    if (safeEnd > this.committedSampleEnd) {
      const from = Math.max(0, this.committedSampleEnd - 1)
      const sliceSamples = this.samples.slice(from, safeEnd + 1)
      const sliceRadii = this.radii.slice(from, safeEnd + 1)
      committed.fillStyle = brush === 'eraser' ? '#000000' : color
      committed.globalAlpha = 1
      committed.fill(inkPath(sliceSamples, sliceRadii))
      if (brush === 'glow') {
        const aux = this.auxCommitted!
        aux.fillStyle = '#ffffff'
        aux.globalAlpha = 1
        aux.fill(inkPath(sliceSamples, sliceRadii.map(r => r * 0.38)))
      } else if (brush === 'pencil') {
        const aux = this.auxCommitted!
        aux.fillStyle = color
        aux.globalAlpha = 1
        aux.fill(inkPath(sliceSamples, sliceRadii.map(r => r * 0.55)))
      }
      this.committedSampleEnd = safeEnd
    }

    const tailFrom = Math.max(0, this.committedSampleEnd - 1)
    const tailSamples = this.samples.slice(tailFrom)
    const tailRadii = this.radii.slice(tailFrom)

    const region = this.inkRegion(width, height, base, scale)
    const clearRegion: CanvasRegion = region ?? [0, 0, width, height]
    frame.clearRect(...clearRegion)
    frame.globalAlpha = 1
    if (this.committedSampleEnd > 0) {
      if (region) frame.drawImage(committed.canvas, ...region, ...region)
      else frame.drawImage(committed.canvas, 0, 0)
    }
    frame.fillStyle = brush === 'eraser' ? '#000000' : color
    frame.globalAlpha = 1
    frame.fill(inkPath(tailSamples, tailRadii))

    if (brush === 'glow') {
      const auxFrame = this.auxFrame!
      auxFrame.clearRect(0, 0, width, height)
      auxFrame.globalAlpha = 1
      if (this.committedSampleEnd > 0) auxFrame.drawImage(this.auxCommitted!.canvas, 0, 0)
      auxFrame.fillStyle = '#ffffff'
      auxFrame.globalAlpha = 1
      auxFrame.fill(inkPath(tailSamples, tailRadii.map(r => r * 0.38)))

      const outerAlpha = 1 - (1 - opacity * 0.28) * (1 - opacity * 0.82)
      target.globalAlpha = outerAlpha
      target.drawImage(frame.canvas, 0, 0)
      target.globalAlpha = opacity * 0.73
      target.drawImage(auxFrame.canvas, 0, 0)
      target.restore()
      return
    }

    if (brush === 'pencil') {
      const auxFrame = this.auxFrame!
      auxFrame.clearRect(0, 0, width, height)
      auxFrame.globalAlpha = 1
      if (this.committedSampleEnd > 0) auxFrame.drawImage(this.auxCommitted!.canvas, 0, 0)
      auxFrame.fillStyle = color
      auxFrame.globalAlpha = 1
      auxFrame.fill(inkPath(tailSamples, tailRadii.map(r => r * 0.55)))

      const specksCommitted = this.specksCommitted!
      const specksFrame = this.specksFrame!
      const spacing = 0.95 * scale
      const committedDist = this.committedSampleEnd > 0 ? this.samples[this.committedSampleEnd].distance : -1

      const emitSpecks = (targetCtx: CanvasRenderingContext2D, startGrain: number, maxDist: number, segStart: number) => {
        const layers = [new Path2D(), new Path2D(), new Path2D()]
        let grain = startGrain
        let seg = segStart
        let emitted = false
        while (grain * spacing <= maxDist) {
          emitted = true
          const distance = grain * spacing
          while (seg < this.samples.length - 2 && this.samples[seg + 1].distance < distance) seg++
          const start = this.samples[seg]
          const end = this.samples[seg + 1] ?? start
          const t = end.distance > start.distance ? (distance - start.distance) / (end.distance - start.distance) : 0
          const point = interpolate(start, end, t)
          const radius = this.radii[seg] + ((this.radii[seg + 1] ?? this.radii[seg]) - this.radii[seg]) * t
          const particlesPerStep = Math.max(3, Math.min(8, Math.ceil(radius / (1.1 * scale))))
          for (let particle = 0; particle < particlesPerStep; particle++) {
            const seed = grain * 8 + particle
            const angle = noise(seed, 1) * 2 * Math.PI
            const radial = ((noise(seed, 2) + noise(seed, 5)) * 0.5) * radius
            const px = point.x + Math.cos(angle) * radial
            const py = point.y + Math.sin(angle) * radial
            const tooth = paperTooth(Math.round(px / (0.85 * scale)), Math.round(py / (0.85 * scale)))
            if (tooth > 0.36 + point.pressure * 0.56) continue
            const size = (0.22 + 0.34 * noise(seed, 3)) * scale
            const shade = Math.min(2, Math.floor(point.pressure * 1.9 + (1 - tooth) * 1.1))
            layers[shade].rect(px - size, py - size, size * 2, size * 2)
          }
          grain++
        }
        if (emitted) {
          targetCtx.fillStyle = color
          for (const [idx, layer] of layers.entries()) {
            targetCtx.globalAlpha = [0.22, 0.46, 0.78][idx]
            targetCtx.fill(layer)
          }
        }
        return { grain, seg }
      }

      if (committedDist >= 0 && this.committedGrain * spacing <= committedDist) {
        const next = emitSpecks(specksCommitted, this.committedGrain, committedDist, this.grainSegment)
        this.committedGrain = next.grain
        this.grainSegment = next.seg
      }
      specksFrame.clearRect(0, 0, width, height)
      specksFrame.globalAlpha = 1
      if (this.committedGrain > 0) specksFrame.drawImage(specksCommitted.canvas, 0, 0)
      emitSpecks(specksFrame, this.committedGrain, total, this.grainSegment)

      target.globalAlpha = opacity * 0.16
      target.drawImage(frame.canvas, 0, 0)
      target.globalAlpha = opacity * 0.24
      target.drawImage(auxFrame.canvas, 0, 0)
      target.globalAlpha = opacity
      target.drawImage(specksFrame.canvas, 0, 0)
      target.restore()
      return
    }

    target.globalCompositeOperation = brush === 'eraser' ? 'destination-out' : 'source-over'
    target.globalAlpha = opacity
    if (region) target.drawImage(frame.canvas, ...region, ...region)
    else target.drawImage(frame.canvas, 0, 0)
    target.restore()
  }
}
