import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { gamePluginAccountHeader, type GamePluginCatalog, type GamePluginSession } from '../src/shared/game-plugins.js'
import { statsAccountHeader, type GamePluginMatchDetail, type StatsReport } from '../src/shared/stats.js'
import { createClient, startE2EHost } from './e2e/helpers.js'
import { zip } from './fixtures/plugin-zip.js'

const adminPath = '/api/admin/game-plugins'
const catalogPath = '/api/game-plugins'
const sessionsPath = '/api/game-plugin-sessions'

function upload(origin: string, cookie: string, archive: Buffer, replace = false, requestOrigin = origin) {
  return fetch(origin + adminPath + (replace ? '?replace=true' : ''), {
    method: 'POST',
    headers: { Origin: requestOrigin, Cookie: cookie, 'Content-Type': 'application/zip' },
    body: new Uint8Array(archive),
  })
}

async function example(id: string) {
  return readFile(new URL(`../assets/public/plugins/${id}.zip`, import.meta.url))
}

function upgradePackage(id: string, name: string) {
  return zip([
    ['manifest.json', Buffer.from(JSON.stringify({
      schemaVersion: 1, apiVersion: 1, kind: 'game', entry: 'game.json', id, name, version: '1.1.0',
    }))],
    ['game.json', Buffer.from(JSON.stringify({
      secondsPerQuestion: 0, rounds: [{ prompt: '新版题目', options: ['甲', '乙'], correct: 1 }],
    }))],
  ])
}

test('games install through admin, hide future answers, isolate sessions and count a retried finish once', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  const player = createClient(host.origin)
  const account = await player.asGuest()
  const other = createClient(host.origin)
  const otherAccount = await other.asGuest('另一个玩家')
  const anonymous = createClient(host.origin)
  const archive = await example('color-challenge')
  assert.equal((await anonymous.post(catalogPath + '/color-challenge/sessions')).status, 401)
  assert.equal((await upload(host.origin, player.cookie, archive)).status, 403)
  assert.equal((await upload(host.origin, admin.cookie, archive, false, 'https://example.invalid')).status, 403)
  assert.equal((await upload(host.origin, admin.cookie, await example('palette-example'))).status, 400)

  const installed = await upload(host.origin, admin.cookie, archive)
  assert.equal(installed.status, 201)
  const setup = await installed.json() as GamePluginCatalog
  assert.equal(setup.plugins[0].enabled, false)
  assert.deepEqual((await anonymous.get<GamePluginCatalog>(catalogPath)).data.plugins, [])
  assert.equal((await player.post(catalogPath + '/color-challenge/sessions')).status, 404)
  assert.equal((await admin.patch(adminPath + '/color-challenge', { enabled: true })).status, 200)

  const catalog = await anonymous.get<GamePluginCatalog>(catalogPath)
  assert.deepEqual(catalog.data.plugins.map(plugin => [plugin.id, plugin.roundCount, plugin.secondsPerQuestion]), [
    ['color-challenge', 4, 15],
  ])
  assert.equal('rounds' in catalog.data.plugins[0], false)
  const accountHeaders = { [gamePluginAccountHeader]: account.id }
  const start = await player.post<GamePluginSession>(catalogPath + '/color-challenge/sessions', undefined, { headers: accountHeaders })
  assert.equal(start.status, 200, start.text)
  const path = sessionsPath + '/' + start.data.id
  assert.deepEqual(Object.keys(start.data.question!).sort(), ['deadline', 'options', 'prompt', 'swatch'])
  assert.equal(start.data.question!.deadline! - start.data.serverNow, 15000)
  assert.equal(start.data.previous, undefined)
  assert.equal((await other.get(path)).status, 404)
  assert.equal((await anonymous.get(path)).status, 401)
  assert.equal((await player.get(path, { [gamePluginAccountHeader]: otherAccount.id })).status, 409)
  assert.equal((await admin.get(adminPath, { [gamePluginAccountHeader]: account.id })).status, 409)
  assert.equal((await admin.patch(adminPath + '/color-challenge', { enabled: false }, { [gamePluginAccountHeader]: account.id })).status, 409)
  assert.equal((await other.get(sessionsPath + '/current')).data, null)
  assert.equal((await player.post(path + '/answer', { step: 1, option: 0 })).status, 409)
  assert.equal((await player.post(path + '/answer', { step: 0, option: null })).status, 400)
  assert.equal((await player.post(path + '/answer', { step: 0, option: 5 })).status, 400)
  assert.equal((await player.post<GamePluginSession>(catalogPath + '/color-challenge/sessions')).data.id, start.data.id)
  assert.equal((await admin.patch(adminPath + '/color-challenge', { enabled: false })).status, 200)
  assert.equal((await other.post(catalogPath + '/color-challenge/sessions')).status, 404)
  const resumed = await player.get<GamePluginSession>(sessionsPath + '/current', accountHeaders)
  assert.equal(resumed.data.id, start.data.id)

  for (const [step, option] of [0, 2, 1].entries()) {
    const answer = await player.post<GamePluginSession>(path + '/answer', { step, option }, { headers: accountHeaders })
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.data.step, step + 1)
    assert.equal(answer.data.previous?.correctOption, option)
    assert.equal(typeof answer.data.previous?.correctLabel, 'string')
    assert.equal(answer.data.score, step + 1)
  }
  const final = await Promise.all([
    player.post<GamePluginSession>(path + '/answer', { step: 3, option: 3 }),
    player.post<GamePluginSession>(path + '/answer', { step: 3, option: 3 }),
  ])
  for (const answer of final) {
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.data.finished, true)
    assert.deepEqual(answer.data.stats, { plays: 1, bestPercent: 100 })
    assert.equal(answer.data.question, undefined)
  }
  assert.equal((await player.get(sessionsPath + '/current')).data, null)
})

test('an upgrade preserves enablement and previous results while active games keep their original questions', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  let player = createClient(host.origin)
  await player.register('game_tester', 'FixturePassword2!')
  const archive = await example('pattern-challenge')
  const list = catalogPath + '/pattern-challenge/sessions'
  const pluginPath = adminPath + '/pattern-challenge'
  assert.equal((await upload(host.origin, admin.cookie, archive)).status, 201)
  assert.equal((await upload(host.origin, admin.cookie, archive, true)).status, 409)
  assert.equal((await admin.patch(pluginPath, { enabled: true })).status, 200)
  const run = (await player.post<GamePluginSession>(list)).data
  assert.equal(run.question?.deadline, undefined)
  const detailPath = '/api/stats/me/games/' + run.id
  const activeDetail = await player.get<GamePluginMatchDetail>(detailPath)
  assert.equal(activeDetail.status, 200, activeDetail.text)
  assert.equal(activeDetail.data.match.status, 'active')
  assert.deepEqual(activeDetail.data.rounds, [])
  assert.equal((await player.get(detailPath, { [statsAccountHeader]: 'different-account' })).status, 409)
  const other = createClient(host.origin)
  await other.register('game_stats_other', 'FixturePassword2!')
  assert.equal((await other.get(detailPath)).status, 404)

  const upgrade = upgradePackage('pattern-challenge', '规律挑战第二版')
  assert.equal((await upload(host.origin, admin.cookie, upgrade)).status, 409)
  assert.equal((await upload(host.origin, admin.cookie, upgrade, true)).status, 201)
  assert.equal((await player.post<GamePluginSession>(list)).data.id, run.id)
  const oldPath = sessionsPath + '/' + run.id + '/answer'
  let oldResult = run
  for (const [step, option] of [2, 0, 1, 0].entries()) {
    const reply = await player.post<GamePluginSession>(oldPath, { step, option })
    assert.equal(reply.status, 200, reply.text)
    oldResult = reply.data
  }
  assert.deepEqual(oldResult.stats, { plays: 1, bestPercent: 75 })

  await host.reopen()
  player = createClient(host.origin)
  await player.login('game_tester', 'FixturePassword2!')
  const restored = await player.get<GamePluginSession>(sessionsPath + '/' + run.id)
  assert.equal(restored.status, 200, restored.text)
  assert.equal(restored.data.finished, true)
  assert.equal(restored.data.step, oldResult.step)
  assert.equal(restored.data.score, oldResult.score)
  assert.deepEqual(restored.data.previous, oldResult.previous)
  assert.deepEqual(restored.data.stats, oldResult.stats)
  assert.equal((await player.get(sessionsPath + '/current')).data, null)
  const retriedFinish = await player.post<GamePluginSession>(oldPath, { step: 3, option: 2 })
  assert.equal(retriedFinish.status, 200, retriedFinish.text)
  assert.deepEqual(retriedFinish.data.stats, { plays: 1, bestPercent: 75 })
  assert.deepEqual(retriedFinish.data.previous, oldResult.previous)

  const newRun = await player.post<GamePluginSession>(list)
  assert.equal(newRun.status, 200, newRun.text)
  assert.equal(newRun.data.plugin.version, '1.1.0')
  assert.equal(newRun.data.question?.prompt, '新版题目')
  const reply = await player.post<GamePluginSession>(sessionsPath + '/' + newRun.data.id + '/answer', { step: 0, option: 1 })
  assert.deepEqual(reply.data.stats, { plays: 2, bestPercent: 100 })
  const restartedAdmin = createClient(host.origin)
  await restartedAdmin.login('e2e_admin', 'AdminPassword123!')
  const report = await player.get<StatsReport>('/api/stats/me?range=all')
  assert.deepEqual(report.data.gamePlugins?.rows.map(({ pluginId, session, starts, completed, bestPercent }) => ({
    pluginId, session, starts, completed, bestPercent,
  })), [{ pluginId: 'pattern-challenge', session: 'solo', starts: 2, completed: 2, bestPercent: 100 }])
  const recorded = await player.get<GamePluginMatchDetail>(detailPath)
  assert.equal(recorded.data.match.id, run.id)
  assert.equal(recorded.data.match.version, run.plugin.version)
  assert.equal(recorded.data.match.score, oldResult.score)
  assert.equal(recorded.data.rounds.length, 4)
  assert.equal(recorded.data.rounds.filter(item => item.correct === 1).length, 3)
  const adminDetailPath = '/api/admin/stats/games/' + run.id
  assert.equal((await player.get(adminDetailPath)).status, 403)
  const adminDetail = await restartedAdmin.get<GamePluginMatchDetail>(adminDetailPath)
  assert.equal(adminDetail.data.match.id, run.id)
  assert.deepEqual(adminDetail.data.rounds, recorded.data.rounds)
  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: restartedAdmin.cookie } })
  assert.equal(backup.status, 200)
  const backupPath = join(host.dir, 'game-plugin-backup.sqlite')
  await writeFile(backupPath, new Uint8Array(await backup.arrayBuffer()))
  const database = new DatabaseSync(backupPath, { readOnly: true })
  try {
    const plugin = database.prepare('SELECT manifest, enabled FROM game_plugins WHERE id = ?').get('pattern-challenge')
    assert.equal(JSON.parse(String(plugin?.manifest)).version, '1.1.0')
    assert.equal(plugin?.enabled, 1)
    const stats = database.prepare('SELECT plays, best_percent FROM game_plugin_stats WHERE plugin_id = ?').get('pattern-challenge')
    assert.equal(stats?.plays, 2)
    assert.equal(stats?.best_percent, 100)
  } finally {
    database.close()
  }
  assert.equal((await restartedAdmin.del(pluginPath)).status, 200)
  assert.deepEqual((await player.get<GamePluginCatalog>(catalogPath)).data.plugins, [])
  assert.deepEqual((await player.get<GamePluginMatchDetail>(detailPath)).data, recorded.data)
  const counts = (await restartedAdmin.get<{ counts: Record<string, number> }>('/api/admin/data')).data.counts
  assert.equal(counts.game_plugins, 0)
  assert.equal(counts.game_plugin_stats, 1)
})

test('a timed game survives upgrade, removal, restart and restore from a SQLite backup', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  await admin.setupAdmin()
  const credentials = { username: 'game_resume', password: 'FixtureResumePassword3!' }
  let player = createClient(host.origin)
  await player.register(credentials.username, credentials.password)

  const id = 'color-challenge'
  const installPath = adminPath + '/' + id
  const startPath = catalogPath + '/' + id + '/sessions'
  const currentPath = sessionsPath + '/current'
  assert.equal((await upload(host.origin, admin.cookie, await example(id))).status, 201)
  assert.equal((await admin.patch(installPath, { enabled: true })).status, 200)
  const start = await player.post<GamePluginSession>(startPath)
  assert.equal(start.status, 200, start.text)
  const runPath = sessionsPath + '/' + start.data.id
  const answerPath = runPath + '/answer'
  const second = await player.post<GamePluginSession>(answerPath, { step: 0, option: 0 })
  assert.equal(second.status, 200, second.text)
  assert.equal(second.data.step, 1)
  assert.equal(second.data.score, 1)
  assert.equal(second.data.question!.deadline! - second.data.serverNow, 15_000)

  assert.equal((await upload(host.origin, admin.cookie, upgradePackage(id, '色感挑战第二版'), true)).status, 201)
  assert.equal((await admin.patch(installPath, { enabled: false })).status, 200)
  assert.equal((await admin.del(installPath)).status, 200)
  assert.deepEqual((await player.get<GamePluginCatalog>(catalogPath)).data.plugins, [])

  function assertSecondQuestion(session: GamePluginSession) {
    assert.equal(session.id, start.data.id)
    assert.equal(session.finished, false)
    assert.equal(session.step, 1)
    assert.equal(session.score, 1)
    assert.equal(session.plugin.version, start.data.plugin.version)
    assert.equal(session.plugin.revision, start.data.plugin.revision)
    assert.equal(session.previous?.correctLabel, start.data.question?.options[0])
    assert.deepEqual(session.question, second.data.question)
    assert.deepEqual(Object.keys(session.question!).sort(), ['deadline', 'options', 'prompt', 'swatch'])
    assert.equal(session.stats, undefined)
  }

  const backup = await fetch(host.origin + '/api/admin/data/backup', { headers: { Cookie: admin.cookie } })
  assert.equal(backup.status, 200)
  const backupPath = join(host.dir, 'active-game-backup.sqlite')
  await writeFile(backupPath, new Uint8Array(await backup.arrayBuffer()))
  const recoveredHost = await startE2EHost({ dir: host.dir, dbPath: backupPath })
  try {
    const recoveredPlayer = createClient(recoveredHost.origin)
    await recoveredPlayer.login(credentials.username, credentials.password)
    const restored = await recoveredPlayer.get<GamePluginSession>(currentPath)
    assert.equal(restored.status, 200, restored.text)
    assertSecondQuestion(restored.data)
  } finally {
    await recoveredHost.close()
  }

  await host.reopen()
  player = createClient(host.origin)
  const originalAccount = await player.login(credentials.username, credentials.password)
  const accountHeaders = { [gamePluginAccountHeader]: originalAccount.id }
  const resumed = await player.get<GamePluginSession>(currentPath, accountHeaders)
  assert.equal(resumed.status, 200, resumed.text)
  assertSecondQuestion(resumed.data)
  const byId = await player.get<GamePluginSession>(runPath, accountHeaders)
  assert.equal(byId.status, 200, byId.text)
  assertSecondQuestion(byId.data)
  const sameGame = await player.post<GamePluginSession>(startPath, undefined, { headers: accountHeaders })
  assert.equal(sameGame.status, 200, sameGame.text)
  assertSecondQuestion(sameGame.data)
  const other = createClient(host.origin)
  await other.asGuest('另一位玩家')
  assert.equal((await other.get(currentPath)).data, null)
  assert.equal((await other.get(runPath)).status, 404)
  assert.equal((await other.post(answerPath, { step: 1, option: 2 })).status, 404)
  assert.equal((await other.post(startPath)).status, 404)
  const oldStep = await player.post<GamePluginSession>(answerPath, { step: 0, option: 1 }, { headers: accountHeaders })
  assert.equal(oldStep.status, 200, oldStep.text)
  assertSecondQuestion(oldStep.data)

  for (const [index, option] of [2, 1, 3].entries()) {
    const step = index + 1
    const answered = await player.post<GamePluginSession>(answerPath, { step, option }, { headers: accountHeaders })
    assert.equal(answered.status, 200, answered.text)
    assert.equal(answered.data.score, step + 1)
    assert.equal(answered.data.step, step + 1)
    assert.equal(answered.data.previous?.correctOption, option)
  }

  await host.reopen()
  player = createClient(host.origin)
  await player.login(credentials.username, credentials.password)
  assert.equal((await player.get(currentPath, accountHeaders)).data, null)
  const finished = await player.get<GamePluginSession>(runPath, accountHeaders)
  assert.equal(finished.status, 200, finished.text)
  assert.equal(finished.data.finished, true)
  assert.equal(finished.data.question, undefined)
  assert.equal(finished.data.step, 4)
  assert.equal(finished.data.score, 4)
  assert.equal(finished.data.previous?.selectedOption, 3)
  assert.deepEqual(finished.data.stats, { plays: 1, bestPercent: 100 })
  const repeated = await Promise.all([0, 3].map(option => player.post<GamePluginSession>(
    answerPath, { step: 3, option }, { headers: accountHeaders },
  )))
  for (const reply of repeated) {
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.data.score, 4)
    assert.deepEqual(reply.data.previous, finished.data.previous)
    assert.deepEqual(reply.data.stats, { plays: 1, bestPercent: 100 })
  }
})
