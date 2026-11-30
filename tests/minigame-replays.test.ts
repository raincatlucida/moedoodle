import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Store } from '../src/host/store.js'
import type { MinigameResult } from '../src/shared/minigames.js'

test('replay storage upgrades an existing SQLite file and keeps participant access in a standalone backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-minigame-storage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const database = join(directory, 'old.sqlite')
  const initial = new Store(database)
  const alice = await initial.createUser('画家甲', 'replay-alice', 'fixture-only-pass')
  const bob = await initial.createUser('画家乙', 'replay-bob', 'fixture-only-pass')
  initial.close()
  const old = new DatabaseSync(database)
  old.exec('DROP TABLE minigame_replay_access; DROP TABLE minigame_replays')
  old.close()

  const store = new Store(database)
  try {
    const id = randomUUID()
    const secondId = randomUUID()
    const result: MinigameResult = {
      prompt: '浮岛',
      endedEarly: true,
      steps: [{ kind: 'guess', playerId: alice.id, playerName: alice.name, text: '海上岛屿', status: 'submitted' }],
    }
    store.minigameReplays.save(id, 'telephone', '山与海 100%', [alice.id, bob.id], result, 100, 2)
    store.minigameReplays.save(id, 'telephone', '名字不应改变', [randomUUID()], result, 110, 2)
    store.minigameReplays.save(secondId, 'relay', '山与海', [alice.id], result, 200, 2)
    const list = (q?: string) => store.minigameReplays.list(alice.id, { offset: 0, limit: 1, q })
    assert.deepEqual(list().replays.map(replay => replay.id), [secondId])
    assert.equal(list().hasMore, true)
    assert.deepEqual(list('%').replays.map(replay => replay.id), [id])
    assert.equal(list('%').total, 1)
    assert.equal(store.minigameReplays.get(bob.id, id)?.title, '山与海 100%')
    assert.equal(store.minigameReplays.get(bob.id, secondId), undefined)
    const copy = join(directory, 'backup.sqlite')
    await store.backupDatabase(copy)
    const restored = new Store(copy)
    try {
      assert.deepEqual(restored.minigameReplays.get(bob.id, id)?.steps, result.steps)
      assert.equal(restored.minigameReplays.get(bob.id, secondId), undefined)
    } finally { restored.close() }

    store.saveServiceSettings({ ...store.serviceSettings(), maxCloudReviews: 1 })
    assert.equal(store.minigameReplays.get(bob.id, id), undefined)
    assert.equal(list().total, 1)
    assert.equal(list().hasMore, false)
  } finally { store.close() }
})
