import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GamePluginPlay, type GamePluginRun, type GamePluginRunStore } from '../src/host/plugins/games/installed/play.js'
import { PluginError } from '../src/host/plugin-archive.js'
import type { GamePluginBundle, GamePluginStats } from '../src/shared/game-plugins.js'

function packageFor(id: string, secondsPerQuestion = 8, roundCount = 3): GamePluginBundle {
  return {
    plugin: {
      schemaVersion: 1, apiVersion: 1, kind: 'game', entry: 'game.json',
      id, name: '颜色对对碰', version: '1.0.0', revision: 'revision-1', enabled: true, roundCount, secondsPerQuestion,
    },
    game: {
      secondsPerQuestion,
      rounds: Array.from({ length: roundCount }, (_, index) => ({
        prompt: '第 ' + (index + 1) + ' 题',
        options: ['红色', '绿色', '蓝色'],
        correct: index % 3,
        explanation: '已回答题目的说明',
        swatch: '#FF0000',
      })),
    },
  }
}

function fixture(bundle = packageFor('colors')) {
  let time = 1000
  let fail = false
  const packages = new Map([[bundle.plugin.id, bundle]])
  const recorded: [string, string, number][] = []
  const states = new Map<string, GamePluginRun>()
  const runs: GamePluginRunStore = {
    transaction: action => action(),
    find(id, now) {
      const run = states.get(id)
      if (run && run.expiresAt > now) return structuredClone(run)
    },
    save: (id, run) => { states.set(id, structuredClone(run)) },
    purgeExpired(now) {
      for (const [id, run] of states) if (run.expiresAt <= now) states.delete(id)
    },
    count: () => states.size,
  }
  const restart = () => new GamePluginPlay({
    bundle: id => packages.get(id),
    recordResult(accountId, pluginId, percent) {
      if (fail) throw new Error('模拟 SQLite 写入失败')
      recorded.push([accountId, pluginId, percent])
      const scores = recorded.filter(row => row[0] === accountId && row[1] === pluginId).map(row => row[2])
      return { plays: scores.length, bestPercent: Math.max(...scores) } satisfies GamePluginStats
    },
  }, runs, () => time)
  return {
    play: restart(), restart, packages, recorded,
    advance: (milliseconds: number) => { time += milliseconds },
    failWrites: (value: boolean) => { fail = value },
  }
}

const fails = (status: number, code: string) => (error: unknown) =>
  error instanceof PluginError && error.status === status && error.code === code
const missing = fails(404, 'game_plugin_session_missing')
const invalid = fails(400, 'game_plugin_answer_invalid')
const conflicts = fails(409, 'game_plugin_step_conflict')

test('a game plugin sends only the current question and calculates timeouts at the server deadline', () => {
  const { play, advance } = fixture()
  const first = play.start('alice', 'colors')
  assert.match(first.id, /^[\da-f-]{36}$/)
  assert.equal(first.serverNow, 1000)
  assert.equal(first.step, 0)
  assert.equal(first.finished, false)
  assert.deepEqual(first.question, {
    prompt: '第 1 题', options: ['红色', '绿色', '蓝色'], swatch: '#FF0000', deadline: 9000,
  })
  assert.equal(first.previous, undefined)
  assert.equal(first.stats, undefined)
  advance(7999)
  const resumed = play.start('alice', 'colors')
  assert.equal(resumed.id, first.id)
  assert.equal(resumed.serverNow, 8999)
  assert.equal(resumed.question?.deadline, 9000)
  assert.throws(() => play.answer('alice', first.id, 0, null), invalid)
  advance(1)
  const late = play.answer('alice', first.id, 0, 0)
  assert.equal(late.step, 1)
  assert.equal(late.score, 0)
  assert.equal(late.question?.deadline, 17000)
  assert.deepEqual(late.previous, { correctOption: 0, correctLabel: first.question!.options[0], selectedOption: null, explanation: '已回答题目的说明' })
  assert.deepEqual(play.answer('alice', first.id, 0, 2), late)
  advance(8001)
  assert.equal(play.get('alice', first.id).step, 1)
  const skipped = play.answer('alice', first.id, 1, null)
  assert.equal(skipped.step, 2)
  assert.equal(skipped.previous?.selectedOption, null)
  assert.equal(skipped.question?.deadline, 25001)
})

test('a plugin session belongs to one account and blocks premature, conflicting and invalid answers', () => {
  const { play, recorded } = fixture(packageFor('colors', 0))
  const alice = play.start('alice', 'colors')
  const bob = play.start('bob', 'colors')
  assert.equal(alice.question?.deadline, undefined)
  assert.notEqual(alice.id, bob.id)
  assert.throws(() => play.get('bob', alice.id), missing)
  assert.throws(() => play.answer('bob', alice.id, 0, 0), missing)
  assert.deepEqual(play.get('bob', bob.id), bob)
  assert.throws(() => play.answer('alice', alice.id, 1, 0), conflicts)
  assert.throws(() => play.answer('alice', alice.id, -1, 0), invalid)
  assert.throws(() => play.answer('alice', alice.id, 0.5, 0), invalid)
  for (const answer of [null, -1, 3, 1.5, Infinity]) {
    assert.throws(() => play.answer('alice', alice.id, 0, answer), invalid)
  }
  const next = play.answer('alice', alice.id, 0, 0)
  assert.equal(next.score, 1)
  assert.deepEqual(play.answer('alice', alice.id, 0, 1), next)
  const last = play.answer('alice', alice.id, 1, 0)
  assert.equal(last.score, 1)
  const result = play.answer('alice', alice.id, 2, 2)
  assert.equal(result.finished, true)
  assert.equal(result.question, undefined)
  assert.equal(result.step, 3)
  assert.equal(result.score, 2)
  assert.deepEqual(result.stats, { plays: 1, bestPercent: 67 })
  assert.deepEqual(recorded, [['alice', 'colors', 67]])
  assert.deepEqual(play.answer('alice', alice.id, 2, 1), result)
  assert.throws(() => play.answer('alice', alice.id, 3, 0), conflicts)
})

test('concurrent final-answer retries settle once and preserve the accepted timed answer after a failed write', async () => {
  const { play, advance, failWrites, recorded, restart, packages } = fixture(packageFor('colors', 5, 1))
  packages.set('shapes', packageFor('shapes'))
  const run = play.start('alice', 'colors')
  advance(4999)
  failWrites(true)
  assert.throws(() => play.answer('alice', run.id, 0, 0), { message: '模拟 SQLite 写入失败' })
  assert.equal(play.get('alice', run.id).step, 0)
  assert.equal(play.get('alice', run.id).score, 0)
  assert.equal(play.get('alice', run.id).previous, undefined)
  advance(50)
  const resumed = restart()
  assert.throws(() => resumed.start('alice', 'shapes'), fails(409, 'game_plugin_settlement_pending'))
  failWrites(false)
  const outcomes = await Promise.all([null, 2, 0].map(option =>
    Promise.resolve().then(() => resumed.answer('alice', run.id, 0, option))))
  assert.ok(outcomes.every(outcome => outcome.finished && outcome.score === 1 && outcome.previous?.selectedOption === 0))
  assert.deepEqual(outcomes[0].stats, { plays: 1, bestPercent: 100 })
  assert.deepEqual(recorded, [['alice', 'colors', 100]])
  assert.notEqual(play.start('alice', 'colors').id, run.id)
  assert.throws(() => play.get('alice', run.id), missing)
})

test('a started game retains its plugin version and only a valid selection can replace it', () => {
  const { play, packages } = fixture()
  const first = play.start('alice', 'colors')
  if (first.question) first.question.options[0] = '修改返回快照'
  first.plugin.version = 'modified response'
  const packageBeforeUpdate = packages.get('colors')!
  packageBeforeUpdate.game.rounds[0].correct = 2
  packageBeforeUpdate.plugin.version = '2.0.0'
  const revised = play.start('bob', 'colors')
  assert.equal(revised.plugin.version, '2.0.0')
  assert.equal(play.get('alice', first.id).plugin.version, '1.0.0')
  assert.equal(play.get('alice', first.id).question?.options[0], '红色')
  packages.delete('colors')
  assert.equal(play.start('alice', 'colors').id, first.id)
  assert.throws(() => play.start('charlie', 'colors'), fails(404, 'game_plugin_missing'))
  assert.throws(() => play.start('alice', 'missing-game'), fails(404, 'game_plugin_missing'))
  assert.equal(play.answer('alice', first.id, 0, 0).score, 1)
  packages.set('shapes', packageFor('shapes'))
  assert.equal(play.start('alice', 'shapes').plugin.id, 'shapes')
  assert.throws(() => play.get('alice', first.id), missing)
  assert.equal(play.get('bob', revised.id).id, revised.id)
})

test('active and completed plugin sessions expire and capacity releases only expired sessions', () => {
  const { play, advance, packages } = fixture(packageFor('colors', 0, 1))
  const result = play.start('result', 'colors')
  play.answer('result', result.id, 0, 0)
  advance(1)
  for (let index = 0; index < 511; index++) play.start('owner-' + index, 'colors')

  const prior = play.start('owner-0', 'colors')
  packages.set('shapes', packageFor('shapes'))
  const replacement = play.start('owner-0', 'shapes')
  assert.notEqual(prior.id, replacement.id)
  assert.throws(() => play.start('new-owner', 'colors'), fails(503, 'game_plugin_capacity'))

  advance(599998)
  assert.equal(play.get('result', result.id).finished, true)
  advance(1)
  const last = play.start('new-owner', 'colors')
  assert.throws(() => play.get('result', result.id), missing)
  assert.equal(play.get('owner-0', replacement.id).plugin.id, 'shapes')

  advance(6600000)
  assert.equal(play.get('new-owner', last.id).finished, false)
  assert.equal(play.get('owner-0', replacement.id).id, replacement.id)
  advance(1)
  assert.throws(() => play.get('owner-0', replacement.id), missing)
  assert.equal(play.get('new-owner', last.id).id, last.id)
})
