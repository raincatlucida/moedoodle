import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'

const [operation, location, dataFile = process.env.DB_PATH || '/app/data/moewdoodle-web.sqlite'] = process.argv.slice(2)
if (!location || !['backup', 'activate', 'rollback'].includes(operation)) {
  throw new Error('用法：node update-db.mjs backup|activate|rollback <恢复目录> [数据库路径]')
}

const live = resolve(dataFile)
const directory = resolve(location)
const saved = join(directory, 'before.sqlite')
const pending = join(directory, 'pending')
const sidecars = ['-wal', '-shm', '-journal']

function check(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const results = db.prepare('PRAGMA quick_check').all()
    if (results.length !== 1 || results[0].quick_check !== 'ok') throw new Error('数据库校验失败')
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='accounts'").get()) {
      throw new Error('数据库缺少喵朵朵账号表')
    }
  } finally {
    db.close()
  }
}

if (operation === 'backup') {
  if (!existsSync(live)) throw new Error('找不到当前画室数据库')
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 })
  mkdirSync(directory, { mode: 0o700 })
  const source = new DatabaseSync(live, { readOnly: true })
  try { await backup(source, saved) }
  finally { source.close() }
  check(saved)
  closeSync(openSync(pending, 'wx', 0o600))
  console.log(saved)
} else if (operation === 'activate') {
  rmSync(pending, { force: true })
} else {
  check(saved)
  // 停服后复制现场，再原子替换主库，回退中断后仍可重试。
  const failed = mkdtempSync(join(directory, 'failed-'))
  const staging = mkdtempSync(join(dirname(live), '.update-rollback-'))
  const staged = join(staging, 'database.sqlite')
  try {
    copyFileSync(saved, staged)
    const descriptor = openSync(staged, 'r+')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    for (const suffix of ['', ...sidecars]) {
      if (existsSync(live + suffix)) copyFileSync(live + suffix, join(failed, 'database' + suffix))
    }
    for (const suffix of sidecars) rmSync(live + suffix, { force: true })
    renameSync(staged, live)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  console.log(live)
}
