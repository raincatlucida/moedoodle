import type { Mark, Pen, Point } from './protocol.js'

const legacyBrushes = new Map<number, Pen['brush']>([
  [0, 'round'], [1, 'pencil'], [2, 'marker'], [3, 'watercolor'],
  [4, 'spray'], [6, 'glow'], [7, 'fine'], [-1, 'eraser'], [8, 'fill'],
])

export function legacyBrush(value: unknown): Pen['brush'] {
  return typeof value === 'number' ? legacyBrushes.get(Math.trunc(value)) ?? 'round' : 'round'
}

function numberOr(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min = 0, max = 1) {
  return Math.max(min, Math.min(max, value))
}

export function convertLegacyMarks(value: unknown, owner = ''): Mark[] {
  if (!Array.isArray(value)) return []
  const marks: Mark[] = []
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.points) || (typeof entry.style !== 'number' && typeof entry.color !== 'number')) continue
    const brush = legacyBrush(entry.style)
    const points: Point[] = []
    const pressures: unknown[] = Array.isArray(entry.pressures) ? entry.pressures : []
    let pressure = 1
    for (const [pointIndex, item] of entry.points.entries()) {
      if (pointIndex < pressures.length) pressure = clamp(numberOr(pressures[pointIndex], 1))
      if (!Array.isArray(item) || !Number.isFinite(item[0]) || !Number.isFinite(item[1])) continue
      points.push([clamp(item[0]), clamp(item[1]), pressure])
      if (brush === 'fill') break
    }
    if (!points.length) continue
    const argb = numberOr(entry.color, 0xffe9effc) >>> 0
    const alpha = (argb >>> 24) / 255
    if (alpha === 0) continue
    const color = '#' + (argb & 0xffffff).toString(16).padStart(6, '0')
    // UUID 在单张画板内需要稳定且唯一，多次读取同一旧存档时保留排序。
    const id = '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0')
    marks.push({
      id, owner, complete: true,
      pen: {
        brush, color, width: clamp(numberOr(entry.width, 7), 1, 80),
        smoothing: clamp(numberOr(entry.smoothing, 0.65)),
        ...(alpha < 1 ? { opacity: Math.max(0.05, alpha) } : {}),
      },
      points: points.length <= 2048 ? points :
        Array.from({ length: 2048 }, (_, position) => points[Math.round(position * (points.length - 1) / 2047)]),
    })
  }
  return marks
}
