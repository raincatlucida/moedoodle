import { test } from 'node:test'
import assert from 'node:assert/strict'
import { convertLegacyMarks } from '../src/shared/legacy-strokes.js'
import { brushes, type Mark } from '../src/shared/protocol.js'
import { deleteLocalReview, exportBoard, importBoard, localReviews, saveLocalReviewSession, setLocalReviewFavorite } from '../src/browser/local-boards.js'

test('converts Flutter brush styles, bounded coordinates, and the trailing pressure sample', () => {
  const marks = convertLegacyMarks([
    { style: 2, color: 0x80123456, width: 9, smoothing: 0.4,
      points: [[0, 0], [1.1, 0.5], [1, 0.9]], pressures: [0.3, 0.7] },
    { style: 3, color: 0xffababc0, points: [[0.4, 0.5]] },
    { style: 4, color: 0xff555555, points: [[0.2, 0.3]] },
    { style: 8, points: [[-2, 1], [0.5, 0.6]] },
  ], 'legacy-user')
  assert.deepEqual(marks.map(mark => mark.pen.brush), ['marker', 'watercolor', 'spray', 'fill'])
  assert.deepEqual(marks[0].pen, { brush: 'marker', color: '#123456', opacity: 128 / 255, width: 9, smoothing: 0.4 })
  assert.deepEqual(marks[0].points, [[0, 0, 0.3], [1, 0.5, 0.7], [1, 0.9, 0.7]])
  assert.equal(marks[0].owner, 'legacy-user')
  assert.deepEqual(marks[3].points, [[0, 1, 1]])
})

test('loads grouped Flutter browser reviews and allows deletion without modifying legacy storage', t => {
  const legacyKey = 'moewdoodle_review_history_v1'
  const legacy = JSON.stringify([{ id: 'rounds', title: '两题练习', created_at: 20, records: [
    { painter: '旧画师', word: '太阳', marks: [{ style: 0, points: [[0.2, 0.07]] }] },
    { painter: '旧画师', word: '月亮', marks: [{ style: 6, points: [[0.3, 0.12]] }] },
  ] }])
  const store = new Map([[legacyKey, legacy]])
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const [review] = localReviews()
  assert.equal(review.id, 'flutter:rounds')
  assert.deepEqual(review.records?.map(record => [record.answer, record.painter]), [['太阳', '旧画师'], ['月亮', '旧画师']])
  assert.equal(saveLocalReviewSession('笔迹不足的练习', review.records!), false)
  const completeRecords = review.records!.map(record => ({
    ...record, marks: Array.from({ length: 5 }, () => ({ ...record.marks[0], id: crypto.randomUUID() })),
  }))
  assert.equal(saveLocalReviewSession('新练习', completeRecords), true)
  assert.equal(localReviews()[0].records?.length, 2)
  deleteLocalReview(review.id!)
  assert.equal(localReviews().length, 1)
  assert.equal(store.get(legacyKey), legacy)
})

test('local history favorites stay pinned, skip expiry and require unpinning before deletion', t => {
  const now = Date.UTC(2026, 11, 5)
  t.mock.method(Date, 'now', () => now)
  const old = now - 60 * 86_400_000
  const store = new Map([
    ['moew-local-reviews', JSON.stringify([
      { id: 'new', title: '最近的画', createdAt: now, marks: [] },
      { title: '旧的收藏', createdAt: old, marks: [] },
      { id: 'expired', title: '旧的普通记录', createdAt: old - 100, marks: [] },
    ])],
    ['moewdoodle_review_history_v1', JSON.stringify([{ id: 'undated', records: [{ marks: [] }] }])],
  ])
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const oldId = localReviews().find(item => item.title === '旧的收藏')!.id!
  setLocalReviewFavorite(oldId, true)
  assert.deepEqual(localReviews(30).map(item => item.id), [oldId, 'new', 'flutter:undated'])
  assert.throws(() => deleteLocalReview(oldId), /取消收藏/)
  assert.equal(localReviews(360).some(item => item.id === 'expired'), false)
  setLocalReviewFavorite(oldId, false)
  assert.deepEqual(localReviews(30).map(item => item.id), ['new', 'flutter:undated'])
})

test('imports Flutter pen JSON and rejects malformed current exports', async () => {
  const legacy = new File([JSON.stringify({ marks: [{ style: 2, color: 0xff132434, points: [[0.2, 0.3]] }] })], 'legacy.json')
  assert.equal((await importBoard(legacy))[0].pen.brush, 'marker')
  const invalid = new File([JSON.stringify({ version: 1, marks: [{ pen: { brush: 'round' }, points: [[0.2, 0.3]] }] })], 'invalid.json')
  await assert.rejects(importBoard(invalid), /有效/)
})

test('exports and re-imports version 1 boards across all registered brushes', async t => {
  const createdBlobs: Blob[] = []
  let clickedDownload = ''
  const urlDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const revokeDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const docDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const winDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')

  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: (blob: Blob) => {
      createdBlobs.push(blob)
      return 'blob:test-board'
    },
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: () => undefined,
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => {
        const anchor = { href: '', download: '', click() { clickedDownload = this.download } }
        return anchor
      },
    },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout: (fn: () => void) => { fn(); return 0 } },
  })
  t.after(() => {
    if (urlDesc) Object.defineProperty(URL, 'createObjectURL', urlDesc)
    if (revokeDesc) Object.defineProperty(URL, 'revokeObjectURL', revokeDesc)
    if (docDesc) Object.defineProperty(globalThis, 'document', docDesc)
    else Reflect.deleteProperty(globalThis, 'document')
    if (winDesc) Object.defineProperty(globalThis, 'window', winDesc)
    else Reflect.deleteProperty(globalThis, 'window')
  })

  const marks: Mark[] = (Object.keys(brushes) as (keyof typeof brushes)[]).map((brush, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    owner: 'artist-1',
    pen: {
      brush,
      color: '#2783be',
      width: 6 + (index % 5),
      opacity: 0.75,
      pressure: brush !== 'pixel' && brush !== 'fill',
      smoothing: 0.85,
      ...(brush === 'fountain' ? { strength: 0.35 } : {}),
    },
    points: brush === 'fill' ? [[0.5, 0.5, 1]] : [[0.1, 0.2, 0.4], [0.6, 0.7, 0.9]],
    complete: true,
  }))

  exportBoard(marks)
  assert.equal(clickedDownload, '喵朵朵-笔迹.json')
  assert.equal(createdBlobs.length, 1)

  const exportedText = await createdBlobs[0].text()
  const imported = await importBoard(new File([exportedText], 'board.json', { type: 'application/json' }))
  assert.deepEqual(imported, marks)
})

test('imports bare legacy mark arrays and enforces size, uniqueness, and limit guards', async () => {
  const bareLegacy = new File([
    JSON.stringify([{ style: 0, color: 0xff152633, width: 5, points: [[0.2, 0.3], [0.4, 0.5]] }]),
  ], 'bare.json')
  const imported = await importBoard(bareLegacy)
  assert.equal(imported.length, 1)
  assert.equal(imported[0].pen.brush, 'round')

  const oversized = new File([new Uint8Array(1_500_001)], 'huge.json')
  await assert.rejects(importBoard(oversized), /过大/)

  const duplicateId = '00000000-0000-4000-8000-000000000099'
  const dupFile = new File([JSON.stringify({
    version: 1,
    marks: [
      { id: duplicateId, owner: '', pen: { brush: 'round', color: '#152633', width: 5 }, points: [[0.1, 0.1, 1]], complete: true },
      { id: duplicateId, owner: '', pen: { brush: 'round', color: '#152633', width: 5 }, points: [[0.2, 0.2, 1]], complete: true },
    ],
  })], 'dup.json')
  await assert.rejects(importBoard(dupFile), /有效/)

  const tooManyMarks: Mark[] = Array.from({ length: 601 }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    owner: '',
    pen: { brush: 'round', color: '#152633', width: 5 },
    points: [[0.1, 0.1, 1]],
    complete: true,
  }))
  assert.throws(() => exportBoard(tooManyMarks), /导出上限/)

  const tooManyPoints: Mark[] = Array.from({ length: 10 }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    owner: '',
    pen: { brush: 'round', color: '#152633', width: 5 },
    points: Array.from({ length: 1601 }, () => [0.2, 0.2, 1] as [number, number, number]),
    complete: true,
  }))
  assert.throws(() => exportBoard(tooManyPoints), /导出上限/)
})
