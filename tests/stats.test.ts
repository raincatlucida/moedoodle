import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { beijingDay, drawingColorFamily, statsAccountHeader, statsSince, type PublicStats, type StatsReport } from '../src/shared/stats.js'
import type { RoomState, RoomSummary } from '../src/shared/protocol.js'
import { createClient, openWs, startE2EHost } from './e2e/helpers.js'

test('statistics ranges roll over at Beijing midnight and colors have stable families', () => {
  const before = Date.parse('2026-11-28T15:59:59.999Z')
  const after = before + 1
  assert.equal(beijingDay(before), '2026-11-28')
  assert.equal(beijingDay(after), '2026-11-29')
  assert.equal(beijingDay(statsSince('7d', after)!), '2026-11-23')
  assert.equal(beijingDay(statsSince('30d', after)!), '2026-10-31')
  assert.equal(statsSince('all', after), undefined)
  assert.equal(drawingColorFamily('#FF0000'), 'red')
  assert.equal(drawingColorFamily('#0000ff'), 'blue')
  assert.equal(drawingColorFamily('#00ffff'), 'cyan')
  assert.equal(drawingColorFamily('#808080'), 'gray')
  assert.equal(drawingColorFamily('#000000'), 'black')
  assert.equal(drawingColorFamily('#ffffff'), 'white')
})

test('local drawing is account-bound and idempotent, and online guest strokes qualify trends at three distinct players', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const alice = createClient(host.origin)
  const bob = createClient(host.origin)
  const guest = createClient(host.origin)
  const visitor = createClient(host.origin)
  const administrator = await admin.setupAdmin()
  const a = await alice.register('stats-alice', 'Fixture-pass!')
  const b = await bob.register('stats-bob', 'Fixture-pass!')
  await guest.asGuest('参与统计的游客')
  const local = (source: 'practice' | 'solo' = 'practice') => ({
    id: randomUUID(), brush: 'round', color: '#e23035', source,
  })
  const first = local()
  const erased = { ...local('solo'), brush: 'eraser', color: '#2680e0' }
  const batch = { accountId: a.id, strokes: [first, { ...first, source: 'solo' }, erased] }
  assert.equal((await visitor.get('/api/stats/me')).status, 401)
  assert.equal((await guest.get('/api/stats/me')).status, 403)
  assert.equal((await guest.post('/api/stats/drawing', batch)).status, 403)
  assert.equal((await alice.get('/api/admin/stats')).status, 403)
  assert.equal((await alice.get('/api/stats/me', { [statsAccountHeader]: b.id })).status, 409)
  assert.equal((await admin.get('/api/admin/stats', { [statsAccountHeader]: a.id })).status, 409)
  assert.equal((await bob.post('/api/stats/drawing', batch)).data.code, 'stats_identity_changed')
  assert.equal((await alice.post('/api/stats/drawing', { accountId: a.id, strokes: [{ ...first, source: 'online' }] })).status, 400)
  assert.equal((await alice.post('/api/stats/drawing', batch, { originOverride: 'https://example.invalid' })).status, 403)
  assert.deepEqual((await alice.post('/api/stats/drawing', batch)).data, { accepted: 2 })
  assert.deepEqual((await alice.post('/api/stats/drawing', batch)).data, { accepted: 0 })
  const empty = await bob.get<StatsReport>('/api/stats/me?range=all')
  assert.equal(empty.data.drawing.strokes, 0)
  assert.deepEqual(empty.data.drawing.colors, [])
  assert.equal(empty.data.fromDay, null)
  await bob.post('/api/stats/drawing', { accountId: b.id, strokes: [local('solo')] })
  const before = (await visitor.get<PublicStats>('/api/stats/public?range=all')).data
  assert.equal(before.range, '7d')
  assert.deepEqual(before.brushes, [])
  assert.deepEqual(before.colors, [])

  const room = await guest.post<{ room: RoomSummary }>('/api/rooms', { title: '游客笔画测试', mode: 'together' })
  assert.equal(room.status, 201, room.text)
  const socket = await openWs(t, host.origin, guest.cookie)
  socket.send({ type: 'join', room: room.data.room.id })
  await socket.waitFor('state')
  const round = randomUUID()
  const cancelled = randomUUID()
  const fill = randomUUID()
  const pen = { brush: 'round', width: 4, color: '#e23035' }
  socket.send({ type: 'begin', id: round, point: [0.3, 0.3, 1], pen })
  socket.send({ type: 'end', id: round })
  await socket.waitFor('end', event => event.id === round)
  socket.send({ type: 'undo' })
  await socket.waitFor('remove', event => event.id === round)
  socket.send({ type: 'redo' })
  await socket.waitFor('mark', event => event.mark?.id === round && event.mark.complete)
  socket.send({ type: 'begin', id: cancelled, point: [0.5, 0.5, 1], pen })
  socket.send({ type: 'cancel', id: cancelled })
  await socket.waitFor('remove', event => event.id === cancelled)
  socket.send({ type: 'begin', id: fill, point: [0.6, 0.6, 1], pen: { ...pen, brush: 'fill', color: '#2680e0' } })
  socket.send({ type: 'end', id: fill })
  await socket.waitFor('end', event => event.id === fill)

  const found = (await visitor.get<PublicStats>('/api/stats/public')).data
  assert.deepEqual(found.brushes, [{ key: 'round', count: 3 }])
  assert.deepEqual(found.colors, [{ key: 'red', count: 3 }])
  assert(!JSON.stringify(found).includes(a.id))
  const own = (await alice.get<StatsReport>('/api/stats/me?range=30d', { [statsAccountHeader]: a.id })).data
  assert.equal(own.drawing.strokes, 2)
  assert.deepEqual(own.drawing.colors, [{ key: 'red', count: 1, players: 1 }])
  const aggregate = (await admin.get<StatsReport>('/api/admin/stats?range=all', { [statsAccountHeader]: administrator.id })).data
  assert.equal(aggregate.drawing.strokes, 5)
  assert.deepEqual(aggregate.drawing.colors.find(item => item.key === 'blue'), { key: 'blue', count: 1, players: 1 })
  assert.equal((await admin.get('/api/admin/stats?range=yesterday')).status, 400)

  const last = randomUUID()
  socket.send({ type: 'begin', id: last, point: [0.2, 0.3, 1], pen })
  socket.send({ type: 'end', id: last })
  await socket.waitFor('end', event => event.id === last)
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const path = join(host.dir, 'drawing-stats-backup.sqlite')
  await writeFile(path, Buffer.from(await backup.arrayBuffer()))
  const restored = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
    assert.equal(restored.prepare('SELECT sum(count) AS count FROM drawing_brush_usage').get()?.count, 6)
  } finally { restored.close() }
})

test('public game trends use distinct participants rather than starts or spectators', async t => {
  const host = await startE2EHost({}, t)
  const first = createClient(host.origin)
  const second = createClient(host.origin)
  const late = createClient(host.origin)
  const observer = createClient(host.origin)
  await first.register('stats-host', 'Fixture-pass!')
  await second.register('stats-joined', 'Fixture-pass!')
  const third = await late.register('stats-late', 'Fixture-pass!')
  const room = (await first.post<{ room: RoomSummary }>('/api/rooms', { title: '计数测试', mode: 'relay' })).data.room
  const a = await openWs(t, host.origin, first.cookie)
  const b = await openWs(t, host.origin, second.cookie)
  const c = await openWs(t, host.origin, late.cookie)
  a.send({ type: 'join', room: room.id })
  b.send({ type: 'join', room: room.id })
  await a.waitFor('state', event => (event.state as RoomState).players.filter(player => player.online).length === 2)
  a.send({ type: 'start' })
  await a.waitFor('state', event => (event.state as RoomState).minigame?.phase === 'drawing')
  c.send({ type: 'join', room: room.id })
  await c.waitFor('state', event => (event.state as RoomState).players.some(player => player.id === third.id && player.spectator))
  assert.deepEqual((await observer.get<PublicStats>('/api/stats/public')).data.games, [])
  assert.equal((await late.get<StatsReport>('/api/stats/me')).data.games.find(game => game.mode === 'relay')?.starts ?? 0, 0)
  a.send({ type: 'host-round-action', action: 'end' })
  await a.waitFor('state', event => (event.state as RoomState).minigame?.phase === 'finished')
  a.send({ type: 'start' })
  await c.waitFor('state', event => (event.state as RoomState).minigame?.phase === 'drawing'
    && (event.state as RoomState).players.some(player => player.id === third.id && !player.spectator))
  assert.deepEqual((await observer.get<PublicStats>('/api/stats/public')).data.games, [{ mode: 'relay', starts: 2 }])
  assert.equal((await late.get<StatsReport>('/api/stats/me')).data.games.find(game => game.mode === 'relay')?.starts, 1)
})
