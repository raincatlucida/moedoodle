import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { BundledGameAvailability } from '../src/host/plugins/games/bundled/availability.js'
import { gamePluginAccountHeader } from '../src/shared/game-plugins.js'
import type { BundledGamePluginCatalog } from '../src/shared/minigames.js'
import { createClient, startE2EHost } from './e2e/helpers.js'

const catalogPath = '/api/bundled-game-plugins'
const adminPath = '/api/admin/bundled-game-plugins'
const relayPath = adminPath + '/relay'

test('bundled game availability changes require audited same-origin admin access and persist in SQLite backups', async t => {
  const host = await startE2EHost({}, t)
  const publicClient = createClient(host.origin)
  const admin = createClient(host.origin)
  const adminUser = await admin.setupAdmin()
  const player = createClient(host.origin)
  const playerUser = await player.asGuest()
  const initial = await publicClient.get<BundledGamePluginCatalog>(catalogPath)
  assert.equal(initial.status, 200)
  assert.equal(initial.headers.get('cache-control'), 'no-store')
  assert.deepEqual(initial.data.plugins.map(({ id, enabled }) => [id, enabled]), [
    ['relay', true], ['lightning', true], ['duet', true], ['telephone', true],
  ])
  assert.equal((await publicClient.get(adminPath)).status, 403)
  assert.equal((await player.patch(relayPath, { enabled: false })).status, 403)
  assert.equal((await admin.patch(relayPath, { enabled: false }, { Origin: 'https://invalid.example' })).status, 403)
  assert.equal((await admin.patch(relayPath, { enabled: false }, { [gamePluginAccountHeader]: playerUser.id })).status, 409)
  assert.equal((await admin.get(adminPath, { [gamePluginAccountHeader]: playerUser.id })).status, 409)
  assert.equal((await admin.patch(adminPath + '/guess', { enabled: false })).status, 400)
  assert.equal((await admin.patch(relayPath, { enabled: 'false' })).status, 400)
  assert.deepEqual((await publicClient.get(catalogPath)).data, initial.data)

  const expected = {
    plugins: initial.data.plugins.map(plugin => plugin.id === 'relay' ? { ...plugin, enabled: false } : plugin),
  }
  assert.deepEqual((await admin.patch(relayPath, { enabled: false })).data, expected)
  assert.deepEqual((await admin.patch(relayPath, { enabled: false })).data, expected)
  assert.deepEqual((await admin.get(adminPath)).data, expected)
  assert.deepEqual((await publicClient.get(catalogPath)).data, expected)
  const audit = await admin.get<{ total: number; entries: { actor: string; action: string; target: string }[] }>(
    '/api/admin/audit?action=bundled-game-plugin-disable',
  )
  assert.equal(audit.data.total, 1)
  assert.deepEqual(audit.data.entries.map(({ actor, action, target }) => [actor, action, target]),
    [[adminUser.id, 'bundled-game-plugin-disable', 'relay']])

  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const backupPath = join(host.dir, 'bundled-games-backup.sqlite')
  await writeFile(backupPath, new Uint8Array(await backup.arrayBuffer()))
  const restored = await startE2EHost({ dir: host.dir, dbPath: backupPath })
  try {
    assert.deepEqual((await createClient(restored.origin).get(catalogPath)).data, expected)
  } finally {
    await restored.close()
  }

  await host.reopen()
  assert.deepEqual((await createClient(host.origin).get(catalogPath)).data, expected)
  const restartedAdmin = createClient(host.origin)
  await restartedAdmin.login('e2e_admin', 'AdminPassword123!')
  const enabled = await restartedAdmin.patch(relayPath, { enabled: true })
  assert.equal(enabled.status, 200)
  assert.deepEqual(enabled.data, initial.data)
})

test('bundled game availability rolls back when its audit entry cannot be written', () => {
  const database = new DatabaseSync(':memory:')
  try {
    const games = new BundledGameAvailability(database, () => { throw new Error('audit write failed') })
    assert.equal(games.isEnabled('relay'), true)
    assert.throws(() => games.setEnabled('admin', 'relay', false), /audit write failed/)
    assert.equal(games.isEnabled('relay'), true)
  } finally {
    database.close()
  }
})
