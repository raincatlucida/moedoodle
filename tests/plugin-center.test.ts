import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { AppearancePluginCatalog } from '../src/shared/appearance-plugins.js'
import { builtInTrack, type AdminAudioCatalog, type AudioCatalog } from '../src/shared/audio.js'
import type { GamePluginCatalog } from '../src/shared/game-plugins.js'
import type { BundledGamePluginCatalog } from '../src/shared/minigames.js'
import { pluginCenterAccountHeader as identityHeader, type PluginCenterCatalog, type PluginCenterKind } from '../src/shared/plugin-center.js'
import type { ToolPluginBundle, ToolPluginCatalog } from '../src/shared/plugins.js'
import { createClient, startE2EHost, type HttpClient, type HttpResponse } from './e2e/helpers.js'
import { zip } from './fixtures/plugin-zip.js'

const center = '/api/admin/plugin-center'
const sharedId = 'relay'
const trackId = sharedId + ':sample'
const kinds = ['game', 'audio', 'tool', 'appearance', 'ai'] as const satisfies readonly PluginCenterKind[]

function installedPath(kind: PluginCenterKind) {
  return `${center}/${kind}/installed/${sharedId}`
}

function wave(sample: number) {
  const wav = Buffer.alloc(44 + 16)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  wav.writeInt16LE(sample, 44)
  return wav
}

function archive(kind: PluginCenterKind, version = '1.0.0') {
  const manifest = { schemaVersion: 1, id: sharedId, name: `${kind} ${version}`, version }
  switch (kind) {
    case 'audio': return zip([
      ['manifest.json', Buffer.from(JSON.stringify({
        ...manifest, tracks: [{ id: 'sample', title: `曲目 ${version}`, file: 'audio/track.wav' }],
      }))],
      ['audio/track.wav', wave(version === '1.0.0' ? 100 : 200)],
    ])
    case 'tool': return zip([
      ['manifest.json', Buffer.from(JSON.stringify({
        ...manifest, kind, apiVersion: 1, entry: 'plugin.js', capabilities: ['storage'],
      }))],
      ['plugin.js', Buffer.from(`void '${version}'\n`)],
    ])
    case 'game': return zip([
      ['manifest.json', Buffer.from(JSON.stringify({ ...manifest, kind, apiVersion: 1, entry: 'game.json' }))],
      ['game.json', Buffer.from(JSON.stringify({
        secondsPerQuestion: 0, rounds: [{ prompt: `题目 ${version}`, options: ['甲', '乙'], correct: 1 }],
      }))],
    ])
    case 'appearance': return zip([
      ['manifest.json', Buffer.from(JSON.stringify({ ...manifest, kind, apiVersion: 1, entry: 'appearance.json' }))],
      ['appearance.json', Buffer.from(JSON.stringify({
        light: { accent: '#884455', surface: '#ffffff', panel: '#ffeeee', ink: '#222222' },
        dark: { accent: '#ffaabb', surface: '#111111', panel: '#222222', ink: '#ffffff' },
      }))],
    ])
    case 'ai': return aiArchive('local', version, manifest.name)
  }
}

async function upload(
  client: HttpClient, kind: string, body: Buffer, options: { replace?: boolean; headers?: Record<string, string> } = {},
) {
  const search = new URLSearchParams({ kind })
  if (options.replace) search.set('replace', 'true')
  const response = await fetch(client.origin + center + '?' + search, {
    method: 'POST',
    headers: { Origin: client.origin, Cookie: client.cookie, 'Content-Type': 'application/zip', ...options.headers },
    body: new Uint8Array(body),
  })
  const data = await response.json()
  return { status: response.status, text: JSON.stringify(data), data: data as PluginCenterCatalog }
}

function successful(result: Pick<HttpResponse<PluginCenterCatalog>, 'status' | 'text' | 'data'>, status = 200) {
  assert.equal(result.status, status, result.text)
  return result.data
}

function installed(catalog: PluginCenterCatalog, kind: PluginCenterKind) {
  const row = catalog.plugins.find(plugin => plugin.kind === kind && plugin.origin === 'installed' && plugin.id === sharedId)
  assert(row, `installed ${kind} ${sharedId} missing`)
  return row
}

test('unified plugin center checks administrator, origin, identity and ZIP kind before mutation', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const account = await admin.setupAdmin()
  const member = createClient(host.origin)
  const other = await member.register('plugin_center_member', 'FixturePassword2!')
  const anonymous = createClient(host.origin)
  const initial = await admin.get<PluginCenterCatalog>(center, { [identityHeader]: account.id })

  assert.equal(initial.status, 200, initial.text)
  assert.equal(initial.headers.get('cache-control'), 'no-store')
  assert(initial.data.plugins.some(plugin => plugin.kind === 'game' && plugin.origin === 'bundled' && plugin.id === sharedId))
  assert.equal((await anonymous.get(center)).status, 403)
  assert.equal((await member.get(center)).status, 403)
  assert.equal((await upload(member, 'tool', archive('tool'))).status, 403)
  assert.equal((await member.patch(installedPath('game'), { enabled: true })).status, 403)
  assert.equal((await member.del(installedPath('game'))).status, 403)
  assert.equal((await member.patch(center + '/audio-default', { trackId })).status, 403)
  assert.equal((await member.patch(center + '/appearance-default', { pluginId: sharedId })).status, 403)

  const foreign = { Origin: 'https://example.invalid' }
  const stale = { [identityHeader]: other.id }
  assert.equal((await upload(admin, 'game', archive('game'), { headers: foreign })).status, 403)
  assert.equal((await admin.patch(center + '/game/bundled/relay', { enabled: false }, foreign)).status, 403)
  assert.equal((await admin.get(center, stale)).status, 409)
  assert.equal((await upload(admin, 'audio', archive('audio'), { headers: stale })).status, 409)
  assert.equal((await admin.patch(center + '/game/bundled/relay', { enabled: false }, stale)).status, 409)
  assert.equal((await admin.del(installedPath('game'), stale)).status, 409)
  assert.equal((await admin.patch(center + '/audio-default', { trackId: builtInTrack.id }, stale)).status, 409)

  assert.equal((await upload(admin, 'unknown', archive('tool'))).status, 400)
  assert.equal((await upload(admin, 'game', archive('tool'))).status, 400)
  assert.equal((await upload(admin, 'audio', archive('tool'))).status, 400)
  assert.equal((await upload(admin, 'tool', Buffer.from('not a zip'))).status, 400)
  assert.equal((await upload(admin, 'tool', archive('tool'), { headers: { 'Content-Type': 'text/plain' } })).status, 415)
  assert.equal((await admin.patch(center + '/game/bundled/relay', { enabled: 'true' })).status, 400)
  assert.deepEqual(successful(await admin.get<PluginCenterCatalog>(center)), initial.data)
})

const aiArchive = (provider: string, version = '1.0.0', name = '本机草图', id = sharedId) => zip([
  ['manifest.json', Buffer.from(JSON.stringify({
    schemaVersion: 1, apiVersion: 1, kind: 'ai', id, name,
    entry: 'assistant.json', version,
  }))],
  ['assistant.json', Buffer.from(JSON.stringify({ provider, style: 'brief' }))],
])

test('GitHub release installs and updates through the same plugin-center lifecycle', { timeout: 10_000 }, async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  const member = createClient(host.origin)
  const player = await member.register('plugin_github_member', 'FixturePassword3!')
  const github = center + '/github'
  const configuration = { kind: 'ai', repository: 'Owner/Plugins', assetName: 'sketch.zip' }
  const update = installedPath('ai') + '/github'
  const endpoint = 'https://api.github.com/repos/owner/plugins/releases'
  const cdn = 'https://release-assets.githubusercontent.com/plugin.zip'
  let tag = 'v1.0.0'
  let payload = aiArchive('local')
  let digestMatches = true
  let downloadTarget = cdn
  let calls = 0
  let resumeDownload: ReturnType<typeof Promise.withResolvers<void>> | undefined
  let downloading: ReturnType<typeof Promise.withResolvers<void>> | undefined
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith(host.origin)) return realFetch(input, init)
    calls++
    if (url === endpoint + '/latest') {
      assert.equal(init?.redirect, 'error')
      const digest = digestMatches ? createHash('sha256').update(payload).digest('hex') : '0'.repeat(64)
      return Response.json({
        tag_name: tag, draft: false, prerelease: false,
        assets: [{ id: 11, name: 'sketch.zip', state: 'uploaded', size: payload.length, digest: 'sha256:' + digest }],
      })
    }
    if (url === endpoint + '/assets/11') {
      assert.equal(init?.redirect, 'manual')
      return new Response(null, { status: 302, headers: { Location: downloadTarget } })
    }
    assert.equal(url, cdn, 'unexpected download fetched')
    assert.equal(init?.redirect, 'error')
    downloading?.resolve()
    if (resumeDownload) await resumeDownload.promise
    return new Response(new Uint8Array(payload))
  })
  assert.equal((await member.post(github, configuration)).status, 403)
  assert.equal((await admin.post(github, configuration, { headers: { [identityHeader]: player.id } })).status, 409)
  assert.equal((await admin.post(github, { ...configuration, repository: 'https://evil.example/other/repo' })).status, 400)
  assert.equal(calls, 0)
  assert.equal((await admin.post(update, {})).status, 404)

  const imported = installed(successful(await admin.post<PluginCenterCatalog>(github, configuration)), 'ai')
  assert.equal(imported.enabled, false)
  assert.deepEqual(imported.releaseSource, { repository: 'owner/plugins', assetName: 'sketch.zip', tag })
  assert.equal((await admin.patch(installedPath('ai'), { enabled: true })).status, 200)
  tag = 'v2.0.0'
  payload = aiArchive('local', '2.0.0')
  const upgraded = installed(successful(await admin.post<PluginCenterCatalog>(update, {})), 'ai')
  assert.equal(upgraded.enabled, true)
  assert.equal(upgraded.version, '2.0.0')
  assert.equal(upgraded.releaseSource?.tag, tag)
  const latest = successful(await admin.post<PluginCenterCatalog>(update, {}))
  assert.deepEqual(installed(latest, 'ai'), upgraded)
  assert.equal(latest.activity.filter(event => event.kind === 'ai' && event.action === 'upgrade').length, 1)

  tag = 'v3.0.0'
  payload = aiArchive('local', '3.0.0')
  digestMatches = false
  assert.equal((await admin.post(update, {})).status, 422)
  digestMatches = true
  downloadTarget = 'https://example.invalid/asset'
  assert.equal((await admin.post(update, {})).status, 502)
  downloadTarget = cdn
  assert.equal(installed(successful(await admin.get<PluginCenterCatalog>(center)), 'ai').version, '2.0.0')
  payload = aiArchive('local', '3.0.0', '其他插件', 'wrong-id')
  assert.equal((await admin.post(update, {})).status, 409)
  payload = aiArchive('local', '3.0.0')

  const db = new DatabaseSync(host.dbPath)
  try {
    db.exec(`CREATE TRIGGER reject_release_source BEFORE INSERT ON plugin_release_sources
      BEGIN SELECT raise(FAIL, 'fixture rejects Github source'); END;`)
    assert.equal((await admin.post(update, {})).status, 500)
    assert.equal(installed(successful(await admin.get<PluginCenterCatalog>(center)), 'ai').version, '2.0.0')
    assert.equal(db.prepare('SELECT tag FROM plugin_release_sources WHERE kind = ? AND id = ?').get('ai', sharedId)?.tag, 'v2.0.0')
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_release_source')
    db.close()
  }

  downloading = Promise.withResolvers<void>()
  resumeDownload = Promise.withResolvers<void>()
  const pending = admin.post(update, {})
  await downloading.promise
  try {
    assert.equal((await admin.post(update, {})).status, 429)
    assert.equal((await upload(admin, 'ai', aiArchive('local', '4.0.0'), { replace: true })).status, 201)
  } finally {
    resumeDownload.resolve()
  }
  assert.equal((await pending).status, 409)
  assert.equal(installed(successful(await admin.get<PluginCenterCatalog>(center)), 'ai').version, '4.0.0')
  await admin.del(installedPath('ai'))
  assert.equal((await upload(admin, 'ai', aiArchive('local', '2.0.0'))).status, 201)
  assert.equal((await admin.post(update, {})).status, 404)
  payload = aiArchive('local', '2.0.0')
  const attached = installed(successful(await admin.post<PluginCenterCatalog>(github, { ...configuration, pluginId: sharedId })), 'ai')
  assert.equal(attached.version, '2.0.0')
  assert.equal(attached.releaseSource?.tag, tag)
})

test('enabled AI sketches use ordinary editable marks and save through the existing draft APIs', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const account = await admin.setupAdmin()
  const member = createClient(host.origin)
  const player = await member.register('sketch_player', 'SamplePassword123!')
  const installedCatalog = successful(await upload(admin, 'ai', aiArchive('local')), 201)
  assert.equal(installed(installedCatalog, 'ai').enabled, false)
  const path = '/api/ai-plugins/sketch'
  const data = { pluginId: sharedId, prompt: '小猫' }
  assert.equal((await member.post(path, data)).status, 404)
  await admin.patch(installedPath('ai'), { enabled: true })
  assert.equal((await member.post(path, data, { headers: { [identityHeader]: account.id } })).status, 409)
  const generated = await member.post<{ mode: string; marks: { owner: string; points: number[][] }[] }>(path, data)
  assert.equal(generated.status, 200, generated.text)
  assert.equal(generated.data.mode, 'local')
  assert(generated.data.marks.length > 2)
  assert(generated.data.marks.every(mark => mark.owner === player.id && mark.points.every(point => point.length === 3)))
  const draftId = '89ac34e7-5468-4c70-8bd7-beadcb96528a'
  const draft = await member.post<{ draft: { strokeCount: number } }>('/api/drafts', {
    id: draftId, title: '小猫草图', categoryId: null, paperColor: '#ffffff', marks: generated.data.marks,
  })
  assert.equal(draft.status, 201, draft.text)
  assert.equal(draft.data.draft.strokeCount, generated.data.marks.length)
  const updated = successful(await upload(admin, 'ai', aiArchive('openai', '2.0.0'), { replace: true }), 201)
  assert.equal(installed(updated, 'ai').enabled, false)
  await admin.patch(installedPath('ai'), { enabled: true })
  assert.equal((await member.post(path, data)).status, 403)
  await admin.patch(installedPath('ai'), { enabled: false })
  assert.equal((await member.post(path, { ...data, allowHosted: true })).status, 404)
})

test('unified plugin lifecycle preserves same-ID isolation, legacy routes and SQLite backup', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const operator = await admin.setupAdmin()
  const publicClient = createClient(host.origin)

  for (const kind of kinds) {
    assert.equal((await upload(admin, kind, archive(kind, '2.0.0'), { replace: true })).status, 404, kind)
    const created = installed(successful(await upload(admin, kind, archive(kind)), 201), kind)
    assert.equal(created.name, `${kind} 1.0.0`)
    assert.equal(created.version, '1.0.0')
    assert.equal(created.enabled, false)
    assert(Array.isArray(created.capabilities))
    assert(!Object.hasOwn(created, 'source'))
    if (kind === 'tool') assert.deepEqual(created.capabilities, ['读取和保存本插件设置'])
    assert.equal((await upload(admin, kind, archive(kind), { replace: true })).status, 409, kind)
    const published = successful(await admin.patch<PluginCenterCatalog>(installedPath(kind), { enabled: true }))
    assert.equal(installed(published, kind).enabled, true)
  }

  const bundledPath = center + '/game/bundled/' + sharedId
  const isolated = successful(await admin.patch<PluginCenterCatalog>(bundledPath, { enabled: false }))
  for (const kind of kinds) assert.equal(installed(isolated, kind).enabled, true)
  assert.equal(isolated.plugins.find(plugin => plugin.origin === 'bundled' && plugin.id === sharedId)?.enabled, false)
  assert.equal((await publicClient.get<BundledGamePluginCatalog>('/api/bundled-game-plugins')).data.plugins.find(row => row.id === sharedId)?.enabled, false)
  assert.equal((await admin.del(bundledPath)).status, 409)

  const setDefault = successful(await admin.patch<PluginCenterCatalog>(center + '/audio-default', { trackId }))
  assert.equal(setDefault.audio.defaultTrackId, trackId)
  const appearanceDefault = successful(await admin.patch<PluginCenterCatalog>(center + '/appearance-default', { pluginId: sharedId }))
  assert.equal(appearanceDefault.appearance.defaultPluginId, sharedId)
  const oldTool = (await publicClient.get<ToolPluginBundle>(`/api/plugins/${sharedId}`)).data
  const oldAudio = (await publicClient.get<AudioCatalog>('/api/audio/catalog')).data
  const legacyMedia = oldAudio.tracks.find(row => row.id === trackId)
  assert(legacyMedia)
  const initialTrack = await fetch(host.origin + legacyMedia.url)
  assert.equal(initialTrack.status, 200)
  assert.deepEqual(Buffer.from(await initialTrack.arrayBuffer()), wave(100))

  for (const kind of kinds) {
    const upgraded = successful(await upload(admin, kind, archive(kind, '2.0.0'), { replace: true }), 201)
    assert.equal(installed(upgraded, kind).enabled, true)
    assert.equal(installed(upgraded, kind).version, '2.0.0')
    assert.equal(upgraded.audio.defaultTrackId, trackId)
    assert.equal(upgraded.appearance.defaultPluginId, sharedId)
  }
  const legacyGame = await admin.get<GamePluginCatalog>('/api/admin/game-plugins')
  assert.deepEqual(legacyGame.data.plugins.map(row => [row.id, row.enabled, row.version]), [[sharedId, true, '2.0.0']])
  assert.equal((await admin.get<ToolPluginCatalog>('/api/admin/plugins')).data.plugins[0]?.version, '2.0.0')
  const newTool = (await publicClient.get<ToolPluginBundle>(`/api/plugins/${sharedId}`)).data
  assert.notEqual(oldTool.plugin.revision, newTool.plugin.revision)
  assert.equal(newTool.source, "void '2.0.0'\n")
  const audio = (await admin.get<AdminAudioCatalog>('/api/admin/audio/plugins')).data
  assert.equal(audio.plugins[0]?.version, '2.0.0')
  assert.equal(audio.defaultTrackId, trackId)
  const publicAppearance = (await publicClient.get<AppearancePluginCatalog>('/api/appearance-plugins')).data
  assert.equal(publicAppearance.defaultPluginId, sharedId)
  assert.equal(publicAppearance.plugins[0]?.version, '2.0.0')
  const newTrack = (await publicClient.get<AudioCatalog>('/api/audio/catalog')).data.tracks.find(row => row.id === trackId)
  assert(newTrack)
  assert.notEqual(newTrack.url, legacyMedia.url)
  assert.equal((await fetch(host.origin + legacyMedia.url)).status, 404)
  const media = await fetch(host.origin + newTrack.url)
  assert.equal(media.status, 200)
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), wave(200))
  const unversionedMedia = new URL(newTrack.url, host.origin)
  unversionedMedia.search = ''
  const backwardsCompatibleMedia = await fetch(unversionedMedia)
  assert.equal(backwardsCompatibleMedia.status, 200)
  assert.deepEqual(Buffer.from(await backwardsCompatibleMedia.arrayBuffer()), wave(200))

  const before = successful(await admin.get<PluginCenterCatalog>(center))
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const backupPath = join(host.dir, 'plugin-center-backup.sqlite')
  await writeFile(backupPath, new Uint8Array(await backup.arrayBuffer()))
  const restored = await startE2EHost({ dir: host.dir, dbPath: backupPath })
  try {
    const restoredAdmin = createClient(restored.origin)
    await restoredAdmin.login('e2e_admin', 'AdminPassword123!')
    assert.deepEqual(successful(await restoredAdmin.get<PluginCenterCatalog>(center)), before)
  } finally {
    await restored.close()
  }

  await host.reopen()
  const restartedAdmin = createClient(host.origin)
  await restartedAdmin.login('e2e_admin', 'AdminPassword123!')
  assert.deepEqual(successful(await restartedAdmin.get<PluginCenterCatalog>(center)), before)
  for (const kind of kinds) {
    const disabled = successful(await restartedAdmin.patch<PluginCenterCatalog>(installedPath(kind), { enabled: false }))
    const repeated = successful(await restartedAdmin.patch<PluginCenterCatalog>(installedPath(kind), { enabled: false }))
    assert.deepEqual(repeated, disabled)
    assert.equal(installed(disabled, kind).enabled, false)
    if (kind === 'audio') assert.equal(disabled.audio.defaultTrackId, builtInTrack.id)
    if (kind === 'appearance') {
      assert.equal(disabled.appearance.defaultPluginId, null)
      assert.deepEqual((await restartedAdmin.get<AppearancePluginCatalog>('/api/appearance-plugins')).data.plugins, [])
    }
    if (kind === 'ai') assert.deepEqual((await restartedAdmin.get('/api/ai-plugins')).data, { plugins: [] })
    const removed = successful(await restartedAdmin.del<PluginCenterCatalog>(installedPath(kind)))
    assert(!removed.plugins.some(row => row.kind === kind && row.origin === 'installed' && row.id === sharedId))
  }
  const final = successful(await restartedAdmin.get<PluginCenterCatalog>(center))
  assert.equal(final.plugins.find(plugin => plugin.origin === 'bundled' && plugin.id === sharedId)?.enabled, false)
  assert.deepEqual((await restartedAdmin.get<GamePluginCatalog>('/api/admin/game-plugins')).data.plugins, [])
  assert.deepEqual((await restartedAdmin.get<ToolPluginCatalog>('/api/admin/plugins')).data.plugins, [])
  assert.deepEqual((await restartedAdmin.get<AdminAudioCatalog>('/api/admin/audio/plugins')).data.plugins, [])
  for (const kind of kinds) {
    const events = final.activity.filter(row => row.kind === kind && row.origin === 'installed' && row.pluginId === sharedId)
    assert.deepEqual(events.map(row => row.action).sort(), ['disable', 'enable', 'install', 'remove', 'upgrade'])
    assert(events.every(row => Number.isInteger(row.id) && row.at > 0))
    assert(events.every(row => row.actorId === operator.id && row.actorName === operator.name))
  }
  assert.equal(final.activity.filter(row =>
    row.kind === 'game' && row.origin === 'bundled' && row.pluginId === sharedId && row.action === 'disable',
  ).length, 1)
  assert.equal((await restartedAdmin.patch('/api/admin/bundled-game-plugins/' + sharedId, { enabled: true })).status, 200)
  const revived = successful(await restartedAdmin.get<PluginCenterCatalog>(center))
  assert.equal(revived.plugins.find(row => row.kind === 'game' && row.origin === 'bundled' && row.id === sharedId)?.enabled, true)
  assert(revived.activity.some(row => row.kind === 'game' && row.origin === 'bundled' && row.pluginId === sharedId && row.action === 'enable'))
})

test('an AI response cannot cross a disable and re-enable of the same plugin version', { timeout: 9000 }, async t => {
  for (const [name, value] of Object.entries({ MOEW_AI_OPENAI_KEY: 'fixture-only', MOEW_AI_OPENAI_MODEL: 'fixture-model' })) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  assert.equal((await upload(admin, 'ai', aiArchive('openai'))).status, 201)
  assert.equal((await admin.patch(installedPath('ai'), { enabled: true })).status, 200)
  const player = createClient(host.origin)
  await player.register('sketch_revision_player', 'SamplePassword123!')
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<Response>()
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options?: RequestInit) => {
    if (url !== 'https://api.openai.com/v1/responses') return nativeFetch(url, options)
    started.resolve()
    return result.promise
  })
  const pending = player.post<{ code: string }>('/api/ai-plugins/sketch', { pluginId: sharedId, prompt: '小猫', allowHosted: true })
  await started.promise
  try {
    assert.equal((await admin.patch(installedPath('ai'), { enabled: false })).status, 200)
    assert.equal((await admin.patch(installedPath('ai'), { enabled: true })).status, 200)
  } finally {
    result.resolve(Response.json({ output: [{ type: 'message', content: [
      { type: 'output_text', text: JSON.stringify({ strokes: [[[0, 0], [1, 1]]] }) },
    ] }] }))
  }
  const response = await pending
  assert.equal(response.status, 409, response.text)
  assert.equal(response.data.code, 'ai_plugin_changed')
})
