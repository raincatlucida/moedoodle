#!/usr/bin/env node

import { chmod, link, lstat, mkdtemp, open, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const sqliteSignature = Buffer.from('SQLite format 3\0')
const sidecars = ['-wal', '-shm', '-journal']
const coreSchema = {
  accounts: ['id', 'name', 'username', 'password', 'role', 'banned'],
  web_sessions: ['digest', 'user', 'expires'],
  web_reviews: ['id', 'title', 'marks', 'createdAt', 'featured'],
  review_access: ['review', 'user'],
  web_settings: ['key', 'value'],
  custom_words: ['id', 'word', 'category'],
  match_logs: ['id', 'title', 'createdAt'],
  admin_audit: ['id', 'actor', 'action', 'createdAt'],
}
const summaryTables = {
  accounts: 'accounts',
  reviews: 'web_reviews',
  drafts: 'cloud_drafts',
  matches: 'match_logs',
  drawings: 'drawing_activities',
  audioPlugins: 'audio_plugins',
  appearancePlugins: 'appearance_plugins',
  aiPlugins: 'ai_plugins',
  gamePlugins: 'game_plugins',
  toolPlugins: 'tool_plugins',
  gameStats: 'stats_games',
  pendingRoomSettlements: 'stats_room_settlements',
}

class RestoreError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function argumentsFor(args) {
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) return { help: true }
  const parsed = {}
  for (let i = 0; i < args.length; i++) {
    const option = args[i]
    if (option === '--check' && parsed.check === undefined) {
      parsed.check = true
      continue
    }
    const key = option === '--source' ? 'source' : option === '--output' ? 'output' : undefined
    const value = args[i + 1]
    if (!key || parsed[key] !== undefined || !value || value.startsWith('--')) {
      throw new RestoreError('usage', '请使用 --source <备份> [--check | --output <新数据库>]')
    }
    parsed[key] = value
    i++
  }
  if (!parsed.source || (parsed.check && parsed.output)) {
    throw new RestoreError('usage', '请使用 --source <备份> [--check | --output <新数据库>]')
  }
  return parsed
}

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function verifySource(path) {
  let file
  try {
    const metadata = await stat(path)
    if (!metadata.isFile()) throw new RestoreError('invalid_source', '备份必须是普通 SQLite 文件')
    file = await open(path, 'r')
    const signature = Buffer.alloc(sqliteSignature.length)
    const { bytesRead } = await file.read(signature, 0, signature.length, 0)
    if (bytesRead !== signature.length || !signature.equals(sqliteSignature)) {
      throw new RestoreError('invalid_source', '不是完整的 SQLite 备份文件')
    }
  } finally {
    await file?.close()
  }
}

function verifyDatabase(db) {
  const tables = new Map(db.prepare('PRAGMA table_list').all()
    .filter(table => table.schema === 'main').map(table => [table.name, table.type]))
  for (const [table, columns] of Object.entries(coreSchema)) {
    if (tables.get(table) !== 'table') throw new RestoreError('invalid_schema', '备份缺少应用所需的数据表')
    const present = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name))
    if (columns.some(column => !present.has(column))) throw new RestoreError('invalid_schema', '备份中的数据表结构不兼容')
  }
  // 已发布应用的持久化格式仅包含普通表和索引。先拒绝可能在恢复或启动时执行的数据库对象。
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view') LIMIT 1").get()
    || [...tables.values()].some(type => type === 'virtual' || type === 'shadow')) {
    throw new RestoreError('invalid_schema', '备份包含应用格式之外的触发器、视图或虚拟表')
  }
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
    throw new RestoreError('invalid_integrity', 'SQLite 完整性校验失败')
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) {
    throw new RestoreError('invalid_foreign_keys', '备份包含不一致的数据关联')
  }
  return tables
}

function summarize(db, tables) {
  const counts = {}
  for (const [key, table] of Object.entries(summaryTables)) {
    counts[key] = tables.get(table) === 'table' ? db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count : null
  }
  counts.admins = db.prepare("SELECT count(*) AS count FROM accounts WHERE role = 'admin'").get().count
  return { counts, savedSessions: db.prepare('SELECT count(*) AS count FROM web_sessions').get().count }
}

async function requireNewDestination(path) {
  for (const candidate of [path, ...sidecars.map(suffix => path + suffix)]) {
    if (await exists(candidate)) {
      throw new RestoreError('destination_exists', '输出位置已有数据库或 SQLite 辅助文件，请选择新路径')
    }
  }
}

async function assertStableStandalone(source, initial) {
  const current = await stat(source, { bigint: true })
  if (initial.ino !== current.ino || initial.size !== current.size || initial.mtimeNs !== current.mtimeNs
    || initial.ctimeNs !== current.ctimeNs || await exists(source + '-wal') || await exists(source + '-journal')) {
    throw new RestoreError('source_changed', '备份在读取期间发生变化，请重新导出完整备份后重试')
  }
}

export async function restoreBackup({ source, output }) {
  const sourcePath = await realpath(resolve(source))
  await verifySource(sourcePath)
  if (await exists(sourcePath + '-journal')) {
    throw new RestoreError('source_changed', '备份有未完成的回滚日志，请使用应用导出的完整 SQLite 备份')
  }
  const initial = await stat(sourcePath, { bigint: true })
  const hasWal = await exists(sourcePath + '-wal')
  const sourceUrl = pathToFileURL(sourcePath)
  // 独立备份有时仍含 WAL 模式标记。immutable 防止只读校验创建空 WAL 或 SHM。
  if (!hasWal) sourceUrl.searchParams.set('immutable', '1')
  const db = new DatabaseSync(sourceUrl, { readOnly: true })
  let temporary
  let published
  let stage = 'validation'
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN')
    const report = summarize(db, verifyDatabase(db))
    if (!output) {
      if (!hasWal) await assertStableStandalone(sourcePath, initial)
      return { ok: true, action: 'check', ...report }
    }

    stage = 'output'
    const destination = resolve(output)
    await requireNewDestination(destination)
    temporary = await mkdtemp(join(dirname(destination), '.moew-restore-'))
    const candidate = join(temporary, 'restored.sqlite')
    await backup(db, candidate)
    if (!hasWal) await assertStableStandalone(sourcePath, initial)

    const restored = new DatabaseSync(candidate)
    let revokedSessions
    try {
      restored.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON')
      verifyDatabase(restored)
      revokedSessions = restored.prepare('DELETE FROM web_sessions').run().changes
      if (restored.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new RestoreError('write_failed', '无法生成独立的 SQLite 恢复文件')
      }
      verifyDatabase(restored)
    } finally {
      restored.close()
    }
    await chmod(candidate, 0o600)
    const handle = await open(candidate, 'r+')
    try { await handle.sync() }
    finally { await handle.close() }
    await requireNewDestination(destination)
    // 同一目录下用硬链接原子公开已校验的结果。目标被其他进程抢占时不会覆盖。
    await link(candidate, destination)
    published = { ok: true, action: 'restore', ...report, revokedSessions }
    return published
  } catch (error) {
    if (error instanceof RestoreError) throw error
    if (error?.code === 'EEXIST') throw new RestoreError('destination_exists', '输出位置已被占用，请选择新路径')
    if (stage === 'validation') throw new RestoreError('invalid_database', '无法校验 SQLite 备份，请检查备份文件是否完整')
    throw new RestoreError('write_failed', '无法创建新的恢复库，请检查目录权限、存储空间及硬链接支持')
  } finally {
    try { db.close() }
    finally {
      if (temporary) {
        try { await rm(temporary, { recursive: true, force: true, maxRetries: 3 }) }
        catch {
          if (published) published.warning = '恢复库已生成，输出目录中可能仍有恢复临时文件'
        }
      }
    }
  }
}

async function main() {
  try {
    const options = argumentsFor(process.argv.slice(2))
    if (options.help) {
      process.stdout.write('用法：node scripts/restore-backup.mjs --source <备份> [--check | --output <新数据库>]\n')
      return
    }
    process.stdout.write(JSON.stringify(await restoreBackup(options)) + '\n')
  } catch (error) {
    const failure = error instanceof RestoreError ? error : new RestoreError('invalid_source', '无法打开或处理备份文件')
    process.stderr.write(JSON.stringify({ ok: false, code: failure.code, error: failure.message }) + '\n')
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main()
