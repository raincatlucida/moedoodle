import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { MinigameReplay, MinigameReplaySummary } from '../src/shared/minigames.js'
import type { RoomState, RoomSummary } from '../src/shared/protocol.js'
import { createClient, openWs, startE2EHost, type HttpClient, type RoomEventDto, type WsClient } from './e2e/helpers.js'

const password = 'Chain-test-password!'
const replayPath = '/api/minigame-replays'

function stateFrom(event: RoomEventDto) {
  // The shared WebSocket helper also serves the classic-room suites with their original DTO.
  return event.state as unknown as RoomState | undefined
}

async function waitState(socket: WsClient, matches: (state: RoomState) => boolean) {
  const event = await socket.waitFor('state', message => {
    const state = stateFrom(message)
    return state !== undefined && matches(state)
  })
  return stateFrom(event)!
}

async function join(t: TestContext, client: HttpClient, room: string, roomPassword = '') {
  const socket = await openWs(t, client.origin, client.cookie)
  const messages: string[] = []
  socket.ws.on('message', raw => messages.push(raw.toString()))
  socket.send({ type: 'join', room, password: roomPassword })
  await waitState(socket, state => state.room.id === room)
  return { socket, messages }
}

function stroke(socket: WsClient, id: string, complete = true) {
  socket.send({ type: 'begin', id, point: [0.25, 0.3, 0.9], pen: { brush: 'round', width: 3, color: '#1133aa' } })
  socket.send({ type: 'points', id, points: [[0.3, 0.45, 0.9]] })
  if (complete) socket.send({ type: 'end', id })
}

async function replay(client: HttpClient, id: string) {
  const response = await client.get<{ replay: MinigameReplay }>(`${replayPath}/${id}`)
  assert.equal(response.status, 200, response.text)
  return response.data.replay
}

test('relay gates artists and clear, preserves cumulative drawing, and records an early ending once', { timeout: 12_000 }, async t => {
  const host = await startE2EHost({}, t)
  const a = createClient(host.origin)
  const b = createClient(host.origin)
  const viewer = createClient(host.origin)
  const artist = await a.register('relay_artist', password, '接画甲')
  const nextArtist = await b.register('relay_second', password, '接画乙')
  const lateViewer = await viewer.register('relay_viewer', password, '接画观众')
  const create = await a.post<{ room: RoomSummary }>('/api/rooms', { title: '接龙共画测试', mode: 'relay', capacity: 4 })
  assert.equal(create.status, 201, create.text)
  const room = create.data.room.id

  const left = (await join(t, a, room)).socket
  left.send({ type: 'start' })
  assert.match((await left.waitFor('error')).message ?? '', /玩家|开局/)

  const right = (await join(t, b, room)).socket
  await waitState(left, state => state.players.filter(player => player.online).length === 2)
  left.send({ type: 'start' })
  const first = await waitState(left, state => state.minigame?.task === 'draw')
  const firstTurn = first.minigame!
  assert.equal(firstTurn.actorId, artist.id)
  assert.equal(firstTurn.totalSteps, 2)
  assert.equal(first.canDraw, true)
  assert.equal((await waitState(right, state => state.minigame?.stepId === firstTurn.stepId)).canDraw, false)
  const publicRooms = await a.get<{ rooms: RoomSummary[] }>('/api/rooms')
  assert.equal(publicRooms.data.rooms.find(item => item.id === room)?.inProgress, true)

  const firstStroke = randomUUID()
  stroke(left, firstStroke)
  await right.waitFor('end', event => event.id === firstStroke)
  left.send({ type: 'clear' })
  await left.waitFor('error')
  const spectator = (await join(t, viewer, room)).socket
  const currentBoard = await spectator.waitFor('board', event => event.marks?.some(mark => mark.id === firstStroke) === true)
  assert.deepEqual(currentBoard.marks?.map(mark => mark.id), [firstStroke])
  assert.equal(create.data.room.mode, 'relay')

  left.send({ type: 'minigame-action', action: 'submit', stepId: firstTurn.stepId })
  const second = await waitState(right, state => state.minigame?.task === 'draw' && state.minigame.step === 2)
  assert.equal(second.minigame!.actorId, nextArtist.id)
  const spectatorState = await waitState(spectator, state => state.minigame?.stepId === second.minigame!.stepId)
  assert.equal(spectatorState.players.find(player => player.id === lateViewer.id)?.spectator, true)
  assert.equal(spectatorState.canDraw, false)
  right.send({ type: 'minigame-action', action: 'submit', stepId: firstTurn.stepId })
  assert.match((await right.waitFor('error')).message ?? '', /已经结束/)
  const secondStroke = randomUUID()
  stroke(right, secondStroke, false)
  await left.waitFor('points', event => event.id === secondStroke)

  left.send({ type: 'host-round-action', action: 'end' })
  const finished = await waitState(left, state => state.minigame?.phase === 'finished')
  const replayId = finished.minigame?.replayId
  assert.ok(replayId)
  left.send({ type: 'host-round-action', action: 'end' })
  await left.waitFor('error')
  const saved = await replay(b, replayId)
  assert.equal(saved.endedEarly, true)
  assert.deepEqual(saved.steps.map(step => [step.playerId, step.status, step.marks?.map(mark => mark.id)]), [
    [artist.id, 'submitted', [firstStroke]],
    [nextArtist.id, 'ended', [firstStroke, secondStroke]],
  ])
  assert.equal(saved.steps[1].marks?.[1].complete, true)
  const list = await a.get<{ replays: MinigameReplaySummary[] }>(`${replayPath}?mode=relay&q=接龙共画`)
  assert.equal(list.status, 200)
  assert.deepEqual(list.data.replays.map(item => item.id), [replayId])
  assert.equal((await viewer.get(`${replayPath}/${replayId}`)).status, 404)
})

test('telephone protects private boards and words for passive, late and reconnecting sockets; replay survives restart', { timeout: 12_000 }, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const host = await startE2EHost({}, t)
  const a = createClient(host.origin)
  const b = createClient(host.origin)
  const c = createClient(host.origin)
  const viewer = createClient(host.origin)
  const firstArtist = await a.register('telephone_artist', password, '传话甲')
  const guesser = await b.register('telephone_guess', password, '传话乙')
  const lastArtist = await c.register('telephone_last', password, '传话丙')
  await viewer.register('telephone_late', password, '传话观众')
  const roomPassword = 'test-room'
  const create = await a.post<{ room: RoomSummary }>('/api/rooms', {
    title: '画猜接龙测试', mode: 'telephone', capacity: 5, visibility: 'invite', password: roomPassword,
  })
  assert.equal(create.status, 201, create.text)
  const room = create.data.room.id
  const left = await join(t, a, room, roomPassword)
  const middle = await join(t, b, room, roomPassword)
  await waitState(left.socket, state => state.players.filter(player => player.online).length === 2)
  left.socket.send({ type: 'start' })
  await left.socket.waitFor('error')
  const right = await join(t, c, room, roomPassword)
  await waitState(left.socket, state => state.players.filter(player => player.online).length === 3)
  left.socket.send({ type: 'start' })
  const first = await waitState(left.socket, state => state.minigame?.task === 'draw')
  const firstTurn = first.minigame!
  assert.ok(firstTurn.prompt)
  assert.equal(firstTurn.actorId, firstArtist.id)
  assert.equal(firstTurn.totalSteps, 4)
  assert.equal(first.deadline, now + 45_000)
  const passive = await waitState(middle.socket, state => state.minigame?.stepId === firstTurn.stepId)
  assert.equal(passive.minigame?.prompt, undefined)
  assert.equal(passive.prompt, null)
  assert.equal(passive.canDraw, false)

  const firstStroke = randomUUID()
  stroke(left.socket, firstStroke, false)
  await left.socket.waitFor('points', event => event.id === firstStroke)
  const late = await join(t, viewer, room, roomPassword)
  await late.socket.waitFor('board', event => event.marks?.length === 0)
  late.socket.send({ type: 'chat', text: '本句不进入房内聊天' })
  assert.match((await late.socket.waitFor('error')).message ?? '', /暂停聊天/)
  late.socket.send({ type: 'voice-join' })
  await late.socket.waitFor('error')
  assert.equal(late.messages.some(message => message.includes(firstStroke)), false)
  assert.equal(late.messages.some(message => message.includes(firstTurn.prompt!)), false)
  assert.equal(middle.messages.some(message => message.includes(firstStroke)), false)

  left.socket.ws.terminate()
  await waitState(middle.socket, state => state.players.some(player => player.id === firstArtist.id && !player.online))
  const rejoined = await join(t, a, room, roomPassword)
  const ownBoard = await rejoined.socket.waitFor('board', event => event.marks?.some(mark => mark.id === firstStroke) === true)
  assert.equal(ownBoard.marks?.[0].complete, true)
  assert.equal(ownBoard.marks?.[0].points.length, 2)
  assert.equal(middle.messages.some(message => message.includes(firstStroke)), false)
  assert.equal(right.messages.some(message => message.includes(firstStroke)), false)
  rejoined.socket.send({ type: 'minigame-action', action: 'submit', stepId: firstTurn.stepId })

  const firstGuess = (await waitState(middle.socket, state => state.minigame?.task === 'guess')).minigame!
  const guessBoard = await middle.socket.waitFor('board', event => event.marks?.some(mark => mark.id === firstStroke) === true)
  assert.deepEqual(guessBoard.marks?.map(mark => mark.id), [firstStroke])
  assert.equal(firstGuess.prompt, undefined)
  assert.equal(firstGuess.actorId, guesser.id)
  const privateGuess = '浮空的蓝莓面包'
  middle.socket.send({ type: 'minigame-action', action: 'guess', stepId: firstGuess.stepId, text: privateGuess })
  const third = await waitState(right.socket, state => state.minigame?.task === 'draw' && state.minigame.step === 3)
  assert.equal(third.minigame?.prompt, privateGuess)
  assert.equal(third.minigame?.actorId, lastArtist.id)
  await waitState(rejoined.socket, state => state.minigame?.step === 3)
  await waitState(late.socket, state => state.minigame?.step === 3)
  assert.equal(rejoined.messages.some(message => message.includes(privateGuess)), false)
  assert.equal(late.messages.some(message => message.includes(privateGuess)), false)

  const secondStroke = randomUUID()
  stroke(right.socket, secondStroke, false)
  await right.socket.waitFor('points', event => event.id === secondStroke)
  assert.ok(third.deadline)
  now = third.deadline
  const finalGuess = (await waitState(middle.socket, state => state.minigame?.task === 'guess' && state.minigame.step === 4)).minigame!
  const timeoutDrawing = await middle.socket.waitFor('board', event => event.marks?.some(mark => mark.id === secondStroke) === true)
  assert.equal(timeoutDrawing.marks?.[0].complete, true)
  middle.socket.send({ type: 'minigame-action', action: 'guess', stepId: firstGuess.stepId, text: '前一棒的数据' })
  assert.match((await middle.socket.waitFor('error')).message ?? '', /已经结束/)
  const finalAnswer = '天空点心'
  middle.socket.send({ type: 'minigame-action', action: 'guess', stepId: finalGuess.stepId, text: finalAnswer })
  const finished = await waitState(middle.socket, state => state.minigame?.phase === 'finished')
  const replayId = finished.minigame?.replayId
  assert.ok(replayId)
  await waitState(late.socket, state => state.minigame?.phase === 'finished')
  assert.equal(late.messages.some(message => [firstStroke, secondStroke, finalAnswer].some(value => message.includes(value))), false)
  assert.equal((await viewer.get(`${replayPath}/${replayId}`)).status, 404)
  assert.equal((await createClient(host.origin).get(`${replayPath}/${replayId}`)).status, 401)

  await host.reopen()
  for (const client of [a, b, c, viewer]) client.origin = host.origin
  const outsiderList = await viewer.get<{ replays: MinigameReplaySummary[] }>(`${replayPath}?mode=telephone`)
  assert.deepEqual(outsiderList.data.replays, [])
  const saved = await replay(a, replayId)
  assert.equal(saved.endedEarly, false)
  assert.equal(saved.prompt, firstTurn.prompt)
  assert.deepEqual(saved.steps.map(step => [step.playerId, step.status, step.text ?? step.marks?.map(mark => mark.id)]), [
    [firstArtist.id, 'submitted', [firstStroke]],
    [guesser.id, 'submitted', privateGuess],
    [lastArtist.id, 'timeout', [secondStroke]],
    [guesser.id, 'submitted', finalAnswer],
  ])
  assert.equal((await replay(c, replayId)).stepCount, 4)
})
