import { z } from 'zod'
import { convertLegacyMarks } from '../shared/legacy-strokes.js'
import { penSchema, pointSchema } from '../shared/validation.js'
import type { Mark } from '../shared/protocol.js'
import { minimumReviewMarks } from '../shared/review-posts.js'

const key = 'moew-local-reviews'
const sourceKey = 'moewdoodle_review_history_v1'
const deletedKey = 'moew-local-deleted-legacy-reviews'
const favoriteKey = 'moew-local-review-favorites'
const marksSchema = z.array(z.object({
  id: z.uuid(), owner: z.string().max(40), pen: penSchema,
  points: z.array(pointSchema).min(1).max(2048), complete: z.literal(true),
})).max(600).refine(marks => new Set(marks.map(mark => mark.id)).size === marks.length &&
  marks.reduce((total, mark) => total + mark.points.length, 0) <= 16_000)

export interface LocalReviewRecord {
  answer: string | null
  marks: Mark[]
  painter?: string
}

export interface LocalReview extends LocalReviewRecord {
  id?: string
  title: string
  createdAt: number
  records?: LocalReviewRecord[]
  favorite?: boolean
}

function readArray(storageKey: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function storedReviews(): LocalReview[] {
  return (readArray(key) as LocalReview[]).flatMap((item, index) =>
    item && typeof item.title === 'string' && Number.isFinite(item.createdAt) && Array.isArray(item.marks)
      ? [{ ...item, id: typeof item.id === 'string' ? item.id : 'stored:' + item.createdAt + ':' + index }]
      : [],
  )
}

const legacySession = z.object({
  id: z.string().optional(),
  created_at: z.number().optional(),
  title: z.string().optional(),
  records: z.array(z.unknown()),
})
const legacyRecord = z.object({
  word: z.string().optional(),
  painter: z.string().optional(),
  marks: z.array(z.unknown()),
})

function legacyReviews(): LocalReview[] {
  const deleted = new Set(readArray(deletedKey))
  const results: LocalReview[] = []
  for (const [index, value] of readArray(sourceKey).entries()) {
    const parsed = legacySession.safeParse(value)
    if (!parsed.success) continue
    const session = parsed.data
    const id = 'flutter:' + (session.id || session.created_at || index)
    if (deleted.has(id)) continue
    const records = session.records.flatMap(item => {
      const record = legacyRecord.safeParse(item)
      if (!record.success) return []
      const marks = convertLegacyMarks(record.data.marks)
      return [{ answer: record.data.word || null, marks, painter: record.data.painter || undefined }]
    })
    if (!records.length) continue
    results.push({ ...records[0], id, title: session.title || '旧版复盘', createdAt: session.created_at ?? 0, records })
  }
  return results
}

function localFavorites() {
  return new Set(readArray(favoriteKey).filter((id): id is string => typeof id === 'string'))
}

function pruneLocalReviews(retentionDays?: number) {
  const saved = storedReviews()
  const legacy = legacyReviews()
  const favorites = localFavorites()
  const cutoff = retentionDays === undefined ? -Infinity : Date.now() - retentionDays * 86_400_000
  const keep = (review: LocalReview) => review.createdAt <= 0 || review.createdAt > cutoff || Boolean(review.id && favorites.has(review.id))
  const kept = saved.filter(keep)
  const keptLegacy = legacy.filter(keep)
  if (kept.length < saved.length) localStorage.setItem(key, JSON.stringify(kept))
  if (keptLegacy.length < legacy.length) {
    const expired = legacy.filter(review => !keep(review)).map(review => review.id)
    localStorage.setItem(deletedKey, JSON.stringify([...new Set([...readArray(deletedKey), ...expired])]))
  }
  return { kept, keptLegacy, favorites }
}

export function localReviews(retentionDays?: number): LocalReview[] {
  const { kept, keptLegacy, favorites } = pruneLocalReviews(retentionDays)
  return [...kept, ...keptLegacy].map(review => ({ ...review, favorite: Boolean(review.id && favorites.has(review.id)) }))
    .sort((left, right) => Number(right.favorite) - Number(left.favorite) || right.createdAt - left.createdAt)
}

export function setLocalReviewFavorite(id: string, favorite: boolean) {
  const saved = storedReviews()
  if (id.startsWith('flutter:')) {
    if (!legacyReviews().some(review => review.id === id)) throw new Error('本机复盘已不存在')
  } else {
    if (!saved.some(review => review.id === id)) throw new Error('本机复盘已不存在')
    // Old records without IDs must be stable even when another review is pruned.
    if (id.startsWith('stored:')) localStorage.setItem(key, JSON.stringify(saved))
  }
  const favorites = localFavorites()
  if (favorite) favorites.add(id)
  else favorites.delete(id)
  localStorage.setItem(favoriteKey, JSON.stringify([...favorites]))
}

export function deleteLocalReview(id: string) {
  if (localFavorites().has(id)) throw new Error('请先取消收藏，再删除本机复盘')
  if (id.startsWith('flutter:')) {
    localStorage.setItem(deletedKey, JSON.stringify([...new Set([...readArray(deletedKey), id])]))
  } else {
    localStorage.setItem(key, JSON.stringify(storedReviews().filter(review => review.id !== id)))
  }
}

export function saveLocalReviewSession(title: string, records: LocalReviewRecord[], retentionDays?: number, existingId?: string) {
  const eligible = records.map(record => ({ ...record, marks: record.marks.filter(mark => mark.complete) }))
    .filter(record => record.marks.length >= minimumReviewMarks)
  if (!eligible.length) return false
  if (eligible.some(record => !marksSchema.safeParse(record.marks).success)) throw new Error('笔迹过多，无法保存此复盘')
  const createdAt = Date.now()
  const suffix = crypto.getRandomValues(new Uint32Array(1))[0].toString(16)
  const id = existingId ?? 'local:' + createdAt + ':' + suffix
  try {
    const review = { ...eligible[0], id, title, createdAt, ...(eligible.length > 1 ? { records: eligible } : {}) }
    const kept = pruneLocalReviews(retentionDays).kept.filter(item => item.id !== id)
    localStorage.setItem(key, JSON.stringify([review, ...kept]))
  } catch { throw new Error('浏览器存储空间不足，复盘保存失败') }
  return true
}

export function saveLocalReview(title: string, answer: string | null, marks: Mark[], retentionDays?: number) {
  return saveLocalReviewSession(title, [{ answer, marks }], retentionDays)
}

export async function importBoard(file: File): Promise<Mark[]> {
  if (file.size > 1_500_000) throw new Error('笔迹文件过大')
  try {
    const value: unknown = JSON.parse(await file.text())
    const current = z.object({ version: z.literal(1), marks: marksSchema }).safeParse(value)
    if (current.success) return current.data.marks
    const envelope = z.object({ marks: z.array(z.unknown()) }).safeParse(value)
    const legacy = convertLegacyMarks(Array.isArray(value) ? value : envelope.success ? envelope.data.marks : [])
    if (legacy.length) return marksSchema.parse(legacy)
  } catch { /* 下方统一报告错误。 */ }
  throw new Error('请选择有效的喵朵朵笔迹文件')
}

export function exportBoard(marks: Mark[]) {
  const parsed = marksSchema.safeParse(marks)
  if (!parsed.success) throw new Error('笔迹超出导出上限')
  const address = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, marks })], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = address
  link.download = '喵朵朵-笔迹.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(address), 1000)
}
