import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { GamePluginLibrary } from '../src/host/plugins/games/installed/library.js'
import { GamePluginPlay, type GamePluginRun } from '../src/host/plugins/games/installed/play.js'
import { SqliteGamePluginRunStore } from '../src/host/plugins/games/installed/run-store.js'
import { Store } from '../src/host/store.js'

const pluginId = 'color-check'
const round = { prompt: '哪个选项最接近朱红？', options: ['暖色', '冷色'], correct: 0 }

function run(id: string, expiresAt: number): GamePluginRun {
  return {
    id, expiresAt, step: 0, score: 0, deadline: 450,
    bundle: {
      plugin: {
        schemaVersion: 1, apiVersion: 1, kind: 'game', id: pluginId, name: '色卡测试', version: '1.0.0',
        entry: 'game.json', enabled: true, revision: 'fixture', roundCount: 1, secondsPerQuestion: 5,
      },
      game: { secondsPerQuestion: 5, rounds: [round] },
    },
  }
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    INSERT INTO accounts VALUES ('alice'), ('bob');
  `)
  return { db, runs: new SqliteGamePluginRunStore(db), library: new GamePluginLibrary(db, () => {}) }
}

test('SQLite keeps a single JSON snapshot per account and excludes expired progress', t => {
  const { db, runs } = fixture(t)
  const first = run('initial', 500)
  runs.save('alice', first)
  runs.save('bob', run('other', 950))
  assert.deepEqual(runs.find('alice', 499), first)
  assert.equal(runs.find('alice', 500), undefined)
  assert.equal(runs.find('bob', 500)?.id, 'other')
  assert.equal(runs.count(), 2)
  const replacement = run('replacement', 700)
  runs.save('alice', replacement)
  assert.deepEqual(runs.find('alice', 699), replacement)
  runs.purgeExpired(700)
  assert.equal(runs.count(), 1)
  assert.equal(runs.find('alice', 0), undefined)
  assert.equal(runs.find('bob', 700)?.id, 'other')
  db.exec("DELETE FROM accounts WHERE id = 'bob'")
  assert.equal(runs.count(), 0)
})

test('a progress write failure rolls back the score increment on the shared SQLite transaction', t => {
  const { db, runs, library } = fixture(t)
  const original = run('in-flight', 500)
  runs.save('alice', original)
  db.exec(`
    CREATE TRIGGER fixture_block_progress BEFORE UPDATE ON game_plugin_runs
    BEGIN SELECT RAISE(ABORT, 'fixture progress unavailable'); END;
  `)
  const complete = () => runs.transaction(() => {
    const stats = library.recordResult('alice', pluginId, 100)
    runs.save('alice', { ...original, step: 1, score: 1, stats, expiresAt: 600, deadline: undefined })
    return stats
  })
  assert.throws(complete, /fixture progress unavailable/)
  assert.deepEqual(library.stats('alice', pluginId), { plays: 0, bestPercent: 0 })
  assert.deepEqual(runs.find('alice', 400), original)

  db.exec('DROP TRIGGER fixture_block_progress')
  assert.deepEqual(complete(), { plays: 1, bestPercent: 100 })
  const { deadline: _, ...withoutDeadline } = original
  assert.deepEqual(runs.find('alice', 500), {
    ...withoutDeadline, step: 1, score: 1, stats: { plays: 1, bestPercent: 100 }, expiresAt: 600,
  })
})

test('SQLite preserves a running plugin snapshot after its package is removed and Store reopens', t => {
  const dir = mkdtempSync(join(tmpdir(), 'moew-game-plugin-runs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'legacy.sqlite')
  const legacy = new DatabaseSync(path)
  try {
    legacy.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE,
        password TEXT, role TEXT NOT NULL, banned INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO accounts (id, name, username, role) VALUES ('alice', '玩家', 'player', 'member'),
        ('bob', '旧玩家', 'expired', 'member');
    `)
  } finally { legacy.close() }

  const running = run('running', Date.now() + 60 * 60 * 1000)
  let store = new Store(path)
  try {
    store.gamePlugins.install('admin', running.bundle.plugin, running.bundle.game)
    store.gamePlugins.setEnabled('admin', pluginId, true)
    store.gamePluginRuns.save('alice', running)
    store.gamePluginRuns.save('bob', run('old', Date.now() - 1))
    store.gamePlugins.remove('admin', pluginId)
    assert.equal(store.dataStats().counts.game_plugin_runs, 2)
  } finally { store.close() }

  store = new Store(path)
  try {
    assert.equal(store.accountExists('player'), true)
    assert.deepEqual(store.gamePluginRuns.find('alice', Date.now()), running)
    assert.equal(store.gamePluginRuns.find('bob', 0), undefined)
    assert.equal(store.gamePlugins.bundle(pluginId), undefined)
    assert.equal(store.dataStats().counts.game_plugin_runs, 1)
  } finally { store.close() }
})

test('backing up and restarting a solo plugin run preserves statistics and settles concurrent retries once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'moew-game-plugin-stats-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'stats.sqlite')
  const restoredPath = join(dir, 'restored.sqlite')
  const original = new Store(path)
  let now = Date.now()
  let accountId: string
  let gameId: string
  try {
    const player = await original.createUser('新拿到备份的玩家', 'backup-player')
    accountId = player.id
    const { plugin, game } = run('fixture', 0).bundle
    original.gamePlugins.install('admin', plugin, game)
    original.gamePlugins.setEnabled('admin', pluginId, true)
    const play = new GamePluginPlay(original.gamePlugins, original.gamePluginRuns, () => now, original.stats.games)
    const session = play.start(accountId, pluginId)
    gameId = session.id
    assert.equal(play.start(accountId, pluginId).id, gameId)
    assert.equal(original.stats.report('all', accountId, now).gamePlugins?.recent[0].status, 'active')
    await original.backupDatabase(restoredPath)
  } finally { original.close() }

  const restored = new Store(restoredPath)
  try {
    restored.stats.games.interruptOpen()
    const play = new GamePluginPlay(restored.gamePlugins, restored.gamePluginRuns, () => now, restored.stats.games)
    now += 100
    assert.equal(play.active(accountId)?.id, gameId)
    const control = new DatabaseSync(restoredPath)
    try {
      control.exec(`
        CREATE TRIGGER reject_plugin_settlement BEFORE UPDATE OF status ON stats_games
        WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture history unavailable'); END;
      `)
      assert.throws(() => play.answer(accountId, gameId, 0, 0), /fixture history unavailable/)
      assert.deepEqual(restored.gamePlugins.stats(accountId, pluginId), { plays: 0, bestPercent: 0 })
      assert.equal(restored.stats.report('all', accountId, now).gamePlugins?.recent[0].status, 'active')
      control.exec('DROP TRIGGER reject_plugin_settlement')
    } finally { control.close() }
    now += 5000
    const outcomes = await Promise.all([0, 1, 0].map(option =>
      Promise.resolve().then(() => play.answer(accountId, gameId, 0, option))))
    assert.ok(outcomes.every(outcome => outcome.finished && outcome.score === 1))
    assert.deepEqual(restored.gamePlugins.stats(accountId, pluginId), { plays: 1, bestPercent: 100 })
    const report = restored.stats.report('all', accountId, now).gamePlugins
    assert.deepEqual(report?.recent.map(({ id, status, score, totalRounds }) => ({ id, status, score, totalRounds })),
      [{ id: gameId, status: 'completed', score: 1, totalRounds: 1 }])
    assert.deepEqual(report?.rows.map(({ starts, completed, bestPercent }) => ({ starts, completed, bestPercent })),
      [{ starts: 1, completed: 1, bestPercent: 100 }])
    assert.deepEqual(restored.stats.games.pluginMatch(gameId)?.rounds,
      [{ prompt: round.prompt, correctLabel: round.options[0], answered: 1, correct: 1 }])
  } finally { restored.close() }
})

test('superseding and finishing legacy solo snapshots records their original IDs once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'moew-game-plugin-legacy-stats-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'legacy-stats.sqlite'))
  try {
    const alice = await store.createUser('Alice', 'legacy-alice')
    const bob = await store.createUser('Bob', 'legacy-bob')
    const now = Date.now()
    const stale = run('legacy-pending-answer', now + 1000)
    const originalAnswer = { correctOption: 0, correctLabel: round.options[0], selectedOption: 0 }
    store.gamePluginRuns.save(alice.id, { ...stale, settlement: { score: 1, answer: originalAnswer } })
    store.gamePluginRuns.save(bob.id, run('legacy-in-progress', now + 1000))

    const play = new GamePluginPlay(store.gamePlugins, store.gamePluginRuns, () => now, store.stats.games)
    assert.equal(play.answer(alice.id, stale.id, 0, 1).score, 1)
    const aliceReport = store.stats.report('all', alice.id, now).gamePlugins
    assert.deepEqual(aliceReport?.recent.map(({ id, status, startedAt }) => ({ id, status, startedAt })),
      [{ id: stale.id, status: 'completed', startedAt: now }])

    const manifest = { ...stale.bundle.plugin, id: 'shape-check' }
    store.gamePlugins.install('admin', manifest, stale.bundle.game)
    store.gamePlugins.setEnabled('admin', manifest.id, true)
    const next = play.start(bob.id, manifest.id)
    assert.notEqual(next.id, 'legacy-in-progress')
    const bobReport = store.stats.report('all', bob.id, now).gamePlugins
    assert.deepEqual(new Map(bobReport?.recent.map(({ id, status }) => [id, status])),
      new Map([['legacy-in-progress', 'interrupted'], [next.id, 'active']]))
  } finally { store.close() }
})
