import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { GamePluginDefinition, GamePluginManifest } from '../src/shared/game-plugins.js'
import { toolPluginArchiveLimit } from '../src/shared/plugins.js'
import { GamePluginLibrary, readGamePluginArchive } from '../src/host/plugins/games/installed/library.js'
import { Store } from '../src/host/store.js'
import { ToolPluginError } from '../src/host/plugins/tool/archive.js'
import { zip, type ZipEntry } from './fixtures/plugin-zip.js'

const manifest: GamePluginManifest = {
  schemaVersion: 1, apiVersion: 1, kind: 'game', id: 'color-wheel', name: '画室色感挑战', version: '1.0.0',
  entry: 'game.json',
}
const round = {
  prompt: '哪一个选项是冷色？', options: ['青蓝', '朱红'], correct: 0, explanation: '青蓝属于冷色系。', swatch: '#24AACC',
}
const game: GamePluginDefinition = { secondsPerQuestion: 10, rounds: [round] }
const manifestFile = (value: unknown = manifest): ZipEntry => ['manifest.json', Buffer.from(JSON.stringify(value))]
const gameFile = (value: unknown = game): ZipEntry => ['game.json', Buffer.from(JSON.stringify(value))]
const packageZip = zip([manifestFile(), gameFile()])
const read = (archive: Buffer) => readGamePluginArchive(archive, new AbortController().signal)
const error = (code: string, status = 400) => (value: unknown) => {
  return value instanceof ToolPluginError && value.code === code && value.status === status
}

test('game plugin archive accepts two strict JSON files with normalized display fields', async () => {
  assert.deepEqual(await read(packageZip), { manifest, game: { ...game, rounds: [{ ...round, swatch: '#24aacc' }] } })
  const maximum = {
    secondsPerQuestion: 120,
    rounds: Array.from({ length: 30 }, (_, i) => ({
      prompt: `问题 ${i + 1}`,
      options: ['甲', '乙', '丙', '丁', '戊', '己'],
      correct: 5,
    })),
  }
  assert.deepEqual((await read(zip([gameFile(maximum), manifestFile()]))).game, maximum)
  assert.equal((await read(zip([manifestFile(), gameFile({ ...game, secondsPerQuestion: 0 })]))).game.secondsPerQuestion, 0)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(readGamePluginArchive(packageZip, controller.signal), { name: 'AbortError' })
})

test('game plugin archive rejects invalid members, UTF-8, manifests and question data', async () => {
  const invalidArchives = [
    Buffer.from('fixture text'),
    zip([manifestFile()]),
    zip([manifestFile(), manifestFile()]),
    zip([manifestFile(), ['nested/game.json', gameFile()[1]]]),
    zip([manifestFile(), gameFile(), ['notes.txt', Buffer.from('额外文本')]]),
    zip([manifestFile(), ['plugin.js', Buffer.from('reserved file')]]),
  ]
  for (const archive of invalidArchives) await assert.rejects(read(archive), error('plugin_archive_invalid'))
  const invalidManifests = [
    { ...manifest, apiVersion: 2 },
    { ...manifest, kind: 'tool' },
    { ...manifest, id: 'builtin' },
    { ...manifest, entry: 'plugin.js' },
    { ...manifest, capabilities: ['storage'] },
  ]
  for (const value of invalidManifests) {
    await assert.rejects(read(zip([manifestFile(value), gameFile()])), error('plugin_manifest_invalid'))
  }
  const invalidGames = [
    { ...game, rounds: [] },
    { ...game, rounds: Array(31).fill(round) },
    { ...game, secondsPerQuestion: 4 },
    { ...game, secondsPerQuestion: 121 },
    { ...game, secondsPerQuestion: 5.5 },
    { ...game, rounds: [{ ...round, correct: -1 }] },
    { ...game, rounds: [{ ...round, correct: 2 }] },
    { ...game, rounds: [{ ...round, prompt: '题'.repeat(241) }] },
    { ...game, rounds: [{ ...round, options: ['只一项'] }] },
    { ...game, rounds: [{ ...round, options: ['A', 'B'.repeat(81)] }] },
    { ...game, rounds: [{ ...round, options: [' é', 'e\u0301'] }] },
    { ...game, rounds: [{ ...round, swatch: 'teal' }] },
    { ...game, rounds: [{ ...round, html: '<b>额外字段</b>' }] },
  ]
  for (const value of invalidGames) {
    await assert.rejects(read(zip([manifestFile(), gameFile(value)])), error('plugin_game_invalid'))
  }
  const invalidUtf8 = Buffer.from([0xff, 0xfe])
  await assert.rejects(read(zip([['manifest.json', invalidUtf8], gameFile()])), error('plugin_manifest_invalid'))
  await assert.rejects(read(zip([manifestFile(), ['game.json', invalidUtf8]])), error('plugin_game_invalid'))
  await assert.rejects(read(zip([manifestFile(), ['game.json', Buffer.from('not json')]])), error('plugin_game_invalid'))
})

test('game plugin archive limits compressed and inflated bodies', async () => {
  await assert.rejects(read(Buffer.alloc(toolPluginArchiveLimit + 1)), error('plugin_archive_limit', 413))
  const compressed = zip([manifestFile(), ['game.json', Buffer.alloc(128 * 1024 + 1, 0x20), true]])
  assert.ok(compressed.length < toolPluginArchiveLimit)
  await assert.rejects(read(compressed), error('plugin_archive_limit', 413))
  const manifestSize = zip([['manifest.json', Buffer.alloc(8 * 1024 + 1, 0x20), true], gameFile()])
  await assert.rejects(read(manifestSize), error('plugin_archive_limit', 413))
})

function openLibrary(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    INSERT INTO accounts VALUES ('member'), ('another');
    CREATE TABLE audit (actor TEXT, action TEXT, target TEXT);
  `)
  const library = new GamePluginLibrary(db, (actor, action, target) => {
    db.prepare('INSERT INTO audit VALUES (?, ?, ?)').run(actor, action, target)
  })
  return { db, library }
}

test('game plugin lifecycle keeps bundles private until enabled and upgrades in place with audit', t => {
  const { db, library } = openLibrary(t)
  assert.throws(() => library.install('admin', manifest, game, true), error('plugin_missing', 404))
  const installed = library.install('admin', manifest, game).plugins[0]
  assert.deepEqual(installed, { ...manifest, enabled: false, revision: installed.revision, roundCount: 1, secondsPerQuestion: 10 })
  assert.match(installed.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(library.catalog().plugins, [])
  assert.equal(library.bundle(manifest.id), undefined)
  assert.throws(() => library.install('admin', manifest, game), error('plugin_exists', 409))
  assert.throws(() => library.install('admin', manifest, game, true), error('plugin_version_unchanged', 409))

  const enabled = library.setEnabled('admin', manifest.id, true).plugins[0]
  library.setEnabled('admin', manifest.id, true)
  assert.deepEqual(library.catalog().plugins, [{ ...installed, enabled: true }])
  assert.deepEqual(library.bundle(manifest.id), { plugin: enabled, game })

  const secondGame = { secondsPerQuestion: 0, rounds: [round, { ...round, prompt: '哪种颜色偏暖？', correct: 1 }] }
  const upgraded = library.install('admin', { ...manifest, version: '1.1.0' }, secondGame, true).plugins[0]
  assert.notEqual(upgraded.revision, installed.revision)
  assert.equal(upgraded.version, '1.1.0')
  assert.equal(upgraded.enabled, true)
  assert.equal(upgraded.roundCount, 2)
  assert.equal(upgraded.secondsPerQuestion, 0)
  assert.deepEqual(library.bundle(manifest.id), { plugin: upgraded, game: secondGame })
  library.setEnabled('admin', manifest.id, false)
  assert.equal(library.bundle(manifest.id), undefined)
  assert.equal(library.remove('admin', manifest.id).plugins.length, 0)
  assert.deepEqual(db.prepare('SELECT action FROM audit').all().map(entry => entry.action), [
    'game-plugin-install', 'game-plugin-enable', 'game-plugin-upgrade', 'game-plugin-disable', 'game-plugin-remove',
  ])
})

test('game plugin changes roll back when audit cannot be saved', t => {
  const { db, library } = openLibrary(t)
  const preventAudit = () => db.exec(`
    CREATE TRIGGER fixture_block_audit BEFORE INSERT ON audit
    BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END;
  `)
  preventAudit()
  assert.throws(() => library.install('admin', manifest, game), /fixture audit unavailable/)
  assert.deepEqual(library.catalog(false).plugins, [])
  db.exec('DROP TRIGGER fixture_block_audit')
  const original = library.install('admin', manifest, game).plugins[0]

  preventAudit()
  assert.throws(() => library.install('admin', { ...manifest, version: '1.0.1' }, game, true), /fixture audit unavailable/)
  assert.throws(() => library.setEnabled('admin', manifest.id, true), /fixture audit unavailable/)
  assert.throws(() => library.remove('admin', manifest.id), /fixture audit unavailable/)
  assert.deepEqual(library.catalog(false).plugins, [original])
})

test('game plugin capacity allows upgrades without an extra slot', t => {
  const { library } = openLibrary(t)
  for (let i = 0; i < 24; i++) library.install('admin', { ...manifest, id: `game-${i}` }, game)
  assert.throws(() => library.install('admin', manifest, game), error('plugin_library_limit', 409))
  library.install('admin', { ...manifest, id: 'game-0', version: '1.0.1' }, game, true)
  assert.equal(library.catalog(false).plugins.length, 24)
  library.remove('admin', 'game-1')
  library.install('admin', manifest, game)
  assert.equal(library.catalog(false).plugins.length, 24)
})

test('game plugin scores keep account boundaries, survive removal, and disappear on account removal', t => {
  const { db, library } = openLibrary(t)
  library.install('admin', manifest, game)
  assert.deepEqual(library.stats('member', manifest.id), { plays: 0, bestPercent: 0 })
  assert.deepEqual(library.recordResult('member', manifest.id, 75), { plays: 1, bestPercent: 75 })
  assert.deepEqual(library.recordResult('member', manifest.id, 30), { plays: 2, bestPercent: 75 })
  assert.deepEqual(library.recordResult('another', manifest.id, 10), { plays: 1, bestPercent: 10 })
  assert.throws(() => library.recordResult('member', manifest.id, 100.5), RangeError)
  assert.throws(() => library.recordResult('unknown-account', manifest.id, 100), /FOREIGN KEY/)
  library.remove('admin', manifest.id)
  assert.deepEqual(library.stats('member', manifest.id), { plays: 2, bestPercent: 75 })
  db.exec("DELETE FROM accounts WHERE id = 'member'")
  assert.deepEqual(library.stats('member', manifest.id), { plays: 0, bestPercent: 0 })
  assert.deepEqual(library.stats('another', manifest.id), { plays: 1, bestPercent: 10 })
})

test('game plugin migration preserves an existing account and reopens the database with content and statistics', t => {
  const folder = mkdtempSync(join(tmpdir(), 'moew-game-plugin-store-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'data.sqlite')
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE,
      password TEXT, role TEXT NOT NULL, banned INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO accounts (id, name, username, role) VALUES ('legacy', '旧账号', 'legacy', 'member');
  `)
  old.close()
  const opened = new Store(path)
  try {
    assert.equal(opened.accountExists('legacy'), true)
    opened.gamePlugins.install('admin', manifest, game)
    opened.gamePlugins.setEnabled('admin', manifest.id, true)
    opened.gamePlugins.recordResult('legacy', manifest.id, 85)
  } finally { opened.close() }

  const reopened = new Store(path)
  try {
    assert.equal(reopened.accountExists('legacy'), true)
    assert.deepEqual(reopened.gamePlugins.bundle(manifest.id)?.game, game)
    assert.deepEqual(reopened.gamePlugins.stats('legacy', manifest.id), { plays: 1, bestPercent: 85 })
    assert.equal(reopened.dataStats().counts.game_plugins, 1)
    assert.equal(reopened.dataStats().counts.game_plugin_stats, 1)
  } finally { reopened.close() }
})
