import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join as joinPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { RoomState, RoomSummary } from '../src/shared/protocol.js'
import type { GameStatsRow, StatsReport } from '../src/shared/stats.js'
import { bundledGamePlugins } from '../src/shared/minigames.js'
import { GameStatsStore } from '../src/host/game-stats.js'
import { MinigameReplayStore } from '../src/host/minigame-replays.js'
import { createClient, openWs, startE2EHost, type HttpClient, type WsClient } from './e2e/helpers.js'

function storage(t: TestContext, seedLegacyPlugins = false) {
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
  if (seedLegacyPlugins) db.exec(`
    CREATE TABLE game_plugins (id TEXT PRIMARY KEY, manifest TEXT);
    INSERT INTO game_plugins VALUES ('relay', '{"name":"独立答题包"}');
    CREATE TABLE game_plugin_stats (account_id TEXT, plugin_id TEXT, plays INTEGER);
    INSERT INTO game_plugin_stats VALUES ('alice', 'relay', 4), ('bob', 'relay', 1);
  `)
  return { db, games: new GameStatsStore(db, actor), replays, actor }
}

test('plugin stats preserve legacy totals across migration and separate uploaded IDs from matching bundled IDs', t => {
  const { db, games, actor } = storage(t, true)
  const plugin = { id: 'relay', name: '独立答题包', version: '2.0.0', revision: 'new-content', roundCount: 2 }
  const alice = actor('alice')!
  const bob = actor('bob')!
  const matchId = 'solo-record'
  const rounds = [{ prompt: '试题', correctLabel: '正确选项', answered: 1, correct: 1 }]
  games.start('built-in-record', 'relay', ['alice', 'bob'], 10)
  games.finish('built-in-record', false, 20)
  games.startPlugin(matchId, plugin, 'solo', ['alice'], 30, 50)
  games.startPlugin(matchId, { ...plugin, version: '3.0.0' }, 'solo', ['bob'], 31, 60)
  games.expireSolo(55)
  assert.equal(games.pluginMatch(matchId, alice)?.match.status, 'active')
  games.finishPlugin(matchId, 'completed', 57, [{ id: 'alice', score: 1 }], rounds)
  games.finishPlugin(matchId, 'endedEarly', 58)
  db.exec("UPDATE game_plugin_stats SET plays = 5 WHERE account_id = 'alice'; DELETE FROM game_plugins")
  const reopened = new GameStatsStore(db, actor)
  assert.deepEqual({ ...db.prepare("SELECT source, pluginName, pluginVersion FROM stats_games WHERE id = 'built-in-record'").get() }, {
    source: 'bundled', pluginName: bundledGamePlugins.relay.name, pluginVersion: bundledGamePlugins.relay.version,
  })
  assert.equal(reopened.summary(undefined, alice).find(row => row.mode === 'relay')?.starts, 1)
  assert.equal(reopened.pluginReport(undefined, alice).rows[0]?.starts, 1)
  assert.equal(reopened.pluginReport(undefined, alice).rows[0]?.bestPercent, 50)
  assert.equal(reopened.pluginReport(undefined).legacyCompleted, 5)
  assert.deepEqual(reopened.pluginReport(undefined, alice).legacy, [{ pluginId: 'relay', name: '独立答题包', completed: 4 }])
  assert.deepEqual(reopened.pluginReport(0, alice).legacy, [])
  assert.deepEqual(reopened.pluginMatch(matchId, alice), {
    match: {
      id: matchId, pluginId: 'relay', name: '独立答题包', version: '2.0.0', session: 'solo',
      startedAt: 30, settledAt: 57, status: 'completed', score: 1, totalRounds: 2,
    },
    rounds,
  })
  assert.equal(reopened.pluginMatch(matchId, bob), undefined)
})

test('process recovery interrupts hosted matches while solo sessions resume until their expiry', t => {
  const { db, games, actor } = storage(t)
  const plugin = { id: 'quiz', name: '联机问答', version: '1.0.0', revision: 'fixed', roundCount: 1 }
  games.startPlugin('room', plugin, 'room', ['alice', 'bob'], 10)
  games.startPlugin('solo', plugin, 'solo', ['alice'], 20, 100)
  const reopened = new GameStatsStore(db, actor)
  reopened.interruptOpen()
  reopened.expireSolo(99)
  assert.equal(reopened.pluginMatch('room')?.match.status, 'interrupted')
  assert.equal(reopened.pluginMatch('solo')?.match.status, 'active')
  reopened.expireSolo(100)
  assert.equal(reopened.pluginMatch('solo')?.match.status, 'interrupted')
  assert.equal(reopened.pluginMatch('solo')?.match.settledAt, 100)
})

test('a persisted room settlement survives restart and is applied once after storage recovers', t => {
  const { db, games, actor } = storage(t)
  const plugin = { id: 'quiz', name: '联机问答', version: '1.0.0', revision: 'fixed', roundCount: 1 }
  const rounds = [{ prompt: '试题', correctLabel: '正确选项', answered: 1, correct: 1 }]
  games.startPlugin('recoverable-room', plugin, 'room', ['alice', 'bob'], 10)
  games.rememberRoomSettlement({
    id: 'recoverable-room', status: 'completed', at: 20,
    scores: [{ id: 'alice', score: 1, left: false }, { id: 'bob', score: 0, left: true }], rounds,
  })
  const bobActor = actor('bob')!
  const queued = JSON.parse(String(db.prepare("SELECT payload FROM stats_room_settlements WHERE gameId = 'recoverable-room'").get()?.payload))
  assert.equal(queued.scores, undefined)
  assert.equal(queued.actorScores[1].id, bobActor)
  db.prepare('DELETE FROM accounts WHERE id = ?').run('bob')
  db.exec(`CREATE TRIGGER blocked_recovery BEFORE UPDATE OF status ON stats_games
    WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture'); END`)
  const reopened = new GameStatsStore(db, actor)
  const logs = t.mock.method(console, 'error', () => {})
  reopened.interruptOpen()
  logs.mock.restore()
  assert.equal(reopened.pluginMatch('recoverable-room')?.match.status, 'active')
  assert.equal(reopened.pluginMatch('recoverable-room')?.match.settlementPending, true)
  assert.equal(reopened.pluginReport(undefined).rows[0].settlementPending, 1)
  assert.equal(reopened.pluginReport(undefined).rows[0].active, 0)
  db.exec('DROP TRIGGER blocked_recovery')
  reopened.recoverRoomSettlements()
  reopened.recoverRoomSettlements()
  const saved = reopened.pluginMatch('recoverable-room', actor('alice'))
  assert.equal(saved?.match.status, 'completed')
  assert.equal(saved?.match.settlementPending, undefined)
  assert.equal(saved?.match.score, 1)
  assert.deepEqual(saved?.rounds, rounds)
  const departed = db.prepare("SELECT score, departed FROM stats_game_members WHERE gameId = 'recoverable-room' AND actorId = ?").get(bobActor)
  assert.deepEqual({ ...departed }, { score: 0, departed: 1 })
  assert.equal(db.prepare('SELECT count(*) AS count FROM stats_room_settlements').get()?.count, 0)

  games.startPlugin('legacy-queue', plugin, 'room', ['alice'], 30)
  db.prepare('INSERT INTO stats_room_settlements VALUES (?, ?)').run('legacy-queue', JSON.stringify({
    id: 'legacy-queue', status: 'completed', at: 40, scores: [{ id: 'alice', score: 1 }], rounds,
  }))
  reopened.recoverRoomSettlements()
  assert.equal(reopened.pluginMatch('legacy-queue', actor('alice'))?.match.score, 1)
})

test('minigame statistics count live starts, handle departures and clock corrections, and preserve anonymized totals', t => {
  const { db, games, actor } = storage(t)
  games.start('normal', 'relay', ['alice', 'guest', 'guest'], 500)
  games.start('normal', 'lightning', ['viewer'], 300)
  assert.equal(db.prepare("SELECT pluginVersion FROM stats_games WHERE id = 'normal'").get()?.pluginVersion, bundledGamePlugins.relay.version)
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

test('retained replays are backfilled once with unknown personal completion and statistics survive replay expiry', t => {
  const { db, games, replays, actor } = storage(t)
  replays.save('old', 'duet', '之前的双人默契画', ['alice', 'bob'], { endedEarly: false, steps: [] }, 100)
  replays.save('before', 'duet', '之前的提前结束', ['bob', 'guest'], { endedEarly: true, steps: [] }, 90)
  games.start('live', 'duet', ['alice', 'bob'], 200)
  games.finish('live', false, 2200)
  replays.save('live', 'duet', '新局', ['alice', 'bob'], { endedEarly: false, steps: [] }, 2200)
  games.backfill()
  games.backfill()
  assert.equal(db.prepare("SELECT pluginVersion FROM stats_games WHERE id = 'old'").get()?.pluginVersion, null)
  assert.equal(replays.prune(100), 2)
  assert.equal(replays.get('alice', 'live')?.title, '新局')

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
  replays.save('pending', 'relay', '已保存回放', ['alice', 'bob'], { endedEarly: false, steps: [] }, 3100)
  games.backfill()
  games.interruptOpen()
  const relay = games.summary(undefined, actor('alice'))[0]
  assert.equal(relay.starts, 1)
  assert.equal(relay.completed, 1)
  assert.equal(relay.interrupted, 0)
  assert.equal(relay.backfilled, 0)
  assert.equal(relay.averageSeconds, 3)
})

test('targeted replay reconciliation backfills only the requested missing statistics once', t => {
  const { db, games, replays, actor } = storage(t)
  const result = { endedEarly: false, steps: [] }
  replays.save('wanted', 'relay', '恢复本局统计', ['alice'], result, 3000, 20)
  replays.save('unrelated', 'duet', '另一局回放', ['alice'], result, 3500, 20)
  games.backfill('wanted')
  games.backfill('wanted')
  assert.equal(db.prepare('SELECT count(*) AS count FROM stats_games').get()?.count, 1)
  assert.equal(games.summary(undefined, actor('alice'))[0].starts, 1)
  assert.equal(games.summary(undefined, actor('alice'))[0].unknownCompletions, 1)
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
  const finish = GameStatsStore.prototype.finish
  const failSettlement = t.mock.method(GameStatsStore.prototype, 'finish', function (this: GameStatsStore, ...args: Parameters<GameStatsStore['finish']>) {
    if (args[0] === start.minigame!.id) throw new Error('fixture: statistics settlement write failed')
    return finish.apply(this, args)
  })
  first.send({ type: 'minigame-action', action: 'submit', stepId: start.minigame!.stepId })
  await state(first, value => value.phase === 'finished')
  assert.equal(failSettlement.mock.callCount(), 1)
  failSettlement.mock.restore()
  const result = await personal(alice, 'relay')
  assert.equal(result?.starts, 1)
  assert.equal(result?.completed, 1)
  assert.equal(result?.averageSeconds, 7.5)
  assert.equal((await personal(bob, 'relay'))?.completed, 0)
  assert.equal((await personal(spectator, 'relay'))?.starts ?? 0, 0)
  const linked = (await alice.get<StatsReport>('/api/stats/me?range=all')).data.bundledReplays
  assert.equal(linked?.[0]?.id, start.minigame!.id)
  assert.equal(linked?.[0]?.version, bundledGamePlugins.relay.version)
  assert.equal((await alice.get('/api/minigame-replays/' + start.minigame!.id)).status, 200)
  assert.equal((await spectator.get<StatsReport>('/api/stats/me?range=all')).data.bundledReplays, undefined)
  assert.equal((await spectator.get('/api/minigame-replays/' + start.minigame!.id)).status, 404)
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
  const siteReport = await admin.get<StatsReport>('/api/admin/stats?range=all')
  assert.equal(siteReport.status, 200)
  const recent = siteReport.data.recentBundledGames?.find(match => match.id === start.minigame!.id)
  assert.deepEqual(recent, {
    id: start.minigame!.id, mode: 'relay', startedAt: now - 7500, version: bundledGamePlugins.relay.version, status: 'completed',
  })
  assert.equal((await admin.get('/api/minigame-replays/' + start.minigame!.id)).status, 404)
  assert.equal((await alice.get('/api/admin/stats?range=all')).status, 403)
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const copy = joinPath(host.dir, 'restored-stats.sqlite')
  await writeFile(copy, Buffer.from(await backup.arrayBuffer()))
  const restored = new DatabaseSync(copy, { readOnly: true })
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.equal(restored.prepare("SELECT status FROM stats_games WHERE mode = 'relay'").get()?.status, 'completed')
    assert.deepEqual({ ...restored.prepare(`
      SELECT game.pluginVersion AS version, replay.mode AS replayMode
      FROM stats_games game JOIN minigame_replays replay ON replay.id = game.id
      WHERE game.id = ?
    `).get(start.minigame!.id) }, { version: bundledGamePlugins.relay.version, replayMode: 'relay' })
    assert.equal(restored.prepare("SELECT status FROM stats_games WHERE mode = 'lightning'").get()?.status, 'interrupted')
    assert.equal(restored.prepare("SELECT sum(departed) AS total FROM stats_game_members").get()?.total, 1)
  } finally { restored.close() }
})
