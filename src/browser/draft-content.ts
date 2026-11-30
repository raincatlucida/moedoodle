import { draftMarkLimit, draftPointLimit } from '../shared/drafts.js'
import type { Mark } from '../shared/protocol.js'

export interface DraftContent {
  paperColor: string
  marks: Mark[]
}

function sameMark(mark: Mark, other: Mark) {
  if (mark === other) return true
  const { pen } = mark
  const remote = other.pen
  // 服务端会补写归属，笔刷字段的顺序也可能不同。
  return mark.id === other.id && pen.brush === remote.brush && pen.color === remote.color && pen.width === remote.width
    && pen.opacity === remote.opacity && pen.strength === remote.strength && pen.pressure === remote.pressure
    && pen.smoothing === remote.smoothing && mark.points.length === other.points.length
    && mark.points.every(([x, y, pressure], point) =>
      x === other.points[point][0] && y === other.points[point][1] && pressure === other.points[point][2])
}

function sharesPrefix(base: DraftContent, drawing: DraftContent) {
  return base.paperColor.toLowerCase() === drawing.paperColor.toLowerCase()
    && base.marks.length <= drawing.marks.length
    && base.marks.every((mark, index) => sameMark(mark, drawing.marks[index]))
}

export function sameDrawing(left: DraftContent, right: DraftContent) {
  return left === right || left.marks.length === right.marks.length && sharesPrefix(left, right)
}

export function appendIndex(base: DraftContent, drawing: DraftContent) {
  if (base.marks.length < drawing.marks.length && sharesPrefix(base, drawing)) return base.marks.length
}

export function mergeAppendedDraft(base: DraftContent, cloud: DraftContent, local: DraftContent) {
  // 纸色改变、重排和删除旧笔迹都需要用户决定。两边新增的填充和橡皮也会受落笔顺序影响。
  if (!sharesPrefix(base, cloud) || !sharesPrefix(base, local)) return
  const localAdded = local.marks.slice(base.marks.length)
  if (!localAdded.length) return
  const cloudAdded = cloud.marks.slice(base.marks.length)
  if (cloudAdded.length && [...cloudAdded, ...localAdded].some(mark => mark.pen.brush === 'fill' || mark.pen.brush === 'eraser')) return
  const marks = [...cloud.marks, ...localAdded]
  if (marks.length > draftMarkLimit || new Set(marks.map(mark => mark.id)).size !== marks.length) return
  if (marks.reduce((points, mark) => points + mark.points.length, 0) > draftPointLimit) return
  return { paperColor: cloud.paperColor, marks }
}
