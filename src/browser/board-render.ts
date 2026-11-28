import type { Mark } from '../shared/protocol.js'
import { drawStroke } from './brushes.js'
import { toleranceFloodFill } from './canvas-math.js'

export const BOARD_W = 800
export const BOARD_H = 600
export const LIGHT_PAPER = '#ffffff'
export const DARK_PAPER = '#172235'

export function resolveBoardBackground(background = LIGHT_PAPER): string {
  if (background === 'dark') return DARK_PAPER
  if (background === 'white' || background === 'light') return LIGHT_PAPER
  return background
}

/**
 * Renders marks onto `ctx` at `ctx.canvas.width x ctx.canvas.height`.
 * Renders marks onto transparent pixels first so `eraser` (`destination-out`)
 * and `fill` behave identically to the live studio canvas, then applies the
 * background paper color via `destination-over` unless `'transparent'`.
 */
export function renderMarksToCanvas(
  ctx: CanvasRenderingContext2D,
  marks: Mark[],
  size = BOARD_W,
  background = LIGHT_PAPER,
): void {
  const { width, height } = ctx.canvas
  if (width <= 0 || height <= 0) return

  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, width, height)

  for (const mark of marks) {
    if (!mark.points.length) continue
    if (mark.pen.brush === 'fill') {
      if (!mark.complete) continue
      const x = Math.max(0, Math.min(width - 1, Math.floor(mark.points[0][0] * width)))
      const y = Math.max(0, Math.min(height - 1, Math.floor(mark.points[0][1] * height)))
      const image = ctx.getImageData(0, 0, width, height)
      if (toleranceFloodFill(image.data, width, height, x, y, mark.pen.color, mark.pen.opacity ?? 1)) {
        ctx.putImageData(image, 0, 0)
      }
      continue
    }
    drawStroke(ctx, mark, size)
  }

  if (background !== 'transparent') {
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = resolveBoardBackground(background)
    ctx.fillRect(0, 0, width, height)
  }
  ctx.restore()
}

export function sanitizePngFilename(filename: string): string {
  const stripped = filename.trim().replace(/\.png$/i, '')
  const safe = stripped.replace(/[\\/:*?"<>|]/g, '_').trim()
  return `${safe || 'moewdoodle'}.png`
}

export function downloadMarksPng(
  marks: Mark[],
  filename: string,
  background = LIGHT_PAPER,
): void {
  const canvas = document.createElement('canvas')
  canvas.width = BOARD_W * 2
  canvas.height = BOARD_H * 2
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  renderMarksToCanvas(ctx, marks, BOARD_W, background)
  const downloadName = sanitizePngFilename(filename)
  canvas.toBlob(blob => {
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = downloadName
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, 'image/png')
}
