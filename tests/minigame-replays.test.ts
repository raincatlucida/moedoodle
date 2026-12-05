import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Store } from '../src/host/store.js'
import type { MinigameReplay, MinigameReplaySummary, MinigameResult } from '../src/shared/minigames.js'
import { statsDayMs } from '../src/shared/stats.js'
import { createClient, startE2EHost } from './e2e/helpers.js'

test('replay storage upgrades an existing SQLite file and keeps participant access in a standalone backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-minigame-storage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const database = join(directory, 'old.sqlite')
  const initial = new Store(database)
  const alice = await initial.createUser('画家甲', 'replay-alice', 'fixture-only-pass')
  const bob = await initial.createUser('画家乙', 'replay-bob', 'fixture-only-pass')
  initial.close()
  const old = new DatabaseSync(database)
  old.exec('ALTER TABLE minigame_replay_access DROP COLUMN favorite')
  old.close()

  const store = new Store(database)
  try {
    const id = randomUUID()
    const secondId = randomUUID()
    const expiredId = randomUUID()
    const now = Date.now()
    const result: MinigameResult = {
      prompt: '浮岛',
      endedEarly: true,
      steps: [{ kind: 'guess', playerId: alice.id, playerName: alice.name, text: '海上岛屿', status: 'submitted' }],
    }
    store.minigameReplays.save(id, 'telephone', '山与海 100%', [alice.id, bob.id], result, now - 2 * statsDayMs)
    store.minigameReplays.save(id, 'telephone', '名字不应改变', [randomUUID()], result, now)
    store.minigameReplays.save(secondId, 'relay', '山与海', [alice.id], result, now)
    store.minigameReplays.save(expiredId, 'relay', '过期回放', [alice.id], result, now - 2 * statsDayMs)
    const list = (q?: string) => store.minigameReplays.list(alice.id, { offset: 0, limit: 1, q })
    assert.deepEqual(list().replays.map(replay => replay.id), [secondId])
    assert.equal(list().hasMore, true)
    assert.deepEqual(list('%').replays.map(replay => replay.id), [id])
    assert.equal(list('%').total, 1)
    assert.equal(store.minigameReplays.get(bob.id, id)?.title, '山与海 100%')
    assert.equal(store.minigameReplays.get(bob.id, secondId), undefined)
    assert.equal(store.minigameReplays.setFavorite(bob.id, secondId, true), undefined)
    assert.equal(store.minigameReplays.setFavorite(bob.id, id, true), true)
    assert.equal(store.minigameReplays.get(bob.id, id)?.favorite, true)
    assert.equal(store.minigameReplays.get(alice.id, id)?.favorite, false)
    const copy = join(directory, 'backup.sqlite')
    await store.backupDatabase(copy)
    const restored = new Store(copy)
    try {
      assert.deepEqual(restored.minigameReplays.get(bob.id, id)?.steps, result.steps)
      assert.equal(restored.minigameReplays.get(bob.id, id)?.favorite, true)
      assert.equal(restored.minigameReplays.get(bob.id, secondId), undefined)
    } finally { restored.close() }

    store.saveServiceSettings({ ...store.serviceSettings(), maxCloudReviews: 1 })
    assert.equal(list().total, 3)
    store.saveServiceSettings({ ...store.serviceSettings(), historyRetentionDays: 1 })
    assert.equal(store.minigameReplays.get(alice.id, expiredId), undefined)
    assert.equal(store.minigameReplays.get(bob.id, id)?.favorite, true)
    assert.equal(list().total, 2)
    assert.equal(store.minigameReplays.setFavorite(bob.id, id, false), false)
    store.pruneReviewHistory()
    assert.equal(store.minigameReplays.get(bob.id, id), undefined)
    assert.equal(list().total, 1)
    assert.equal(list().hasMore, false)
    assert.equal(store.stats.games.summary(undefined).find(row => row.mode === 'telephone')?.endedEarly, 1)
  } finally { store.close() }
})

test('minigame history filters and sorts the signed-in participant’s favorites', async t => {
  const host = await startE2EHost({}, t)
  const alice = createClient(host.origin)
  const bob = createClient(host.origin)
  const outsider = createClient(host.origin)
  const account = await alice.register('minigame_pin_alice', 'PinAlice123!')
  const other = await bob.register('minigame_pin_bob', 'PinBob123!')
  await outsider.register('minigame_pin_other', 'PinOther123!')
  const pinned = randomUUID()
  const recent = randomUUID()
  const seed = new Store(host.dbPath)
  try {
    const result: MinigameResult = { endedEarly: false, steps: [] }
    seed.minigameReplays.save(pinned, 'relay', '较早收藏', [account.id, other.id], result, Date.now() - 2 * statsDayMs)
    seed.minigameReplays.save(recent, 'relay', '最新回放', [account.id, other.id], result, Date.now())
  } finally { seed.close() }

  const root = '/api/minigame-replays'
  const setFavorite = (client: typeof alice, id: string) =>
    client.request<{ favorite: boolean }>('PATCH', `${root}/${id}/favorite`, { body: { favorite: true } })
  const list = (client: typeof alice, query = '') =>
    client.get<{ replays: MinigameReplaySummary[] }>(root + query)
  assert.equal((await setFavorite(outsider, pinned)).status, 404)
  assert.deepEqual((await setFavorite(alice, pinned)).data, { favorite: true })
  assert.deepEqual((await list(alice)).data.replays.map(replay => [replay.id, replay.favorite]), [[pinned, true], [recent, false]])
  assert.deepEqual((await list(alice, '?favorite=only')).data.replays.map(replay => replay.id), [pinned])
  assert.deepEqual((await list(alice, '?period=today')).data.replays.map(replay => replay.id), [recent])
  assert.deepEqual((await list(bob)).data.replays.map(replay => replay.id), [recent, pinned])
  assert.equal((await alice.get<{ replay: MinigameReplay }>(root + '/' + pinned)).data.replay.favorite, true)
})
