import { randomBytes, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}

function validateKey(value: string, source: string) {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error(`${source} 必须是 64 个十六进制字符`)
  return value
}

export function loadPersonalAiMasterKey(database: string, configured = process.env.MOEW_AI_PERSONAL_MASTER_KEY) {
  const override = configured?.trim()
  if (override) return validateKey(override, 'MOEW_AI_PERSONAL_MASTER_KEY')
  if (database === ':memory:') return randomBytes(32).toString('hex')

  const file = database + '.ai-key'
  const read = () => validateKey(readFileSync(file, 'utf8').trim(), '个人 AI 主密钥文件')
  try {
    return read()
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }

  mkdirSync(dirname(file), { recursive: true })
  const candidate = file + '.' + randomUUID()
  const key = randomBytes(32).toString('hex')
  try {
    writeFileSync(candidate, key + '\n', { mode: 0o600, flag: 'wx', flush: true })
    // Publish only a complete key. A concurrent startup may already have published its own.
    linkSync(candidate, file)
    return key
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return read()
    throw error
  } finally {
    rmSync(candidate, { force: true })
  }
}
