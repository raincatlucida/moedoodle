import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { AudioStore } from '../src/host/plugins/audio/store.js'
import {
  audioArchiveLimit, audioTrackLimit, builtInTrack, neteasePlayerUrl, neteaseRecommendedTrackId,
  type AdminAudioCatalog, type AudioCatalog, type AudioPluginManifest,
} from '../src/shared/audio.js'
import type { ChatLine } from '../src/shared/protocol.js'
import { createClient, openWs, startE2EHost, type AdminAuditEntryDto, type RoomEventDto } from './e2e/helpers.js'

const catalogPath = '/api/audio/catalog'
const pluginsPath = '/api/admin/audio/plugins'
const defaultPath = '/api/admin/audio/default-track'
const manifest: AudioPluginManifest = {
  schemaVersion: 1,
  id: 'quiet-room',
  name: '清晨画室',
  version: '1.0.0',
  tracks: [{ id: 'morning', title: '晨间绘画', file: 'audio/morning.wav' }],
  effects: { correct: 'audio/correct.wav' },
}
const trackId = manifest.id + ':morning'
const pluginPath = pluginsPath + '/' + manifest.id

function pcmWave(samples: number) {
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // 单声道
  wav.writeUInt32LE(22050, 24)
  wav.writeUInt32LE(44100, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  wav.writeInt16LE(1000, 44)
  return wav
}

const track = pcmWave(480)
const effect = pcmWave(144)
// 用 LAME 编码的 440 Hz 正弦波。保留编码结果，运行测试时无需安装编码器。
const mp3Track = Buffer.from(
  '//NAxAASWEaQX0wYAgSYkgtoXr169ev+iwzEsG4EwJiOT14OAgCAIYPh/lOt//p93T7un3f/KAmD4Pg+D4IAgCAIAmD4Pg+D4IAgCAI' +
  'AMHwfB8Pggc0piCmooGABIQAAgAAAAAAAAAD/80LEABaJcvZfnZICgGAwGAwGAwGAwFAAAARuLRf/+ZQlIYiUj/PuG1okGI4ld/vgCe' +
  'B44Gk/hswWjBaF+KREFQ+Ecr/FzCtiGjmjK/+TRFiBGJFSKmX/+Xi8Yl0upF4vHf8qEgaKpgD/80DEABYQgoQV2RgBFvwHZfaDX8e5' +
  'xVKnHZAtQ1ajpIChKUC1nZgKG5PFZVQ2LVLWruJYGiUqOKyoq0VSxXTcqKtUlpu61la9kpkt1qdsysTJaliu2ZUV1qtFds2VutVpv3W' +
  'VvpMQQP/zQsQAEpiaBBLDzGhKoF/lDWePW3JaKIQ4ElIQkFQpCDHKQ1jhNI/USmF2wBZA8CAwMQfFw5RZbCR4sLipGK//1cWFcVFG1C' +
  'wrioo3FhXWKN1M4p1M4omIKaigYAEhAACAAAAAAAAAAA==',
  'base64',
)
type ZipEntry = readonly [name: string, bytes: Buffer, compressed?: boolean]

// 用 Node 标准库生成普通 ZIP，测试不依赖被测解包器或系统命令。
function zip(entries: ZipEntry[]): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [path, bytes, compressed] of entries) {
    const name = Buffer.from(path)
    const method = compressed ? 8 : 0
    const payload = compressed ? deflateRawSync(bytes) : bytes
    const crc = crc32(bytes)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(method, 8)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(payload.length, 18)
    header.writeUInt32LE(bytes.length, 22)
    header.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4, 28)
    entry.writeUInt32LE(offset, 42)
    local.push(header, name, payload)
    central.push(entry, name)
    offset += header.length + name.length + payload.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.reduce((total, piece) => total + piece.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

const manifestFile = (value: unknown): ZipEntry => ['manifest.json', Buffer.from(JSON.stringify(value))]
const audioFiles = (): ZipEntry[] => [['audio/morning.wav', track], ['audio/correct.wav', effect, true]]
const pluginZip = () => zip([manifestFile(manifest), ...audioFiles()])

function upload(origin: string, cookie: string, body = pluginZip(), requestOrigin = origin, replace = false) {
  return fetch(origin + pluginsPath + (replace ? '?replace=true' : ''), {
    method: 'POST',
    headers: { origin: requestOrigin, cookie, 'content-type': 'application/zip' },
    body: new Uint8Array(body),
  })
}

async function assertStatus(response: Response, status: number, hint = '') {
  const message = await response.text()
  assert.equal(response.status, status, `${hint} ${response.status} ${message}`)
  return message
}

async function setup(t: TestContext) {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const account = await admin.setupAdmin('test_audio_admin', 'FixturePassword1!')
  return { host, admin, account }
}

test('administrators can set an enabled NetEase track as the site recommendation and revoke it', async t => {
  const { host, admin } = await setup(t)
  const method = (cookie: string, patch: object) => fetch(host.origin + '/api/admin/plugin-center/netease', {
    method: 'PUT', headers: { origin: host.origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(patch),
  })
  const publicClient = createClient(host.origin)
  const settings = { enabled: true, songId: 'https://music.163.com/#/song?id=185728', title: '推荐曲', recommend: true }
  await assertStatus(await method('', settings), 403)
  await assertStatus(await method(admin.cookie, { ...settings, songId: 'https://example.org/song?id=185728' }), 400)
  await assertStatus(await method(admin.cookie, settings), 200)
  const catalog = (await publicClient.get<AudioCatalog>(catalogPath)).data
  assert.equal(catalog.neteaseEnabled, true)
  assert.equal(catalog.defaultTrackId, neteaseRecommendedTrackId)
  assert.equal(catalog.tracks.find(track => track.id === neteaseRecommendedTrackId)?.url, neteasePlayerUrl('185728'))
  assert.equal((await admin.patch('/api/admin/plugin-center/audio/bundled/netease-player', { enabled: false })).status, 200)
  const disabled = (await publicClient.get<AudioCatalog>(catalogPath)).data
  assert.equal(disabled.defaultTrackId, builtInTrack.id)
  assert(!disabled.tracks.some(track => track.id === neteaseRecommendedTrackId))
})

test('audio plugin publication, playback range, administrator permissions and audit lifecycle', async t => {
  const { host, admin, account } = await setup(t)
  const member = createClient(host.origin)
  await member.register('test_audio_member', 'FixturePassword2!')
  const guest = createClient(host.origin)
  await guest.asGuest()
  const publicClient = createClient(host.origin)

  assert.equal((await publicClient.get(pluginsPath)).status, 403)
  assert.equal((await guest.get(pluginsPath)).status, 403)
  await assertStatus(await upload(host.origin, member.cookie), 403, 'member upload')
  await assertStatus(await upload(host.origin, admin.cookie, pluginZip(), 'https://example.invalid'), 403, 'cross-origin upload')
  assert.equal((await member.patch(pluginPath, { enabled: true })).status, 403)
  assert.equal((await guest.patch(defaultPath, { trackId })).status, 403)
  assert.equal((await member.del(pluginPath)).status, 403)

  const installedResponse = await upload(host.origin, admin.cookie)
  const installed: AdminAudioCatalog = JSON.parse(await assertStatus(installedResponse, 201))
  assert.equal(installed.defaultTrackId, builtInTrack.id)
  assert.equal(installed.plugins.length, 1)
  assert.deepEqual(installed.plugins[0].effects, ['correct'])
  assert.equal(installed.plugins[0].id, manifest.id)
  assert.equal(installed.plugins[0].enabled, false)
  const disabled = await publicClient.get<AudioCatalog>(catalogPath)
  assert.equal(disabled.status, 200)
  assert.deepEqual(disabled.data, { defaultTrackId: builtInTrack.id, tracks: [builtInTrack], effectPacks: [] })
  await assertStatus(await upload(host.origin, admin.cookie), 409, 'duplicate plugin ID')
  assert.equal((await admin.patch(defaultPath, { trackId })).status, 409)
  const enabled = await admin.patch<AdminAudioCatalog>(pluginPath, { enabled: true })
  assert.equal(enabled.status, 200, enabled.text)
  assert.equal(enabled.data.plugins[0].enabled, true)
  const catalog = await guest.get<AudioCatalog>(catalogPath)
  const playable = catalog.data.tracks.find(item => item.id === trackId)
  assert(playable)
  assert.equal(playable.pluginId, manifest.id)
  assert.equal(playable.title, '晨间绘画')
  assert.match(playable.url, /^\/api\/audio\/media\//)
  const sampleUrl = catalog.data.effectPacks.find(item => item.id === manifest.id)?.effects.correct
  assert(sampleUrl)
  const full = await fetch(host.origin + playable.url, { headers: { 'accept-encoding': 'br, gzip' } })
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'audio/wav')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('content-encoding'), null)
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), track)
  const sample = await fetch(host.origin + sampleUrl)
  assert.equal(sample.status, 200)
  assert.deepEqual(Buffer.from(await sample.arrayBuffer()), effect)

  const partial = await fetch(host.origin + playable.url, {
    headers: { range: 'bytes=2-15', 'accept-encoding': 'br, gzip' },
  })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-range'), `bytes 2-15/${track.length}`)
  assert.equal(partial.headers.get('content-length'), '14')
  assert.equal(partial.headers.get('content-encoding'), null)
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), track.subarray(2, 16))
  const suffix = await fetch(host.origin + playable.url, { headers: { range: 'bytes=-7' } })
  assert.equal(suffix.status, 206)
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), track.subarray(-7))
  const head = await fetch(host.origin + playable.url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(track.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  const unsatisfiable = await fetch(host.origin + playable.url, { headers: { range: `bytes=${track.length}-` } })
  assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${track.length}`)
  await assertStatus(unsatisfiable, 416)

  const assigned = await admin.patch<AdminAudioCatalog>(defaultPath, { trackId })
  assert.equal(assigned.status, 200, assigned.text)
  assert.equal(assigned.data.defaultTrackId, trackId)
  assert.equal((await publicClient.get<AudioCatalog>(catalogPath)).data.defaultTrackId, trackId)
  assert.equal((await admin.patch<AdminAudioCatalog>(pluginPath, { enabled: false })).data.defaultTrackId, builtInTrack.id)
  await assertStatus(await fetch(host.origin + playable.url), 404, 'disabled track')
  await assertStatus(await fetch(host.origin + sampleUrl, { method: 'HEAD' }), 404, 'disabled cue')
  assert.deepEqual((await publicClient.get<AudioCatalog>(catalogPath)).data.tracks, [builtInTrack])
  await admin.patch(pluginPath, { enabled: true })
  assert.equal((await admin.patch(defaultPath, { trackId })).status, 200)
  const removed = await admin.del<AdminAudioCatalog>(pluginPath)
  assert.equal(removed.status, 200, removed.text)
  assert.deepEqual(removed.data, { defaultTrackId: builtInTrack.id, plugins: [] })
  await assertStatus(await fetch(host.origin + playable.url), 404, 'removed track')

  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit')
  const audioActions = audit.data.entries.filter(entry => entry.action.startsWith('audio-'))
  assert.deepEqual(audioActions.map(entry => entry.action).reverse(), [
    'audio-plugin-install', 'audio-plugin-enable', 'audio-default-track', 'audio-plugin-disable',
    'audio-plugin-enable', 'audio-default-track', 'audio-plugin-remove',
  ])
  assert(audioActions.every(entry => entry.actor === account.id))
})

test('audio ZIP validation rejects invalid manifests, undeclared paths and invalid audio atomically', async t => {
  const { host, admin } = await setup(t)
  const cases: [string, Buffer][] = [
    ['不是 ZIP', Buffer.from('not a zip archive')],
    ['缺少清单', zip(audioFiles())],
    ['清单语法错误', zip([['manifest.json', Buffer.from('{')], ...audioFiles()])],
    ['清单版本未知', zip([manifestFile({ ...manifest, schemaVersion: 2 }), ...audioFiles()])],
    ['声明重复曲目', zip([manifestFile({ ...manifest, tracks: [...manifest.tracks!, ...manifest.tracks!] }), ...audioFiles()])],
    ['声明未知音效', zip([manifestFile({ ...manifest, effects: { unknown: 'audio/correct.wav' } }), ...audioFiles()])],
    ['文件未声明', zip([manifestFile(manifest), ...audioFiles(), ['audio/extra.wav', track]])],
    ['音频文件缺失', zip([manifestFile(manifest), audioFiles()[0]])],
    ['归档重复条目', zip([manifestFile(manifest), ...audioFiles(), audioFiles()[0]])],
    ['归档目录不合规', zip([manifestFile(manifest), ...audioFiles(), ['notes/extra.wav', track]])],
    ['归档路径越界', zip([manifestFile(manifest), ...audioFiles(), ['../extra.wav', track]])],
    ['声音文件类型不符', zip([manifestFile(manifest), audioFiles()[0], ['audio/correct.wav', Buffer.from('not a PCM wave')]])],
    ['音效时长超限', zip([manifestFile(manifest), audioFiles()[0], ['audio/correct.wav', pcmWave(22050 * 5 + 1)]])],
  ]
  for (const [label, archive] of cases) {
    await assertStatus(await upload(host.origin, admin.cookie, archive), 400, label)
  }
  const result = await admin.get<AdminAudioCatalog>(pluginsPath)
  assert.deepEqual(result.data.plugins, [])
  await assertStatus(await upload(host.origin, admin.cookie), 201, 'valid package after rejections')
})

test('audio ZIP upload limits compressed bytes, individual media and total uncompressed bytes', async t => {
  const { host, admin } = await setup(t)
  await assertStatus(await upload(host.origin, admin.cookie, Buffer.alloc(audioArchiveLimit + 1)), 413)
  const singleTrack = { ...manifest, effects: undefined }
  const overTrack = pcmWave(audioTrackLimit / 2)
  await assertStatus(await upload(host.origin, admin.cookie, zip([
    manifestFile(singleTrack), ['audio/morning.wav', overTrack, true],
  ])), 413)

  const tracks = [1, 2, 3].map(number => ({ id: `track-${number}`, title: `测试音乐 ${number}`, file: `audio/t-${number}.wav` }))
  const expanded = pcmWave(7 * 1024 * 1024 / 2)
  const entries: ZipEntry[] = tracks.map(item => [item.file, expanded, true])
  const archive = zip([manifestFile({ ...singleTrack, tracks }), ...entries])
  assert(archive.length < audioArchiveLimit)
  await assertStatus(await upload(host.origin, admin.cookie, archive), 413)
  assert.deepEqual((await admin.get<AdminAudioCatalog>(pluginsPath)).data.plugins, [])
})

test('a plugin serves encoder-produced MP3 and rejects an incomplete frame', async t => {
  const { host, admin } = await setup(t)
  const file = 'audio/morning.mp3'
  const mp3Manifest = { ...manifest, tracks: [{ id: 'morning', title: 'MP3 测试音乐', file }], effects: undefined }
  const pack = (bytes: Buffer) => zip([manifestFile(mp3Manifest), [file, bytes]])
  await assertStatus(await upload(host.origin, admin.cookie, pack(mp3Track.subarray(0, -3))), 400)
  await assertStatus(await upload(host.origin, admin.cookie, pack(mp3Track)), 201)
  assert.equal((await admin.patch(pluginPath, { enabled: true })).status, 200)
  const publicClient = createClient(host.origin)
  const catalog = await publicClient.get<AudioCatalog>(catalogPath)
  const playable = catalog.data.tracks.find(item => item.id === trackId)
  assert(playable)
  const response = await fetch(host.origin + playable.url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'audio/mpeg')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), mp3Track)
})

test('audio mutations roll back when the admin audit write fails', async t => {
  const { host, admin } = await setup(t)
  const runSql = (sql: string) => {
    const db = new DatabaseSync(host.dbPath)
    try { db.exec(sql) } finally { db.close() }
  }
  t.mock.method(console, 'error', () => {})
  const blockAudit = () => runSql(`
    CREATE TRIGGER fixture_block_audio_audit BEFORE INSERT ON admin_audit
    WHEN NEW.action LIKE 'audio-%'
    BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END;
  `)
  const restoreAudit = () => runSql('DROP TRIGGER fixture_block_audio_audit')
  blockAudit()
  await assertStatus(await upload(host.origin, admin.cookie), 500)
  assert.deepEqual((await admin.get<AdminAudioCatalog>(pluginsPath)).data.plugins, [])
  restoreAudit()
  await assertStatus(await upload(host.origin, admin.cookie), 201)
  assert.equal((await admin.patch(pluginPath, { enabled: true })).status, 200)
  assert.equal((await admin.patch(defaultPath, { trackId })).status, 200)
  blockAudit()
  const replacement = zip([manifestFile({ ...manifest, version: '2.0.0', tracks: undefined }), audioFiles()[1]])
  await assertStatus(await upload(host.origin, admin.cookie, replacement, host.origin, true), 500)
  assert.equal((await admin.patch(pluginPath, { enabled: false })).status, 500)
  assert.equal((await admin.del(pluginPath)).status, 500)
  const publicClient = createClient(host.origin)
  const catalog = await publicClient.get<AudioCatalog>(catalogPath)
  assert.equal((await admin.get<AdminAudioCatalog>(pluginsPath)).data.plugins[0].version, manifest.version)
  assert.equal(catalog.data.defaultTrackId, trackId)
  const preserved = catalog.data.tracks.find(item => item.id === trackId)
  assert(preserved)
  const media = await fetch(host.origin + preserved.url)
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), track)
})

test('audio upgrades maintain enablement and recommendation, invalidate replaced media and release old assets', async t => {
  const { host, admin } = await setup(t)
  const upgrade = (body: Buffer) => upload(host.origin, admin.cookie, body, host.origin, true)
  const upgradedTrack = pcmWave(260)
  const upgradedEffect = pcmWave(72)
  const replacement = zip([manifestFile({ ...manifest, version: '2.0.0' }),
    ['audio/morning.wav', upgradedTrack], ['audio/correct.wav', upgradedEffect]])
  await assertStatus(await upgrade(replacement), 404, 'upgrade missing ID')
  await assertStatus(await upload(host.origin, admin.cookie), 201)
  assert.equal((await admin.patch(pluginPath, { enabled: true })).status, 200)
  assert.equal((await admin.patch(defaultPath, { trackId })).status, 200)
  const original = (await admin.get<AudioCatalog>(catalogPath)).data
  await assertStatus(await upgrade(pluginZip()), 409, 'same version')
  await assertStatus(await upload(host.origin, admin.cookie, replacement), 409, 'explicit upgrade required')

  const installed = JSON.parse(await assertStatus(await upgrade(replacement), 201)) as AdminAudioCatalog
  assert.deepEqual(installed.plugins.map(({ version, enabled, bytes }) => ({ version, enabled, bytes })), [
    { version: '2.0.0', enabled: true, bytes: upgradedTrack.length + upgradedEffect.length },
  ])
  assert.equal(installed.defaultTrackId, trackId)
  const updated = (await admin.get<AudioCatalog>(catalogPath)).data
  const oldTrack = original.tracks.find(item => item.id === trackId)!
  const currentTrack = updated.tracks.find(item => item.id === trackId)!
  const oldEffect = original.effectPacks[0].effects.correct!
  const currentEffect = updated.effectPacks[0].effects.correct!
  assert.notEqual(currentTrack.url, oldTrack.url)
  assert.notEqual(currentEffect, oldEffect)
  await assertStatus(await fetch(host.origin + oldTrack.url, { headers: { range: 'bytes=2-15' } }), 404)
  await assertStatus(await fetch(host.origin + oldEffect), 404)
  const latest = await fetch(host.origin + currentTrack.url, { headers: { range: 'bytes=2-15' } })
  assert.equal(latest.status, 206)
  assert.deepEqual(Buffer.from(await latest.arrayBuffer()), upgradedTrack.subarray(2, 16))
  const legacyUrl = new URL(currentTrack.url, host.origin)
  legacyUrl.search = ''
  const legacyMedia = await fetch(legacyUrl)
  assert.equal(legacyMedia.status, 200)
  assert.deepEqual(Buffer.from(await legacyMedia.arrayBuffer()), upgradedTrack)
  assert.deepEqual(Buffer.from(await (await fetch(host.origin + currentEffect)).arrayBuffer()), upgradedEffect)

  const effectOnly = zip([manifestFile({ ...manifest, version: '3.0.0', tracks: undefined }),
    ['audio/correct.wav', upgradedEffect]])
  const withoutTrack = JSON.parse(await assertStatus(await upgrade(effectOnly), 201)) as AdminAudioCatalog
  assert.equal(withoutTrack.defaultTrackId, builtInTrack.id)
  assert.equal(withoutTrack.plugins[0].enabled, true)
  assert.deepEqual(withoutTrack.plugins[0].tracks, [])
  await assertStatus(await fetch(host.origin + currentTrack.url.split('?')[0]), 404)
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit')
  assert.equal(audit.data.entries.filter(entry => entry.action === 'audio-plugin-upgrade' && entry.target === manifest.id).length, 2)
})

test('audio upgrades a legacy database at capacity and charges only the difference in asset bytes', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE web_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE audio_plugins (
      id TEXT PRIMARY KEY, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL
    );
    CREATE TABLE audio_assets (
      plugin TEXT NOT NULL REFERENCES audio_plugins(id) ON DELETE CASCADE,
      id TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY(plugin, id)
    );
  `)
  const insert = db.prepare('INSERT INTO audio_plugins(id, manifest, enabled, bytes) VALUES (?, ?, ?, ?)')
  const old = { ...manifest, effects: undefined }
  insert.run(old.id, JSON.stringify(old), 1, track.length)
  db.prepare("INSERT INTO audio_assets VALUES (?, 'morning.wav', 'audio/wav', ?)").run(old.id, track)
  for (let index = 0; index < 23; index++) {
    const id = 'fixture-audio-' + index
    // 已发布的媒体配额从包的汇总字节数读取，测试无需实际构造 100 MiB 音频。
    insert.run(id, JSON.stringify({ ...old, id }), 0, index ? 0 : 100 * 1024 * 1024 - track.length)
  }
  const audio = new AudioStore(db, () => {})
  const original = audio.catalog().tracks.find(item => item.id === trackId)!
  assert.equal(new URL(original.url, 'https://example.invalid').searchParams.get('rev'), old.version)
  assert.equal(audio.media(old.id, 'morning.wav', old.version)?.size, track.length)
  const assets = [{ id: 'morning.wav', mime: 'audio/wav' as const, bytes: track }]
  const current = { ...old, version: '2.0.0' }
  assert.equal(audio.install('admin', current, assets, true).plugins.find(plugin => plugin.id === old.id)?.version, current.version)
  assert.throws(() => audio.install('admin', { ...current, id: 'other', version: '1.0.0' }, assets),
    { status: 413, code: 'audio_library_limit' })
  const larger = [{ ...assets[0], bytes: pcmWave(481) }]
  assert.throws(() => audio.install('admin', { ...current, version: '2.1.0' }, larger, true),
    { status: 413, code: 'audio_library_limit' })
  assert.equal(audio.adminCatalog().plugins.find(plugin => plugin.id === old.id)?.version, current.version)
  assert.equal(audio.media(old.id, 'morning.wav')?.size, track.length)
})

test('enabled audio and recommendation survive restart and the existing SQLite backup workflow', async t => {
  const { host, admin } = await setup(t)
  await assertStatus(await upload(host.origin, admin.cookie), 201)
  assert.equal((await admin.patch(pluginPath, { enabled: true })).status, 200)
  assert.equal((await admin.patch(defaultPath, { trackId })).status, 200)
  const upgradedTrack = pcmWave(188)
  const replacement = zip([manifestFile({ ...manifest, version: '1.1.0' }), ['audio/morning.wav', upgradedTrack], audioFiles()[1]])
  await assertStatus(await upload(host.origin, admin.cookie, replacement, host.origin, true), 201)
  const expected = (await admin.get<AudioCatalog>(catalogPath)).data
  await host.reopen()
  admin.origin = host.origin
  assert.deepEqual((await admin.get<AudioCatalog>(catalogPath)).data, expected)
  const downloaded = await fetch(host.origin + '/api/admin/data/backup', { headers: { cookie: admin.cookie } })
  assert.equal(downloaded.status, 200)
  const restoredPath = join(host.dir, 'audio-backup.sqlite')
  await writeFile(restoredPath, Buffer.from(await downloaded.arrayBuffer()))
  const backup = new DatabaseSync(restoredPath, { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
  } finally {
    backup.close()
  }
  const restored = await startE2EHost({ dbPath: restoredPath })
  try {
    const restoredAdmin = createClient(restored.origin)
    await restoredAdmin.login('test_audio_admin', 'FixturePassword1!')
    const [plugin] = (await restoredAdmin.get<AdminAudioCatalog>(pluginsPath)).data.plugins
    assert.equal(plugin.enabled, true)
    assert.equal(plugin.version, '1.1.0')
    assert.deepEqual((await restoredAdmin.get<AudioCatalog>(catalogPath)).data, expected)
    const playable = expected.tracks.find(item => item.id === trackId)
    assert(playable)
    const media = await fetch(restored.origin + playable.url)
    assert.equal(media.status, 200)
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), upgradedTrack)
  } finally {
    await restored.close()
  }
})

test('live classic guesses and hints carry distinct cues while replayed room messages stay silent', async t => {
  const host = await startE2EHost({}, t)
  const owner = createClient(host.origin)
  const player = createClient(host.origin)
  const artistAccount = await owner.asGuest('测试画师')
  const guesserAccount = await player.asGuest('测试猜手')
  const created = await owner.post<{ room: { id: string } }>('/api/rooms', {
    title: '音效测试画室', mode: 'guess', capacity: 2, rounds: 1, seconds: 30,
    artistOrder: 'host', hints: 'manual', chooseWord: true, wordSource: 'private',
    privateWords: [{ word: '小猫' }],
  })
  assert.equal(created.status, 201, created.text)
  const join = { type: 'join', room: created.data.room.id, password: '' }
  const artist = await openWs(t, host.origin, owner.cookie)
  const guesser = await openWs(t, host.origin, player.cookie)
  artist.send(join)
  guesser.send(join)
  await artist.waitFor('state', event => event.state.players.filter(member => member.online).length === 2)
  type CueMessage = RoomEventDto & { type: 'message'; line: ChatLine }

  const chat = '聊天中的猜中了只是文字'
  guesser.send({ type: 'chat', text: chat })
  const playerMessage = await artist.waitFor<CueMessage>('message', event => event.line.text === chat)
  assert.equal(playerMessage.line.from, guesserAccount.id)
  assert.equal(playerMessage.line.cue, undefined)

  artist.send({ type: 'start' })
  await artist.selectWord()
  const drawing = await artist.waitFor('state', event => event.state.phase === 'drawing')
  assert.equal(drawing.state.artist, artistAccount.id)
  artist.send({ type: 'hint' })
  const hint = await guesser.waitFor<CueMessage>('message', event => event.line.text.startsWith('线索：'))
  assert.equal(hint.line.cue, 'hint')
  assert.equal(hint.line.from, null)
  guesser.send({ type: 'chat', text: '小猫' })
  const correct = await guesser.waitFor<CueMessage>('message', event => event.line.text.includes('猜中了！'))
  assert.equal(correct.line.cue, 'correct')
  assert.equal(correct.line.from, null)

  guesser.ws.close()
  await guesser.waitForClose()
  const resumed = await openWs(t, host.origin, player.cookie)
  resumed.send(join)
  for (const live of [hint.line, correct.line]) {
    const { cue: _liveCue, ...history } = live
    const replayed = await resumed.waitFor<CueMessage>('message', event => event.line.id === live.id)
    assert.deepEqual(replayed.line, history)
  }
})
