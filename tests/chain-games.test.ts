import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChainGame } from '../src/host/plugins/games/bundled/chain-games.js'
import type { Mark } from '../src/shared/protocol.js'

const now = 1_000
const prompt = '太空棉花糖'
const players = [
  { id: 'a', name: '阿橘' },
  { id: 'b', name: '阿白' },
  { id: 'c', name: '阿黑' },
  { id: 'd', name: '阿灰' },
  { id: 'e', name: '阿紫' },
]

function stroke(id: string, owner: string, complete = true): Mark {
  return { id, owner, complete, pen: { brush: 'round', color: '#222222', width: 3 }, points: [[0.2, 0.4, 1]] }
}

function game(mode: 'relay' | 'telephone', count: number) {
  const boards = new Map<string, Mark[]>()
  const driver = createChainGame({
    id: 'game-1', mode, participants: players.slice(0, count), prompt, now,
    readBoard: key => boards.get(key) ?? [],
  })

  function draw(playerId: string, ...marks: Mark[]) {
    const key = driver.drawingBoard(playerId)
    assert.ok(key)
    boards.set(key, [...(boards.get(key) ?? []), ...marks])
  }

  return { driver, boards, draw }
}

test('chain modes enforce distinct seat counts and unique participants', () => {
  assert.throws(() => game('relay', 1), /2–8/)
  assert.throws(() => game('telephone', 2), /3–8/)
  assert.throws(() => createChainGame({
    id: 'same-seat', mode: 'relay', participants: [players[0], players[0]], prompt, now, readBoard: () => [],
  }), /2–8/)
  assert.equal(game('relay', 2).driver.view('a').totalSteps, 2)
  assert.equal(game('telephone', 4).driver.view('a').totalSteps, 4)
})

test('relay shares one board, enforces one current artist and records cumulative frames after each turn', () => {
  const { driver, boards, draw } = game('relay', 2)
  const firstStep = driver.view('a').stepId
  assert.equal(driver.view('look').prompt, prompt)
  assert.equal(driver.view('a').task, 'draw')
  assert.equal(driver.view('b').task, 'wait')
  assert.equal(driver.deadline, now + 30_000)
  assert.equal(driver.boardKey('look'), driver.drawingBoard('a'))
  assert.equal(driver.drawingBoard('b'), null)
  assert.throws(() => driver.submit('look', { action: 'submit', stepId: firstStep }, now + 10), /还没有轮到你/)

  draw('a', stroke('stroke-a', 'a'), stroke('uncommitted', 'a', false))
  driver.submit('a', { action: 'submit', stepId: firstStep }, now + 12)
  const secondStep = driver.view('b').stepId
  assert.notEqual(firstStep, secondStep)
  assert.equal(driver.drawingBoard('a'), null)
  assert.throws(() => driver.submit('b', { action: 'submit', stepId: firstStep }, now + 13), /已经结束/)
  draw('b', stroke('stroke-b', 'b'))

  const deadline = driver.deadline!
  assert.throws(() => driver.submit('b', { action: 'submit', stepId: secondStep }, deadline), /已经结束/)
  driver.tick(deadline - 1)
  assert.equal(driver.phase, 'drawing')
  driver.tick(deadline)
  assert.equal(driver.phase, 'finished')
  assert.equal(driver.deadline, null)
  assert.equal(driver.result?.endedEarly, false)
  assert.deepEqual(driver.result?.steps.map(step => [step.playerId, step.status, step.marks?.map(mark => mark.id)]), [
    ['a', 'submitted', ['stroke-a']],
    ['b', 'timeout', ['stroke-a', 'stroke-b']],
  ])
  boards.get('shared')![0].points[0][0] = 1
  assert.equal(driver.result?.steps[0].marks?.[0].points[0][0], 0.2)
  driver.finish(deadline + 1)
  assert.equal(driver.result?.steps.length, 2)
})

test('telephone grants only the current drawing or guess input and adds a final guess for odd seats', () => {
  const { driver, draw } = game('telephone', 3)
  const firstDraw = driver.view('a')
  assert.equal(firstDraw.totalSteps, 4)
  assert.equal(firstDraw.prompt, prompt)
  assert.equal(driver.deadline, now + 45_000)
  assert.equal(driver.view('b').prompt, undefined)
  assert.equal(driver.boardKey('b'), null)
  const firstBoard = driver.drawingBoard('a')
  draw('a', stroke('stroke-a', 'a'))
  driver.submit('a', { action: 'submit', stepId: firstDraw.stepId }, now + 10)

  const firstGuess = driver.view('b')
  assert.equal(firstGuess.phase, 'guessing')
  assert.equal(firstGuess.task, 'guess')
  assert.equal(firstGuess.prompt, undefined)
  assert.equal(driver.boardKey('a'), null)
  assert.equal(driver.boardKey('c'), null)
  assert.equal(driver.boardKey('look'), null)
  assert.equal(driver.boardKey('b'), firstBoard)
  assert.equal(driver.drawingBoard('b'), null)
  assert.equal(driver.deadline, now + 20_010)
  assert.throws(() => driver.submit('b', { action: 'guess', stepId: firstGuess.stepId, text: '  ' }, now + 11), /请输入/)
  driver.submit('b', { action: 'guess', stepId: firstGuess.stepId, text: '  火星蛋糕  ' }, now + 12)

  const nextDraw = driver.view('c')
  assert.equal(nextDraw.prompt, '火星蛋糕')
  assert.equal(driver.view('b').prompt, undefined)
  assert.notEqual(driver.boardKey('c'), firstBoard)
  assert.equal(driver.boardKey('b'), null)
  draw('c', stroke('stroke-c', 'c'))
  driver.tick(driver.deadline!)

  const finalGuess = driver.view('b')
  assert.equal(finalGuess.task, 'guess')
  assert.equal(finalGuess.step, 4)
  assert.notEqual(finalGuess.stepId, firstGuess.stepId)
  assert.throws(() => driver.submit('b', { action: 'guess', stepId: firstGuess.stepId, text: '旧猜词' }, now + 46_000), /已经结束/)
  driver.submit('b', { action: 'guess', stepId: finalGuess.stepId, text: '外星晚餐' }, now + 46_000)
  assert.equal(driver.phase, 'finished')
  assert.equal(driver.boardKey('b'), null)
  assert.equal(driver.view('look').prompt, undefined)
  assert.deepEqual(driver.result?.steps.map(step => [step.playerId, step.status, step.prompt ?? step.text]), [
    ['a', 'submitted', prompt],
    ['b', 'submitted', '火星蛋糕'],
    ['c', 'timeout', '火星蛋糕'],
    ['b', 'submitted', '外星晚餐'],
  ])
  assert.deepEqual(driver.result?.steps[2].marks?.map(mark => mark.id), ['stroke-c'])
})

test('telephone skips a guess for a blank image and keeps the latest description after a missing guess', () => {
  const { driver, draw } = game('telephone', 5)
  driver.submit('a', { action: 'submit', stepId: driver.view('a').stepId }, now + 10)
  assert.equal(driver.view('c').step, 3)
  assert.equal(driver.view('c').prompt, prompt)
  draw('c', stroke('stroke-c', 'c'))
  driver.submit('c', { action: 'submit', stepId: driver.view('c').stepId }, now + 20)
  driver.tick(driver.deadline!)
  assert.equal(driver.view('e').prompt, prompt)
  draw('e', stroke('stroke-e', 'e'))
  driver.finish(now + 21_000)
  assert.equal(driver.result?.endedEarly, true)
  assert.deepEqual(driver.result?.steps.map(step => [step.playerId, step.status]), [
    ['a', 'submitted'], ['b', 'skipped'], ['c', 'submitted'], ['d', 'timeout'], ['e', 'ended'],
  ])
  assert.deepEqual(driver.result?.steps[4].marks?.map(mark => mark.id), ['stroke-e'])
})

test('permanent removal records the departing player’s partial work and skips their later guess', () => {
  const { driver, draw } = game('telephone', 3)
  draw('a', stroke('stroke-a', 'a'))
  driver.remove('a', now + 1)
  assert.equal(driver.view('b').task, 'guess')
  assert.equal(driver.boardKey('b'), 'turn-1')
  driver.remove('b', now + 2)
  assert.equal(driver.view('c').prompt, prompt)
  draw('c', stroke('stroke-c', 'c'))
  driver.submit('c', { action: 'submit', stepId: driver.view('c').stepId }, now + 3)
  assert.equal(driver.phase, 'finished')
  assert.deepEqual(driver.result?.steps.map(step => [step.playerId, step.status]), [
    ['a', 'left'], ['b', 'left'], ['c', 'submitted'], ['b', 'left'],
  ])
})
