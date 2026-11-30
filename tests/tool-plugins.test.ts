import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  toolPluginArchiveLimit, toolPluginSourceLimit, type ToolPluginBundle, type ToolPluginCatalog, type ToolPluginManifest,
} from '../src/shared/plugins.js'
import { createClient, startE2EHost, type AdminAuditEntryDto } from './e2e/helpers.js'
import { zip, type ZipEntry } from './fixtures/plugin-zip.js'

const adminPath = '/api/admin/plugins'
const catalogPath = '/api/plugins'
const manifest: ToolPluginManifest = {
  schemaVersion: 1, apiVersion: 1, kind: 'tool', id: 'palette-notes', name: '画笔便笺',
  version: '1.0.0', description: '本机工具插件测试', entry: 'plugin.js', capabilities: ['studio.pen', 'storage'],
}
const source = 'throw new Error("源码留给浏览器插件环境执行")\n'
const adminPluginPath = `${adminPath}/${manifest.id}`
const sourcePath = `${catalogPath}/${manifest.id}`

const manifestFile = (value: unknown): ZipEntry => ['manifest.json', Buffer.from(JSON.stringify(value))]
const sourceFile: ZipEntry = ['plugin.js', Buffer.from(source)]
const packageZip = zip([manifestFile(manifest), sourceFile])

function upload(origin: string, cookie: string, archive = packageZip, requestOrigin = origin, replace = false) {
  return fetch(origin + adminPath + (replace ? '?replace=true' : ''), {
    method: 'POST', headers: { origin: requestOrigin, cookie, 'content-type': 'application/zip' },
    body: new Uint8Array(archive),
  })
}

async function responseText(response: Response, status: number, hint = '') {
  const message = await response.text()
  assert.equal(response.status, status, `${hint} ${response.status} ${message}`)
  return message
}

async function setup(t: TestContext) {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const account = await admin.setupAdmin('test_tool_admin', 'FixturePassword1!')
  return { host, admin, account }
}

test('tool plugin upload is administrator-only and tool code is served only as JSON for enabled plugins', async t => {
  const { host, admin, account } = await setup(t)
  const member = createClient(host.origin)
  await member.register('test_tool_member', 'FixturePassword2!')
  const anonymous = createClient(host.origin)
  assert.equal((await anonymous.get(adminPath)).status, 403)
  await responseText(await upload(host.origin, member.cookie), 403, 'member upload')
  await responseText(await upload(host.origin, admin.cookie, packageZip, 'https://example.invalid'), 403, 'cross-origin upload')
  await responseText(await fetch(host.origin + adminPath, {
    method: 'POST', headers: { origin: host.origin, cookie: admin.cookie, 'content-type': 'text/plain' }, body: 'test',
  }), 415, 'upload content type')

  const installed = JSON.parse(await responseText(await upload(host.origin, admin.cookie), 201)) as ToolPluginCatalog
  assert.equal(installed.plugins.length, 1)
  const [record] = installed.plugins
  assert.equal(record.id, manifest.id)
  assert.equal(record.enabled, false)
  assert(record.revision.length > 0)
  assert.equal((await member.patch(adminPluginPath, { enabled: true })).status, 403)
  assert.equal((await member.del(adminPluginPath)).status, 403)
  assert.equal((await admin.patch(adminPluginPath, { enabled: 'true' })).status, 400)
  assert.deepEqual((await anonymous.get<ToolPluginCatalog>(catalogPath)).data.plugins, [])
  assert.equal((await anonymous.get(sourcePath)).status, 404)
  await responseText(await upload(host.origin, admin.cookie), 409, 'duplicate plugin ID')

  const update = await admin.patch<ToolPluginCatalog>(adminPluginPath, { enabled: true })
  assert.equal(update.status, 200, update.text)
  const published = await anonymous.get<ToolPluginCatalog>(catalogPath)
  assert.deepEqual(published.data.plugins, [{ ...record, enabled: true }])
  assert(!Object.hasOwn(published.data.plugins[0], 'source'))
  const bundle = await fetch(host.origin + sourcePath)
  assert.equal(bundle.status, 200)
  assert.match(bundle.headers.get('content-type') ?? '', /^application\/json/i)
  assert.equal(bundle.headers.get('x-content-type-options'), 'nosniff')
  assert.match(bundle.headers.get('cache-control') ?? '', /\bno-store\b/)
  assert.deepEqual(await bundle.json(), { plugin: published.data.plugins[0], source } satisfies ToolPluginBundle)

  assert.equal((await admin.patch(adminPluginPath, { enabled: false })).status, 200)
  assert.equal((await anonymous.get(sourcePath)).status, 404)
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  const reenabled = (await anonymous.get<ToolPluginCatalog>(catalogPath)).data.plugins[0]
  assert.equal(reenabled.version, record.version)
  assert.notEqual(reenabled.revision, record.revision)
  assert.equal((await admin.del(adminPluginPath)).status, 200)
  assert.deepEqual((await anonymous.get<ToolPluginCatalog>(catalogPath)).data.plugins, [])
  assert.equal((await anonymous.get(sourcePath)).status, 404)
  assert.deepEqual((await admin.get<ToolPluginCatalog>(adminPath)).data.plugins, [])

  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit')
  const pluginActions = audit.data.entries.filter(entry => entry.target === manifest.id)
  assert.deepEqual(pluginActions.map(entry => entry.action).reverse(), [
    'tool-plugin-install', 'tool-plugin-enable', 'tool-plugin-disable', 'tool-plugin-enable', 'tool-plugin-remove',
  ])
  assert(pluginActions.every(entry => entry.actor === account.id))

  const replacement = source + '\n// 编辑后的工具。\n'
  const replacementZip = zip([manifestFile(manifest), ['plugin.js', Buffer.from(replacement)]])
  const fresh = JSON.parse(await responseText(await upload(host.origin, admin.cookie, replacementZip), 201)) as ToolPluginCatalog
  assert.notEqual(fresh.plugins[0].revision, record.revision)
  assert.equal(fresh.plugins[0].enabled, false)
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  assert.deepEqual((await anonymous.get<ToolPluginBundle>(sourcePath)).data, {
    plugin: { ...fresh.plugins[0], enabled: true }, source: replacement,
  })
})

test('tool archives reject invalid manifests, unknown permissions and invalid ZIP entries atomically', async t => {
  const { host, admin } = await setup(t)
  const makePackage = (manifest: unknown) => zip([manifestFile(manifest), sourceFile])
  const cases: [string, Buffer][] = [
    ['不是 ZIP', Buffer.from('fixture text')],
    ['清单缺失', zip([sourceFile])],
    ['源码缺失', zip([manifestFile(manifest)])],
    ['API 版本未知', makePackage({ ...manifest, apiVersion: 2 })],
    ['清单版本未知', makePackage({ ...manifest, schemaVersion: 2 })],
    ['包类别未知', makePackage({ ...manifest, kind: 'content' })],
    ['权限未知', makePackage({ ...manifest, capabilities: ['network'] })],
    ['权限重复', makePackage({ ...manifest, capabilities: ['storage', 'storage'] })],
    ['入口不匹配', makePackage({ ...manifest, entry: 'other.js' })],
    ['归档多余条目', zip([manifestFile(manifest), sourceFile, ['notes.md', Buffer.from('fixture')]])],
    ['归档重复条目', zip([manifestFile(manifest), sourceFile, sourceFile])],
    ['入口目录不合规', zip([manifestFile(manifest), ['nested/plugin.js', sourceFile[1]]])],
    ['源码编码不合规', zip([manifestFile(manifest), ['plugin.js', Buffer.from([0xff, 0xfe])]])],
  ]
  for (const [label, archive] of cases) {
    await responseText(await upload(host.origin, admin.cookie, archive), 400, label)
  }
  assert.deepEqual((await admin.get<ToolPluginCatalog>(adminPath)).data.plugins, [])
  assert.deepEqual((await admin.get<ToolPluginCatalog>(catalogPath)).data.plugins, [])
})

test('tool archives bound the upload body and inflated source size', async t => {
  const { host, admin } = await setup(t)
  const compressed = zip([manifestFile(manifest), ['plugin.js', Buffer.alloc(toolPluginSourceLimit + 1, 0x20), true]])
  assert(compressed.length < toolPluginArchiveLimit)
  await responseText(await upload(host.origin, admin.cookie, compressed), 413, 'inflated source size')
  await responseText(await upload(host.origin, admin.cookie, Buffer.alloc(toolPluginArchiveLimit + 1)), 413, 'upload body limit')
  assert.deepEqual((await admin.get<ToolPluginCatalog>(adminPath)).data.plugins, [])
  await responseText(await upload(host.origin, admin.cookie), 201)
})

test('tool plugin mutations roll back when the administrator audit cannot be written', async t => {
  const { host, admin } = await setup(t)
  const execSql = (sql: string) => {
    const database = new DatabaseSync(host.dbPath)
    try { database.exec(sql) } finally { database.close() }
  }
  const blockAudit = () => execSql(`
    CREATE TRIGGER fixture_block_tool_audit BEFORE INSERT ON admin_audit
    WHEN NEW.action LIKE 'tool-plugin-%'
    BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END;
  `)
  t.mock.method(console, 'error', () => {})
  blockAudit()
  await responseText(await upload(host.origin, admin.cookie), 500, 'install')
  assert.deepEqual((await admin.get<ToolPluginCatalog>(adminPath)).data.plugins, [])
  execSql('DROP TRIGGER fixture_block_tool_audit')
  await responseText(await upload(host.origin, admin.cookie), 201)
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  blockAudit()
  const replacement = zip([manifestFile({ ...manifest, version: '2.0.0' }), sourceFile])
  await responseText(await upload(host.origin, admin.cookie, replacement, host.origin, true), 500, 'upgrade')
  assert.equal((await admin.patch(adminPluginPath, { enabled: false })).status, 500)
  assert.equal((await admin.del(adminPluginPath)).status, 500)
  const retained = await admin.get<ToolPluginBundle>(sourcePath)
  assert.equal(retained.status, 200)
  assert.equal(retained.data.source, source)
  assert.equal(retained.data.plugin.version, manifest.version)
  assert.equal(retained.data.plugin.enabled, true)
})

test('tool upgrades retain enablement only for previously declared permissions', async t => {
  const { host, admin } = await setup(t)
  const upgrade = (value: ToolPluginManifest, script = source) =>
    upload(host.origin, admin.cookie, zip([manifestFile(value), ['plugin.js', Buffer.from(script)]]), host.origin, true)
  const fewer = { ...manifest, version: '2.0.0', capabilities: ['storage'] } satisfies ToolPluginManifest
  await responseText(await upgrade(fewer), 404, 'upgrade missing ID')
  const first = JSON.parse(await responseText(await upload(host.origin, admin.cookie), 201)) as ToolPluginCatalog
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  await responseText(await upgrade(manifest), 409, 'same version')
  const script = source + '// new implementation\n'
  const reduced = JSON.parse(await responseText(await upgrade(fewer, script), 201)) as ToolPluginCatalog
  assert.equal(reduced.plugins[0].enabled, true)
  assert.notEqual(reduced.plugins[0].revision, first.plugins[0].revision)
  assert.equal((await admin.get<ToolPluginBundle>(sourcePath)).data.source, script)
  const more = { ...manifest, version: '3.0.0' }
  const increased = JSON.parse(await responseText(await upgrade(more), 201)) as ToolPluginCatalog
  assert.equal(increased.plugins[0].enabled, false)
  assert.deepEqual(increased.plugins[0].capabilities, more.capabilities)
  assert.equal((await admin.get(sourcePath)).status, 404)
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  assert.equal((await admin.get<ToolPluginBundle>(sourcePath)).data.plugin.version, '3.0.0')
  const audit = await admin.get<{ entries: AdminAuditEntryDto[] }>('/api/admin/audit')
  assert.equal(audit.data.entries.filter(entry => entry.action === 'tool-plugin-upgrade' && entry.target === manifest.id).length, 2)
})

test('tool plug-in, revision and source survive a host restart and SQLite backup', async t => {
  const { host, admin } = await setup(t)
  await responseText(await upload(host.origin, admin.cookie), 201)
  assert.equal((await admin.patch(adminPluginPath, { enabled: true })).status, 200)
  const script = source + '// updated for restart fixture\n'
  const replacement = zip([manifestFile({ ...manifest, version: '1.1.0' }), ['plugin.js', Buffer.from(script)]])
  await responseText(await upload(host.origin, admin.cookie, replacement, host.origin, true), 201)
  const expected = (await admin.get<ToolPluginBundle>(sourcePath)).data
  assert.equal(expected.source, script)
  assert.equal(expected.plugin.enabled, true)
  await host.reopen()
  admin.origin = host.origin
  assert.deepEqual((await admin.get<ToolPluginBundle>(sourcePath)).data, expected)

  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const path = join(host.dir, 'tool-backup.sqlite')
  await writeFile(path, Buffer.from(await backup.arrayBuffer()))
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(database.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
  } finally {
    database.close()
  }
  const restored = await startE2EHost({ dbPath: path })
  try {
    const client = createClient(restored.origin)
    assert.deepEqual((await client.get<ToolPluginBundle>(sourcePath)).data, expected)
    await client.login('test_tool_admin', 'FixturePassword1!')
    assert.deepEqual((await client.get<ToolPluginCatalog>(adminPath)).data.plugins, [expected.plugin])
  } finally {
    await restored.close()
  }
})

test('trusted plug-in runner has a separate policy with an opaque origin and isolated workers', async t => {
  const { origin } = await startE2EHost({}, t)
  const response = await fetch(origin + '/plugin-runtime/v1')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/i)
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/)
  const policy = response.headers.get('content-security-policy') ?? ''
  assert.match(policy, /(?:^|;)\s*sandbox allow-scripts\s*(?:;|$)/)
  assert.match(policy, /(?:^|;)\s*default-src 'none'\s*(?:;|$)/)
  assert.match(policy, /(?:^|;)\s*worker-src blob:\s*(?:;|$)/)
  assert.match(policy, /(?:^|;)\s*connect-src 'none'\s*(?:;|$)/)
  assert.match(policy, /(?:^|;)\s*frame-ancestors 'self'\s*(?:;|$)/)
  assert(!policy.includes('unsafe-inline'))
  assert.match(response.headers.get('permissions-policy') ?? '', /microphone=\(\)/)
  const html = await response.text()
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1]
  assert(script)
  assert(policy.includes(`script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`))
  assert(!html.includes(source))
})

test('the generated runner and worker SDK boot with no host-scope helpers', async t => {
  const { origin } = await startE2EHost({}, t)
  const runner = await (await fetch(origin + '/plugin-runtime/v1')).text()
  const script = /<script>([\s\S]*)<\/script>/.exec(runner)?.[1]
  assert(script)
  const frameListeners = new Map<string, (event: object) => void>()
  let workerBlob: Blob | undefined
  let contextMessage: object | undefined
  const parent = {}
  const port = { postMessage() {}, close() {} }
  const fixture = 'MoewPlugin.register({ onStart(api) { api.render({ text: "fixture started" }) } });'
  runInNewContext(script, {
    parent,
    location: { href: `${origin}/plugin-runtime/v1` },
    window: {
      addEventListener: (type: string, listener: (event: object) => void) => frameListeners.set(type, listener),
      removeEventListener: (type: string) => frameListeners.delete(type),
    },
    Blob, TextEncoder, performance,
    URL: class extends URL {
      static createObjectURL(blob: Blob) { workerBlob = blob; return 'blob:null/test-worker' }
      static revokeObjectURL() {}
    },
    Worker: class {
      postMessage(message: object) { contextMessage = message }
    },
  }, { timeout: 1000 })
  const connect = frameListeners.get('message')
  assert(connect)
  connect({
    source: parent, origin, ports: [port],
    data: { type: 'moew-plugin-connect', source: fixture, context: { scene: 'lobby', canUsePen: false } },
  })
  assert(workerBlob)
  assert(contextMessage)

  const workerListeners = new Map<string, (event: object) => void>()
  const posted: { type: string; panel?: { text: string } }[] = []
  const scope = {
    addEventListener: (type: string, listener: (event: object) => void) => workerListeners.set(type, listener),
    postMessage: (value: (typeof posted)[number]) => posted.push(value),
  }
  runInNewContext(await workerBlob.text(), Object.assign(scope, { self: scope }), { timeout: 1000 })
  const deliver = workerListeners.get('message')
  assert(deliver)
  deliver({ data: contextMessage })
  await Promise.resolve()
  assert(posted.some(message => message.type === 'ready'))
  assert(posted.some(message => message.type === 'panel' && message.panel?.text === 'fixture started'))
})
