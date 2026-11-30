import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDraftSync, type DraftContent, type DraftRecovery, type DraftSyncState, type NewDraft } from '../src/browser/draft-sync.js'
import type { DraftDetail, DraftSummary } from '../src/shared/drafts.js'
import type { Mark } from '../src/shared/protocol.js'

const RED = '#d54242'
const BLUE = '#425ed5'
const WHITE = '#ffffff'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

function fixture(recovery?: Parameters<typeof createDraftSync>[0]['recovery'], settings?: { maxDelay?: number; append?: boolean }) {
  let owner: string | undefined = 'person-a'
  let online = true
  let draftCount = 0
  let captures = 0
  let content: DraftContent = { paperColor: WHITE, marks: [] }
  let create = async (input: NewDraft) => createResponse(input)
  let update = async (current: DraftSummary, next: DraftContent) => ({ ...current, paperColor: next.paperColor, revision: current.revision + 1 })
  let append = async (current: DraftSummary, marks: Mark[]) => ({ ...current, revision: current.revision + 1, strokeCount: current.strokeCount + marks.length })
  let cloud = detail(1, WHITE)
  let get = async () => cloud
  const creates: NewDraft[] = []
  const updates: Array<{ id: string; revision: number; content: DraftContent }> = []
  const appends: Array<{ revision: number; marks: Mark[] }> = []
  const applied: DraftDetail[] = []
  const statuses: DraftSyncState[] = []
  const sync = createDraftSync({
    accountId: () => owner,
    online: () => online,
    content: () => { captures++; return structuredClone(content) },
    apply: draft => { applied.push(draft); content = { paperColor: draft.paperColor, marks: draft.marks } },
    changed: status => statuses.push(status),
    create: async input => { creates.push(input); return create(input) },
    update: async (current, next) => { updates.push({ id: current.id, revision: current.revision, content: next }); return update(current, next) },
    append: settings?.append ? async (current, marks) => { appends.push({ revision: current.revision, marks }); return append(current, marks) } : undefined,
    get: () => get(),
    recovery,
    newId: () => 'new-' + ++draftCount,
    debounce: 10,
    checkpointDelay: 0,
    maxDelay: settings?.maxDelay,
  })
  return {
    sync, creates, updates, appends, applied, statuses, captures: () => captures,
    offline: () => { online = false; sync.networkChanged() },
    reconnect: () => { online = true; sync.networkChanged() },
    edit: (paperColor: string) => { content = { paperColor, marks: [] }; sync.noteEdit() },
    editMarks: (marks: Mark[], paperColor = WHITE) => { content = { paperColor, marks }; sync.noteEdit() },
    setOwner: (value?: string) => { owner = value },
    setCreate: (value: typeof create) => { create = value },
    setUpdate: (value: typeof update) => { update = value },
    setAppend: (value: typeof append) => { append = value },
    setCloud: (value: DraftDetail) => { cloud = value },
    setGet: (value: typeof get) => { get = value },
  }
}

function mark(id: string, brush: Mark['pen']['brush'] = 'round'): Mark {
  return {
    id, owner: 'person-a', complete: true, points: [[0.1, 0.2, 1]],
    pen: { brush, color: RED, width: 4 },
  }
}

function storage() {
  const records = new Map<string, DraftRecovery>()
  return {
    records,
    async save(record: DraftRecovery) { records.set(record.key, structuredClone(record)) },
    async remove(owner: string, key: string) {
      assert.equal(records.get(key)?.owner ?? owner, owner)
      records.delete(key)
    },
    latest() {
      assert.equal(records.size, 1)
      return structuredClone([...records.values()][0])
    },
  }
}

function createResponse(input: NewDraft): DraftSummary {
  const { id, title, categoryId, paperColor, marks } = input
  return { id, title, categoryId, paperColor, revision: 1, updatedAt: 0, strokeCount: marks.length }
}

function detail(revision: number, paperColor: string): DraftDetail {
  return { id: 'cloud-existing', title: '草稿', categoryId: null, paperColor, revision, updatedAt: 0, strokeCount: 0, marks: [] }
}

test('drafts create only after an edit and queue the latest content behind an in-flight revision', async () => {
  const { sync, creates, updates, edit, setCreate } = fixture()
  sync.start('空白画板')
  assert.equal(await sync.flush(), true)
  assert.equal(creates.length, 0)
  const createGate = deferred<DraftSummary>()
  setCreate(() => createGate.promise)
  edit(RED)
  const flush = sync.flush()
  await Promise.resolve()
  assert.equal(sync.state().phase, 'syncing')
  assert.equal(creates[0].paperColor, RED)
  edit(WHITE)
  edit(BLUE)
  createGate.resolve(createResponse(creates[0]))
  assert.equal(await flush, true)
  assert.equal(creates.length, 1)
  assert.deepEqual(updates, [{ id: 'new-1', revision: 1, content: { paperColor: BLUE, marks: [] } }])
  assert.equal(sync.state().draft?.revision, 2)
  assert.equal(sync.state().dirty, false)
  sync.stop()
})

test('an edit completed while capture is paused schedules a save when capture resumes', async () => {
  const { sync, creates, updates, edit } = fixture()
  sync.start('等画笔抬起')
  sync.pause(true)
  edit(RED)
  await delay(20)
  assert.equal(creates.length, 0)
  assert.equal(sync.state().dirty, true)
  sync.pause(false)
  assert.equal(sync.state().phase, 'dirty')
  await delay(20)
  assert.equal(creates.length, 1)
  assert.equal(sync.state().phase, 'synced')
  sync.pause(true)
  edit(BLUE)
  await delay(20)
  assert.equal(updates.length, 0)
  sync.pause(false)
  await delay(20)
  assert.equal(updates[0].content.paperColor, BLUE)
  assert.equal(sync.state().draft?.revision, 2)
  sync.stop()
})

test('completed strokes save within a maximum delay even when every idle window is too short', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const { sync, creates, editMarks } = fixture(undefined, { maxDelay: 24 })
  sync.start('持续后台保存')
  const marks: Mark[] = []
  for (let index = 0; index < 8; index++) {
    sync.pause(true)
    marks.push(mark(String(index)))
    editMarks([...marks])
    t.mock.timers.tick(3)
    sync.pause(false)
    t.mock.timers.tick(1)
    await Promise.resolve()
  }
  assert.equal(creates.length, 1, 'continuous strokes should not postpone the first cloud save forever')
  assert.equal(creates[0].marks.length, 6)
  sync.stop()
})

test('undoing all changes before autosave skips an unchanged upload', async () => {
  const f = fixture()
  const base = { ...detail(1, WHITE), marks: [mark('base')], strokeCount: 1 }
  f.sync.start('草稿', base)
  f.editMarks([...base.marks, mark('undone')])
  f.editMarks(base.marks)
  assert.equal(await f.sync.flush(), true)
  assert.equal(f.updates.length, 0)
  assert.equal(f.sync.state().draft?.revision, 1)
  f.sync.stop()
})

test('dense drafts upload only new strokes and still replace the snapshot when an old stroke is removed', async () => {
  const f = fixture(undefined, { append: true })
  const baseMarks = Array.from({ length: 480 }, (_, index) => ({
    ...mark('existing-' + index), points: Array.from({ length: 30 }, () => [0.1, 0.2, 1] as Mark['points'][number]),
  }))
  const base = { ...detail(1, WHITE), marks: baseMarks, strokeCount: baseMarks.length }
  const extra = mark('new')
  f.sync.start('草稿', base)
  f.editMarks([...base.marks, extra])
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.appends, [{ revision: 1, marks: [extra] }])
  assert.equal(f.updates.length, 0)
  f.editMarks([...base.marks.slice(1), extra])
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.updates[0].content.marks.map(mark => mark.id), [...base.marks.slice(1), extra].map(mark => mark.id))
  f.sync.stop()
})

test('two live tabs preserve both appended stroke sequences, rebasing against the newer revision once', async () => {
  const f = fixture(undefined, { append: true })
  const base = { ...detail(1, WHITE), marks: [mark('base')], strokeCount: 1 }
  const remote = { ...detail(2, WHITE), marks: [...base.marks, mark('remote')], strokeCount: 2 }
  const local = mark('local')
  f.sync.start('草稿', base)
  f.editMarks([...base.marks, local])
  f.setCloud(remote)
  f.setAppend(async (draft, marks) => {
    if (draft.revision === 1) throw Object.assign(new Error('revision mismatch'), { status: 409, code: 'draft_conflict' })
    return { ...draft, revision: 3, strokeCount: draft.strokeCount + marks.length }
  })
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.appends, [{ revision: 1, marks: [local] }, { revision: 2, marks: [local] }])
  assert.deepEqual(f.applied[0].marks.map(mark => mark.id), ['base', 'remote', 'local'])
  assert.equal(f.sync.state().draft?.revision, 3)
  f.sync.stop()
})

test('remote edits and concurrent fill or eraser strokes retain an explicit local conflict', async () => {
  const base = { ...detail(1, WHITE), marks: [mark('base')], strokeCount: 1 }
  for (const remote of [
    { ...detail(2, WHITE), marks: [mark('replacement')], strokeCount: 1 },
    { ...detail(2, BLUE), marks: [...base.marks, mark('remote')], strokeCount: 2 },
    { ...detail(2, WHITE), marks: [...base.marks, mark('eraser', 'eraser')], strokeCount: 2 },
    { ...detail(2, WHITE), marks: [...base.marks, mark('fill', 'fill')], strokeCount: 2 },
  ]) {
    const f = fixture(undefined, { append: true })
    f.sync.start('草稿', base)
    f.editMarks([...base.marks, mark('local')])
    f.setCloud(remote)
    f.setAppend(async () => { throw Object.assign(new Error('revision mismatch'), { status: 409, code: 'draft_conflict' }) })
    assert.equal(await f.sync.flush(), false)
    assert.equal(f.sync.state().phase, 'conflict')
    assert.equal(f.appends.length, 1)
    assert.deepEqual(f.applied, [])
    assert.equal(await f.sync.resolve(false), true)
    assert.deepEqual(f.creates[0].marks.map(mark => mark.id), ['base', 'local'])
    f.sync.stop()
  }
})

test('a recovered append with a lost response reads the recorded revision before sending later strokes', async () => {
  const persisted = storage()
  const f = fixture(persisted, { append: true })
  const base = { ...detail(1, WHITE), marks: [mark('base')], strokeCount: 1 }
  const previous = mark('previous')
  const next = mark('next')
  f.sync.start('草稿', base)
  f.editMarks([...base.marks, previous])
  f.setAppend(async () => {
    assert.equal(persisted.latest().attempt?.type, 'update')
    f.setCloud({ ...base, revision: 2, marks: [...base.marks, previous], strokeCount: 2 })
    throw new TypeError('response lost')
  })
  assert.equal(await f.sync.flush(), false)
  f.editMarks([...base.marks, previous, next])
  await delay(0)
  const pending = persisted.latest()
  f.sync.stop()
  f.sync.start(pending.title, undefined, pending)
  f.setAppend(async (draft, marks) => ({ ...draft, revision: draft.revision + 1, strokeCount: draft.strokeCount + marks.length }))
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.appends, [{ revision: 1, marks: [previous] }, { revision: 2, marks: [next] }])
  assert.equal(f.sync.state().draft?.revision, 3)
  f.sync.stop()
})

test('uncertain creation is retried with the same ID and exact original payload before later edits', async () => {
  const { sync, creates, updates, edit, setCreate } = fixture()
  setCreate(async () => { throw new TypeError('network interrupted') })
  sync.start('待保存画板')
  edit(RED)
  assert.equal(await sync.flush(), false)
  assert.equal(sync.state().phase, 'error')
  assert.equal(sync.state().dirty, true)
  edit(BLUE)
  setCreate(async input => createResponse(input))
  assert.equal(await sync.flush(), true)
  assert.deepEqual(creates[1], creates[0])
  assert.equal(creates[1].paperColor, RED)
  assert.equal(updates[0].content.paperColor, BLUE)
  sync.stop()
})

test('offline and guest editors do not write a draft, while reconnect can flush the current formal session', async () => {
  const f = fixture()
  const { sync, edit, creates } = f
  f.setOwner(undefined)
  sync.start('游客画板')
  edit(RED)
  assert.equal(await sync.flush(), false)
  f.setOwner('person-a')
  f.offline()
  sync.start('离线画板')
  edit(BLUE)
  await delay(20)
  assert.equal(sync.state().phase, 'offline')
  assert.equal(sync.state().dirty, true)
  assert.equal(creates.length, 0)
  f.reconnect()
  assert.equal(await sync.flush(), true)
  assert.equal(creates[0].paperColor, BLUE)
  sync.stop()
})

test('a stale update preserves the current content until cloud replacement or explicit copy', async () => {
  const f = fixture()
  const conflict = Object.assign(new Error('revision mismatch'), { status: 409, code: 'draft_conflict' })
  f.setUpdate(async () => { throw conflict })
  f.setCloud(detail(3, BLUE))
  f.sync.start('草稿', detail(1, WHITE))
  f.edit(RED)
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.sync.state().phase, 'conflict')
  assert.deepEqual(f.applied, [])
  assert.equal(await f.sync.resolve(false), true)
  assert.notEqual(f.creates[0].id, 'cloud-existing')
  assert.equal(f.creates[0].paperColor, RED)
  assert.equal(f.creates[0].title, '草稿（副本）')
  assert.deepEqual(f.applied, [])
  assert.equal(f.sync.state().phase, 'synced')

  f.sync.start('草稿', detail(1, WHITE))
  f.edit(RED)
  assert.equal(await f.sync.flush(), false)
  assert.equal(await f.sync.resolve(true), true)
  assert.deepEqual(f.applied, [detail(3, BLUE)])
  assert.equal(f.sync.state().draft?.revision, 3)
  f.sync.stop()
})

test('deleted cloud draft can be copied without overwriting another record', async () => {
  const f = fixture()
  f.setUpdate(async () => { throw Object.assign(new Error('missing'), { status: 404, code: 'draft_not_found' }) })
  f.sync.start('旧云端', detail(1, WHITE))
  f.edit(BLUE)
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.sync.state().missing, true)
  assert.equal(await f.sync.resolve(true), false)
  assert.equal(await f.sync.resolve(false), true)
  assert.equal(f.creates[0].paperColor, BLUE)
  assert.equal(f.sync.state().dirty, false)
  f.sync.stop()
})

test('stopping a dirty or in-flight session cannot queue a save for a different account', async () => {
  const f = fixture()
  f.sync.start('旧账号')
  const gate = deferred<DraftSummary>()
  f.setCreate(() => gate.promise)
  f.edit(RED)
  const outgoing = f.sync.flush()
  await Promise.resolve()
  f.sync.stop()
  f.setOwner('person-b')
  f.sync.start('新账号')
  f.edit(BLUE)
  f.setCreate(async input => createResponse(input))
  gate.resolve(createResponse(f.creates[0]))
  assert.equal(await outgoing, false)
  assert.equal(await f.sync.flush(), true)
  assert.equal(f.creates.length, 2)
  assert.deepEqual(f.creates.map(input => [input.title, input.paperColor]), [['旧账号', RED], ['新账号', BLUE]])
  f.sync.stop()
})

test('completed offline edits survive reopening, belong to the originating account, and clear after sync', async () => {
  const local = storage()
  const f = fixture(local)
  f.offline()
  f.sync.start('待同步的画板')
  f.sync.pause(true)
  f.edit(RED)
  f.edit(BLUE)
  await delay(0)
  assert.equal(f.sync.state().local, 'saved')
  const pending = local.latest()
  assert.equal(pending.content.paperColor, BLUE)
  assert.equal(pending.version, 2)
  f.sync.stop()

  f.setOwner('person-b')
  f.sync.start(pending.title, undefined, pending)
  assert.equal(f.sync.state().dirty, false)
  f.setOwner('person-a')
  f.sync.start(pending.title, undefined, pending)
  assert.equal(f.sync.state().local, 'saved')
  f.reconnect()
  assert.equal(await f.sync.flush(), true)
  assert.equal(f.creates[0].id, pending.id)
  assert.equal(f.creates[0].paperColor, BLUE)
  await delay(0)
  assert.equal(local.records.size, 0)
  f.sync.stop()
})

test('rapid offline edits defer snapshotting and write only the newest committed version', async () => {
  const local = storage()
  const writes: number[] = []
  const f = fixture({
    save: async record => {
      writes.push(record.version)
      await local.save(record)
    },
    remove: local.remove,
  })
  f.offline()
  f.sync.start('连续笔迹')
  f.edit(RED)
  f.edit(WHITE)
  f.edit(BLUE)
  assert.equal(f.captures(), 0, 'the edit handlers should not clone the board')
  assert.equal(f.sync.state().local, 'saving')
  await delay(30)
  assert.equal(f.captures(), 1)
  assert.deepEqual(writes, [3])
  assert.equal(local.latest().content.paperColor, BLUE)
  assert.equal(f.sync.state().local, 'saved')
  f.sync.stop()
})

test('slow storage does not queue intermediate canvases and stop freezes the latest before an account switch', async () => {
  const local = storage()
  const firstWrite = deferred<void>()
  const writeStarted = deferred<void>()
  const writeFinished = deferred<void>()
  const writes: Array<Pick<DraftRecovery, 'owner' | 'version' | 'content'>> = []
  const f = fixture({
    save: async record => {
      writes.push({ owner: record.owner, version: record.version, content: record.content })
      if (writes.length === 1) { writeStarted.resolve(); await firstWrite.promise }
      await local.save(record)
      if (record.version === 4) writeFinished.resolve()
    },
    remove: local.remove,
  })
  f.offline()
  f.sync.start('旧账号画板')
  f.edit(RED)
  await writeStarted.promise
  f.edit(WHITE)
  f.edit(RED)
  f.edit(BLUE)
  await delay(30)
  assert.equal(f.captures(), 1, 'busy storage should avoid cloning intermediate edits')
  assert.equal(f.sync.state().local, 'saving')
  f.sync.stop()
  f.setOwner('person-b')
  f.sync.start('另一个账号')
  firstWrite.resolve()
  await writeFinished.promise
  assert.deepEqual(writes.map(record => [record.owner, record.version, record.content.paperColor]), [
    ['person-a', 1, RED], ['person-a', 4, BLUE],
  ])
  assert.equal(local.latest().owner, 'person-a')
  f.sync.stop()
})

test('explicit discard cancels the pending capture and cannot be undone by leaving', async () => {
  const local = storage()
  const f = fixture(local)
  f.offline()
  f.sync.start('放弃未同步的笔迹')
  f.edit(RED)
  await delay(0)
  assert.equal(local.latest().content.paperColor, RED)
  f.edit(BLUE)
  assert.equal(await f.sync.discard(), true)
  f.sync.stop()
  await delay(0)
  assert.equal(f.captures(), 1)
  assert.equal(local.records.size, 0)
})

test('the exact create request is durable before sending and is retried after reload before later edits', async () => {
  const local = storage()
  const f = fixture(local)
  f.sync.start('重新打开的草稿')
  f.edit(RED)
  f.setCreate(async input => {
    assert.deepEqual(local.latest().attempt, { type: 'create', data: input, version: 1 })
    throw new TypeError('response lost')
  })
  assert.equal(await f.sync.flush(), false)
  f.edit(BLUE)
  await delay(0)
  const pending = local.latest()
  f.sync.stop()
  f.setCreate(async input => createResponse(input))
  f.sync.start(pending.title, undefined, pending)
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.creates[0], f.creates[1])
  assert.equal(f.creates[1].paperColor, RED)
  assert.equal(f.updates[0].content.paperColor, BLUE)
  await delay(0)
  assert.equal(local.records.size, 0)
  f.sync.stop()
})

test('restoring an uncertain PATCH acknowledges the matching cloud version and writes only later edits', async () => {
  const local = storage()
  const f = fixture(local)
  f.sync.start('草稿', detail(1, WHITE))
  f.edit(RED)
  f.setUpdate(async (base, input) => {
    assert.equal(local.latest().attempt?.type, 'update')
    f.setCloud(detail(base.revision + 1, input.paperColor))
    throw new TypeError('response lost')
  })
  assert.equal(await f.sync.flush(), false)
  f.edit(BLUE)
  await delay(0)
  const pending = local.latest()
  f.sync.stop()
  f.setUpdate(async (base, input) => detail(base.revision + 1, input.paperColor))
  f.sync.start(pending.title, undefined, pending)
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.updates.map(item => [item.revision, item.content.paperColor]), [[1, RED], [2, BLUE]])
  assert.equal(f.sync.state().draft?.revision, 3)
  assert.equal(f.applied.length, 0)
  f.sync.stop()
})

test('a recovered stale base retains the local version and resumes an uncertain explicit copy', async () => {
  const local = storage()
  const f = fixture(local)
  f.offline()
  f.sync.start('草稿', detail(1, WHITE))
  f.edit(RED)
  await delay(0)
  const pending = local.latest()
  f.sync.stop()
  f.reconnect()
  f.setCloud(detail(2, BLUE))
  f.sync.start(pending.title, undefined, pending)
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.sync.state().phase, 'conflict')
  assert.equal(f.updates.length, 0)
  assert.equal(local.latest().content.paperColor, RED)
  let originalCopy: NewDraft | undefined
  f.setCreate(async input => {
    originalCopy = input
    throw new TypeError('response lost')
  })
  assert.equal(await f.sync.resolve(false), false)
  const pendingCopy = local.latest()
  f.sync.stop()
  f.setCreate(async input => createResponse(input))
  f.sync.start(pendingCopy.title, undefined, pendingCopy)
  assert.equal(await f.sync.flush(), true)
  assert.deepEqual(f.creates.at(-1), originalCopy)
  assert.equal(f.sync.state().draft?.id, originalCopy?.id)
  f.sync.stop()
})

test('a deleted draft can be recovered locally and saved as a fresh cloud draft', async () => {
  const local = storage()
  const f = fixture(local)
  f.offline()
  f.sync.start('已删除的原草稿', detail(1, WHITE))
  f.edit(BLUE)
  await delay(0)
  const pending = local.latest()
  f.sync.stop()
  f.setGet(async () => { throw Object.assign(new Error('missing'), { status: 404 }) })
  f.reconnect()
  f.sync.start(pending.title, undefined, pending)
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.sync.state().missing, true)
  assert.equal(f.updates.length, 0)
  assert.equal(await f.sync.resolve(true), false)
  assert.equal(await f.sync.resolve(false), true)
  assert.notEqual(f.creates[0].id, pending.id)
  assert.equal(f.creates[0].paperColor, BLUE)
  f.sync.stop()
})

test('storage failures are surfaced while offline and explicit discard removes a persisted recovery', async () => {
  const local = storage()
  let blocked = true
  const f = fixture({
    save: async record => {
      if (blocked) throw new Error('quota reached')
      await local.save(record)
    },
    remove: local.remove,
  })
  f.offline()
  f.sync.start('纸色')
  f.edit(RED)
  await delay(0)
  assert.equal(f.sync.state().local, 'error')
  assert.equal(f.sync.state().dirty, true)
  blocked = false
  f.edit(BLUE)
  await delay(0)
  assert.equal(f.sync.state().local, 'saved')
  assert.equal(await f.sync.discard(), true)
  f.sync.stop()
  assert.equal(local.records.size, 0)
})
