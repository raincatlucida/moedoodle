import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { clearSoloRecovery, readSoloRecovery, writeSoloRecovery, type SoloRecovery } from '../src/browser/solo-recovery.js'
import { localReviews, saveLocalReviewSession, setLocalReviewFavorite } from '../src/browser/local-boards.js'
import type { Mark } from '../src/shared/protocol.js'

function installStorage(t: TestContext, kind: 'sessionStorage' | 'localStorage') {
  const values = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, kind)
  Object.defineProperty(globalThis, kind, { configurable: true, value: {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
    removeItem: (name: string) => values.delete(name),
  } })
  t.after(() => {
    if (before) Object.defineProperty(globalThis, kind, before)
    else Reflect.deleteProperty(globalThis, kind)
  })
}

function drawing() {
  return Array.from({ length: 5 }, (): Mark => ({
    id: crypto.randomUUID(), owner: 'artist', pen: { brush: 'round', color: '#2196f3', width: 4 },
    points: [[0.1, 0.2, 1], [0.8, 0.4, 1]], complete: true,
  }))
}

test('solo recovery retains round, remaining time, marks and distinct local/cloud outcomes', t => {
  installStorage(t, 'sessionStorage')
  const draft: SoloRecovery = {
    id: crypto.randomUUID(), owner: 'artist', startedAt: 2000, category: '全部', rounds: 2, index: 1,
    seconds: 60, roundSeconds: 60, phase: 'drawing', remainingMs: 43_250, choices: ['山', '云'], answer: '云',
    records: [{ answer: '房子', marks: drawing(), localSave: 'saved', cloudSave: 'unconfirmed' }],
    marks: drawing(),
  }
  assert.equal(writeSoloRecovery(draft), true)
  assert.deepEqual(readSoloRecovery(), draft)
  assert.equal(writeSoloRecovery({ ...draft, phase: 'finished' }), true)
  assert.equal(readSoloRecovery(), undefined)
  clearSoloRecovery()
  assert.equal(readSoloRecovery(), undefined)
})

test('solo local history updates the same pinned archive as completed rounds are saved', t => {
  installStorage(t, 'localStorage')
  const id = 'solo:' + crypto.randomUUID()
  const records = [{ answer: '猫', marks: drawing() }, { answer: '狗', marks: drawing() }]
  assert.equal(saveLocalReviewSession('单人练习 · 1 题', records.slice(0, 1), 30, id), true)
  setLocalReviewFavorite(id, true)
  assert.equal(saveLocalReviewSession('单人练习 · 2 题', records, 30, id), true)
  assert.equal(localReviews().length, 1)
  assert.equal(localReviews()[0].id, id)
  assert.equal(localReviews()[0].favorite, true)
  assert.deepEqual(localReviews()[0].records?.map(record => record.answer), ['猫', '狗'])
})
