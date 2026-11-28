import type { Mark, Pen } from '../shared/protocol.js'

export const brushWidths: Record<Pen['brush'], number> = {
  round: 1, pencil: 0.72, marker: 1.45, watercolor: 1.75, spray: 1.85,
  glow: 1, fine: 0.28, crayon: 1.15, calligraphy: 1.25, pixel: 1, eraser: 1, fill: 1,
}

interface Sample {
  x: number
  y: number
  pressure: number
  distance: number
}

function interpolate(start: Sample, end: Sample, amount: number): Sample {
  return {
    x: start.x + (end.x - start.x) * amount,
    y: start.y + (end.y - start.y) * amount,
    pressure: start.pressure + (end.pressure - start.pressure) * amount,
    distance: 0,
  }
}

function strokeSamples(mark: Mark, width: number, height: number, dense: boolean) {
  const source = mark.points.map(([x, y, pressure]) => ({
    x: x * width, y: y * height, pressure: mark.pen.pressure === false ? 1 : pressure, distance: 0,
  }))
  const raw = dense ? [source[0]] : source
  if (dense) {
    for (let from = 0; from < source.length - 1; from += 8) {
      const end = Math.min(from + 8, source.length - 1)
      const first = source[from]
      const last = source[end]
      let representative: Sample | undefined
      let deviation = 0
      for (let index = from + 1; index < end; index++) {
        const candidate = source[index]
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

  for (let index = 1; index < raw.length - 1; index++) {
    const previous = raw[index - 1]
    const control = raw[index]
    const next = raw[index + 1]
    const start = index === 1 ? previous : interpolate(previous, control, 0.5)
    const end = interpolate(control, next, 0.5)
    const curvature = Math.hypot((start.x + end.x) / 2 - control.x, (start.y + end.y) / 2 - control.y)
    const steps = curvature < 0.2 ? 2 : Math.min(16, Math.max(4, Math.ceil(Math.sqrt(curvature * 2.5))))
    for (let step = 1; step <= steps; step++) {
      const t = step / steps
      const smooth = interpolate(interpolate(start, control, t), interpolate(control, end, t), t)
      if (smoothing === 1) lineTo(smooth)
      else {
        const sharp = t <= 0.5 ? interpolate(start, control, t * 2) : interpolate(control, end, (t - 0.5) * 2)
        lineTo(interpolate(sharp, smooth, smoothing))
      }
    }
  }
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
  const { width, height } = ctx.canvas
  const { brush, color } = mark.pen
  const scale = width / logicalWidth
  const dense = mark.points.length > 1800
  const samples = strokeSamples(mark, width, height, dense)
  const total = samples.at(-1)!.distance
  const widthScale = brushWidths[brush]
  const base = mark.pen.width * scale * widthScale
  const opacity = mark.pen.opacity ?? (brush === 'pencil' ? 0.65 : 1)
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
  const radii = samples.map((sample) => {
    const pressure = respondsToPressure ? 0.13 + 0.87 * sample.pressure ** 0.82 : 1
    const taper = taperLength > 0 && respondsToPressure && brush !== 'eraser'
      ? 0.68 + 0.32 * Math.min(1, sample.distance / taperLength, mark.complete ? (total - sample.distance) / taperLength : 1)
      : 1
    return Math.max(0.30 * scale, base * pressure * taper / 2)
  })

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
