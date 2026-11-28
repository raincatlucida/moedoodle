import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { importLegacyDatabase } from '../src/host/legacy-import.js'
import { Store } from '../src/host/store.js'

test('imports Flutter database without copying old sessions or publishing private reviews', async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'moewdoodle-import-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'flutter.db')
  const destination = join(sandbox, 'web.sqlite')
  const legacy = new DatabaseSync(source)
  const salt = 'a'.repeat(32)
  const password = '1234'
  const hash = createHash('sha256').update(salt + ':' + password).digest('hex')
  legacy.exec(`
    CREATE TABLE users(username TEXT, nickname TEXT, salt TEXT, password_hash TEXT, role TEXT,
      banned INTEGER, total_score INTEGER, flowers_received INTEGER, email TEXT, email_verified INTEGER);
    CREATE TABLE cloud_reviews(mode TEXT, word TEXT, author TEXT, strokes_json TEXT, featured INTEGER, created_at INTEGER);
    CREATE TABLE sessions(token TEXT);
    INSERT INTO sessions VALUES ('old-session');
    CREATE TABLE server_settings(key TEXT, value TEXT);
    INSERT INTO server_settings VALUES ('notice','旧公告'), ('max_rooms','8');
  `)
  legacy.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, 0, 100, 2, ?, 1)')
    .run('画师_A', '画师', salt, hash, 'admin', 'artist@example.test')
  legacy.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, 0)')
    .run('guest_1', '游客', 'guest', 'guest', 'guest', '')
  const marks = JSON.stringify([{ style: 1, color: 0xff19334a, width: 15, points: [[0.1, 0.2], [0.3, 0.4]], pressures: [0.2, 0.9] }])
  legacy.prepare('INSERT INTO cloud_reviews VALUES (?, ?, ?, ?, ?, ?)')
    .run('solo', '旧复盘', '画师', marks, 0, 1000)
  legacy.prepare('INSERT INTO cloud_reviews VALUES (?, ?, ?, ?, ?, ?)')
    .run('multiplayer', '旧精选', '画师', marks, 1, 2000)
  legacy.close()

  const result = importLegacyDatabase(source, destination)
  assert.equal(result.imported.users, 1)
  assert.equal(result.imported.cloud_reviews, 2)
  assert.equal(result.skippedGuests, 1)
  assert.throws(() => importLegacyDatabase(source, destination), { code: 'EEXIST' })

  const store = new Store(destination)
  try {
    assert.equal(store.announcement(), '旧公告')
    assert.equal(store.serviceSettings().maxRooms, 8)
    assert.equal(store.dataStats().counts.web_sessions, 0)
    assert.equal(store.reviews(undefined, Number.MAX_SAFE_INTEGER, false).length, 1)
    const account = await store.login('画师_A', password)
    assert.equal(account?.role, 'admin')
    assert.equal(store.review(1)?.marks, undefined)
    assert.equal(store.review(1, account ?? undefined)?.marks[0].pen.brush, 'pencil')
    assert.equal(store.review(1, account ?? undefined)?.author, '画师')
    assert.equal(store.review(1, account ?? undefined)?.marks[0].points[1][2], 0.9)
    const inspection = new DatabaseSync(destination, { readOnly: true })
    try {
      assert.doesNotMatch(String(inspection.prepare('SELECT password FROM accounts').get()?.password), /^dart-sha256:/)
    } finally { inspection.close() }
  } finally { store.close() }
})
