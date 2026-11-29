import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join as joinPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { RoomState, RoomSummary } from '../src/shared/protocol.js'
import type { GameStatsRow, StatsReport } from '../src/shared/stats.js'
import { GameStatsStore } from '../src/host/game-stats.js'
import { MinigameReplayStore } from '../src/host/minigame-replays.js'
import { createClient, openWs, startE2EHost, type HttpClient, type WsClient } from './e2e/helpers.js'

function storage(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    INSERT INTO accounts VALUES ('alice'), ('bob'), ('guest'), ('viewer');
    CREATE TABLE stats_actors (
      id TEXT PRIMARY KEY, account TEXT UNIQUE REFERENCES accounts(id) ON DELETE SET NULL
    );
  `)
  const replays = new MinigameReplayStore(db)
  const actor = (account: string) => {
    const record = db.prepare('SELECT id FROM stats_actors WHERE account = ?').get(account)
    if (record) return String(record.id)
    const created = db.prepare(`
      INSERT INTO stats_actors(id, account) SELECT ?, id FROM accounts WHERE id = ? RETURNING id
    `).get(account + '-stats', account)
    return typeof created?.id === 'string' ? created.id : undefined
  }
  return { db, games: new GameStatsStore(db, actor), replays, actor }
}

test('minigame statistics count live starts, handle departures and clock corrections, and preserve anonymized totals', t => {
  const { db, games, actor } = storage(t)
  games.start('normal', 'relay', ['alice', 'guest', 'guest'], 500)
  games.start('normal', 'lightning', ['viewer'], 300)
  assert.equal(games.summary(undefined, actor('viewer'))[0].starts, 0)
  assert.equal(games.summary(undefined)[0].active, 1)
  db.prepare('DELETE FROM accounts WHERE id = ?').run('guest')
  games.leave('normal', 'guest')
  games.finish('normal', false, 6500)
  games.finish('normal', true, 8000)
  games.leave('normal', 'alice')
  games.start('early', 'relay', ['alice', 'bob'], 10_000)
  games.finish('early', true, 9_000)
  games.start('crash', 'relay', ['alice', 'bob'], 12_000)
  games.interruptOpen()
  games.interruptOpen()
  games.finish('crash', false, 13_000)

  const all = games.summary(undefined)[0]
  assert.deepEqual(all, {
    mode: 'relay', starts: 3, participations: 6, players: 3, completed: 1, endedEarly: 1,
    interrupted: 1, active: 0, averageSeconds: 6, durationSamples: 1, backfilled: 0,
    unknownCompletions: 0, left: 1,
  })
  const guest = games.summary(undefined, 'guest-stats')[0]
  assert.equal(guest.starts, 1)
  assert.equal(guest.completed, 0)
  assert.equal(guest.left, 1)
  assert.equal(games.summary(10_000, actor('alice'))[0].starts, 2)
  assert.equal(games.summary(10_001)[0].starts, 1)
  assert.equal(games.summary(undefined)[1].starts, 0)
})

test('retained replays are backfilled once with unknown personal completion and survive replay trimming', t => {
  const { games, replays, actor } = storage(t)
  replays.save('old', 'duet', '之前的双人默契画', ['alice', 'bob'], { endedEarly: false, steps: [] }, 100, 20)
  replays.save('before', 'duet', '之前的提前结束', ['bob', 'guest'], { endedEarly: true, steps: [] }, 90, 20)
  games.start('live', 'duet', ['alice', 'bob'], 200)
  games.finish('live', false, 2200)
  replays.save('live', 'duet', '新局', ['alice', 'bob'], { endedEarly: false, steps: [] }, 2200, 20)
  games.backfill()
  games.backfill()
  replays.trim(1)

  const all = games.summary(undefined).find(row => row.mode === 'duet')!
  assert.deepEqual(all, {
    mode: 'duet', starts: 3, participations: 6, players: 3, completed: 2, endedEarly: 1,
    interrupted: 0, active: 0, averageSeconds: 2, durationSamples: 1, backfilled: 2,
    unknownCompletions: 0, left: 0,
  })
  const alice = games.summary(undefined, actor('alice')).find(row => row.mode === 'duet')!
  assert.equal(alice.starts, 2)
  assert.equal(alice.completed, 1)
  assert.equal(alice.unknownCompletions, 1)
  assert.equal(games.summary(100, actor('bob')).find(row => row.mode === 'duet')?.starts, 2)
  assert.equal(replays.get('alice', 'old'), undefined)
})

test('a replay that was written before a statistics settlement failure repairs a live match on startup', t => {
  const { games, replays, actor } = storage(t)
  games.start('pending', 'relay', ['alice', 'bob'], 100)
  replays.save('pending', 'relay', '已保存回放', ['alice', 'bob'], { endedEarly: false, steps: [] }, 3100, 20)
  games.backfill()
  games.interruptOpen()
  const relay = games.summary(undefined, actor('alice'))[0]
  assert.equal(relay.starts, 1)
  assert.equal(relay.completed, 1)
  assert.equal(relay.interrupted, 0)
  assert.equal(relay.backfilled, 0)
  assert.equal(relay.averageSeconds, 3)
})

async function state(socket: WsClient, predicate: (value: RoomState) => boolean) {
  return (await socket.waitFor('state', event => predicate(event.state as unknown as RoomState))).state as unknown as RoomState
}

async function join(t: TestContext, client: HttpClient, room: string) {
  const socket = await openWs(t, client.origin, client.cookie)
  socket.send({ type: 'join', room })
  await state(socket, value => value.room.id === room)
  return socket
}

async function personal(client: HttpClient, mode: GameStatsRow['mode']) {
  const response = await client.get<StatsReport>('/api/stats/me?range=all')
  assert.equal(response.status, 200, response.text)
  return response.data.games.find(row => row.mode === mode)
}

test('relay enrollment follows its real room lifecycle and excludes spectators and reconnections', { timeout: 12_000 }, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const host = await startE2EHost({}, t)
  const alice = createClient(host.origin)
  const bob = createClient(host.origin)
  const spectator = createClient(host.origin)
  const a = await alice.register('stats-relay-alice', 'Stats-test-password!')
  const b = await bob.register('stats-relay-bob', 'Stats-test-password!')
  await spectator.register('stats-relay-viewer', 'Stats-test-password!')
  const room = await alice.post<{ room: RoomSummary }>('/api/rooms', { title: '统计接龙', mode: 'relay', capacity: 4 })
  assert.equal(room.status, 201, room.text)
  const roomId = room.data.room.id
  const first = await join(t, alice, roomId)
  first.send({ type: 'start' })
  await first.waitFor('error')
  assert.equal((await personal(alice, 'relay'))?.starts ?? 0, 0)
  const second = await join(t, bob, roomId)
  await state(first, value => value.players.filter(player => player.online).length === 2)
  first.send({ type: 'start' })
  const start = await state(first, value => value.minigame?.task === 'draw')
  assert.equal((await personal(alice, 'relay'))?.active, 1)
  assert.equal((await personal(bob, 'relay'))?.starts, 1)
  await join(t, spectator, roomId)
  second.ws.close()
  await state(first, value => value.players.some(player => player.id === b.id && !player.online))
  const returned = await join(t, bob, roomId)
  assert.equal((await personal(bob, 'relay'))?.starts, 1)
  assert.equal((await personal(bob, 'relay'))?.left, 0)
  returned.send({ type: 'leave' })
  await state(first, value => !value.players.some(player => player.id === b.id))
  assert.equal((await personal(bob, 'relay'))?.left, 1)

  now += 7_500
  first.send({ type: 'minigame-action', action: 'submit', stepId: start.minigame!.stepId })
  await state(first, value => value.phase === 'finished')
  const result = await personal(alice, 'relay')
  assert.equal(result?.starts, 1)
  assert.equal(result?.completed, 1)
  assert.equal(result?.averageSeconds, 7.5)
  assert.equal((await personal(bob, 'relay'))?.completed, 0)
  assert.equal((await personal(spectator, 'relay'))?.starts ?? 0, 0)
  const persisted = new DatabaseSync(host.dbPath)
  try {
    persisted.exec('PRAGMA foreign_keys = ON')
    const lookup = persisted.prepare('SELECT id FROM stats_actors WHERE account = ?')
    new GameStatsStore(persisted, account => lookup.get(account)?.id as string | undefined)
      .start('unsettled-on-restart', 'lightning', [a.id, b.id], now)
  } finally { persisted.close() }
  await host.reopen()
  alice.origin = host.origin
  assert.equal((await personal(alice, 'relay'))?.completed, 1)
  assert.equal((await personal(alice, 'relay'))?.backfilled, 0)
  assert.equal((await personal(alice, 'lightning'))?.interrupted, 1)
  assert.equal((await personal(alice, 'lightning'))?.averageSeconds, null)

  const admin = createClient(host.origin)
  await admin.setupAdmin('stats-backup-admin', 'Stats-test-password!')
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const copy = joinPath(host.dir, 'restored-stats.sqlite')
  await writeFile(copy, Buffer.from(await backup.arrayBuffer()))
  const restored = new DatabaseSync(copy, { readOnly: true })
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.equal(restored.prepare("SELECT status FROM stats_games WHERE mode = 'relay'").get()?.status, 'completed')
    assert.equal(restored.prepare("SELECT status FROM stats_games WHERE mode = 'lightning'").get()?.status, 'interrupted')
    assert.equal(restored.prepare("SELECT sum(departed) AS total FROM stats_game_members").get()?.total, 1)
  } finally { restored.close() }
})
