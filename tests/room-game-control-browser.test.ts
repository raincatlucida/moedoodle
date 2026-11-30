import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { setupRoomGameControl } from '../src/browser/room-game-control.js'
import type { GameControlGrant } from '../src/shared/game-control.js'

class Control extends EventTarget {
  hidden = false
  open = false
  disabled = false
  checked = false
  textContent = ''
  value = ''
}

function replaceGlobal(t: TestContext, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

test('room game controls clear credentials and reject stale responses across games and account changes', async t => {
  const nodes = new Map<string, Control>()
  function control(name: string) {
    const key = 'room-game-plugin-control' + name
    if (!nodes.has(key)) nodes.set(key, new Control())
    return nodes.get(key)!
  }
  replaceGlobal(t, 'document', { getElementById: (id: string) => control(id.slice('room-game-plugin-control'.length)) })
  replaceGlobal(t, 'window', { setTimeout, clearTimeout })
  replaceGlobal(t, 'location', { origin: 'http://localhost:8080' })
  let respond: ((response: Response) => void) | undefined
  let lastRequest: RequestInit | undefined
  t.mock.method(globalThis, 'fetch', (_url: string, request: RequestInit) => {
    lastRequest = request
    return new Promise<Response>(resolve => { respond = resolve })
  })
  function acceptGrant(token: string) {
    const grant: GameControlGrant = {
      token, expiresAt: Date.now() + 60_000, mcpPath: '/api/game-control/mcp',
    }
    respond?.(Response.json(grant))
  }
  const ui = setupRoomGameControl()
  ui.update({ roomId: 'ROOM01', selfId: 'player-1', gameId: 'game-1' })
  control('-answer').checked = true
  control('-generate').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(JSON.parse(String(lastRequest?.body)).canAnswer, true)
  const previousRequest = lastRequest

  ui.update({ roomId: 'ROOM02', selfId: 'player-2', gameId: 'game-2' })
  assert.equal(previousRequest?.signal?.aborted, true)
  assert.equal(control('-answer').checked, false)
  acceptGrant('old-game-fixture-token')
  await setImmediate()
  assert.equal(control('-token').value, '')
  assert.equal(control('-credentials').hidden, true)

  control('-generate').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual(JSON.parse(String(lastRequest?.body)), { roomId: 'ROOM02', gameId: 'game-2', canAnswer: false })
  assert.equal((lastRequest?.headers as Record<string, string>)['X-Moew-Game-Account'], 'player-2')
  acceptGrant('new-game-fixture-token')
  await setImmediate()
  assert.equal(control('-credentials').hidden, false)
  assert.equal(control('-token').value, 'new-game-fixture-token')

  control('-revoke').dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(lastRequest?.method, 'DELETE')
  assert.equal(lastRequest?.body, undefined)
  respond?.(Response.json({ revoked: true }))
  await setImmediate()
  assert.equal(control('-token').value, '')
  assert.equal(control('-endpoint').value, '')
  ui.update(undefined)
  assert.equal(control('').hidden, true)
})
