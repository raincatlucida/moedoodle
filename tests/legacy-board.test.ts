import { test } from 'node:test'
import assert from 'node:assert/strict'
import { convertLegacyMarks } from '../src/shared/legacy-strokes.js'
import { deleteLocalReview, importBoard, localReviews, saveLocalReviewSession } from '../src/browser/local-boards.js'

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
  assert.equal(saveLocalReviewSession('新练习', review.records!), true)
  assert.equal(localReviews()[0].records?.length, 2)
  deleteLocalReview(review.id!)
  assert.equal(localReviews().length, 1)
  assert.equal(store.get(legacyKey), legacy)
})

test('imports Flutter pen JSON and rejects malformed current exports', async () => {
  const legacy = new File([JSON.stringify({ marks: [{ style: 2, color: 0xff132434, points: [[0.2, 0.3]] }] })], 'legacy.json')
  assert.equal((await importBoard(legacy))[0].pen.brush, 'marker')
  const invalid = new File([JSON.stringify({ version: 1, marks: [{ pen: { brush: 'round' }, points: [[0.2, 0.3]] }] })], 'invalid.json')
  await assert.rejects(importBoard(invalid), /有效/)
})
