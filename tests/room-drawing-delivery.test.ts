import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { WebSocket } from 'ws'
import type { Mark, Point, RoomEvent } from '../src/shared/protocol.js'
import { Room } from '../src/host/rooms.js'
import { Store } from '../src/host/store.js'

class TestSocket {
  readonly OPEN = 1
  readyState = 1
  bufferedAmount = 0
  terminated = false
  readonly events: RoomEvent[] = []

  send(payload: string) { this.events.push(JSON.parse(payload) as RoomEvent) }
  terminate() { this.terminated = true; this.close() }
  close() { this.readyState = 3 }

  get transport() { return this as unknown as WebSocket }

  drawing() {
    return this.events.filter(event =>
      event.type === 'mark' || event.type === 'points' || event.type === 'end' || event.type === 'remove')
  }

  snapshot() {
    const board = this.events.find(event => event.type === 'board')
    assert(board)
    return board.marks
  }
}

async function newRoom(t: TestContext, mode: 'together' | 'duet') {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const alice = await store.createUser('小艾')
  const bob = await store.createUser('小博')
  const viewer = await store.createUser('小吴')
  const room = new Room('ABCDEF', {
    title: '联机笔迹测试', mode, capacity: mode === 'duet' ? 2 : 3, rounds: 3, seconds: 60,
    category: '全部', visibility: 'invite', chooseWord: false, artistOrder: 'rotate',
    hints: 'off', wordSource: 'default', privateWords: [], password: 'fixture-only',
  }, alice, store)
  return { room, alice, bob, viewer }
}

const pen = { brush: 'pencil', color: '#315D80', width: 4 } as const
const first: Point = [0.1, 0.2, 1]
const second: Point = [0.2, 0.24, 0.7]
const last: Point = [0.29, 0.31, 0.6]

function assertRecovered(mark: Mark, id: string, owner: string) {
  assert.deepEqual(mark, { id, owner, pen, points: [first, second, last], complete: true })
}

test('shared strokes preserve every packet and its finish or removal order on a slow connection', async t => {
  const { room, alice, bob, viewer } = await newRoom(t, 'together')
  const artist = new TestSocket()
  const slow = new TestSocket()
  const fast = new TestSocket()
  room.join(alice, '', artist.transport)
  room.join(bob, 'fixture-only', slow.transport)
  room.join(viewer, 'fixture-only', fast.transport)
  slow.bufferedAmount = 256_001

  const complete = randomUUID()
  room.command(alice.id, artist.transport, { type: 'begin', id: complete, pen, point: first })
  room.command(alice.id, artist.transport, { type: 'points', id: complete, points: [second] })
  room.command(alice.id, artist.transport, { type: 'points', id: complete, points: [last] })
  room.command(alice.id, artist.transport, { type: 'end', id: complete })
  const cancelled = randomUUID()
  room.command(alice.id, artist.transport, { type: 'begin', id: cancelled, pen, point: first })
  room.command(alice.id, artist.transport, { type: 'points', id: cancelled, points: [second] })
  room.command(alice.id, artist.transport, { type: 'cancel', id: cancelled })

  assert.deepEqual(slow.drawing(), fast.drawing())
  assert.deepEqual(slow.drawing().map(event => event.type), ['mark', 'points', 'points', 'end', 'mark', 'points', 'remove'])
  assert.equal(slow.terminated, false)

  const missed = randomUUID()
  room.command(alice.id, artist.transport, { type: 'begin', id: missed, pen, point: first })
  slow.bufferedAmount = 1_048_577
  room.command(alice.id, artist.transport, { type: 'points', id: missed, points: [second, last] })
  assert.equal(slow.terminated, true)
  assert.equal(fast.terminated, false)
  room.disconnect(bob.id, slow.transport)
  room.command(alice.id, artist.transport, { type: 'end', id: missed })
  assert.deepEqual(fast.drawing().slice(-2), [
    { type: 'points', id: missed, points: [second, last] }, { type: 'end', id: missed },
  ])

  const resumed = new TestSocket()
  room.join(bob, '', resumed.transport)
  assert.equal(resumed.snapshot().length, 2)
  assertRecovered(resumed.snapshot()[0], complete, alice.id)
  assertRecovered(resumed.snapshot()[1], missed, alice.id)
})

test('private duet strokes reach only their board owner and reconnect restores accepted points after a hard limit', async t => {
  const { room, alice, bob } = await newRoom(t, 'duet')
  const firstArtist = new TestSocket()
  const slowArtist = new TestSocket()
  room.join(alice, '', firstArtist.transport)
  room.join(bob, 'fixture-only', slowArtist.transport)
  room.command(alice.id, firstArtist.transport, { type: 'start' })

  const personal = randomUUID()
  room.command(alice.id, firstArtist.transport, { type: 'begin', id: personal, pen, point: first })
  room.command(alice.id, firstArtist.transport, { type: 'end', id: personal })
  assert.deepEqual(slowArtist.drawing(), [])

  slowArtist.bufferedAmount = 256_001
  const own = randomUUID()
  room.command(bob.id, slowArtist.transport, { type: 'begin', id: own, pen, point: first })
  room.command(bob.id, slowArtist.transport, { type: 'points', id: own, points: [second, last] })
  room.command(bob.id, slowArtist.transport, { type: 'end', id: own })
  assert.deepEqual(slowArtist.drawing().map(event => event.type), ['mark', 'points', 'end'])

  const interrupted = randomUUID()
  room.command(bob.id, slowArtist.transport, { type: 'begin', id: interrupted, pen, point: first })
  slowArtist.bufferedAmount = 1_048_577
  room.command(bob.id, slowArtist.transport, { type: 'points', id: interrupted, points: [second, last] })
  assert.equal(slowArtist.terminated, true)
  room.disconnect(bob.id, slowArtist.transport)
  assert.equal(firstArtist.terminated, false)
  assert.deepEqual(firstArtist.drawing().map(event => event.type), ['mark', 'end'])

  const resumed = new TestSocket()
  room.join(bob, '', resumed.transport)
  assert.equal(resumed.snapshot().length, 2)
  assertRecovered(resumed.snapshot()[0], own, bob.id)
  assertRecovered(resumed.snapshot()[1], interrupted, bob.id)
  assert(!resumed.snapshot().some(mark => mark.id === personal))
})
