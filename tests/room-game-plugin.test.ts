import assert from 'node:assert/strict'
import test from 'node:test'
import type { GamePluginBundle, RoomGamePluginMember } from '../src/shared/game-plugins.js'
import { RoomGamePlugin } from '../src/host/plugins/games/installed/room-game.js'

const host = { id: 'host', name: '房主', online: true }
const first = { id: 'first', name: '第一位玩家', online: true }
const second = { id: 'second', name: '第二位玩家', online: true }
const spectator = { id: 'spectator', name: '旁观者', online: true }
const members = [host, first, second, spectator]
const now = 1000

function bundle(secondsPerQuestion = 5, roundCount = 2): GamePluginBundle {
  return {
    plugin: {
      schemaVersion: 1, apiVersion: 1, kind: 'game', entry: 'game.json',
      id: 'colours', name: '颜色挑战', version: '1.0.0', revision: 'fixture', enabled: true, roundCount, secondsPerQuestion,
    },
    game: {
      secondsPerQuestion,
      rounds: [
        { prompt: '选出红色', options: ['红色', '绿色'], correct: 0, swatch: '#ff0000', explanation: '这个样本是红色。' },
        { prompt: '选出蓝色', options: ['红色', '蓝色'], correct: 1 },
      ].slice(0, roundCount),
    },
  }
}

function startWith(game: RoomGamePlugin, participants: RoomGamePluginMember[]) {
  for (const participant of participants) game.setJoined(participant, true, now)
  assert.equal(game.start(participants, now), true)
}

test('a room game invitation permits changes to readiness and only locks in online prepared players', () => {
  const packageAtOpening = bundle()
  const game = new RoomGamePlugin(packageAtOpening, host, now)
  packageAtOpening.game.rounds[0].prompt = '新版题目'
  packageAtOpening.plugin.version = '2.0.0'

  const waiting = game.view(host.id, members, now + 1)
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.serverNow, now + 1)
  assert.equal(waiting.deadline, now + 5 * 60_000)
  assert.equal(waiting.joined, true)
  assert.deepEqual(waiting.players.map(player => player.id), [host.id])
  assert.equal(waiting.question, undefined)
  assert.equal(game.setJoined(host, true, now), false)
  assert.equal(game.setJoined(spectator, false, now), false)
  assert.throws(() => game.start(members, now), /至少需要两位/)
  assert.throws(() => game.setJoined({ ...spectator, online: false }, true, now), /重新连接/)

  assert.equal(game.setJoined(first, true, now + 2), true)
  assert.equal(game.setJoined(first, false, now + 3), true)
  assert.equal(game.setJoined(first, true, now + 4), true)
  assert.equal(game.setJoined(second, true, now + 5), true)
  const onlineWhenStarted = members.map(member => member.id === second.id ? { ...member, online: false } : member)
  assert.equal(game.start(onlineWhenStarted, now + 6), true)
  const opened = game.view(first.id, members, now + 6)
  assert.deepEqual(opened.players.map(player => player.id), [host.id, first.id])
  assert.equal(opened.question?.prompt, '选出红色')
  assert.equal(opened.plugin.version, '1.0.0')
  assert.equal(opened.deadline, now + 5006)
  if (opened.question) opened.question.options[0] = '变更响应数组'
  opened.plugin.version = '变更响应摘要'
  assert.equal(game.view(first.id, members, now + 7).question?.options[0], '红色')
  assert.equal(game.view(second.id, members, now + 7).joined, false)
  assert.throws(() => game.setJoined(second, true, now + 7), /结束等待/)
})

test('a room reveal scores the first answer and exposes only each participant’s own selection', () => {
  const game = new RoomGamePlugin(bundle(), host, now)
  startWith(game, [host, first])
  const question = game.view(host.id, members, now)
  assert.deepEqual(question.question, { prompt: '选出红色', options: ['红色', '绿色'], swatch: '#ff0000' })
  assert.equal(question.reveal, undefined)
  assert.equal(game.view(spectator.id, members, now).question, undefined)
  assert.throws(() => game.next(0, now), /等本题揭晓/)
  assert.throws(() => game.answer(spectator.id, 0, 0, now), /已加入的玩家/)
  assert.throws(() => game.answer(host.id, 1, 0, now), /题目已变化/)
  assert.throws(() => game.answer(host.id, -1, 0, now), /题目已变化/)
  assert.throws(() => game.answer(host.id, 0, 2, now), /有效的答案/)
  assert.throws(() => game.answer(host.id, 0, 0.5, now), /有效的答案/)
  assert.equal(game.answer(host.id, 0, 0, now + 1), true)
  assert.equal(game.answer(host.id, 0, 1, now + 2), false)
  const masked = game.view(first.id, members, now + 2)
  assert.equal(masked.phase, 'question')
  assert.deepEqual(masked.players[0], { ...host, score: 0, answered: true })
  assert.equal(masked.reveal, undefined)

  assert.equal(game.answer(first.id, 0, 1, now + 3), true)
  const hostReveal = game.view(host.id, members, now + 3)
  assert.equal(hostReveal.phase, 'reveal')
  assert.equal(hostReveal.deadline, now + 7003)
  assert.deepEqual(hostReveal.reveal, {
    correctOption: 0, correctLabel: '红色', selectedOption: 0, explanation: '这个样本是红色。',
  })
  assert.equal(game.view(first.id, members, now + 3).reveal?.selectedOption, 1)
  const spectatorReveal = game.view(spectator.id, members, now + 3)
  assert.equal(spectatorReveal.question, undefined)
  assert.equal(spectatorReveal.reveal, undefined)
  assert.deepEqual(spectatorReveal.players.map(player => player.score), [1, 0])
  assert.equal(game.answer(first.id, 0, 0, now + 4), false)

  assert.equal(game.next(0, now + 4), true)
  assert.equal(game.next(0, now + 5), false)
  assert.equal(game.answer(first.id, 0, 0, now + 5), false)
  assert.deepEqual(game.view(first.id, members, now + 5).players.map(player => player.answered), [false, false])

  assert.equal(game.answer(host.id, 1, 1, now + 7), true)
  assert.equal(game.answer(first.id, 1, 1, now + 8), true)
  assert.equal(game.next(1, now + 9), true)
  assert.equal(game.next(1, now + 10), false)
  const finished = game.view(first.id, members, now + 10)
  assert.equal(finished.phase, 'finished')
  assert.equal(finished.deadline, null)
  assert.equal(finished.endReason, undefined)
  assert.equal(finished.question, undefined)
  assert.equal(finished.reveal, undefined)
  assert.deepEqual(finished.players.map(player => player.score), [2, 1])
})

test('the server clock expires invitations and advances timed-out questions and reveals exactly once', () => {
  const invitation = new RoomGamePlugin(bundle(), host, now)
  assert.equal(invitation.tick(now + 299_999), false)
  assert.throws(() => invitation.setJoined(first, true, now + 300_000), /邀请已过期/)
  assert.throws(() => invitation.start(members, now + 300_000), /邀请已过期/)
  assert.equal(invitation.tick(now + 300_000), true)
  assert.equal(invitation.tick(now + 300_001), false)
  assert.equal(invitation.phase, 'finished')
  assert.throws(() => invitation.start(members, now + 300_001), /邀请已过期/)
  assert.equal(invitation.view(host.id, members, now + 300_001).endReason, 'expired')

  const game = new RoomGamePlugin(bundle(0), host, now)
  startWith(game, [host, first])
  assert.equal(game.deadline, now + 30_000)
  assert.equal(game.tick(now + 29_999), false)
  assert.throws(() => game.answer(first.id, 0, 0, now + 30_000), /答题时间已结束/)
  assert.equal(game.tick(now + 30_000), true)
  assert.equal(game.tick(now + 30_000), false)
  assert.throws(() => game.answer(first.id, 0, 0, now + 30_001), /答题时间已结束/)
  assert.equal(game.view(first.id, members, now + 30_000).reveal?.selectedOption, null)
  assert.equal(game.deadline, now + 37_000)
  assert.equal(game.tick(now + 37_000), true)
  assert.equal(game.view(host.id, members, now + 37_000).step, 1)
  assert.equal(game.deadline, now + 67_000)
  assert.equal(game.tick(now + 67_000), true)
  assert.equal(game.tick(now + 74_000), true)
  assert.equal(game.phase, 'finished')
  assert.equal(game.tick(now + 81_000), false)
  assert.deepEqual(game.view(host.id, members, now + 81_000).players.map(player => player.score), [0, 0])
})

test('a disconnect preserves the seat, while explicit departures retain the scoreboard and may finish the game', () => {
  const game = new RoomGamePlugin(bundle(), host, now)
  startWith(game, [host, first, second])
  assert.equal(game.answer(host.id, 0, 0, now + 1), true)
  assert.equal(game.answer(first.id, 0, 0, now + 2), true)
  const disconnected = members.map(member => member.id === second.id ? { ...member, online: false } : member)
  const waitingForSecond = game.view(second.id, disconnected, now + 2)
  assert.equal(waitingForSecond.joined, true)
  assert.equal(waitingForSecond.phase, 'question')
  assert.equal(waitingForSecond.players[2].online, false)
  assert.equal(game.view(second.id, members, now + 3).question?.prompt, '选出红色')

  assert.equal(game.remove(second.id, now + 4), true)
  assert.equal(game.remove(second.id, now + 5), false)
  assert.equal(game.phase, 'reveal')
  const spectatorAfterExit = game.view(second.id, members, now + 5)
  assert.equal(spectatorAfterExit.joined, false)
  assert.equal(spectatorAfterExit.question, undefined)
  assert.equal(spectatorAfterExit.reveal, undefined)
  assert.equal(spectatorAfterExit.players[2].online, false)

  assert.equal(game.remove(first.id, now + 6), true)
  const finish = game.view(host.id, members, now + 6)
  assert.equal(finish.phase, 'finished')
  assert.equal(finish.endReason, 'players-left')
  assert.deepEqual(finish.players.map(player => [player.id, player.score, player.online]), [
    [host.id, 1, true], [first.id, 1, false], [second.id, 0, false],
  ])
  assert.equal(game.next(0, now + 7), false)
  assert.throws(() => game.answer(first.id, 0, 0, now + 7), /已加入的玩家/)

  const midQuestion = new RoomGamePlugin(bundle(), host, now)
  startWith(midQuestion, [host, first])
  assert.equal(midQuestion.answer(host.id, 0, 0, now + 1), true)
  assert.equal(midQuestion.remove(first.id, now + 2), true)
  const partial = midQuestion.view(host.id, members, now + 2)
  assert.equal(partial.phase, 'finished')
  assert.equal(partial.endReason, 'players-left')
  assert.equal(partial.players[0].score, 1)
})
