import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { MinigameReplay, MinigameReplaySummary } from '../src/shared/minigames.js'
import type { RoomState, RoomSummary } from '../src/shared/protocol.js'
import { createClient, openWs, startE2EHost, type HttpClient, type WsClient } from './e2e/helpers.js'

async function join(t: TestContext, client: HttpClient, roomId: string) {
  const connection = await openWs(t, client.origin, client.cookie)
  connection.send({ type: 'join', room: roomId })
  return connection
}

async function state(connection: WsClient, match: (value: RoomState) => boolean) {
  return (await connection.waitFor('state', event => match(event.state as RoomState))).state as RoomState
}

async function draw(connection: WsClient, point: [number, number, number]) {
  const id = randomUUID()
  connection.send({ type: 'begin', id, point, pen: { brush: 'round', color: '#334455', width: 4 } })
  connection.send({ type: 'end', id })
  await connection.waitFor('end', event => event.id === id)
  return id
}

test('duet streams isolated boards, restores the same seat on reconnect, and saves both boards to private history', {
  timeout: 12_000,
}, async t => {
  const host = await startE2EHost({}, t)
  const first = createClient(host.origin)
  const second = createClient(host.origin)
  const outsider = createClient(host.origin)
  const alice = await first.register('duet-alice', 'Test-password!', '阿画')
  const bob = await second.register('duet-bob', 'Test-password!', '阿墨')
  await outsider.register('duet-outsider', 'Test-password!', '观众')
  const created = await first.post<{ room: RoomSummary }>('/api/rooms', { title: '默契画室', mode: 'duet', capacity: 2 })
  assert.equal(created.status, 201, created.text)
  const { id } = created.data.room
  assert.equal(created.data.room.capacity, 2)

  const a = await join(t, first, id)
  await state(a, value => value.phase === 'lobby')
  a.send({ type: 'start' })
  assert.match((await a.waitFor('error')).message ?? '', /两|2/)

  const b = await join(t, second, id)
  await state(a, value => value.players.filter(player => player.online).length === 2)
  a.send({ type: 'start' })
  const startedA = await state(a, value => value.minigame?.task === 'draw')
  const startedB = await state(b, value => value.minigame?.task === 'draw')
  assert(startedA.minigame?.prompt)
  assert.equal(startedA.minigame.prompt, startedB.minigame?.prompt)
  assert.equal(startedA.deadline, startedB.deadline)
  assert.equal(startedA.canDraw, true)
  assert.equal(startedB.canDraw, true)
  const replayPath = '/api/minigame-replays/' + startedA.minigame.id
  assert.equal((await first.get(replayPath)).status, 404)
  assert.equal((await outsider.get(replayPath)).status, 404)

  const strokeA = await draw(a, [0.2, 0.3, 1])
  const strokeB = await draw(b, [0.7, 0.8, 1])
  await Promise.all([
    assert.rejects(a.waitFor('mark', event => event.mark?.id === strokeB, 100), { name: 'AbortError' }),
    assert.rejects(b.waitFor('mark', event => event.mark?.id === strokeA, 100), { name: 'AbortError' }),
  ])
  b.ws.close()
  await state(a, value => value.players.some(player => player.id === bob.id && !player.online))
  const returning = await join(t, second, id)
  const recovered = await state(returning, value => value.minigame?.task === 'draw')
  const board = await returning.waitFor('board', event => Boolean(event.marks?.length))
  assert.deepEqual(board.marks?.map(mark => mark.id), [strokeB])
  assert.equal(recovered.minigame?.stepId, startedA.minigame.stepId)
  assert.equal(recovered.deadline, startedA.deadline)

  const submit = { type: 'minigame-action', action: 'submit', stepId: startedA.minigame.stepId }
  a.send(submit)
  const waiting = await state(a, value => value.minigame?.submitted === true)
  assert.equal(waiting.minigame?.task, 'wait')
  assert.equal(waiting.canDraw, false)
  a.send(submit)
  await a.waitFor('error')
  assert.equal((await first.get(replayPath)).status, 404)

  returning.send(submit)
  await state(returning, value => value.minigame?.replayId === startedA.minigame?.id)
  const replay = await first.get<{ replay: MinigameReplay }>(replayPath)
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.data.replay.endedEarly, false)
  assert.deepEqual(replay.data.replay.steps.map(step => [step.playerId, step.status, step.marks?.map(mark => mark.id)]), [
    [alice.id, 'submitted', [strokeA]], [bob.id, 'submitted', [strokeB]],
  ])
  assert.deepEqual((await second.get<{ replay: MinigameReplay }>(replayPath)).data.replay, replay.data.replay)
  assert.equal((await outsider.get(replayPath)).status, 404)
  assert.equal((await createClient(host.origin).get(replayPath)).status, 401)

  await host.reopen()
  first.origin = host.origin
  outsider.origin = host.origin
  assert.deepEqual((await first.get<{ replay: MinigameReplay }>(replayPath)).data.replay, replay.data.replay)
  const history = await first.get<{ replays: MinigameReplaySummary[]; total: number }>('/api/minigame-replays?mode=duet')
  assert.deepEqual(history.data.replays.map(item => item.id), [replay.data.replay.id])
  assert.equal(history.data.total, 1)
  assert.equal((await outsider.get<{ total: number }>('/api/minigame-replays?mode=duet')).data.total, 0)
})

test('duet closes the voice channel during the private stage and archives departure, timeout, and host termination', {
  timeout: 12_000,
}, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const host = await startE2EHost({}, t)
  const first = createClient(host.origin)
  const second = createClient(host.origin)
  const late = createClient(host.origin)
  const alice = await first.register('duet-leaving', 'Test-password!', '提前离开的画手')
  const bob = await second.register('duet-waiting', 'Test-password!', '等到结束的画手')
  await late.register('duet-late', 'Test-password!', '后来加入')
  const created = await first.post<{ room: RoomSummary }>('/api/rooms', { title: '限时默契画', mode: 'duet', capacity: 2 })
  assert.equal(created.status, 201, created.text)
  const a = await join(t, first, created.data.room.id)
  const b = await join(t, second, created.data.room.id)
  await state(a, value => value.players.filter(player => player.online).length === 2)
  for (const socket of [a, b]) socket.send({ type: 'voice-join' })
  await a.waitFor('voice-state', event => event.members?.length === 2)

  a.send({ type: 'start' })
  const started = await state(b, value => value.minigame?.task === 'draw')
  assert(started.minigame?.id)
  assert(started.deadline)
  assert.equal(started.deadline - Date.now(), 60_000)
  await a.waitFor('voice-state', event => event.members?.length === 0)
  b.send({ type: 'voice-join' })
  assert.match((await b.waitFor('error')).message ?? '', /语音/)
  b.send({ type: 'chat', text: '正在比赛的聊天' })
  assert.match((await b.waitFor('error')).message ?? '', /聊天/)

  const strokeA = await draw(a, [0.1, 0.1, 1])
  const strokeB = await draw(b, [0.9, 0.9, 1])
  a.send({ type: 'leave' })
  await state(b, value => value.host === bob.id && !value.players.some(player => player.id === alice.id))
  const replacing = await join(t, late, created.data.room.id)
  const viewer = await state(replacing, value => value.minigame?.task === 'wait')
  assert.equal(viewer.minigame?.prompt, undefined)
  assert.equal(viewer.canDraw, false)
  assert.deepEqual((await replacing.waitFor('board')).marks, [])
  t.mock.timers.setTime(started.deadline)

  await state(b, value => value.phase === 'finished' && value.minigame?.replayId === started.minigame?.id)
  const timeoutPath = '/api/minigame-replays/' + started.minigame.id
  const timeout = await first.get<{ replay: MinigameReplay }>(timeoutPath)
  assert.equal(timeout.status, 200, timeout.text)
  assert.equal(timeout.data.replay.endedEarly, true)
  assert.deepEqual(timeout.data.replay.steps.map(step => [step.status, step.marks?.[0].id]), [
    ['left', strokeA], ['timeout', strokeB],
  ])
  assert.equal((await late.get(timeoutPath)).status, 404)

  b.send({ type: 'start' })
  const next = await state(b, value => value.minigame?.task === 'draw' && value.minigame.id !== started.minigame?.id)
  const nextStroke = await draw(b, [0.4, 0.4, 1])
  b.send({ type: 'host-round-action', action: 'end' })
  await state(b, value => value.phase === 'finished' && value.minigame?.replayId === next.minigame?.id)
  const earlyPath = '/api/minigame-replays/' + next.minigame?.id
  const early = await late.get<{ replay: MinigameReplay }>(earlyPath)
  assert.equal(early.status, 200, early.text)
  assert.equal(early.data.replay.endedEarly, true)
  assert.deepEqual(early.data.replay.steps.map(step => [step.status, step.marks?.[0]?.id]), [
    ['ended', nextStroke], ['ended', undefined],
  ])
  assert.equal((await first.get(earlyPath)).status, 404)
})

test('lightning keeps guesses private, scores by server time, and leaves the global leaderboard unchanged', {
  timeout: 12_000,
}, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const host = await startE2EHost({}, t)
  const first = createClient(host.origin)
  const second = createClient(host.origin)
  const outsider = createClient(host.origin)
  const artist = await first.register('lightning-artist', 'Test-password!', '闪电画手')
  const guesser = await second.register('lightning-guesser', 'Test-password!', '闪电猜手')
  await outsider.register('lightning-outsider', 'Test-password!', '后来观众')
  const ranking = (await first.get('/api/leaderboard')).data
  const created = await first.post<{ room: RoomSummary }>('/api/rooms', {
    title: '一轮闪电', mode: 'lightning', rounds: 1, seconds: 180, capacity: 4,
    wordSource: 'private', privateWords: [{ word: '月亮', aliases: ['月球'] }],
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.data.room.mode, 'lightning')
  const roomId = created.data.room.id
  const a = await join(t, first, roomId)
  const b = await join(t, second, roomId)
  await state(a, value => value.phase === 'lobby' && value.players.filter(player => player.online).length === 2)

  b.send({ type: 'start' })
  await b.waitFor('error')
  a.send({ type: 'start' })
  const choosing = await state(a, value => value.phase === 'choosing')
  const waiting = await state(b, value => value.phase === 'choosing')
  assert.deepEqual(choosing.choices, ['月亮'])
  assert.equal(waiting.choices, undefined)
  assert.equal(waiting.prompt, null)
  a.send({ type: 'choose', index: 0, choiceSetId: choosing.choiceSetId })

  const drawing = await state(a, value => value.phase === 'drawing')
  const guessing = await state(b, value => value.minigame?.task === 'guess')
  assert(drawing.minigame?.id)
  assert(guessing.minigame?.stepId)
  assert(drawing.deadline)
  assert.equal(drawing.deadline - Date.now(), 30_000)
  assert.equal(drawing.prompt, '月亮')
  assert.equal(guessing.prompt, null)
  assert.equal(guessing.minigame.prompt, undefined)
  const drawingStroke = await draw(a, [0.25, 0.5, 1])
  const watching = await join(t, outsider, roomId)
  const spectator = await state(watching, value => value.phase === 'drawing')
  assert.equal(spectator.minigame?.task, 'wait')
  assert.equal(spectator.canDraw, false)
  assert.equal(spectator.prompt, null)
  watching.send({ type: 'minigame-action', action: 'guess', stepId: guessing.minigame.stepId, text: '月亮' })
  await watching.waitFor('error')
  b.send({ type: 'minigame-action', action: 'guess', stepId: 'stale-stage', text: '月亮' })
  await b.waitFor('error')

  const privateGuess = '月'
  b.send({ type: 'minigame-action', action: 'guess', stepId: guessing.minigame.stepId, text: privateGuess })
  await b.waitFor('guess-feedback')
  await Promise.all([a, watching].map(socket => assert.rejects(
    socket.waitFor('message', event => event.line?.text.includes(privateGuess) ?? false, 100),
    { name: 'AbortError' },
  )))
  t.mock.timers.setTime(drawing.deadline - 14_500)
  b.send({ type: 'minigame-action', action: 'guess', stepId: guessing.minigame.stepId, text: '月球' })
  const reveal = await state(a, value => value.phase === 'reveal')
  assert.equal(reveal.reveal?.answer, '月亮')
  assert.deepEqual(reveal.reveal?.correctPlayers.map(player => player.id), [guesser.id])
  assert.equal(reveal.players.find(player => player.id === guesser.id)?.score, 8)
  assert.equal(reveal.players.find(player => player.id === artist.id)?.score, 3)
  assert(reveal.deadline)
  t.mock.timers.setTime(reveal.deadline)

  const final = await state(b, value => value.minigame?.replayId === drawing.minigame?.id)
  assert.equal(final.phase, 'finished')
  assert.equal(final.minigame?.phase, 'finished')
  const replayPath = '/api/minigame-replays/' + drawing.minigame.id
  const saved = await second.get<{ replay: MinigameReplay }>(replayPath)
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.data.replay.mode, 'lightning')
  assert.deepEqual(saved.data.replay.steps[0].marks?.map(mark => mark.id), [drawingStroke])
  assert.equal(saved.data.replay.scores?.find(player => player.id === guesser.id)?.score, 8)
  assert.equal(saved.data.replay.scores?.find(player => player.id === artist.id)?.score, 3)
  assert.equal((await outsider.get(replayPath)).status, 404)
  assert.deepEqual((await second.get('/api/leaderboard')).data, ranking)
})

test('lightning reconnect preserves prior points, while an explicit departure frees the seat without allowing duplicate guesses', {
  timeout: 12_000,
}, async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const host = await startE2EHost({}, t)
  const first = createClient(host.origin)
  const second = createClient(host.origin)
  const third = createClient(host.origin)
  const artist = await first.register('lightning-rejoin-artist', 'Test-password!', '画手')
  const accepted = await second.register('lightning-rejoin-guesser', 'Test-password!', '先答中的玩家')
  const pending = await third.register('lightning-waiting-guesser', 'Test-password!', '仍在猜的玩家')
  const created = await first.post<{ room: RoomSummary }>('/api/rooms', {
    title: '闪电断线', mode: 'lightning', rounds: 1, capacity: 3,
    wordSource: 'private', privateWords: [{ word: '飞鸟' }],
  })
  assert.equal(created.status, 201, created.text)
  const roomId = created.data.room.id
  const a = await join(t, first, roomId)
  const b = await join(t, second, roomId)
  const c = await join(t, third, roomId)
  await state(a, value => value.players.filter(player => player.online).length === 3)
  a.send({ type: 'start' })
  await a.selectWord()
  const guessing = await state(b, value => value.minigame?.task === 'guess')
  assert(guessing.minigame)
  const guess = { type: 'minigame-action', action: 'guess', stepId: guessing.minigame.stepId, text: '飞鸟' }

  a.send({ type: 'host-mute', target: accepted.id, muted: true })
  await state(b, value => value.players.some(player => player.id === accepted.id && player.muted))
  b.send(guess)
  assert.match((await b.waitFor('error')).message ?? '', /禁言/)
  a.send({ type: 'host-mute', target: accepted.id, muted: false })
  await b.waitFor('message', event => /解除.*禁言/.test(event.line?.text ?? ''))
  b.send(guess)
  const scored = await state(c, value => value.players.some(player => player.id === accepted.id && player.score === 10))
  assert.equal(scored.phase, 'drawing')

  b.ws.close()
  await state(a, value => value.players.some(player => player.id === accepted.id && !player.online))
  const reconnected = await join(t, second, roomId)
  const retained = await state(reconnected, value => value.minigame?.task === 'wait')
  assert.equal(retained.minigame?.stepId, guessing.minigame.stepId)
  assert.equal(retained.players.find(player => player.id === accepted.id)?.score, 10)
  reconnected.send(guess)
  await reconnected.waitFor('error')

  reconnected.send({ type: 'leave' })
  await state(a, value => value.phase === 'drawing' && !value.players.some(player => player.id === accepted.id))
  const returning = await join(t, second, roomId)
  const spectator = await state(returning, value => value.phase === 'drawing')
  assert.equal(spectator.players.find(player => player.id === accepted.id)?.spectator, true)
  assert.equal(spectator.minigame?.task, 'wait')
  returning.send(guess)
  await returning.waitFor('error')
  c.send(guess)
  const reveal = await state(a, value => value.phase === 'reveal')
  assert.deepEqual(reveal.reveal?.correctPlayers.map(player => player.id), [accepted.id, pending.id])
  assert.equal(reveal.minigame?.scores?.find(player => player.id === accepted.id)?.score, 10)
  assert.equal(reveal.minigame?.scores?.find(player => player.id === artist.id)?.score, 6)
  assert(reveal.deadline)
  t.mock.timers.setTime(reveal.deadline)
  const final = await state(c, value => value.phase === 'finished')
  const replayPath = '/api/minigame-replays/' + final.minigame?.replayId
  const saved = await second.get<{ replay: MinigameReplay }>(replayPath)
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.data.replay.scores?.find(player => player.id === accepted.id)?.score, 10)
})
