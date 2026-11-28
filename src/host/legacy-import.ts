import { randomUUID } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { convertLegacyMarks } from '../shared/legacy-strokes.js'
import { Store } from './store.js'

type Row = Record<string, SQLOutputValue>
type Table = 'users' | 'cloud_reviews' | 'word_bank' | 'match_logs' | 'word_suggestions' | 'server_settings'
const tableNames: readonly Table[] = ['users', 'cloud_reviews', 'word_bank', 'match_logs', 'word_suggestions', 'server_settings']

function inputText(value: SQLOutputValue, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function integer(value: SQLOutputValue, fallback = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value ?? fallback)
  return Number.isSafeInteger(number) && number >= 0 && number <= maximum ? number : fallback
}

export function importLegacyDatabase(sourcePath: string, destinationPath: string) {
  const source = new DatabaseSync(resolve(sourcePath), { readOnly: true })
  let temporary: string | undefined
  let target: DatabaseSync | undefined
  try {
    source.exec('BEGIN')
    const tables = new Set(source.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name))
    if (!tables.has('users') || !tables.has('cloud_reviews') || tables.has('accounts')) {
      throw new Error('来源必须是旧 Flutter 服务端的 SQLite 数据库')
    }
    const records = (table: Table): Iterable<Row> => tables.has(table) ? source.prepare('SELECT * FROM ' + table).iterate() : []
    const counts = Object.fromEntries(tableNames.map(table => [table, 0])) as Record<Table, number>
    let skippedGuests = 0
    let skippedReviews = 0

    const destination = resolve(destinationPath)
    mkdirSync(dirname(destination), { recursive: true })
    temporary = mkdtempSync(join(dirname(destination), '.legacy-import-'))
    const staging = join(temporary, 'database.sqlite')
    const initializer = new Store(staging)
    initializer.close()
    target = new DatabaseSync(staging)
    target.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE')

    const accountInsert = target.prepare('INSERT INTO accounts(id, name, username, password, role, banned) VALUES (?, ?, ?, ?, ?, ?)')
    const emailInsert = target.prepare('INSERT OR IGNORE INTO account_emails(account, email, verified) VALUES (?, ?, ?)')
    const rankingInsert = target.prepare('INSERT INTO rankings(account, score, flowers) VALUES (?, ?, ?)')
    // No Dart bearer token is copied. The tagged password upgrades to scrypt on the next login.
    for (const account of records('users')) {
      if (account.role === 'guest') { skippedGuests++; continue }
      const username = inputText(account.username, 256)
      const name = inputText(account.nickname, 24) || username.slice(0, 24)
      const salt = inputText(account.salt, 32)
      const hash = inputText(account.password_hash, 64)
      if (!username || !name || !/^[a-f0-9]{32}$/i.test(salt) || !/^[a-f0-9]{64}$/i.test(hash)) {
        throw new Error('旧账号包含无法迁移的凭据，已停止导入')
      }
      const id = randomUUID()
      accountInsert.run(id, name, username, ['dart-sha256', salt, hash].join(':'),
        account.role === 'admin' ? 'admin' : 'member', account.banned ? 1 : 0)
      const email = inputText(account.email, 254).toLowerCase()
      if (email) emailInsert.run(id, email, account.email_verified ? 1 : 0)
      const score = integer(account.total_score)
      const flowers = integer(account.flowers_received)
      if (score || flowers) rankingInsert.run(id, score, flowers)
      counts.users++
    }

    const reviewInsert = target.prepare('INSERT INTO web_reviews(title, answer, marks, createdAt, featured, mode, author, roomCode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    for (const review of records('cloud_reviews')) {
      let marks
      try { marks = convertLegacyMarks(JSON.parse(String(review.strokes_json))) }
      catch { skippedReviews++; continue }
      if (!marks.length) { skippedReviews++; continue }
      const word = inputText(review.word, 100)
      reviewInsert.run(word || '旧版作品', word || null, JSON.stringify(marks), integer(review.created_at),
        Number(review.featured === 1), review.mode === 'multiplayer' ? 'multiplayer' : 'solo',
        inputText(review.author, 100) || null, inputText(review.room_code, 80) || null)
      // Dart saves a user-supplied display name, so historical private ownership cannot be established.
      // Administrators can review these records. Existing public featured records remain public.
      counts.cloud_reviews++
    }

    const wordInsert = target.prepare(`
      INSERT INTO custom_words(word, category, aliases) VALUES (?, ?, '[]')
      ON CONFLICT(word) DO UPDATE SET category = excluded.category
    `)
    for (const row of records('word_bank')) {
      const word = inputText(row.word, 30)
      const category = inputText(row.category, 20)
      if (word && category) counts.word_bank += Number(wordInsert.run(word, category).changes)
    }

    const logInsert = target.prepare('INSERT INTO match_logs(title, players, completedRounds, createdAt, winner, roomCode) VALUES (?, ?, ?, ?, ?, ?)')
    for (const row of records('match_logs')) {
      logInsert.run(inputText(row.title, 100) || '旧版对局', integer(row.player_count), 0, integer(row.created_at),
        inputText(row.winner, 100) || null, inputText(row.room_code, 80) || null)
      counts.match_logs++
    }

    const suggestionInsert = target.prepare('INSERT INTO word_suggestions(answer, alias, hint, createdAt) VALUES (?, ?, ?, ?)')
    for (const row of records('word_suggestions')) {
      const answer = inputText(row.word, 30)
      if (!answer) continue
      suggestionInsert.run(answer, inputText(row.alias, 30), inputText(row.hint, 100), integer(row.created_at))
      counts.word_suggestions++
    }

    const settings = new Map(Array.from(records('server_settings'), row => [row.key, row.value]))
    if (settings.size) {
      const set = target.prepare('INSERT INTO web_settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      const maxSolo = Math.max(1, integer(settings.get('max_solo_reviews') ?? null, 20, 100))
      set.run('announcement', inputText(settings.get('notice') ?? null, 2000))
      set.run('service', JSON.stringify({
        maxRooms: Math.max(1, integer(settings.get('max_rooms') ?? null, 20, 100)),
        maxCloudReviews: Math.max(1, integer(settings.get('max_multi_reviews') ?? null, 50, 1000)),
        maxSoloCloudReviews: maxSolo,
        maxLocalReviews: Math.min(maxSolo, 50),
        showRooms: settings.get('show_public_rooms') !== '0',
        showFeatured: settings.get('show_featured_art') !== '0',
      }))
      counts.server_settings = settings.size
    }
    target.exec('COMMIT')
    target.close()
    target = undefined
    // Publishing via a same-filesystem hard link fails if the destination already exists.
    chmodSync(staging, 0o600)
    linkSync(staging, destination)
    return { imported: counts, skippedGuests, skippedReviews }
  } finally {
    target?.close()
    source.close()
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
}
