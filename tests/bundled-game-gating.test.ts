import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { MinigameMode, MinigameReplay } from '../src/shared/minigames.js'
import type { RoomConfig, RoomEditableConfig, RoomState, RoomSummary } from '../src/shared/protocol.js'
import type { StatsReport } from '../src/shared/stats.js'
import { createClient, openWs, startE2EHost, type HttpClient, type WsClient } from './e2e/helpers.js'

const password = 'Bundled-game-test-password!'
const unavailable = /停用|未启用/
const modes = [
  { id: 'relay', capacity: 4 },
  { id: 'lightning', capacity: 4 },
  { id: 'duet', capacity: 2 },
  { id: 'telephone', capacity: 4 },
] as const satisfies { id: MinigameMode; capacity: number }[]

async function state(socket: WsClient, predicate: (room: RoomState) => boolean) {
  return (await socket.waitFor('state', event => predicate(event.state as RoomState))).state as RoomState
}

async function join(t: TestContext, player: HttpClient, room: string) {
  const socket = await openWs(t, player.origin, player.cookie)
  socket.send({ type: 'join', room })
  await state(socket, value => value.room.id === room)
  return socket
}

async function setEnabled(admin: HttpClient, mode: MinigameMode, enabled: boolean) {
  const result = await admin.patch('/api/admin/bundled-game-plugins/' + mode, { enabled })
  assert.equal(result.status, 200, result.text)
}

async function stats(player: HttpClient, mode: MinigameMode) {
  const response = await player.get<StatsReport>('/api/stats/me?range=all')
  assert.equal(response.status, 200, response.text)
  return response.data.games.find(game => game.mode === mode)
}

test('bundled game switches protect room creation and mode changes without renaming any room mode IDs', {
  timeout: 10_000,
}, async t => {
  const service = await startE2EHost({}, t)
  const admin = createClient(service.origin)
  await admin.setupAdmin()
  const player = createClient(service.origin)
  await player.register('bundled-config-host', password)

  const created = await player.post<{ room: RoomSummary }>('/api/rooms', { title: '内置插件配置测试', mode: 'together' })
  assert.equal(created.status, 201, created.text)
  const configPath = '/api/rooms/' + created.data.room.id + '/config'
  const loaded = await player.get<{ config: RoomEditableConfig }>(configPath)
  assert.equal(loaded.status, 200, loaded.text)
  const { hasPassword: _, ...base } = loaded.data.config

  for (const { id, capacity } of modes) {
    const settings: RoomConfig = { ...base, mode: id, capacity }
    await setEnabled(admin, id, false)
    const rejectedCreate = await player.post('/api/rooms', settings)
    assert.equal(rejectedCreate.status, 409, rejectedCreate.text)
    assert.match(rejectedCreate.text, unavailable)
    const rejectedEdit = await player.patch(configPath, settings)
    assert.equal(rejectedEdit.status, 409, rejectedEdit.text)
    assert.match(rejectedEdit.text, unavailable)
    assert.equal((await player.get<{ config: RoomEditableConfig }>(configPath)).data.config.mode, base.mode)

    await setEnabled(admin, id, true)
    const applied = await player.patch<{ config: RoomEditableConfig }>(configPath, settings)
    assert.equal(applied.status, 200, applied.text)
    assert.equal(applied.data.config.mode, id)
    assert.equal((await player.patch(configPath, base)).status, 200)
  }

  const restored = await player.post<{ room: RoomSummary }>('/api/rooms', { ...base, mode: 'duet', capacity: 2 })
  assert.equal(restored.status, 201, restored.text)
  assert.equal(restored.data.room.mode, 'duet')
})

for (const mode of ['duet', 'lightning'] as const) {
  test(`disabling ${mode} blocks new starts and lets the current match keep its replay and statistics`, {
    timeout: 12_000,
  }, async t => {
    t.mock.timers.enable({ apis: ['Date'] })
    const service = await startE2EHost({}, t)
    const admin = createClient(service.origin)
    await admin.setupAdmin()
    const host = createClient(service.origin)
    const guest = createClient(service.origin)
    await host.register('bundled-play-host', password)
    await guest.register('bundled-play-guest', password)

    const created = await host.post<{ room: RoomSummary }>('/api/rooms', {
      title: '内置插件开局测试', mode, capacity: 2, rounds: 1,
      ...(mode === 'lightning' ? { wordSource: 'private', privateWords: [{ word: '星光', aliases: [] }] } : {}),
    })
    assert.equal(created.status, 201, created.text)
    const a = await join(t, host, created.data.room.id)
    const b = await join(t, guest, created.data.room.id)
    await state(a, value => value.players.filter(player => player.online).length === 2)

    await setEnabled(admin, mode, false)
    await state(a, value => value.phase === 'lobby' && value.room.minigameEnabled === false)
    a.send({ type: 'start' })
    assert.match((await a.waitFor('error')).message ?? '', unavailable)
    assert.equal((await stats(host, mode))?.starts ?? 0, 0)

    await setEnabled(admin, mode, true)
    a.send({ type: 'start' })
    const started = await state(a, value => value.minigame?.mode === mode)
    const gameId = started.minigame!.id
    const active = await stats(host, mode)
    assert.ok(active)
    assert.equal(active.starts, 1)
    assert.equal(active.active, 1)

    await setEnabled(admin, mode, false)
    await state(a, value => value.minigame?.id === gameId && value.room.minigameEnabled === false)
    if (mode === 'duet') {
      const guestTurn = await state(b, value => value.minigame?.id === gameId && value.minigame.task === 'draw')
      a.send({ type: 'minigame-action', action: 'submit', stepId: started.minigame!.stepId })
      await state(a, value => value.minigame?.id === gameId && value.minigame.submitted === true)
      b.send({ type: 'minigame-action', action: 'submit', stepId: guestTurn.minigame!.stepId })
    } else {
      assert.equal(started.minigame?.phase, 'choosing')
      a.send({ type: 'choose', index: 0, choiceSetId: started.choiceSetId })
      const guessing = await state(b, value => value.minigame?.id === gameId && value.minigame.task === 'guess')
      b.send({ type: 'minigame-action', action: 'guess', stepId: guessing.minigame!.stepId, text: '星光' })
      const revealed = await state(a, value => value.minigame?.id === gameId && value.phase === 'reveal')
      assert.equal(revealed.reveal?.answer, '星光')
      assert.ok(revealed.deadline)
      t.mock.timers.setTime(revealed.deadline)
    }

    await state(a, value => value.phase === 'finished' && value.minigame?.replayId === gameId)
    const saved = await host.get<{ replay: MinigameReplay }>('/api/minigame-replays/' + gameId)
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.data.replay.mode, mode)
    assert.equal(saved.data.replay.endedEarly, false)

    a.send({ type: 'start' })
    assert.match((await a.waitFor('error')).message ?? '', unavailable)
    for (const player of [host, guest]) {
      const result = await stats(player, mode)
      assert.ok(result)
      assert.equal(result.starts, 1)
      assert.equal(result.completed, 1)
      assert.equal(result.active, 0)
    }
    const configPath = '/api/rooms/' + created.data.room.id + '/config'
    const response = await host.get<{ config: RoomEditableConfig }>(configPath)
    assert.equal(response.status, 200, response.text)
    const { hasPassword: _, ...config } = response.data.config
    const changed = await host.patch(configPath, { ...config, mode: 'together' })
    assert.equal(changed.status, 200, changed.text)
    await state(a, value => value.room.mode === 'together' && value.phase === 'lobby')
  })
}
