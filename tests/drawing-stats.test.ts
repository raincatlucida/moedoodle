import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ApiResponseError } from '../src/browser/api.js'
import { createLocalDrawingStats } from '../src/browser/drawing-stats.js'
import { DrawingStatsStore } from '../src/host/drawing-stats.js'
import { drawingStatsReceiptDays, statsDayMs, type LocalDrawingStroke } from '../src/shared/stats.js'

test('drawing counts use Beijing receipt dates, exclude eraser colors, and deduplicate by player and stroke', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE stats_actors (id TEXT PRIMARY KEY);
      INSERT INTO stats_actors (id) VALUES ('first'), ('second');`)
    const store = new DrawingStatsStore(db, id => ['first', 'second'].includes(id) ? id : undefined)
    const midnight = Date.parse('2026-12-02T00:00:00+08:00')
    const red = { id: 'red-brush', brush: 'round', color: '#ff0000' } as const
    assert.equal(store.record('first', 'online', [red], midnight - 1), 1)
    assert.equal(store.recordLocal('first', [
      { ...red, source: 'practice' },
      { id: 'erase', brush: 'eraser', source: 'practice', color: '#ff0000' },
      { id: 'blue-fill', brush: 'fill', source: 'solo', color: '#0000ff' },
    ], midnight), 2)
    assert.equal(store.record('second', 'online', [red], midnight), 1)
    assert.equal(store.record('unknown', 'online', [red], midnight), 0)
    assert.deepEqual(store.summary(undefined), {
      strokes: 4,
      brushes: [{ key: 'round', players: 2, count: 2 }, { key: 'eraser', players: 1, count: 1 }, { key: 'fill', players: 1, count: 1 }],
      colors: [{ key: 'red', players: 2, count: 2 }, { key: 'blue', players: 1, count: 1 }],
    })
    assert.deepEqual(store.summary('2026-12-02', 'first'), {
      strokes: 2,
      brushes: [{ key: 'eraser', players: 1, count: 1 }, { key: 'fill', players: 1, count: 1 }],
      colors: [{ key: 'blue', players: 1, count: 1 }],
    })
    assert.equal(store.pruneReceipts(midnight + drawingStatsReceiptDays * statsDayMs + 1), 4)
    assert.equal(store.summary(undefined).strokes, 4)
  } finally { db.close() }
})

test('a failed drawing-count transaction can be retried without consuming the stroke receipt', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE stats_actors (id TEXT PRIMARY KEY); INSERT INTO stats_actors VALUES ('actor')")
    const store = new DrawingStatsStore(db, () => 'actor')
    const stroke = { id: 'retry-stroke', color: '#00ff00', brush: 'round' } as const
    db.exec(`CREATE TRIGGER reject_color BEFORE INSERT ON drawing_color_usage
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`)
    assert.throws(() => store.record('participant', 'online', [stroke]), /test failure/)
    assert.equal(store.summary(undefined).strokes, 0)
    db.exec('DROP TRIGGER reject_color')
    assert.equal(store.record('participant', 'online', [stroke]), 1)
    assert.equal(store.summary(undefined).strokes, 1)
  } finally { db.close() }
})

function memoryQueue() {
  const entries: Array<LocalDrawingStroke & { account: string; queuedAt: number }> = []
  return {
    entries,
    async append(stroke: (typeof entries)[number]) { entries.push(stroke) },
    async read(account: string) { return entries.filter(entry => entry.account === account) },
    async remove(account: string, ids: string[]) {
      for (let index = entries.length - 1; index >= 0; index--) {
        if (entries[index].account === account && ids.includes(entries[index].id)) entries.splice(index, 1)
      }
    },
  }
}

test('local statistics stay linked to the account at the start of a stroke, including offline and after a change of login', async () => {
  const queue = memoryQueue()
  const sent: Array<{ account: string; strokes: LocalDrawingStroke[] }> = []
  let owner: string | undefined = 'old-account'
  let online = false
  const collector = createLocalDrawingStats({
    accountId: () => owner, online: () => online, queue, identityChanged: () => assert.fail('unexpected identity error'),
    async send(account, strokes) { sent.push({ account, strokes }) },
  })
  const captureOld = collector.capture('practice')!
  owner = 'new-account'
  collector.accountChanged()
  captureOld({ id: 'one', brush: 'marker', color: '#ff0000' })
  collector.capture('solo')!({ id: 'two', brush: 'fill', color: '#0000ff' })
  await collector.flush()
  assert.equal(sent.length, 0)
  online = true
  await collector.flush()
  assert.deepEqual(sent, [{ account: 'new-account', strokes: [{ id: 'two', brush: 'fill', color: '#0000ff', source: 'solo' }] }])
  assert.equal(queue.entries.length, 1)
  owner = 'old-account'
  collector.accountChanged()
  await collector.flush()
  assert.deepEqual(sent.at(-1), { account: 'old-account', strokes: [{ id: 'one', brush: 'marker', color: '#ff0000', source: 'practice' }] })
  assert.equal(queue.entries.length, 0)
  owner = undefined
  collector.accountChanged()
  assert.equal(collector.capture('practice'), undefined)
})

test('local upload preserves stroke IDs after a lost acknowledgment and waits after a session mismatch', async () => {
  const queue = memoryQueue()
  let attempts = 0
  let mismatches = 0
  let recorded = ''
  const collector = createLocalDrawingStats({
    accountId: () => 'account', online: () => true, queue, identityChanged: () => { mismatches++ },
    async send(_, strokes) {
      attempts++
      if (attempts === 1) {
        recorded = strokes[0].id
        throw new Error('network interrupted after save')
      }
      if (attempts === 2) throw new ApiResponseError(409, 'stats_identity_changed', '登录账号已变化')
      assert.equal(strokes[0].id, recorded)
    },
  })
  collector.capture('practice')!({ id: 'retry', brush: 'pencil', color: '#222222' })
  await collector.flush()
  assert.equal(queue.entries.length, 1)
  await collector.flush()
  await collector.flush()
  assert.equal(mismatches, 1)
  assert.equal(attempts, 2)
  assert.equal(queue.entries.length, 1)
  collector.accountChanged()
  await collector.flush()
  assert.equal(attempts, 3)
  assert.equal(queue.entries.length, 0)
})
