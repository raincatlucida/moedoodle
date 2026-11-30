import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import { PluginError } from '../src/host/plugin-archive.js'
import { registerGameMcp } from '../src/host/plugins/games/mcp.js'

test('MCP negotiates a stateless transport and forwards only validated tool requests', async t => {
  const app = express()
  app.use(express.json())
  const calls: unknown[] = []
  registerGameMcp(app, {
    authorize(request) {
      if (request.get('Authorization') !== 'Bearer test-game-token') throw new PluginError(401, 'unauthorized', '验证失败')
      return { member: 'test-player' }
    },
    status: () => null,
    answer(access, command) {
      calls.push({ access, command })
      if (command.option === 2) throw new PluginError(409, 'already_answered', '本题已经作答')
      return null
    },
  })
  app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (!(error instanceof PluginError)) return next(error)
    response.status(error.status).json({ code: error.code })
  })
  const server = createServer(app).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/game-control/mcp`
  const headers = {
    'Authorization': 'Bearer test-game-token',
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  }
  const send = (message: unknown, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(message) })
  const call = (id: number, method: string, params?: object) => send({ jsonrpc: '2.0', id, method, params })
  const initialize = await call(1, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
  })
  assert.equal(initialize.status, 200)
  assert.equal(initialize.headers.get('MCP-Session-Id'), null)
  const ready = await initialize.json()
  assert.equal(ready.result.protocolVersion, '2025-11-25')
  assert.deepEqual(ready.result.capabilities, { tools: {} })

  const initialized = await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'MCP-Protocol-Version': '2025-11-25' })
  assert.equal(initialized.status, 202)
  assert.equal(await initialized.text(), '')
  const get = await fetch(url, { headers })
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('Allow'), 'POST')
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': 'invalid' })).status, 400)
  assert.equal((await send([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status, 400)

  const listed = await (await call(2, 'tools/list')).json()
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['game_status', 'game_quiz_answer'])
  const status = await (await call(3, 'tools/call', { name: 'game_status' })).json()
  assert.deepEqual(status.result.structuredContent, { game: null })
  assert.deepEqual(JSON.parse(status.result.content[0].text), status.result.structuredContent)

  const answer = { gameId: '9fa8eae8-ce68-4d8c-89b4-9ec68f498bf3', step: 0, option: 1 }
  const invalid = await (await call(4, 'tools/call', { name: 'game_quiz_answer', arguments: { ...answer, option: 6 } })).json()
  assert.equal(invalid.result.isError, true)
  assert.equal((await send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'game_quiz_answer', arguments: answer } })).status, 202)
  assert.deepEqual(calls, [])
  const success = await (await call(5, 'tools/call', { name: 'game_quiz_answer', arguments: answer })).json()
  assert.deepEqual(success.result.structuredContent, { game: null })
  assert.deepEqual(calls, [{ access: { member: 'test-player' }, command: answer }])
  const rejected = await (await call(6, 'tools/call', { name: 'game_quiz_answer', arguments: { ...answer, option: 2 } })).json()
  assert.equal(rejected.result.isError, true)
  assert.equal(rejected.result.content[0].text, '本题已经作答')
  const unknown = await (await call(7, 'tools/call', { name: 'admin_delete_all' })).json()
  assert.equal(unknown.error.code, -32602)
})
