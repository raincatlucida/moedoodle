import type { Mark } from '../shared/protocol.js'
import { drawStroke } from './brushes.js'
import { toleranceFloodFill } from './canvas-math.js'
import type { LocalReview } from './local-boards.js'

const artWidth = 1200
const artHeight = 900
const pageWidth = 1240
const pageHeight = 1754

function renderMarksCanvas(marks: Mark[]): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = artWidth
  canvas.height = artHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, artWidth, artHeight)

  for (const mark of marks) {
    if (!mark.points.length) continue
    if (mark.pen.brush === 'fill') {
      if (!mark.complete) continue
      const x = Math.min(artWidth - 1, Math.floor(mark.points[0][0] * artWidth))
      const y = Math.min(artHeight - 1, Math.floor(mark.points[0][1] * artHeight))
      const image = ctx.getImageData(0, 0, artWidth, artHeight)
      if (toleranceFloodFill(image.data, artWidth, artHeight, x, y, mark.pen.color, mark.pen.opacity ?? 1)) {
        ctx.putImageData(image, 0, 0)
      }
      continue
    }
    drawStroke(ctx, mark, 800)
  }
  return canvas
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

function renderPageJpeg(
  reviewTitle: string,
  createdText: string,
  totalCount: number,
  pageIndex: number,
  totalPages: number,
  items: { roundLabel: string; answer: string; painter: string; strokes: number; canvas: HTMLCanvasElement }[],
): Uint8Array {
  const page = document.createElement('canvas')
  page.width = pageWidth
  page.height = pageHeight
  const ctx = page.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, pageWidth, pageHeight)

  const margin = 64
  const contentWidth = pageWidth - margin * 2

  // 页眉
  ctx.fillStyle = '#0d84ff'
  ctx.font = '700 18px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  ctx.fillText('RAINCAT STUDIO · 喵朵朵画室复盘', margin, 74)

  ctx.fillStyle = '#121826'
  ctx.font = '800 36px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  ctx.fillText(reviewTitle, margin, 122, contentWidth - 260)

  ctx.fillStyle = '#5a6477'
  ctx.textAlign = 'right'
  ctx.font = '500 18px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  ctx.fillText(`共 ${totalCount} 幅作品`, pageWidth - margin, 94)
  ctx.fillText(createdText, pageWidth - margin, 122)
  ctx.textAlign = 'left'

  ctx.fillStyle = '#0d84ff'
  ctx.fillRect(margin, 146, contentWidth, 3)

  // 每页最多排版 2 幅作品（纵向精排）
  const cardGap = 32
  const startY = 176
  const cardHeight = 710

  items.forEach((item, idx) => {
    const y = startY + idx * (cardHeight + cardGap)
    drawRoundedRect(ctx, margin, y, contentWidth, cardHeight, 20)
    ctx.fillStyle = '#f8fafe'
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#dce4f0'
    ctx.stroke()

    // 题目标签
    drawRoundedRect(ctx, margin + 24, y + 22, 112, 34, 17)
    ctx.fillStyle = '#e1eeff'
    ctx.fill()
    ctx.fillStyle = '#0a5cc2'
    ctx.font = '700 17px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(item.roundLabel, margin + 80, y + 45)
    ctx.textAlign = 'left'

    // 题目名称
    ctx.fillStyle = '#121826'
    ctx.font = '700 26px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.fillText(item.answer, margin + 150, y + 48, contentWidth - 420)

    // 画家与笔画信息
    ctx.fillStyle = '#5a6477'
    ctx.textAlign = 'right'
    ctx.font = '500 18px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.fillText(`${item.painter} · ${item.strokes} 笔`, pageWidth - margin - 24, y + 46)
    ctx.textAlign = 'left'

    // 画作区域（严格保持 4:3）
    const boxW = contentWidth - 48
    const boxH = 590
    const drawW = Math.min(boxW, Math.round(boxH * 4 / 3))
    const drawH = Math.round(drawW * 3 / 4)
    const drawX = margin + (contentWidth - drawW) / 2
    const drawY = y + 76 + (boxH - drawH) / 2

    drawRoundedRect(ctx, drawX - 2, drawY - 2, drawW + 4, drawH + 4, 12)
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#e2e8f2'
    ctx.stroke()
    ctx.drawImage(item.canvas, drawX, drawY, drawW, drawH)
  })

  // 页脚
  ctx.fillStyle = '#8b95a8'
  ctx.font = '500 16px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  ctx.fillText('喵朵朵多人画室 · 复盘画册', margin, pageHeight - 38)
  ctx.textAlign = 'right'
  ctx.fillText(`第 ${pageIndex + 1} / ${totalPages} 页`, pageWidth - margin, pageHeight - 38)

  const dataUrl = page.toDataURL('image/jpeg', 0.92)
  const base64 = dataUrl.split(',')[1]
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function buildPdfBlob(pages: Uint8Array[]): Blob {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  const offsets: number[] = [0]
  let cursor = 0

  const pushBytes = (bytes: Uint8Array) => { chunks.push(bytes); cursor += bytes.length }
  const pushText = (text: string) => pushBytes(encoder.encode(text))

  pushText('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n')

  const startObj = (id: number) => {
    offsets[id] = cursor
    pushText(`${id} 0 obj\n`)
  }
  const endObj = () => pushText('\nendobj\n')

  // 对象 1: Catalog, 对象 2: Pages
  startObj(1)
  pushText('<< /Type /Catalog /Pages 2 0 R >>')
  endObj()

  const pageIds: number[] = []
  let nextId = 3
  const pageEntries = pages.map(() => {
    const pageId = nextId++
    const imgId = nextId++
    const contentId = nextId++
    pageIds.push(pageId)
    return { pageId, imgId, contentId }
  })

  startObj(2)
  pushText(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`)
  endObj()

  // A4 点尺寸: 595.28 x 841.89 pt
  const ptW = '595.28'
  const ptH = '841.89'

  pages.forEach((jpeg, idx) => {
    const { pageId, imgId, contentId } = pageEntries[idx]
    const stream = `q\n${ptW} 0 0 ${ptH} 0 0 cm\n/Im0 Do\nQ\n`

    startObj(pageId)
    pushText(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptW} ${ptH}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`)
    endObj()

    startObj(imgId)
    pushText(`<< /Type /XObject /Subtype /Image /Width ${pageWidth} /Height ${pageHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`)
    pushBytes(jpeg)
    pushText('\nendstream')
    endObj()

    startObj(contentId)
    pushText(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`)
    endObj()
  })

  const xrefOffset = cursor
  pushText(`xref\n0 ${nextId}\n0000000000 65535 f \n`)
  for (let id = 1; id < nextId; id++) {
    pushText(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
  }
  pushText(`trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`)

  return new Blob(chunks as BlobPart[], { type: 'application/pdf' })
}

export function exportReviewPdf(review: LocalReview) {
  const records = review.records?.length
    ? review.records
    : [{ answer: review.answer, marks: review.marks, painter: undefined }]
  const createdText = new Date(review.createdAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })

  const prepared = records.map((record, index) => ({
    roundLabel: records.length > 1 ? `第 ${index + 1} 题` : '单幅作品',
    answer: record.answer || '自由创作',
    painter: record.painter ? `画家：${record.painter}` : '画室作品',
    strokes: record.marks.length,
    canvas: renderMarksCanvas(record.marks),
  }))

  const perPage = 2
  const totalPages = Math.max(1, Math.ceil(prepared.length / perPage))
  const jpegs: Uint8Array[] = []
  for (let p = 0; p < totalPages; p++) {
    jpegs.push(renderPageJpeg(
      review.title,
      createdText,
      prepared.length,
      p,
      totalPages,
      prepared.slice(p * perPage, (p + 1) * perPage),
    ))
  }

  const blob = buildPdfBlob(jpegs)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${review.title.replace(/[\\/:*?"<>|]/g, '_')}.pdf`
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}
