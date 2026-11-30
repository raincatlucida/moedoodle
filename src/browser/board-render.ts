import type { Mark } from '../shared/protocol.js'
import { drawStroke, penInkOpacity } from './brushes.js'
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

export function renderBoardMark(ctx: CanvasRenderingContext2D, mark: Mark, size = BOARD_W) {
  if (!mark.points.length) return
  if (mark.pen.brush !== 'fill') {
    drawStroke(ctx, mark, size)
    return
  }
  const opacity = penInkOpacity(mark.pen)
  if (!mark.complete || opacity === 0) return
  const { width, height } = ctx.canvas
  const x = Math.max(0, Math.min(width - 1, Math.floor(mark.points[0][0] * width)))
  const y = Math.max(0, Math.min(height - 1, Math.floor(mark.points[0][1] * height)))
  const image = ctx.getImageData(0, 0, width, height)
  const dirty = toleranceFloodFill(image.data, width, height, x, y, mark.pen.color, opacity)
  if (dirty) ctx.putImageData(image, 0, 0, dirty.x, dirty.y, dirty.width, dirty.height)
}

function startBoardRender(ctx: CanvasRenderingContext2D) {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
}

function applyPaper(ctx: CanvasRenderingContext2D, background: string) {
  if (background === 'transparent') return
  ctx.globalCompositeOperation = 'destination-over'
  ctx.fillStyle = resolveBoardBackground(background)
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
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
  if (!ctx.canvas.width || !ctx.canvas.height) return
  startBoardRender(ctx)
  try {
    for (const mark of marks) renderBoardMark(ctx, mark, size)
    applyPaper(ctx, background)
  } finally {
    ctx.restore()
  }
}

export async function renderMarksInBatches(ctx: CanvasRenderingContext2D, marks: Mark[], background: string) {
  const yieldTask = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  await yieldTask()
  startBoardRender(ctx)
  try {
    let start = performance.now()
    for (const mark of marks) {
      renderBoardMark(ctx, mark)
      if (performance.now() - start < 6) continue
      await yieldTask()
      start = performance.now()
    }
    applyPaper(ctx, background)
  } finally {
    ctx.restore()
  }
}

export function sanitizePngFilename(filename: string): string {
  const stripped = filename.trim().replace(/\.png$/i, '')
  const safe = stripped.replace(/[\\/:*?"<>|]/g, '_').trim()
  return `${safe || 'moewdoodle'}.png`
}

export async function downloadMarksPng(
  marks: Mark[],
  filename: string,
  background = LIGHT_PAPER,
  onDownload?: () => void,
) {
  const canvas = document.createElement('canvas')
  canvas.width = BOARD_W * 2
  canvas.height = BOARD_H * 2
  const ctx = canvas.getContext('2d', { willReadFrequently: marks.some(mark => mark.pen.brush === 'fill') })
  if (!ctx) throw new Error('浏览器无法初始化 PNG 导出')
  if (marks.length > 80 || marks.reduce((sum, mark) => sum + mark.points.length, 0) > 2400) {
    await renderMarksInBatches(ctx, structuredClone(marks), background)
  } else {
    renderMarksToCanvas(ctx, marks, BOARD_W, background)
  }
  const downloadName = sanitizePngFilename(filename)
  await new Promise<void>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) { reject(new Error('浏览器无法导出 PNG')); return }
      try {
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = downloadName
        document.body.append(link)
        try { link.click() } finally {
          link.remove()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        }
        if (typeof onDownload === 'function') onDownload()
        resolve()
      } catch (error) {
        reject(error)
      }
    }, 'image/png')
  })
}
