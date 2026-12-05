import { readFileSync, statSync } from 'node:fs'
import { createHost, provisionAdmin } from './app.js'
import { accountMailOptions } from './account-mail.js'
import { loadPersonalAiMasterKey } from './plugins/ai/master-key.js'

function localAdminSetup(bindAddress: string) {
  if (['127.0.0.1', '::1', 'localhost'].includes(bindAddress)) return 'loopback' as const
  if (!['127.0.0.1', '[::1]'].includes(process.env.COMPOSE_PUBLISH_HOST ?? '')) return
  try {
    // Compose 的宿主机回环端口经默认网桥网关进入容器。
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n')) {
      const [, destination, gateway, flags] = line.trim().split(/\s+/)
      if (destination !== '00000000' || !gateway || !/^[a-f0-9]{8}$/i.test(gateway) ||
        gateway === '00000000' || (parseInt(flags, 16) & 3) !== 3) continue
      return { gateway: Buffer.from(gateway, 'hex').reverse().join('.') }
    }
  } catch { /* 路由不可读时沿用带令牌的设置入口。 */ }
}

const database = process.env.DB_PATH || 'data/moewdoodle-web.sqlite'
if (process.argv[2] === 'import-legacy') {
  const [source, destination] = process.argv.slice(3)
  if (!source || !destination) throw new Error('用法：node dist/host/main.js import-legacy <旧 SQLite> <新 SQLite>')
  const { importLegacyDatabase } = await import('./legacy-import.js')
  console.log(JSON.stringify(importLegacyDatabase(source, destination), null, 2))
} else if (process.argv[2] === 'create-admin') {
  const username = process.env.ADMIN_USERNAME
  const password = process.env.ADMIN_PASSWORD
  if (!username || !password) throw new Error('设置 ADMIN_USERNAME 和 ADMIN_PASSWORD 后再创建管理员')
  await provisionAdmin(database, username, password)
  console.log('管理员已创建')
} else {
  const port = Number(process.env.PORT ?? 8080)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT 必须是有效端口')
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0)
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 4) {
    throw new Error('TRUST_PROXY_HOPS 必须是 0 到 4 之间的整数')
  }
  const bindAddress = process.env.HOST || '127.0.0.1'
  let updateMarker = process.env.MOEW_UPDATE_HOLD_FILE
  const host = createHost({
    ...accountMailOptions(),
    database, site: 'dist/site', publicOrigin: process.env.PUBLIC_ORIGIN || undefined, trustProxyHops,
    allowAllOrigins: process.env.ALLOW_ALL_ORIGINS !== '0',
    releasePlatform: process.env.MOEW_RELEASE_PLATFORM === 'docker' ? 'docker' : 'source',
    setupToken: process.env.ADMIN_SETUP_TOKEN, localAdminSetup: localAdminSetup(bindAddress),
    personalAiMasterKey: loadPersonalAiMasterKey(database),
    updatePending: () => {
      if (!updateMarker) return false
      try { statSync(updateMarker) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') updateMarker = undefined
      }
      return updateMarker !== undefined
    },
  })
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    const deadline = setTimeout(() => {
      console.error('服务关闭超时，退出进程')
      process.exit(1)
    }, 8000)
    void host.close().catch(error => {
      console.error('服务关闭失败', error)
      process.exitCode = 1
    }).finally(() => clearTimeout(deadline))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  host.server.once('error', error => {
    console.error('服务监听失败', error)
    process.exitCode = 1
    stop()
  })
  host.server.listen(port, bindAddress, () => {
    console.log(`《喵朵朵》已监听端口 ${port}`)
  })
}
