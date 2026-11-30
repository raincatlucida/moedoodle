import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join as joinPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { GamePluginDefinition, GamePluginManifest, RoomGamePluginView } from '../src/shared/game-plugins.js'
import type { GameControlGrant } from '../src/shared/game-control.js'
import type { RoomEditableConfig, RoomSummary } from '../src/shared/protocol.js'
import type { GamePluginMatchDetail, StatsReport } from '../src/shared/stats.js'
import { createClient, openWs, startE2EHost, type E2EHost, type HttpClient, type RoomEventDto, type WsClient } from './e2e/helpers.js'
import { zip } from './fixtures/plugin-zip.js'

const fixturePassword = 'ProgramRoomFixture8!'
const manifest: GamePluginManifest = {
  schemaVersion: 1, apiVersion: 1, kind: 'game', id: 'room-colors', name: '多人颜色挑战',
  version: '1.0.0', entry: 'game.json',
}
const setupGame: GamePluginDefinition = {
  secondsPerQuestion: 30,
  rounds: [{ prompt: '哪种属于暖色？', options: ['朱红', '青蓝'], correct: 0, explanation: '朱红偏暖。' }],
}
const archive = zip([
  ['manifest.json', Buffer.from(JSON.stringify(manifest))],
  ['game.json', Buffer.from(JSON.stringify(setupGame))],
])
type PluginEvent = RoomEventDto & { game: RoomGamePluginView | null }

const command = (name: string, fields: Record<string, unknown> = {}) => ({ type: 'room-game-plugin-' + name, ...fields })

async function fixture(t: TestContext) {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  const uploaded = await fetch(host.origin + '/api/admin/game-plugins', {
    method: 'POST',
    headers: { Origin: host.origin, Cookie: admin.cookie, 'Content-Type': 'application/zip' },
    body: new Uint8Array(archive),
  })
  assert.equal(uploaded.status, 201, await uploaded.text())
  const enable = (enabled: boolean) => admin.patch('/api/admin/game-plugins/' + manifest.id, { enabled })
  assert.equal((await enable(true)).status, 200)
  return { host, admin, enable }
}

async function register(host: E2EHost, username: string) {
  const client = createClient(host.origin)
  const account = await client.register(username, fixturePassword, username)
  return { client, id: account.id }
}

async function create(client: HttpClient, mode: 'together' | 'guess' | 'relay' = 'together') {
  const result = await client.post<{ room: RoomSummary }>('/api/rooms', { title: '插件游戏测试', mode, capacity: 4 })
  assert.equal(result.status, 201, result.text)
  return result.data.room.id
}

async function join(t: TestContext, client: HttpClient, room: string) {
  const connection = await openWs(t, client.origin, client.cookie)
  connection.send({ type: 'join', room, password: '' })
  await connection.waitFor('state', ({ state }) => state.room.id === room)
  return connection
}

async function pluginEvent(socket: WsClient, matches: (game: RoomGamePluginView | null) => boolean) {
  try {
    return (await socket.waitFor<PluginEvent>('room-game-plugin', event => matches(event.game))).game
  } catch (error) {
    throw new Error('未收到对应的插件事件 ' + matches, { cause: error })
  }
}

async function present(socket: WsClient, matches: (game: RoomGamePluginView) => boolean) {
  const event = await socket.waitFor<PluginEvent>('room-game-plugin', value => Boolean(value.game && matches(value.game)))
    .catch(error => { throw new Error('未收到对应的插件状态 ' + matches, { cause: error }) })
  assert.ok(event.game)
  return event.game
}

async function rejected(socket: WsClient, action: Record<string, unknown>, message: RegExp) {
  socket.send(action)
  const failure = await socket.waitFor('error')
    .catch(error => { throw new Error('未收到操作错误 ' + action.type, { cause: error }) })
  assert.match(failure.message ?? '', message)
  assert.equal(failure.scope, String(action.type).startsWith('room-game-plugin-') ? 'room-game-plugin' : undefined)
}

async function personalReport(client: HttpClient) {
  const response = await client.get<StatsReport>('/api/stats/me?range=all')
  assert.equal(response.status, 200, response.text)
  return response.data.gamePlugins
}

test('game control and MCP use the same seat, scoped grant and authoritative answer', { timeout: 10_000 }, async t => {
  const { host, admin } = await fixture(t)
  const owner = await register(host, 'control_host')
  const player = await register(host, 'control_player')
  const roomId = await create(owner.client)
  const hostSocket = await join(t, owner.client, roomId)
  const playerSocket = await join(t, player.client, roomId)
  await join(t, admin, roomId)
  hostSocket.send(command('invite', { pluginId: manifest.id }))
  const { id: gameId } = await present(playerSocket, game => game.phase === 'waiting')
  const path = '/api/game-control'
  const grant = (client: HttpClient, canAnswer: boolean) =>
    client.post<GameControlGrant>(path + '/grant', { roomId, gameId, canAnswer })
  assert.equal((await grant(player.client, false)).status, 403)
  playerSocket.send(command('join', { gameId, joined: true }))
  await present(hostSocket, game => game.phase === 'waiting' && game.players.length === 2)
  hostSocket.send(command('start', { gameId }))
  await present(playerSocket, game => game.phase === 'question')
  assert.equal((await grant(admin, true)).status, 403)

  const checkStatus = (token: string, origin?: string) => fetch(host.origin + path + '/status', {
    headers: { Authorization: 'Bearer ' + token, ...(origin ? { Origin: origin } : {}) },
  })
  const sendAnswer = (token: string, id = gameId) => fetch(host.origin + path + '/answer', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ gameId: id, step: 0, option: 0 }),
  })
  const readonly = await grant(player.client, false)
  assert.equal(readonly.status, 201)
  assert.equal((await checkStatus(readonly.data.token, 'http://other.example')).status, 403)
  const waiting = await (await checkStatus(readonly.data.token)).json() as { game: RoomGamePluginView }
  assert.equal(waiting.game.reveal, undefined)
  assert.equal((await sendAnswer(readonly.data.token)).status, 403)

  const writable = await grant(player.client, true)
  assert.equal(writable.status, 201)
  assert.equal((await checkStatus(readonly.data.token)).status, 401)
  assert.equal((await sendAnswer(writable.data.token, randomUUID())).status, 403)
  const rpc = await fetch(host.origin + writable.data.mcpPath, {
    method: 'POST', headers: {
      Authorization: 'Bearer ' + writable.data.token, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'game_quiz_answer', arguments: { gameId, step: 0, option: 0 } },
    }),
  })
  assert.equal(rpc.status, 200)
  const result = await rpc.json() as { result: { structuredContent: { game: RoomGamePluginView } } }
  assert.equal(result.result.structuredContent.game.reveal, undefined)
  await present(hostSocket, game => game.players.some(seat => seat.id === player.id && seat.answered))
  hostSocket.send(command('answer', { gameId, step: 0, option: 1 }))
  const reveal = await present(playerSocket, game => game.phase === 'reveal')
  assert.equal(reveal.reveal?.selectedOption, 0)
  assert.equal(reveal.players.find(seat => seat.id === player.id)?.score, 1)
  assert.equal((await player.client.del(path + '/grant')).status, 200)
  assert.equal((await checkStatus(writable.data.token)).status, 401)
})

test('room game is host-led, keeps private answers and still broadcasts free drawing', { timeout: 10_000 }, async t => {
  const { host, admin, enable } = await fixture(t)
  const a = await register(host, 'plugin_leader')
  const b = await register(host, 'plugin_member')
  const room = await create(a.client)
  const left = await join(t, a.client, room)
  assert.equal(await pluginEvent(left, game => game === null), null)
  const outsider = await join(t, admin, room)
  assert.equal(await pluginEvent(outsider, game => game === null), null)
  await rejected(outsider, command('invite', { pluginId: manifest.id }), /只有房主/)

  left.send(command('invite', { pluginId: manifest.id }))
  const invitation = await present(left, game => game.phase === 'waiting')
  let gameId = invitation.id
  assert.equal(invitation.joined, true)
  assert.equal(invitation.question, undefined)
  assert.equal((await present(outsider, game => game.id === gameId)).joined, false)
  outsider.send(command('join', { gameId, joined: false }))
  assert.equal((await present(outsider, game => game.id === gameId)).joined, false)

  const right = await join(t, b.client, room)
  const savedInvite = await present(right, game => game.id === gameId && game.phase === 'waiting')
  assert.equal(savedInvite.joined, false)
  assert.equal((await personalReport(a.client))?.recent.some(match => match.id === gameId) ?? false, false)
  await rejected(left, command('start', { gameId }), /两位在线玩家/)
  right.send(command('join', { gameId, joined: true }))
  assert.equal((await present(right, game => game.id === gameId && game.joined)).players.length, 2)
  await rejected(outsider, command('start', { gameId }), /只有房主/)

  assert.equal((await enable(false)).status, 200)
  assert.equal(await pluginEvent(right, game => game === null), null)
  await rejected(left, command('start', { gameId }), /已关闭/)
  assert.equal((await enable(true)).status, 200)
  left.send(command('invite', { pluginId: manifest.id }))
  const replacement = await present(left, game => game.id !== gameId && game.phase === 'waiting')
  gameId = replacement.id
  right.send(command('join', { gameId, joined: true }))
  await present(right, game => game.id === gameId && game.joined)
  left.send(command('start', { gameId }))
  const first = await present(left, game => game.id === gameId && game.phase === 'question')
  assert.deepEqual(first.question, { prompt: setupGame.rounds[0].prompt, options: setupGame.rounds[0].options })
  assert.equal(first.reveal, undefined)
  assert.equal((await present(outsider, game => game.phase === 'question')).question, undefined)
  const active = (await personalReport(a.client))?.recent.find(match => match.id === gameId)
  assert.equal(active?.status, 'active')
  assert.equal(active?.session, 'room')
  assert.equal(active?.pluginId, manifest.id)
  const detailsPath = '/api/stats/me/games/' + gameId
  assert.deepEqual((await a.client.get<GamePluginMatchDetail>(detailsPath)).data.rounds, [])
  assert.equal((await admin.get(detailsPath)).status, 404)
  await rejected(outsider, command('answer', { gameId, step: first.step, option: 0 }), /已加入/)

  const markId = randomUUID()
  left.send({ type: 'begin', id: markId, point: [0.1, 0.1, 0.9], pen: { brush: 'round', width: 2, color: '#aa2211' } })
  left.send({ type: 'points', id: markId, points: [[0.3, 0.2, 0.9]] })
  left.send({ type: 'end', id: markId })
  await right.waitFor('end', event => event.id === markId)
  left.send({ type: 'toggle-host-draw' })
  await right.waitFor('state', ({ state }) => state.room.mode === 'host' && !state.canDraw)
  await outsider.waitFor('state', ({ state }) => state.room.mode === 'host')

  const ordinaryEvents: string[] = []
  outsider.ws.on('message', raw => {
    const { type } = JSON.parse(raw.toString()) as RoomEventDto
    if (type !== 'room-game-plugin') ordinaryEvents.push(type)
  })
  left.send(command('answer', { gameId, step: first.step, option: 0 }))
  const hasAnswer = (game: RoomGamePluginView) => game.phase === 'question'
    && game.players.some(player => player.id === a.id && player.answered)
  const submitted = await present(right, hasAnswer)
  await present(outsider, hasAnswer)
  assert.equal(submitted.reveal, undefined)
  assert.equal(submitted.players.find(player => player.id === a.id)?.score, 0)
  assert.deepEqual(ordinaryEvents, [])

  assert.equal((await enable(false)).status, 200)
  right.send(command('answer', { gameId, step: first.step, option: 1 }))
  const resultA = await present(left, game => game.phase === 'reveal')
  const resultB = await present(right, game => game.phase === 'reveal')
  const spectator = await present(outsider, game => game.phase === 'reveal')
  assert.equal(resultA.reveal?.selectedOption, 0)
  assert.equal(resultB.reveal?.selectedOption, 1)
  assert.equal(resultA.reveal?.correctOption, 0)
  assert.equal(resultA.players.find(player => player.id === a.id)?.score, 1)
  assert.equal(spectator.reveal, undefined)
  assert.equal(spectator.question, undefined)
  await rejected(right, command('next', { gameId, step: first.step }), /只有房主/)
  left.send(command('next', { gameId, step: first.step }))
  assert.equal((await present(left, game => game.phase === 'finished')).id, gameId)
  left.send(command('next', { gameId, step: first.step }))
  await rejected(outsider, command('close', { gameId }), /只有房主/)
  left.send(command('close', { gameId }))
  assert.equal(await pluginEvent(right, game => game === null), null)

  const summaryA = await personalReport(a.client)
  const summaryB = await personalReport(b.client)
  for (const summary of [summaryA, summaryB]) {
    assert.equal(summary?.rows.find(row => row.pluginId === manifest.id && row.session === 'room')?.completed, 1)
    assert.equal(summary?.recent.filter(match => match.id === gameId).length, 1)
  }
  const personalA = await a.client.get<GamePluginMatchDetail>(detailsPath)
  assert.equal(personalA.data.match.score, 1)
  assert.deepEqual(personalA.data.rounds, [{ prompt: '哪种属于暖色？', correctLabel: '朱红', answered: 2, correct: 1 }])
  assert.equal((await b.client.get<GamePluginMatchDetail>(detailsPath)).data.match.score, 0)
  const adminMatch = await admin.get<GamePluginMatchDetail>('/api/admin/stats/games/' + gameId)
  assert.deepEqual(adminMatch.data.rounds, personalA.data.rounds)
  assert.equal((await a.client.get('/api/admin/stats/games/' + gameId)).status, 403)
  const totals = (await admin.get<StatsReport>('/api/admin/stats?range=all')).data.gamePlugins?.rows[0]
  assert.equal(totals?.starts, 1)
  assert.equal(totals?.participations, 2)

  assert.equal((await fetch(host.origin + '/api/admin/game-plugins/' + manifest.id, {
    method: 'DELETE', headers: { Origin: host.origin, Cookie: admin.cookie },
  })).status, 200)
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const backupPath = joinPath(host.dir, 'room-plugins-backup.sqlite')
  await writeFile(backupPath, new Uint8Array(await backup.arrayBuffer()))
  const restored = await startE2EHost({ dir: host.dir, dbPath: backupPath }, t)
  const restoredOwner = createClient(restored.origin)
  await restoredOwner.login('plugin_leader', fixturePassword)
  assert.deepEqual((await restoredOwner.get<GamePluginMatchDetail>(detailsPath)).data, personalA.data)
})

test('room plugin retries a timed settlement, records departures, and preserves history after reopening', { timeout: 12_000 }, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { host, admin } = await fixture(t)
  const a = await register(host, 'plugin_result_owner')
  const b = await register(host, 'plugin_result_peer')
  const c = await register(host, 'plugin_result_exit')
  const room = await create(a.client)
  const left = await join(t, a.client, room)
  const right = await join(t, b.client, room)
  const third = await join(t, c.client, room)
  left.send(command('invite', { pluginId: manifest.id }))
  const game = await present(left, value => value.phase === 'waiting')
  right.send(command('join', { gameId: game.id, joined: true }))
  third.send(command('join', { gameId: game.id, joined: true }))
  await present(left, value => value.phase === 'waiting' && value.players.length === 3)
  const db = new DatabaseSync(host.dbPath)
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER deny_first_plugin_start BEFORE INSERT ON stats_games
    WHEN NEW.source = 'installed' AND NEW.session = 'room'
    BEGIN SELECT RAISE(ABORT, '开局重试测试用例'); END`)
  await rejected(left, command('start', { gameId: game.id }), /暂时无法记录对局/)
  assert.equal((await personalReport(a.client))?.recent.length ?? 0, 0)
  db.exec('DROP TRIGGER deny_first_plugin_start')
  left.send(command('start', { gameId: game.id }))
  const question = await present(left, value => value.phase === 'question')
  third.ws.close()
  await third.waitForClose()
  await present(left, value => value.phase === 'question' && value.players.some(player => player.id === c.id && !player.online))
  const reconnected = await join(t, c.client, room)
  assert.equal((await present(reconnected, value => value.phase === 'question')).joined, true)
  assert.equal((await personalReport(c.client))?.rows[0].left, 0)
  reconnected.send({ type: 'leave' })
  await reconnected.waitForClose()
  await present(left, value => value.phase === 'question' && value.players.some(player => player.id === c.id && !player.online))
  assert.equal((await personalReport(c.client))?.rows[0].left, 1)

  left.send(command('answer', { gameId: game.id, step: 0, option: 0 }))
  await present(right, value => value.phase === 'question' && value.players.some(player => player.id === a.id && player.answered))
  now = question.deadline! + 1
  const reveal = await present(left, value => value.phase === 'reveal')
  db.exec(`CREATE TRIGGER deny_first_plugin_settlement BEFORE UPDATE OF status ON stats_games
    WHEN NEW.id = '${game.id}' AND NEW.status = 'completed'
    BEGIN SELECT RAISE(ABORT, '结算重试测试用例'); END`)
  now = reveal.deadline! + 1
  await present(left, value => value.phase === 'finished')
  assert.equal((await personalReport(a.client))?.recent[0].status, 'active')
  assert.equal(db.prepare('SELECT count(*) AS count FROM stats_room_settlements WHERE gameId = ?').get(game.id)?.count, 1)
  assert.equal((await admin.post('/api/admin/action', { type: 'room-close', id: room })).status, 200)
  db.exec('DROP TRIGGER deny_first_plugin_settlement')
  now += 1001
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => { clearInterval(timer); reject(new Error('退出画室后未重试结算')) }, 2500)
    const timer = setInterval(() => {
      if (db.prepare('SELECT status FROM stats_games WHERE id = ?').get(game.id)?.status !== 'completed') return
      clearTimeout(deadline)
      clearInterval(timer)
      resolve()
    }, 30)
  })
  const detailsPath = '/api/stats/me/games/' + game.id
  assert.equal(db.prepare('SELECT count(*) AS count FROM stats_room_settlements WHERE gameId = ?').get(game.id)?.count, 0)
  const details = (await a.client.get<GamePluginMatchDetail>(detailsPath)).data
  assert.equal(details.match.score, 1)
  assert.deepEqual(details.rounds, [{ prompt: '哪种属于暖色？', correctLabel: '朱红', answered: 1, correct: 1 }])
  assert.equal((await personalReport(c.client))?.rows[0].completed, 0)
  assert.equal((await personalReport(c.client))?.rows[0].left, 1)
  await host.reopen()
  const afterRestart = createClient(host.origin)
  await afterRestart.login('plugin_result_owner', fixturePassword)
  assert.deepEqual((await afterRestart.get<GamePluginMatchDetail>(detailsPath)).data, details)
})

test('room plugin settles early when a participating player misses the reconnect grace window', { timeout: 10_000 }, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { host } = await fixture(t)
  const owner = await register(host, 'plugin_grace_owner')
  const player = await register(host, 'plugin_grace_player')
  const room = await create(owner.client)
  const left = await join(t, owner.client, room)
  const right = await join(t, player.client, room)
  left.send(command('invite', { pluginId: manifest.id }))
  const game = await present(right, value => value.phase === 'waiting')
  right.send(command('join', { gameId: game.id, joined: true }))
  await present(left, value => value.phase === 'waiting' && value.players.length === 2)
  left.send(command('start', { gameId: game.id }))
  await present(right, value => value.phase === 'question')
  right.ws.close()
  await right.waitForClose()
  await present(left, value => value.phase === 'question' && value.players.some(member => member.id === player.id && !member.online))
  assert.equal((await personalReport(player.client))?.rows[0].left, 0)

  now += 45_001
  assert.equal((await present(left, value => value.phase === 'finished')).endReason, 'players-left')
  const ownerStats = await personalReport(owner.client)
  const playerStats = await personalReport(player.client)
  assert.equal(ownerStats?.recent[0].status, 'endedEarly')
  assert.equal(ownerStats?.rows[0].left, 0)
  assert.equal(playerStats?.rows[0].left, 1)
  assert.equal(playerStats?.rows[0].completed, 0)
})

test('room plugins preserve compatible edits and guard real built-in mode and round changes', { timeout: 10_000 }, async t => {
  const { host } = await fixture(t)
  const a = await register(host, 'plugin_classic_owner')
  const b = await register(host, 'plugin_classic_player')
  const id = await create(a.client, 'guess')
  const left = await join(t, a.client, id)
  await join(t, b.client, id)
  await left.waitFor('state', event => event.state.players.length === 2)
  left.send(command('invite', { pluginId: manifest.id }))
  const game = await present(left, value => value.phase === 'waiting')
  const route = '/api/rooms/' + id + '/config'
  const config = (await a.client.get<{ config: RoomEditableConfig }>(route)).data.config
  const { hasPassword: _, ...settings } = config
  assert.equal((await a.client.patch(route, { ...settings, title: '局间改标题' })).status, 200)
  const conflict = await a.client.patch(route, { ...settings, mode: 'relay' })
  assert.equal(conflict.status, 409)
  assert.match(conflict.text, /先结束/)
  await rejected(left, { type: 'start' }, /先结束/)
  await rejected(left, { type: 'host-round-action', action: 'restart' }, /先结束/)
  await rejected(left, { type: 'vote', action: 'restart' }, /先结束/)
  left.send({ type: 'wordbank', wordSource: 'private', privateWords: [{ word: '可更新词库', aliases: [] }] })
  await left.waitFor('message', event => !!event.line?.text.includes('词库已更新'))

  left.send(command('close', { gameId: game.id }))
  assert.equal(await pluginEvent(left, value => value === null), null)
  left.send({ type: 'start' })
  await left.waitFor('state', ({ state }) => state.phase === 'drawing' || state.phase === 'choosing')
  await rejected(left, command('invite', { pluginId: manifest.id }), /普通画室未进行对局/)

  const relay = await create(a.client, 'relay')
  const builtin = await join(t, a.client, relay)
  await rejected(builtin, command('invite', { pluginId: manifest.id }), /普通画室未进行对局/)
})

test('room game membership follows reconnect grace, host succession and immediate session validity', { timeout: 12_000 }, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { host } = await fixture(t)
  const a = await register(host, 'plugin_reconnect_host')
  const b = await register(host, 'plugin_reconnect_next')
  const c = await register(host, 'plugin_reconnect_peer')
  const id = await create(a.client)
  const left = await join(t, a.client, id)
  const right = await join(t, b.client, id)
  const peer = await join(t, c.client, id)
  assert.equal(await pluginEvent(right, value => value === null), null)
  left.send(command('invite', { pluginId: manifest.id }))
  const game = await present(left, value => value.phase === 'waiting')
  right.send(command('join', { gameId: game.id, joined: true }))
  peer.send(command('join', { gameId: game.id, joined: true }))
  await present(left, value => value.phase === 'waiting' && value.players.length === 3)

  left.ws.close()
  await left.waitForClose()
  const offline = await present(right, value => value.players.some(player => player.id === a.id && !player.online))
  assert.equal(offline.id, game.id)
  const replacement = await join(t, a.client, id)
  const restored = await present(replacement, value => value.phase === 'waiting')
  assert.equal(restored.id, game.id)
  assert.equal(restored.joined, true)
  assert.equal(restored.players.find(player => player.id === a.id)?.online, true)
  now += 1
  replacement.ws.close()
  await replacement.waitForClose()
  await present(peer, value => value.serverNow === now && value.players.some(player => player.id === a.id && !player.online))

  now += 45_001
  const newHost = await right.waitFor('state', ({ state }) => state.host === b.id)
    .catch(error => { throw new Error('重连窗口结束后没有继承房主', { cause: error }) })
  assert.equal(newHost.state.host, b.id)
  const available = await present(right, value => value.phase === 'waiting' && value.players.length === 2)
  assert.equal(available.id, game.id)
  right.send(command('start', { gameId: game.id }))
  const prompt = await present(peer, value => value.phase === 'question')
  assert.equal(prompt.id, game.id)

  const waiting = await openWs(t, c.client.origin, c.client.cookie)
  const db = new DatabaseSync(host.dbPath)
  try { db.prepare('UPDATE web_sessions SET expires = 0 WHERE user = ?').run(c.id) }
  finally { db.close() }
  await rejected(peer, command('answer', { gameId: game.id, step: prompt.step, option: 0 }), /登录状态已失效/)
  await rejected(waiting, { type: 'join', room: id, password: '' }, /登录状态已失效/)

  right.send(command('answer', { gameId: game.id, step: prompt.step, option: 0 }))
  await present(right, value => value.phase === 'question' && value.players.some(player => player.id === b.id && player.answered))
  right.send(command('close', { gameId: game.id }))
  assert.equal(await pluginEvent(right, value => value === null), null)
  const cancelled = await b.client.get<GamePluginMatchDetail>('/api/stats/me/games/' + game.id)
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.data.match.status, 'endedEarly')
  assert.equal(cancelled.data.match.score, 1)
  assert.deepEqual(cancelled.data.rounds, [])
  assert.equal((await personalReport(a.client))?.recent.length ?? 0, 0)
  right.send(command('invite', { pluginId: manifest.id }))
  const expires = await present(right, value => value.id !== game.id && value.phase === 'waiting')
  now = expires.deadline! + 1
  const expired = await present(right, value => value.id === expires.id && value.phase === 'finished')
  assert.equal(expired.endReason, 'expired')
  assert.equal((await b.client.get('/api/stats/me/games/' + expires.id)).status, 404)
  right.send(command('invite', { pluginId: manifest.id }))
  assert.notEqual((await present(right, value => value.id !== expires.id && value.phase === 'waiting')).id, expires.id)
})

test('a room plugin invitation clears the classic restart vote for connected players', { timeout: 10_000 }, async t => {
  const { host } = await fixture(t)
  const owner = await register(host, 'plugin_vote_owner')
  const guest = await register(host, 'plugin_vote_guest')
  const room = await create(owner.client, 'guess')
  const left = await join(t, owner.client, room)
  const right = await join(t, guest.client, room)
  await left.waitFor('state', ({ state }) => state.players.every(player => player.online) && state.players.length === 2)

  left.send({ type: 'start' })
  await left.waitFor('state', ({ state }) => state.phase === 'choosing')
  left.send({ type: 'host-round-action', action: 'end' })
  await left.waitFor('state', ({ state }) => state.phase === 'finished')
  right.send({ type: 'vote', action: 'restart' })
  const pending = await right.waitFor('state', ({ state }) => state.vote?.kind === 'restart')
  assert.equal(pending.state.vote?.needed, 2)
  assert.deepEqual(pending.state.vote?.voters, [guest.id])

  // 在投票状态之后开始监听，避免把之前的结束快照误认为邀请时的更新。
  const incoming = on(right.ws, 'message', { signal: AbortSignal.timeout(2_000) })
  left.send(command('invite', { pluginId: manifest.id }))
  await present(right, game => game.phase === 'waiting')
  for await (const [raw] of incoming) {
    const event = JSON.parse(raw.toString()) as RoomEventDto
    if (event.type !== 'state') continue
    assert.equal(event.state.phase, 'finished')
    assert.equal(event.state.vote, null)
    return
  }
})

test('unified-center upgrade and removal revoke waiting invitations without counting a match', async t => {
  const { host, admin } = await fixture(t)
  const owner = await register(host, 'upgrade_waiting_host')
  const room = await create(owner.client)
  const socket = await join(t, owner.client, room)
  await pluginEvent(socket, game => game === null)
  socket.send(command('invite', { pluginId: manifest.id }))
  const waiting = await present(socket, game => game.phase === 'waiting')
  const version = '1.1.0'
  const upload = await fetch(host.origin + '/api/admin/plugin-center?kind=game&replace=true', {
    method: 'POST',
    headers: { Origin: host.origin, Cookie: admin.cookie, 'Content-Type': 'application/zip' },
    body: new Uint8Array(zip([
      ['manifest.json', Buffer.from(JSON.stringify({ ...manifest, version }))],
      ['game.json', Buffer.from(JSON.stringify(setupGame))],
    ])),
  })
  assert.equal(upload.status, 201, await upload.text())
  await pluginEvent(socket, game => game === null)
  assert.equal((await personalReport(owner.client))?.recent.some(match => match.id === waiting.id) ?? false, false)
  socket.send(command('invite', { pluginId: manifest.id }))
  const next = await present(socket, game => game.id !== waiting.id && game.phase === 'waiting')
  assert.equal(next.plugin.version, version)
  assert.equal((await admin.del('/api/admin/plugin-center/game/installed/' + manifest.id)).status, 200)
  await pluginEvent(socket, game => game === null)
  await rejected(socket, command('invite', { pluginId: manifest.id }), /已移除/)
  assert.equal((await personalReport(owner.client))?.recent.some(match => match.id === next.id) ?? false, false)
})
