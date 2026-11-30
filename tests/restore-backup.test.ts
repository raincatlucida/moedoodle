import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Store } from '../src/host/store.js'
import type { PluginCenterCatalog } from '../src/shared/plugin-center.js'
import type { GamePluginMatchDetail } from '../src/shared/stats.js'
import type { AudioCatalog } from '../src/shared/audio.js'
import type { ToolPluginBundle } from '../src/shared/plugins.js'
import { createClient, startE2EHost } from './e2e/helpers.js'

const script = fileURLToPath(new URL('../scripts/restore-backup.mjs', import.meta.url))
const run = promisify(execFile)

async function command(...args: string[]) {
  try {
    const { stdout } = await run(process.execPath, [script, ...args], { timeout: 20_000 })
    return JSON.parse(stdout)
  } catch (original) {
    const error = original as Error & { code?: number | string; stderr?: string }
    if (error.code !== 1 || !error.stderr) throw error
    return JSON.parse(error.stderr.trim().split('\n').at(-1)!)
  }
}

test('a downloaded complete backup is checked read-only and restored with data and fresh login', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin('restore_admin', 'RestoreAdmin123!')
  const member = createClient(host.origin)
  const account = await member.register('restore_member', 'RestoreMember123!')
  const draftId = randomUUID()
  const title = '重启之前的草稿'
  const draft = await member.post('/api/drafts', { id: draftId, title, categoryId: null, paperColor: '#ffffff', marks: [] })
  assert.equal(draft.status, 201)
  assert.equal((await admin.post('/api/admin/action', { type: 'announcement', value: '恢复测试公告' })).status, 200)

  const catalogPath = '/api/admin/plugin-center'
  const kinds = {
    game: 'plugins/pattern-challenge.zip',
    audio: 'audio/audio-plugin-example.zip',
    tool: 'plugins/palette-example.zip',
    appearance: 'plugins/twilight-theme.zip',
    ai: 'plugins/local-sketch.zip',
  } as const
  for (const [kind, path] of Object.entries(kinds)) {
    const asset = await readFile(new URL('../assets/public/' + path, import.meta.url))
    const install = await fetch(host.origin + catalogPath + '?kind=' + kind, {
      method: 'POST', body: new Uint8Array(asset),
      headers: { Origin: host.origin, Cookie: admin.cookie, 'Content-Type': 'application/zip' },
    })
    assert.equal(install.status, 201, await install.text())
  }
  const installed = (await admin.get<PluginCenterCatalog>(catalogPath)).data.plugins.filter(plugin => plugin.origin === 'installed')
  assert.equal(installed.length, 5)
  for (const plugin of installed) {
    assert.equal((await admin.patch(`${catalogPath}/${plugin.kind}/installed/${plugin.id}`, { enabled: true })).status, 200)
  }
  assert.equal((await admin.patch(catalogPath + '/game/bundled/relay', { enabled: false })).status, 200)
  const enabled = (await admin.get<PluginCenterCatalog>(catalogPath)).data
  const audioTrack = enabled.audio.tracks.find(track => track.id.startsWith('evening-example:'))!
  const appearance = installed.find(plugin => plugin.kind === 'appearance')!
  assert.equal((await admin.patch(catalogPath + '/audio-default', { trackId: audioTrack.id })).status, 200)
  assert.equal((await admin.patch(catalogPath + '/appearance-default', { pluginId: appearance.id })).status, 200)
  const before = (await admin.get<PluginCenterCatalog>(catalogPath)).data
  const game = installed.find(plugin => plugin.kind === 'game')!
  const gameId = randomUUID()
  const rounds = [{ prompt: '恢复测试题', correctLabel: '正确答案', answered: 1, correct: 1 }]
  const fixture = new Store(host.dbPath)
  try {
    const bundle = fixture.gamePlugins.bundle(game.id)!
    const now = Date.now()
    fixture.stats.games.startPlugin(gameId, bundle.plugin, 'room', [account.id], now - 1000)
    fixture.stats.games.rememberRoomSettlement({
      id: gameId, status: 'completed', at: now, scores: [{ id: account.id, score: 1, left: false }], rounds,
    })
  } finally { fixture.close() }

  const response = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(response.status, 200)
  const source = join(host.dir, 'download.sqlite')
  const input = Buffer.from(await response.arrayBuffer())
  await writeFile(source, input)
  const destination = join(host.dir, 'restored.sqlite')
  const check = await command('--source', source)
  assert.equal(check.action, 'check')
  assert.equal(check.counts.accounts, 2)
  assert.equal(check.counts.drafts, 1)
  assert.equal(check.counts.pendingRoomSettlements, 1)
  for (const kind of Object.keys(kinds)) assert.equal(check.counts[kind + 'Plugins'], 1)
  assert.equal(check.savedSessions, 2)
  assert.deepEqual((await readdir(host.dir)).filter(name => name.startsWith('download.')), ['download.sqlite'])
  await assert.rejects(access(destination), { code: 'ENOENT' })

  const restore = await command('--source', source, '--output', destination)
  assert.equal(restore.action, 'restore')
  assert.equal(restore.revokedSessions, 2)
  assert.deepEqual(await readFile(source), input)
  assert.equal((await command('--source', source, '--output', destination)).code, 'destination_exists')
  assert.deepEqual((await readdir(host.dir)).filter(name => name.startsWith('.moew-restore-')), [])
  assert.equal((await command('--source', destination, '--check')).savedSessions, 0)

  const restoredHost = await startE2EHost({ dir: host.dir, dbPath: destination }, t)
  const restoredMember = createClient(restoredHost.origin)
  restoredMember.cookie = member.cookie
  assert.equal((await restoredMember.get(`/api/drafts/${draftId}`)).status, 401)
  await restoredMember.login('restore_member', 'RestoreMember123!')
  const restoredDraft = await restoredMember.get<{ draft: { title: string } }>(`/api/drafts/${draftId}`)
  assert.equal(restoredDraft.data.draft.title, title)
  const restoredAdmin = createClient(restoredHost.origin)
  await restoredAdmin.login('restore_admin', 'RestoreAdmin123!')
  assert.equal((await restoredAdmin.get<{ announcement: string }>('/api/admin/data/export')).data.announcement, '恢复测试公告')
  const restoredCatalog = (await restoredAdmin.get<PluginCenterCatalog>(catalogPath)).data
  assert.deepEqual(restoredCatalog.plugins, before.plugins)
  assert.deepEqual(restoredCatalog.audio, before.audio)
  assert.deepEqual(restoredCatalog.appearance, before.appearance)
  const audio = await restoredMember.get<AudioCatalog>('/api/audio/catalog')
  const recommended = audio.data.tracks.find(track => track.id === audioTrack.id)!
  const media = await fetch(restoredHost.origin + recommended.url, { headers: { Range: 'bytes=0-3' } })
  assert.equal(media.status, 206)
  assert.equal(Buffer.from(await media.arrayBuffer()).toString('ascii'), 'RIFF')
  const tool = installed.find(plugin => plugin.kind === 'tool')!
  const restoredTool = await restoredMember.get<ToolPluginBundle>('/api/plugins/' + tool.id)
  assert.equal(restoredTool.data.plugin.version, tool.version)
  assert(restoredTool.data.source.length > 0)
  const ai = installed.find(plugin => plugin.kind === 'ai')!
  const sketch = await restoredMember.post<{ mode: string; marks: unknown[] }>('/api/ai-plugins/sketch', { pluginId: ai.id, prompt: '小猫' })
  assert.equal(sketch.status, 200)
  assert.equal(sketch.data.mode, 'local')
  assert(sketch.data.marks.length > 0)
  const settled = await restoredMember.get<GamePluginMatchDetail>('/api/stats/me/games/' + gameId)
  assert.equal(settled.status, 200)
  assert.equal(settled.data.match.status, 'completed')
  assert.equal(settled.data.match.version, game.version)
  assert.equal(settled.data.match.score, 1)
  assert.deepEqual(settled.data.rounds, rounds)
  assert.equal((await command('--source', destination, '--check')).counts.pendingRoomSettlements, 0)
})

test('restore includes committed WAL frames and migrates older plugin tables', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-restore-wal-'))
  try {
    const source = join(directory, 'older.sqlite')
    new Store(source).close()
    const legacyManifest = JSON.parse(await readFile(new URL('../plugins/ai/local-sketch/manifest.json', import.meta.url), 'utf8'))
    const writer = new DatabaseSync(source)
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        DROP TABLE appearance_plugin_default;
        DROP TABLE appearance_plugins;
        ALTER TABLE ai_plugins DROP COLUMN revision;
        PRAGMA wal_checkpoint(TRUNCATE);
        INSERT INTO web_settings(key, value) VALUES ('restore-test-only', 'from committed WAL');
      `)
      writer.prepare('INSERT INTO ai_plugins(id, manifest, provider, style, enabled) VALUES (?, ?, ?, ?, ?)')
        .run(legacyManifest.id, JSON.stringify(legacyManifest), 'local', 'brief', 1)
      const sourceBytes = await readFile(source)
      const walBytes = await readFile(source + '-wal')
      assert(walBytes.byteLength > 0)
      const destination = join(directory, 'restored.sqlite')
      const result = await command('--source', source, '--output', destination)
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.counts.appearancePlugins, null)
      assert.equal(result.counts.aiPlugins, 1)
      assert.deepEqual(await readFile(source), sourceBytes)
      assert.deepEqual(await readFile(source + '-wal'), walBytes)
      assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('restored.')), ['restored.sqlite'])
      const migrated = new Store(destination)
      try {
        assert.deepEqual(migrated.appearancePlugins.catalog(), { defaultPluginId: null, plugins: [] })
        const previous = migrated.aiPlugins.get(legacyManifest.id)
        assert.equal(previous?.version, legacyManifest.version)
        assert.equal(previous?.provider, 'local')
        migrated.aiPlugins.setEnabled('restore-fixture', legacyManifest.id, false)
        migrated.aiPlugins.setEnabled('restore-fixture', legacyManifest.id, true)
        assert.notEqual(migrated.aiPlugins.get(legacyManifest.id)?.revision, previous?.revision)
      } finally { migrated.close() }
      const read = new DatabaseSync(destination, { readOnly: true })
      try {
        assert.equal(read.prepare("SELECT value FROM web_settings WHERE key='restore-test-only'").get()?.value, 'from committed WAL')
      } finally { read.close() }
    } finally { writer.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('restore rejects mismatched, corrupt and occupied outputs before publishing a file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-restore-reject-'))
  try {
    const source = join(directory, 'source.sqlite')
    const destination = join(directory, 'candidate.sqlite')
    await writeFile(source, 'exported report or damaged database')
    assert.equal((await command('--source', source, '--output', destination)).code, 'invalid_source')
    await rm(source)
    const unknown = new DatabaseSync(source)
    unknown.exec('CREATE TABLE unrelated(id INT)')
    unknown.close()
    assert.equal((await command('--source', source, '--output', destination)).code, 'invalid_schema')
    await rm(source)
    new Store(source).close()
    const broken = new DatabaseSync(source, { enableForeignKeyConstraints: false })
    broken.exec("INSERT INTO web_sessions(digest, user, expires) VALUES ('malformed', 'missing-account', 1)")
    broken.close()
    assert.equal((await command('--source', source, '--output', destination)).code, 'invalid_foreign_keys')
    await assert.rejects(access(destination), { code: 'ENOENT' })
    const fixed = new DatabaseSync(source)
    fixed.exec("DELETE FROM web_sessions WHERE digest = 'malformed'")
    fixed.close()
    await writeFile(destination + '-wal', 'leave the occupied sidecar alone')
    assert.equal((await command('--source', source, '--output', destination)).code, 'destination_exists')
    assert.equal(await readFile(destination + '-wal', 'utf8'), 'leave the occupied sidecar alone')
    await assert.rejects(access(destination), { code: 'ENOENT' })
    await rm(destination + '-wal')

    const results = await Promise.all([
      command('--source', source, '--output', destination), command('--source', source, '--output', destination),
    ])
    assert.equal(results.filter(result => result.ok).length, 1)
    assert.equal(results.filter(result => result.code === 'destination_exists').length, 1)
    assert((await stat(destination)).isFile())
  } finally { await rm(directory, { recursive: true, force: true }) }
})
