import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BoardEvent } from '../src/shared/board.js'
import type { Point } from '../src/shared/protocol.js'
import type { DrawingStroke } from '../src/shared/stats.js'
import { RoomBoards, type BoardKey } from '../src/host/boards/room-boards.js'

const pen = { brush: 'pencil', color: '#315D80', width: 4 } as const
const first: Point = [0.1, 0.2, 1]
const second: Point = [0.2, 0.3, 0.8]

test('private board readers receive detached completed strokes, and seat actions stay on their selected board', () => {
  const events: { event: BoardEvent; board: BoardKey }[] = []
  const commits: { actor: string; stroke: DrawingStroke }[] = []
  const boards = new RoomBoards((event, board) => events.push({ event, board }), (actor, stroke) => commits.push({ actor, stroke }))
  boards.apply('alice', 'alice-private', { type: 'begin', id: 'paint', pen, point: first })
  boards.apply('bob', 'bob-private', { type: 'begin', id: 'paint', pen, point: first })
  boards.apply('alice', 'bob-private', { type: 'points', id: 'paint', points: [second] })
  boards.apply('alice', 'bob-private', { type: 'cancel', id: 'paint' })
  boards.apply('alice', 'alice-private', { type: 'points', id: 'paint', points: [second] })
  assert.deepEqual(boards.completed('alice-private'), [])
  boards.finish('alice')
  boards.finish('bob')
  boards.finish('alice')
  assert.deepEqual(boards.sync('viewer', null, true), { type: 'board', marks: [] })
  const view = boards.sync('viewer', 'alice-private')
  assert.equal(view?.marks[0]?.points.length, 2)
  const snapshot = boards.completed('alice-private')
  snapshot[0].points[0][0] = 0.95
  snapshot[0].pen.color = '#ffffff'
  assert.deepEqual(boards.completed('alice-private')[0].points, [first, second])
  assert.deepEqual(boards.completed('alice-private')[0].pen, pen)
  assert.deepEqual(boards.completed('bob-private')[0].points, [first])
  assert.deepEqual(commits.map(({ actor }) => actor), ['alice', 'bob'])
  assert.deepEqual(events.map(({ event, board }) => [event.type, board]), [
    ['mark', 'alice-private'],
    ['mark', 'bob-private'],
    ['points', 'alice-private'],
    ['end', 'alice-private'],
    ['end', 'bob-private'],
  ])
})

test('undo history stays on its board and redo keeps the existing owner of a reused ID', () => {
  const boards = new RoomBoards(() => {}, () => {})
  boards.apply('alice', undefined, { type: 'begin', id: 'paint', pen, point: first })
  boards.finish('alice')
  boards.apply('alice', undefined, { type: 'undo' })
  boards.apply('bob', undefined, { type: 'begin', id: 'paint', pen, point: second })
  boards.finish('bob')
  boards.apply('alice', undefined, { type: 'redo' })
  assert.deepEqual(boards.completed().map(mark => [mark.id, mark.owner, mark.points]), [['paint', 'bob', [second]]])

  boards.apply('bob', undefined, { type: 'undo' })
  boards.apply('alice', 'another-board', { type: 'redo' })
  assert.deepEqual(boards.completed('another-board'), [])
  boards.apply('alice', undefined, { type: 'redo' })
  assert.deepEqual(boards.completed(), [])
})
