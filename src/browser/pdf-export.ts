import type { Mark } from '../shared/protocol.js'
import { drawStroke } from './brushes.js'
import { toleranceFloodFill } from './canvas-math.js'
import type { LocalReview } from './local-boards.js'

const renderWidth = 1600
const renderHeight = 1200

function renderMarksToDataUrl(marks: Mark[]): string {
  const canvas = document.createElement('canvas')
  canvas.width = renderWidth
  canvas.height = renderHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return ''

  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, renderWidth, renderHeight)

  for (const mark of marks) {
    if (!mark.points.length) continue
    if (mark.pen.brush === 'fill') {
      if (!mark.complete) continue
      const x = Math.min(renderWidth - 1, Math.floor(mark.points[0][0] * renderWidth))
      const y = Math.min(renderHeight - 1, Math.floor(mark.points[0][1] * renderHeight))
      const image = ctx.getImageData(0, 0, renderWidth, renderHeight)
      if (toleranceFloodFill(image.data, renderWidth, renderHeight, x, y, mark.pen.color, mark.pen.opacity ?? 1)) {
        ctx.putImageData(image, 0, 0)
      }
      continue
    }
    drawStroke(ctx, mark, 800)
  }
  return canvas.toDataURL('image/png')
}

function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function exportReviewPdf(review: LocalReview) {
  const records = review.records?.length
    ? review.records
    : [{ answer: review.answer, marks: review.marks, painter: undefined }]
  const created = new Date(review.createdAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })

  const cardsHtml = records.map((record, index) => {
    const imgUrl = renderMarksToDataUrl(record.marks)
    const answerText = record.answer ? escapeHtml(record.answer) : '自由创作'
    const painterText = record.painter ? `画家：${escapeHtml(record.painter)}` : '画室作品'
    const roundBadge = records.length > 1 ? `第 ${index + 1} 题` : '单幅作品'
    return `
      <article class="card">
        <div class="card-head">
          <span class="badge">${roundBadge}</span>
          <h2>${answerText}</h2>
          <span class="painter">${painterText} · ${record.marks.length} 笔</span>
        </div>
        <div class="art-frame">
          <img src="${imgUrl}" alt="${answerText}">
        </div>
      </article>`
  }).join('')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(review.title)} - 喵朵朵复盘</title>
  <style>
    @page { size: A4; margin: 16mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      color: #141c2b;
      background: #ffffff;
    }
    .doc-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      padding-bottom: 12px;
      margin-bottom: 18px;
      border-bottom: 2px solid #0d84ff;
    }
    .doc-brand { font-size: 11px; letter-spacing: .12em; color: #0d84ff; font-weight: 700; text-transform: uppercase; }
    .doc-header h1 { margin: 4px 0 0; font-size: 22px; font-weight: 800; }
    .doc-meta { text-align: right; font-size: 12px; color: #566175; line-height: 1.6; }
    .grid {
      display: grid;
      grid-template-columns: ${records.length > 1 ? 'repeat(2, 1fr)' : '1fr'};
      gap: 16px;
    }
    .card {
      break-inside: avoid;
      page-break-inside: avoid;
      border: 1px solid #dce3ef;
      border-radius: 14px;
      padding: 12px;
      background: #fafcff;
    }
    .card-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 10px;
    }
    .badge {
      padding: 2px 8px;
      border-radius: 999px;
      background: #e3efff;
      color: #0b5bc2;
      font-size: 11px;
      font-weight: 700;
    }
    .card-head h2 { margin: 0; font-size: 16px; font-weight: 700; }
    .painter { margin-left: auto; font-size: 11px; color: #5f6b80; }
    .art-frame {
      aspect-ratio: 4 / 3;
      border: 1px solid #e4e9f2;
      border-radius: 10px;
      background: #ffffff;
      overflow: hidden;
    }
    .art-frame img { display: block; width: 100%; height: 100%; object-fit: contain; }
    .doc-footer {
      margin-top: 20px;
      padding-top: 10px;
      border-top: 1px solid #e5ebf4;
      font-size: 11px;
      color: #7c879b;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <header class="doc-header">
    <div>
      <div class="doc-brand">Raincat Studio · 喵朵朵画室</div>
      <h1>${escapeHtml(review.title)}</h1>
    </div>
    <div class="doc-meta">
      <div>共 ${records.length} 幅作品</div>
      <div>${escapeHtml(created)}</div>
    </div>
  </header>
  <section class="grid">${cardsHtml}</section>
  <footer class="doc-footer">
    <span>喵朵朵多人画室 · 复盘画册</span>
    <span>由 Raincat Studio 导出</span>
  </footer>
</body>
</html>`

  const frame = document.createElement('iframe')
  frame.style.position = 'fixed'
  frame.style.width = '0'
  frame.style.height = '0'
  frame.style.border = '0'
  frame.style.visibility = 'hidden'
  document.body.append(frame)

  const doc = frame.contentDocument
  if (!doc) { frame.remove(); return }
  doc.open()
  doc.write(html)
  doc.close()

  const win = frame.contentWindow
  if (!win) { frame.remove(); return }
  window.setTimeout(() => {
    win.focus()
    win.print()
    window.setTimeout(() => frame.remove(), 1500)
  }, 150)
}
