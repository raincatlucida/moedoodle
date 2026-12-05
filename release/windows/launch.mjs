import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHost } from './app/dist/host/app.js'
import { accountMailOptions } from './app/dist/host/account-mail.js'
import { loadPersonalAiMasterKey } from './app/dist/host/plugins/ai/master-key.js'

const port = Number(process.env.MOEWDOODLE_PORT ?? '8080')
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MOEWDOODLE_PORT 必须是有效端口')

const hostname = '127.0.0.1'
const url = `http://${hostname}:${port}/`
const configuredDatabase = process.env.MOEWDOODLE_DB_PATH
const database = configuredDatabase ? resolve(configuredDatabase) : fileURLToPath(new URL('./data/moewdoodle-web.sqlite', import.meta.url))
const host = createHost({
  ...accountMailOptions(),
  database,
  personalAiMasterKey: loadPersonalAiMasterKey(database),
  site: fileURLToPath(new URL('./app/dist/site', import.meta.url)),
  localAdminSetup: 'loopback',
  releasePlatform: 'windows',
  allowAllOrigins: process.env.ALLOW_ALL_ORIGINS !== '0',
})

function stop() {
  return host.close().catch(error => {
    console.error('画室关闭失败', error)
    process.exitCode = 1
  })
}

try {
  host.server.listen(port, hostname)
  await once(host.server, 'listening')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(`喵朵朵已启动 ${url}`)
  console.log('保持此窗口打开。按 Ctrl+C 可以停止服务。')
  if (process.env.MOEWDOODLE_NO_BROWSER !== '1') {
    execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', url], {
      windowsHide: true,
      windowsVerbatimArguments: true,
    }, error => {
      if (error) console.error(`请在浏览器中打开 ${url}`)
    })
  }
} catch (error) {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用。若画室已启动，可以直接访问 ${url}`)
  } else {
    console.error('画室启动失败', error)
  }
  process.exitCode = 1
  await stop()
}
