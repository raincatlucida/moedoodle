import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDuetGame } from '../src/host/plugins/games/bundled/duet-game.js'
import { lightningGuessPoints } from '../src/host/plugins/games/bundled/lightning-game.js'
import type { Mark } from '../src/shared/protocol.js'

const participants = [{ id: 'a', name: '阿画' }, { id: 'b', name: '阿墨' }]
const createdAt = 1000

function fixture() {
  const boards = new Map<string, Mark[]>()
  const game = createDuetGame({
    id: 'duet', participants, prompt: '月亮', now: createdAt, readBoard: id => boards.get(id) ?? [],
  })
  const addStroke = (playerId: string) => {
    const mark: Mark = {
      id: `${playerId}-stroke`, owner: playerId, complete: true,
      pen: { brush: 'round', color: '#192840', width: 4 },
      points: [[0.2, 0.3, 0.5]],
    }
    boards.set(playerId, [mark])
    return mark
  }
  const submit = (playerId: string, now = createdAt + 10, stepId = game.view(playerId).stepId) =>
    game.submit(playerId, { action: 'submit', stepId }, now)
  return { game, addStroke, submit }
}

test('duet requires exactly two distinct seats and only sends the prompt and boards to the correct player', () => {
  for (const seats of [[], [participants[0]], [...participants, { id: 'c', name: '阿彩' }], [participants[0], participants[0]]]) {
    assert.throws(() => createDuetGame({ id: 'invalid', participants: seats, prompt: '月亮', now: createdAt, readBoard: () => [] }), /恰好需要两位/)
  }
  const { game, submit } = fixture()
  assert.equal(game.view('a').prompt, '月亮')
  assert.equal(game.view('b').prompt, '月亮')
  assert.equal(game.view('watcher').prompt, undefined)
  assert.equal(game.boardKey('a'), 'a')
  assert.equal(game.boardKey('b'), 'b')
  assert.equal(game.boardKey('watcher'), null)
  assert.equal(game.drawingBoard('watcher'), null)
  assert.throws(() => submit('watcher'), /无法提交/)
  assert.throws(() => submit('a', createdAt + 10, 'stale-id'), /阶段已结束/)
  assert.throws(() => game.submit('a', { action: 'guess', stepId: game.view('a').stepId, text: '月亮' }, createdAt + 10), /无法提交/)
})

test('duet freezes private submissions and reveals both independent boards in seat order', () => {
  const { game, addStroke, submit } = fixture()
  const a = addStroke('a')
  const b = addStroke('b')
  submit('b')
  assert.equal(game.phase, 'drawing')
  assert.equal(game.result, null)
  assert.equal(game.view('b').submitted, true)
  assert.equal(game.view('b').task, 'wait')
  assert.equal(game.boardKey('b'), 'b')
  assert.equal(game.drawingBoard('b'), null)
  assert.equal(game.view('a').task, 'draw')
  assert.throws(() => submit('b'), /无法提交/)
  b.points.push([0.8, 0.8, 0.5])
  submit('a')
  assert.equal(game.phase, 'finished')
  assert.equal(game.deadline, null)
  assert.equal(game.boardKey('a'), null)
  assert.equal(game.view('a').task, 'finished')
  assert.equal(game.result?.endedEarly, false)
  assert.deepEqual(game.result?.steps.map(step => [step.playerId, step.status, step.marks?.[0].id]), [
    ['a', 'submitted', a.id], ['b', 'submitted', b.id],
  ])
  assert.equal(game.result?.steps[1].marks?.[0].points.length, 1)
  assert.throws(() => submit('a'), /阶段已结束/)
})

test('duet deadline precedes a late submission and captures each unfinished board once', () => {
  const { game, addStroke, submit } = fixture()
  addStroke('a')
  addStroke('b')
  submit('a', createdAt + 59_999)
  assert.throws(() => submit('b', createdAt + 60_000), /阶段已结束/)
  assert.equal(game.result?.endedEarly, false)
  assert.deepEqual(game.result?.steps.map(step => [step.status, step.marks?.length]), [['submitted', 1], ['timeout', 1]])
  const result = game.result
  game.tick(createdAt + 120_000)
  game.finish(createdAt + 120_000)
  assert.equal(game.result, result)
})

test('duet preserves the work of departed players and allows their partner to finish', () => {
  const { game, addStroke, submit } = fixture()
  addStroke('a')
  game.remove('a', createdAt + 100)
  assert.equal(game.result, null)
  assert.equal(game.boardKey('a'), null)
  assert.equal(game.drawingBoard('a'), null)
  assert.equal(game.view('a').prompt, undefined)
  assert.throws(() => submit('a'), /无法提交/)
  assert.equal(game.drawingBoard('b'), 'b')
  submit('b', createdAt + 15_000)
  assert.equal(game.result?.endedEarly, true)
  assert.deepEqual(game.result?.steps.map(step => [step.status, step.marks?.length]), [['left', 1], ['submitted', 0]])

  const stage = fixture()
  stage.game.finish(createdAt + 1)
  assert.equal(stage.game.result?.endedEarly, true)
  assert.deepEqual(stage.game.result?.steps.map(step => step.status), ['ended', 'ended'])
})

test('lightning scores the full answer with the remaining-time bonus and no points after the deadline', () => {
  const deadline = 100_000
  const outcomes = [31_000, 30_000, 24_001, 24_000, 18_000, 12_000, 6_000, 1, 0, -1]
    .map(remaining => lightningGuessPoints(deadline - remaining, deadline))
  assert.deepEqual(outcomes, [10, 10, 10, 9, 8, 7, 6, 6, 0, 0])
})
