import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readAiPluginArchive } from '../src/host/plugins/ai/archive.js'
import { AiPluginStore } from '../src/host/plugins/ai/store.js'
import { PluginError } from '../src/host/plugin-archive.js'
import type { AiPluginConfig, AiPluginManifest } from '../src/shared/ai-plugins.js'
import { zip } from './fixtures/plugin-zip.js'

const manifest: AiPluginManifest = {
  schemaVersion: 1,
  apiVersion: 1,
  kind: 'ai',
  id: 'study-buddy',
  name: '答题助手',
  version: '1.0.0',
  entry: 'assistant.json',
}
const local: AiPluginConfig = { provider: 'local', style: 'brief' }
const cloud: AiPluginConfig = { provider: 'openai', style: 'coach' }
const actor = 'fixture-admin'

function archive(config: unknown = local, metadata: unknown = manifest) {
  return zip([
    ['manifest.json', Buffer.from(JSON.stringify(metadata))],
    ['assistant.json', Buffer.from(JSON.stringify(config))],
  ])
}

function isError(status: number, code: string) {
  return (error: unknown) => error instanceof PluginError && error.status === status && error.code === code
}

test('AI archives accept approved providers and styles while rejecting credentials, endpoints and scripts', async () => {
  const signal = new AbortController().signal
  assert.deepEqual(await readAiPluginArchive(archive(cloud), signal), { manifest, config: cloud })
  const invalidConfigs = [
    { ...cloud, apiKey: 'fixture-token' },
    { ...cloud, url: 'https://example.invalid' },
    { ...cloud, model: 'fixture-model' },
    { ...cloud, prompt: 'fixture instructions' },
    { ...cloud, provider: 'unknown' },
    { ...local, style: 'unknown' },
    { provider: 'local' },
  ]
  for (const config of invalidConfigs) {
    await assert.rejects(readAiPluginArchive(archive(config), signal), isError(400, 'ai_plugin_config_invalid'))
  }
  await assert.rejects(readAiPluginArchive(archive(local, { ...manifest, apiVersion: 2 }), signal), isError(400, 'plugin_manifest_invalid'))
  await assert.rejects(readAiPluginArchive(zip([
    ['manifest.json', Buffer.from(JSON.stringify(manifest))],
    ['assistant.json', Buffer.from(JSON.stringify(local))],
    ['plugin.js', Buffer.from('fixture')],
  ]), signal), isError(400, 'plugin_archive_invalid'))
  await assert.rejects(readAiPluginArchive(archive(), AbortSignal.abort()), { name: 'AbortError' })
})

function store(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS audit (actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL)')
  const write = db.prepare('INSERT INTO audit VALUES (?, ?, ?)')
  return new AiPluginStore(db, (owner, action, target) => { write.run(owner, action, target) })
}

test('AI provider changes require re-enabling and audit failures roll back, including after backup restore', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-ai-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = new DatabaseSync(join(directory, 'source.sqlite'))
  const copy = join(directory, 'backup.sqlite')
  const id = manifest.id
  const version2 = { ...manifest, version: '2.0.0' }
  const version3 = { ...manifest, version: '3.0.0' }
  try {
    const plugins = store(db)
    assert.throws(() => plugins.install(actor, manifest, local, true), isError(404, 'plugin_missing'))
    const [installed] = plugins.install(actor, manifest, local)
    assert.equal(installed.enabled, false)
    assert.equal(plugins.get(id), undefined)
    assert.deepEqual(plugins.catalog(), [])
    assert.throws(() => plugins.install(actor, manifest, local), isError(409, 'plugin_exists'))
    assert.throws(() => plugins.install(actor, manifest, local, true), isError(409, 'plugin_version_unchanged'))

    plugins.setEnabled(actor, id, true)
    plugins.setEnabled(actor, id, true)
    plugins.install(actor, version2, { ...local, style: 'coach' }, true)
    assert.equal(plugins.get(id)?.version, '2.0.0')
    const before = plugins.catalog()
    db.exec("CREATE TRIGGER audit_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'fixture audit failed'); END")
    assert.throws(() => plugins.install(actor, version3, cloud, true), /fixture audit failed/)
    assert.throws(() => plugins.setEnabled(actor, id, false), /fixture audit failed/)
    assert.throws(() => plugins.remove(actor, id), /fixture audit failed/)
    assert.deepEqual(plugins.catalog(), before)
    db.exec('DROP TRIGGER audit_failure')

    plugins.install(actor, version3, cloud, true)
    assert.equal(plugins.get(id), undefined)
    assert.equal(plugins.catalog(false)[0].provider, 'openai')
    await backup(db, copy)
  } finally {
    db.close()
  }
  const restored = new DatabaseSync(copy)
  try {
    const plugins = store(restored)
    assert.deepEqual(plugins.catalog(), [])
    plugins.setEnabled(actor, id, true)
    assert.equal(plugins.get(id)?.version, '3.0.0')
    assert.equal(plugins.get(id)?.provider, 'openai')
    assert.deepEqual(plugins.remove(actor, id), [])
    assert.deepEqual(restored.prepare('SELECT action FROM audit ORDER BY rowid').all().map(row => row.action), [
      'ai-plugin-install', 'ai-plugin-enable', 'ai-plugin-upgrade', 'ai-plugin-upgrade', 'ai-plugin-enable', 'ai-plugin-remove',
    ])
  } finally {
    restored.close()
  }
})
