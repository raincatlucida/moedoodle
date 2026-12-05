import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { draftOwnerHeader, type DraftDetail, type DraftSummary, type PersonalCategory } from '../src/shared/drafts.js'
import type { Review, RoomPreset, RoomSummary } from '../src/shared/protocol.js'
import { createClient, makeMarks, openWs, startE2EHost } from './e2e/helpers.js'

type DraftResult = { draft: DraftSummary }
type DraftList = { drafts: DraftSummary[] }
type CategoryResult = { category: PersonalCategory }

test('cloud drafts are private, support two sessions, and reject concurrent stale saves', async t => {
  const host = await startE2EHost({}, t)
  const alice = createClient(host.origin)
  const otherDevice = createClient(host.origin)
  const admin = createClient(host.origin)
  const guest = createClient(host.origin)
  const account = await alice.register('alice-draft', 'Test-password!')
  await otherDevice.login('alice-draft', 'Test-password!')
  await admin.setupAdmin()
  assert.equal((await guest.get('/api/drafts')).status, 401)
  await guest.asGuest()
  assert.equal((await guest.get('/api/drafts')).status, 403)

  const id = randomUUID()
  const url = '/api/drafts/' + id
  const marks = makeMarks(2, { pointsPerMark: 360 })
  const first = { id, title: '风景 100%', categoryId: null, paperColor: '#EEDAA2', marks }
  assert.equal((await alice.post('/api/drafts', first, { originOverride: 'https://example.invalid' })).status, 403)
  const sameAccount = { [draftOwnerHeader]: account.id }
  const mismatchedSession = await admin.post('/api/drafts', first, { headers: sameAccount })
  assert.equal(mismatchedSession.status, 409)
  assert.equal(mismatchedSession.data.code, 'draft_identity_changed')
  assert.equal((await admin.get('/api/personal-categories', sameAccount)).status, 409)
  const created = await alice.post<DraftResult>('/api/drafts', first, { headers: sameAccount })
  assert.equal(created.status, 201)
  assert.equal(created.data.draft.revision, 1)
  assert.equal(created.data.draft.paperColor, '#eedaa2')
  assert.deepEqual((await alice.post<DraftResult>('/api/drafts', first)).data, created.data)
  const listed = await otherDevice.get<DraftList>('/api/drafts?q=' + encodeURIComponent('100%'))
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.data.drafts, [created.data.draft])
  assert.deepEqual((await otherDevice.get<DraftList>('/api/drafts?q=' + encodeURIComponent('_'))).data.drafts, [])
  assert.deepEqual((await admin.get<DraftList>('/api/drafts')).data.drafts, [])
  assert.equal((await admin.get(url)).status, 404)
  assert.equal((await admin.patch(url, { revision: 1, title: '不可改' })).status, 404)
  const restored = await otherDevice.get<{ draft: DraftDetail }>(url)
  assert.deepEqual(restored.data.draft.marks.map(mark => mark.points), marks.map(mark => mark.points))
  assert(restored.data.draft.marks.every(mark => mark.owner === account.id))

  const outcomes = await Promise.all([
    alice.patch(url, { revision: 1, paperColor: '#d5edf0' }),
    otherDevice.patch(url, { revision: 1, title: '另一个设备' }),
  ])
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409])
  assert.equal(outcomes.find(result => result.status === 409)?.data.code, 'draft_conflict')
  assert.equal((await alice.request('DELETE', url, { body: { revision: 1 } })).status, 409)
  assert.equal((await alice.request('DELETE', url, { body: { revision: 2 } })).status, 200)
  assert.equal((await otherDevice.patch(url, { revision: 2, title: '失效更新' })).status, 404)
  assert.equal((await alice.post('/api/drafts', first)).status, 404)
  for (let index = 0; index < 20; index++) {
    const result = await alice.post('/api/drafts', { ...first, id: randomUUID(), marks: [], title: '草稿 ' + index })
    assert.equal(result.status, 201)
  }
  const limited = await alice.post('/api/drafts', { ...first, id: randomUUID() })
  assert.equal(limited.status, 409)
  assert.equal(limited.data.code, 'draft_limit')
  assert.equal((await otherDevice.get<DraftList>('/api/drafts')).data.drafts.length, 20)
})

test('stroke-only cloud appends enforce ownership, revisions, unique IDs, and persisted board limits', async t => {
  const host = await startE2EHost({}, t)
  const owner = createClient(host.origin)
  const outsider = createClient(host.origin)
  const account = await owner.register('append-artist', 'Test-password!')
  await outsider.register('outside-artist', 'Test-password!')
  const base = {
    id: randomUUID(), title: '大幅练习稿', categoryId: null, paperColor: '#eeeeee',
    marks: makeMarks(480, { pointsPerMark: 30 }),
  }
  assert.equal((await owner.post('/api/drafts', base)).status, 201)
  const db = new DatabaseSync(host.dbPath)
  t.after(() => db.close())
  const savedMarks = db.prepare('SELECT marks FROM cloud_drafts WHERE id = ?')
  const previousJson = JSON.stringify(JSON.parse(String(savedMarks.get(base.id)?.marks)), null, 1)
  db.prepare('UPDATE cloud_drafts SET marks = ? WHERE id = ?').run(previousJson + '\n', base.id)
  const path = '/api/drafts/' + base.id
  const next = makeMarks(1, { pointsPerMark: 20 })
  const append = { revision: 1, appendMarks: next }
  assert.equal((await outsider.patch(path, append)).status, 404)
  assert.equal((await owner.patch(path, { ...append, paperColor: '#555555' })).status, 400)
  assert.equal((await owner.patch(path, { revision: 1, appendMarks: [] })).status, 400)
  const added = await owner.patch<DraftResult>(path, append)
  assert.equal(added.status, 200)
  assert.equal(added.data.draft.revision, 2)
  assert.equal(added.data.draft.strokeCount, 481)
  assert(String(savedMarks.get(base.id)?.marks).startsWith(previousJson.slice(0, -1) + ','))
  assert.equal((await owner.patch(path, append)).data.code, 'draft_conflict')
  assert.equal((await owner.patch(path, { revision: 2, appendMarks: next })).data.code, 'draft_conflict')
  const tooManyPoints = await owner.patch(path, { revision: 2, appendMarks: makeMarks(2, { pointsPerMark: 800 }) })
  assert.deepEqual([tooManyPoints.status, tooManyPoints.data.code], [409, 'draft_limit'])
  await host.reopen()
  owner.origin = host.origin
  const received = await owner.get<{ draft: DraftDetail }>(path)
  assert.equal(received.status, 200)
  assert.deepEqual(received.data.draft.marks.map(mark => mark.id), [...base.marks, ...next].map(mark => mark.id))
  assert(received.data.draft.marks.every(mark => mark.owner === account.id))
  assert.equal(received.data.draft.revision, 2)
})

test('personal categories shared by drafts and owned works do not leak into the gallery', async t => {
  const host = await startE2EHost({}, t)
  const owner = createClient(host.origin)
  const admin = createClient(host.origin)
  const publicViewer = createClient(host.origin)
  await owner.register('work-draft', 'Test-password!')
  await admin.setupAdmin()

  const categories = '/api/personal-categories'
  const created = await owner.post<CategoryResult>(categories, { name: '风景' })
  assert.equal(created.status, 201)
  const { id } = created.data.category
  assert.equal((await owner.post(categories, { name: ' 风景 ' })).status, 409)
  assert.equal((await admin.patch(categories + '/' + id, { name: '不可改' })).status, 404)
  const renamed = await owner.patch<CategoryResult>(categories + '/' + id, { name: ' 写生 ' })
  assert.deepEqual(renamed.data.category, { id, name: '写生' })
  const draft = {
    id: randomUUID(), title: '草地', categoryId: id, paperColor: '#c7e1db', marks: makeMarks(),
  }
  assert.equal((await admin.post('/api/drafts', draft)).status, 404)
  assert.equal((await owner.post('/api/drafts', draft)).status, 201)
  assert.equal((await owner.get<DraftList>('/api/drafts?categoryId=' + id)).data.drafts[0].id, draft.id)
  assert.equal((await owner.get<DraftList>('/api/drafts?categoryId=uncategorized')).data.drafts.length, 0)

  const review = await owner.post<{ review: Review }>('/api/reviews/submit', {
    title: '山间', answer: '山', reason: '画画', marks: makeMarks(5), tags: ['风景'],
  })
  assert.equal(review.status, 201)
  const path = '/api/reviews/' + review.data.review.id
  assert.equal((await admin.patch(path + '/category', { categoryId: null })).status, 404)
  assert.equal((await owner.patch(path + '/category', { categoryId: id })).status, 200)
  assert.equal((await admin.post('/api/admin/action', { type: 'feature', id: review.data.review.id, enabled: true })).status, 200)
  const mine = await owner.get<{ reviews: Review[]; total: number }>('/api/reviews?mine=1&categoryId=' + id)
  assert.equal(mine.data.total, 1)
  assert.equal(mine.data.reviews[0].categoryId, id)
  for (const result of [
    await publicViewer.get(path),
    await publicViewer.get('/api/reviews?featured=1&categoryId=' + id),
  ]) {
    assert.equal(result.status, 200)
    assert(!result.text.includes(id))
    assert(!result.text.includes('categoryId'))
  }

  assert.equal((await owner.del(categories + '/' + id)).status, 200)
  const afterDelete = await owner.get<DraftList>('/api/drafts?categoryId=uncategorized')
  assert.equal(afterDelete.data.drafts[0].revision, 2)
  assert.equal(afterDelete.data.drafts[0].categoryId, null)
  const unclassified = await owner.get<{ reviews: Review[] }>('/api/reviews?mine=1&categoryId=uncategorized')
  assert.equal(unclassified.data.reviews[0].categoryId, null)
})

test('batch draft moves and deletions check every owner and revision and roll back on write failure', async t => {
  const host = await startE2EHost({}, t)
  const artist = createClient(host.origin)
  const other = createClient(host.origin)
  await artist.register('draft-batch-owner', 'Test-password!')
  await other.register('draft-batch-other', 'Test-password!')
  const { category } = (await artist.post<CategoryResult>('/api/personal-categories', { name: '批量绘画' })).data
  const base = { title: '批量测试', paperColor: '#eeeeee', marks: makeMarks(), categoryId: null }
  const first = { ...base, id: randomUUID() }
  const second = { ...base, id: randomUUID() }
  const privateBetweenAccounts = { ...base, id: randomUUID() }
  for (const body of [first, second]) assert.equal((await artist.post('/api/drafts', body)).status, 201)
  assert.equal((await other.post('/api/drafts', privateBetweenAccounts)).status, 201)
  const entries = [first, second].map(({ id }) => ({ id, revision: 1 }))
  const path = '/api/drafts/batch'
  const moves = { action: 'move', drafts: entries, categoryId: category.id }

  assert.equal((await artist.post(path, moves, { originOverride: 'https://example.invalid' })).status, 403)
  assert.equal((await artist.post(path, { ...moves, drafts: [entries[0], entries[0]] })).status, 400)
  assert.equal((await artist.post(path, { ...moves, drafts: [entries[0], { id: privateBetweenAccounts.id, revision: 1 }] })).status, 404)
  assert.equal((await other.post(path, { ...moves, drafts: [{ id: privateBetweenAccounts.id, revision: 1 }] })).status, 404)

  const database = new DatabaseSync(host.dbPath)
  t.after(() => database.close())
  database.exec(`CREATE TRIGGER reject_second_move BEFORE UPDATE OF categoryId ON cloud_drafts
    WHEN OLD.id = '${second.id}' BEGIN SELECT RAISE(ABORT, 'injected move failure'); END;`)
  assert.equal((await artist.post(path, moves)).status, 500)
  assert.deepEqual((await artist.get<DraftList>('/api/drafts')).data.drafts.map(item => [item.categoryId, item.revision]),
    [[null, 1], [null, 1]])
  database.exec('DROP TRIGGER reject_second_move')

  assert.deepEqual((await artist.post(path, moves)).data, { updated: 2 })
  assert.deepEqual((await artist.get<DraftList>('/api/drafts?categoryId=' + category.id)).data.drafts.map(x => x.revision), [2, 2])
  assert.deepEqual((await artist.post(path, { ...moves, drafts: entries.map(item => ({ ...item, revision: 2 })) })).data, { updated: 0 })
  assert.equal((await artist.post(path, { action: 'delete', drafts: [ { ...entries[0], revision: 2 }, entries[1] ] })).status, 409)
  assert.equal((await artist.get<DraftList>('/api/drafts')).data.drafts.length, 2)
  database.exec(`CREATE TRIGGER reject_second_delete BEFORE DELETE ON cloud_drafts
    WHEN OLD.id = '${second.id}' BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;`)
  const deleteBoth = { action: 'delete', drafts: entries.map(item => ({ ...item, revision: 2 })) }
  assert.equal((await artist.post(path, deleteBoth)).status, 500)
  assert.equal((await artist.get<DraftList>('/api/drafts')).data.drafts.length, 2)
  database.exec('DROP TRIGGER reject_second_delete')
  assert.deepEqual((await artist.post(path, deleteBoth)).data, { updated: 2 })
  assert.deepEqual((await artist.get<DraftList>('/api/drafts')).data.drafts, [])
  assert.equal((await artist.post('/api/drafts', first)).status, 404)
  assert.equal((await other.get<DraftList>('/api/drafts')).data.drafts.length, 1)
})

test('batch work classification is atomic across owned, missing and unavailable items', async t => {
  const host = await startE2EHost({}, t)
  const artist = createClient(host.origin)
  const other = createClient(host.origin)
  const guest = createClient(host.origin)
  await artist.register('works-batch-owner', 'Test-password!')
  await other.register('works-batch-other', 'Test-password!')
  const path = '/api/reviews/batch-category'
  const body = { title: '作品', marks: makeMarks(5) }
  const first = (await artist.post<{ review: Review }>('/api/reviews', body)).data.review.id
  const second = (await artist.post<{ review: Review }>('/api/reviews', body)).data.review.id
  const otherId = (await other.post<{ review: Review }>('/api/reviews', body)).data.review.id
  const { category } = (await artist.post<CategoryResult>('/api/personal-categories', { name: '例图' })).data
  const { category: otherCategory } = (await other.post<CategoryResult>('/api/personal-categories', { name: '例图' })).data
  const moves = { ids: [first, second], categoryId: category.id }
  assert.equal((await guest.post(path, moves)).status, 401)
  await guest.asGuest()
  assert.equal((await guest.post(path, moves)).status, 403)
  assert.equal((await artist.post(path, { ...moves, ids: [first, first] })).status, 400)
  assert.equal((await artist.post(path, { ...moves, ids: [first, otherId] })).status, 404)
  assert.equal((await artist.post(path, { ...moves, ids: [first, otherId + 1] })).status, 404)
  assert.equal((await artist.post(path, { ...moves, categoryId: otherCategory.id })).status, 404)

  const database = new DatabaseSync(host.dbPath)
  t.after(() => database.close())
  database.exec(`CREATE TRIGGER reject_second_category BEFORE INSERT ON personal_review_categories
    WHEN NEW.review = ${second} BEGIN SELECT RAISE(ABORT, 'injected classification failure'); END;`)
  const grouped = '/api/reviews?mine=1&categoryId=' + category.id
  assert.equal((await artist.post(path, moves)).status, 500)
  assert.deepEqual((await artist.get<{ reviews: Review[] }>(grouped)).data.reviews, [])
  database.exec('DROP TRIGGER reject_second_category')
  assert.deepEqual((await artist.post(path, moves)).data, { updated: 2, categoryId: category.id })
  assert.deepEqual((await artist.get<{ reviews: Review[] }>(grouped)).data.reviews.map(x => x.id).sort((a, b) => a - b), [first, second])
  assert.deepEqual((await other.get<{ reviews: Review[] }>(grouped)).data.reviews, [])
  assert.deepEqual((await artist.post(path, { ...moves, categoryId: null })).data, { updated: 2, categoryId: null })
  assert.deepEqual((await artist.get<{ reviews: Review[] }>(grouped)).data.reviews, [])
})

test('existing SQLite data upgrades in place and cloud drafts survive a service restart', async t => {
  const host = await startE2EHost({}, t)
  const writer = createClient(host.origin)
  await writer.register('old-artist', 'Test-password!')
  assert.equal((await writer.post('/api/reviews', { title: '旧画板', marks: makeMarks(5) })).status, 201)
  await host.host.close()
  const db = new DatabaseSync(host.dbPath)
  try {
    db.exec('DROP TABLE personal_review_categories; DROP TABLE deleted_cloud_drafts; DROP TABLE cloud_drafts; DROP TABLE personal_categories;')
  } finally { db.close() }
  await host.reopen()
  writer.origin = host.origin
  const prior = await writer.get<{ reviews: Review[] }>('/api/reviews?mine=1&categoryId=uncategorized')
  assert.equal(prior.data.reviews[0].title, '旧画板')
  const first = { id: randomUUID(), title: '新草稿', categoryId: null, paperColor: '#ffffff', marks: makeMarks() }
  assert.equal((await writer.post('/api/drafts', first)).status, 201)
  await host.reopen()
  writer.origin = host.origin
  const restored = await writer.get<{ draft: DraftDetail }>('/api/drafts/' + first.id)
  assert.equal(restored.data.draft.title, '新草稿')
  assert.equal(restored.data.draft.strokeCount, first.marks.length)
})

test('admin word category rename and merge remap presets and active rooms without changing offered words', async t => {
  const host = await startE2EHost({}, t)
  const admin = createClient(host.origin)
  const artist = createClient(host.origin)
  const peer = createClient(host.origin)
  await admin.setupAdmin()
  await artist.register('room-artist', 'Test-password!')
  await peer.asGuest()
  const initial = '测试词库原'
  const renamed = '测试词库改名'
  const target = '测试词库合并'
  for (const [word, category] of [['细沙树', initial], ['磨砂云', initial], ['松果灯塔', target]]) {
    assert.equal((await admin.post('/api/admin/action', { type: 'word-add', word, category })).status, 200)
  }
  const config = { title: '分类改名中的对局', mode: 'guess', category: initial }
  assert.equal((await artist.post('/api/presets', { name: '测试预设', config })).status, 201)
  const { data: { room } } = await artist.post<{ room: RoomSummary }>('/api/rooms', config)
  const left = await openWs(t, host.origin, artist.cookie)
  const right = await openWs(t, host.origin, peer.cookie)
  left.send({ type: 'join', room: room.id })
  right.send({ type: 'join', room: room.id })
  await left.waitFor('state', event => event.state.players.filter(player => player.online).length === 2)
  left.send({ type: 'start' })
  const initialState = (await left.waitFor('state', event => event.state.phase === 'choosing')).state
  const route = '/api/admin/words/category'
  assert.equal((await artist.post(route, { source: initial, target: renamed, mode: 'rename' })).status, 403)
  const moved = await admin.post(route, { source: initial, target: renamed, mode: 'rename' })
  assert.equal(moved.status, 200)
  assert.deepEqual(moved.data, { words: 2, presets: 1, rooms: 1 })
  const current = (await left.waitFor('state', event => event.state.phase === 'choosing')).state
  assert.equal(current.choiceSetId, initialState.choiceSetId)
  assert.equal(current.deadline, initialState.deadline)
  assert.deepEqual(current.choices, initialState.choices)
  const merged = await admin.post(route, { source: renamed, target, mode: 'merge' })
  assert.equal(merged.status, 200)
  assert.deepEqual(merged.data, { words: 2, presets: 1, rooms: 1 })
  const presets = await artist.get<{ presets: RoomPreset[] }>('/api/presets')
  assert.equal(presets.data.presets[0].config.category, target)
  const roomConfig = await artist.get<{ config: { category: string } }>('/api/rooms/' + room.id + '/config')
  assert.equal(roomConfig.data.config.category, target)
  left.send({ type: 'choose', index: 0, choiceSetId: initialState.choiceSetId })
  const drawing = (await left.waitFor('state', event => event.state.phase === 'drawing')).state
  assert.equal(drawing.prompt, initialState.choices?.[0])
})
