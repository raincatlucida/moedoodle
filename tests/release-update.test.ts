import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createReleaseCheck } from '../src/host/release-update.js'
import { createHost } from '../src/host/app.js'

const repo = 'https://github.com/raincatlucida/moedoodle/releases'
function release(tag: string, windows = false) {
  const name = `moedoodle-${tag}${windows ? "-win" : ""}.zip`
  return {
    tag_name: tag, draft: false, prerelease: false,
    assets: [{
      name, state: 'uploaded', size: 100, digest: 'sha256:' + 'a'.repeat(64),
      browser_download_url: `${repo}/download/${tag}/${name}`,
    }],
  }
}

test('release checks require a newer stable tag and an official checksummed Docker asset', async () => {
  const next = release('v1.10.0')
  const check = (data: unknown) => createReleaseCheck(async () => Response.json([data]), '1.9.9')()
  assert.equal((await check(next)).release?.downloadUrl, next.assets[0].browser_download_url)
  assert.equal((await check(release('v1.10.0-fix'))).release?.tag, 'v1.10.0-fix')
  assert.equal((await createReleaseCheck(async () => Response.json([next]), '1.10.0-fix')()).release?.tag, 'v1.10.0')
  for (const invalid of [
    release('v1.9.9'), release('v1.9.8'), release('v1.10.0-rc.1'),
    { ...next, draft: true }, { ...next, prerelease: true }, { ...next, assets: [] },
    { ...next, assets: [{ ...next.assets[0], digest: null }] },
    { ...next, assets: [{ ...next.assets[0], browser_download_url: 'https://other.example/package.zip' }] },
  ]) assert.equal((await check(invalid)).release, null)
})

test('Windows selects the newest valid portable package across release pages', async () => {
  const portable = release('v1.2.2', true)
  const check = createReleaseCheck(async url => new URL(String(url)).searchParams.get('page') === '1'
    ? Response.json([release('v2.0.0'), release('v1.2.1', true)], { headers: { Link: '<https://api.github.com/example>; rel="next"' } })
    : Response.json([portable, release('v1.2.0', true)]), '1.2.0', undefined, 'windows')
  const result = await check()
  assert.equal(result.platform, 'windows')
  assert.equal(result.release?.downloadUrl, portable.assets[0].browser_download_url)
  assert.equal(result.release?.digest, portable.assets[0].digest)
})

test('release checks coalesce concurrent requests, cache success and recover after an outage', async () => {
  let now = 50
  let requests = 0
  const check = createReleaseCheck(async () => {
    requests++
    return requests === 1 ? new Response(null, { status: 503 }) : Response.json([release('v2.0.0')])
  }, '1.0.1', () => now)
  const results = await Promise.allSettled([check(), check()])
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected'])
  await assert.rejects(check(), /暂时无法检查更新/)
  assert.equal(requests, 1)
  now += 30_001
  assert.equal((await check()).release?.tag, 'v2.0.0')
  assert.equal((await check()).checkedAt, now)
  assert.equal(requests, 2)
  now += 5 * 60_000
  await check()
  assert.equal(requests, 3)
})

test('new process passes health checks while holding player requests and only admins can check for updates', async t => {
  let pending = true
  const app = createHost({ database: ':memory:', site: 'dist/site', updatePending: () => pending })
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => app.close())
  const address = app.server.address()
  assert(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  assert.equal((await fetch(origin + '/healthz')).status, 200)
  assert.equal((await fetch(origin + '/api/auth/setup-status')).status, 503)
  pending = false
  assert.equal((await fetch(origin + '/api/auth/setup-status')).status, 200)
  assert.equal((await fetch(origin + '/api/admin/update')).status, 403)
})

test('update backup gates the new app and rolls back the same database repeatedly', t => {
  const directory = mkdtempSync(join(tmpdir(), 'moew-release-db-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const database = join(directory, 'live.sqlite')
  const state = join(directory, 'maintenance', 'round-trip')
  function exec(sql: string) {
    const db = new DatabaseSync(database)
    try { db.exec(sql) } finally { db.close() }
  }
  function names() {
    const db = new DatabaseSync(database, { readOnly: true })
    try { return db.prepare('SELECT name FROM accounts').all().map(row => row.name) }
    finally { db.close() }
  }
  const update = (operation: string) =>
    execFileSync(process.execPath, ['scripts/update-db.mjs', operation, state, database])

  exec("CREATE TABLE accounts (name TEXT); INSERT INTO accounts VALUES ('backup member');")
  update('backup')
  assert(existsSync(join(state, 'pending')))
  exec("INSERT INTO accounts VALUES ('failed migration');")
  update('rollback')
  assert.deepEqual(names(), ['backup member'])
  assert(existsSync(join(state, 'pending')))
  update('rollback')
  assert.deepEqual(names(), ['backup member'])
  assert.equal(readdirSync(state).filter(name => name.startsWith('failed-')).length, 2)
  update('activate')
  assert(!existsSync(join(state, 'pending')))
})
