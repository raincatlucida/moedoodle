import { createHost, provisionAdmin } from './app.js'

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
  const host = createHost({ database, site: 'dist/site', publicOrigin: process.env.PUBLIC_ORIGIN || undefined, trustProxyHops, setupToken: process.env.ADMIN_SETUP_TOKEN })
  host.server.listen(port, process.env.HOST || '127.0.0.1', () => {
    console.log(`《喵朵朵》已监听端口 ${port}`)
  })

  const stop = () => { void host.close().catch(error => { console.error(error); process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
