import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createReleaseCheck } from './app/dist/host/release-update.js'
import { restoreBackup } from './restore-backup.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const port = Number(process.env.MOEWDOODLE_PORT ?? '8080')

async function exists(file) {
  try { await access(file); return true }
  catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function requireStopped() {
  const listening = await new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.on('connect', () => { socket.destroy(); resolve(true) })
    socket.on('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error))
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('无法确认旧画室已停止')) })
  })
  if (listening) throw new Error('请先关闭画室，再运行 Update.cmd')
}

async function downloadZip(release, path) {
  const signal = AbortSignal.timeout(120_000)
  let response = await fetch(release.downloadUrl, { redirect: 'manual', signal })
  if (response.status >= 300 && response.status < 400) {
    const target = URL.parse(response.headers.get('location') ?? '', release.downloadUrl)
    await response.body?.cancel()
    if (target?.protocol !== 'https:' || target.username || target.password || target.port ||
      !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.hostname)) {
      throw new Error('GitHub 下载地址无效')
    }
    response = await fetch(target, { redirect: 'error', signal })
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('GitHub 发布包下载失败')
  }
  const hash = createHash('sha256')
  let size = 0
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length
      if (size > release.size) { done(new Error('发布包大小超出预期')); return }
      hash.update(chunk)
      done(null, chunk)
    },
  }), createWriteStream(path, { flags: 'wx' }), { signal })
  if (size !== release.size || 'sha256:' + hash.digest('hex') !== release.digest) throw new Error('发布包校验失败')
}

async function prepare(release) {
  await requireStopped()
  const name = `moedoodle-${release.tag}-win`
  const parent = dirname(root)
  const target = join(parent, name)
  if (await exists(target)) throw new Error('新版目录已存在，请先检查该目录')
  const stage = await mkdtemp(join(parent, '.moew-update-'))
  try {
    const archive = join(stage, 'release.zip')
    await downloadZip(release, archive)
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $env:MOEW_UPDATE_ZIP -DestinationPath $env:MOEW_UPDATE_STAGE -ErrorAction Stop'], {
      env: { ...process.env, MOEW_UPDATE_ZIP: archive, MOEW_UPDATE_STAGE: stage },
      timeout: 120_000, windowsHide: true,
    })
    const unpacked = join(stage, name)
    const metadata = JSON.parse(await readFile(join(unpacked, 'app', 'package.json'), 'utf8'))
    if (`v${metadata.version}` !== release.tag || !await exists(join(unpacked, 'Start.cmd')) ||
      !await exists(join(unpacked, 'runtime', 'node.exe'))) throw new Error('发布包版本或目录结构无效')

    await requireStopped()
    const settings = join(root, '.env')
    if (await exists(settings)) await copyFile(settings, join(unpacked, '.env'))
    if (process.env.MOEWDOODLE_DB_PATH) {
      console.log('检测到自定义数据库路径。先按说明把数据库和 AI 密钥恢复到新版目录，再启动。')
    } else {
      const database = 'moewdoodle-web.sqlite'
      const source = join(root, 'data', database)
      if (await exists(source)) {
        const data = join(unpacked, 'data')
        await mkdir(data, { recursive: true })
        const output = join(data, database)
        await restoreBackup({ source, output })
        if (await exists(source + '.ai-key')) await copyFile(source + '.ai-key', output + '.ai-key')
      }
    }
    if (await exists(target)) throw new Error('新版目录已存在，请先检查该目录')
    await rename(unpacked, target)
    console.log(`新版已准备好。请在新版目录运行 Start.cmd：\n${target}`)
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

try {
  if (process.argv.includes('--help')) console.log('停止画室后运行 Update.cmd。从 GitHub 下载并校验最新 Windows 便携版。')
  else {
    const { release } = await createReleaseCheck(undefined, undefined, undefined, 'windows')()
    if (release) await prepare(release)
    else console.log('当前已是最新可用的 Windows 便携版。')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '更新失败')
  process.exitCode = 1
}
