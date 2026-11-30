import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { parseToolPluginPanel, parseToolPluginPen, serializeToolPluginPreferences, setupToolPlugins } from '../src/browser/tool-plugins.js'
import type { ToolPluginContext, ToolPluginHostMessage, ToolPluginSummary } from '../src/shared/plugins.js'

class Control extends EventTarget {
  children: Control[] = []
  dataset: Record<string, string> = {}
  attributes = new Set<string>()
  textContent = ''
  disabled = false
  hidden = false
  open = false
  get childElementCount() { return this.children.length }
  replaceChildren(...children: Control[]) { this.children = children }
  append(...children: Control[]) { this.children.push(...children) }
  toggleAttribute(name: string, enabled: boolean) {
    if (enabled) this.attributes.add(name)
    else this.attributes.delete(name)
  }
  removeAttribute(name: string) { this.attributes.delete(name) }
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  focus() {}
  click(trusted: boolean) {
    const event = new Event('click')
    if (trusted) Object.defineProperty(event, 'isTrusted', { value: true })
    this.dispatchEvent(event)
  }
}

class TestPort {
  closed = false
  other?: TestPort
  messages: ToolPluginHostMessage[] = []
  onmessage?: (event: { data: unknown }) => void
  postMessage(data: ToolPluginHostMessage) { this.other?.messages.push(data) }
  receive(data: unknown) { if (!this.closed) this.onmessage?.({ data }) }
  close() { this.closed = true }
  response() {
    const last = this.messages.at(-1)
    return last?.type === 'response' ? last : undefined
  }
}

class TestChannel {
  static recent: TestChannel
  port1 = new TestPort()
  port2 = new TestPort()
  constructor() {
    this.port1.other = this.port2
    this.port2.other = this.port1
    TestChannel.recent = this
  }
}

class TestFrame extends Control {
  removed = false
  launchContext?: ToolPluginContext
  contentWindow = {
    postMessage: (init: { context: ToolPluginContext }) => { this.launchContext = init.context },
  }
  setAttribute(name: string) { this.attributes.add(name) }
  remove() { this.removed = true }
}

const tool: ToolPluginSummary = {
  id: 'tool-test', name: '示例工具', version: '1.0.0', revision: 'fixture-v1',
  apiVersion: 1, schemaVersion: 1, kind: 'tool', entry: 'plugin.js',
  enabled: true, capabilities: ['studio.pen', 'storage'],
}

const settle = () => new Promise<void>(done => setImmediate(done))

function fixture(t: TestContext, plugin = tool) {
  const controls = new Map<string, Control>()
  const timers = new Map<number, () => void>()
  const preferences = new Map<string, string>()
  const frames: TestFrame[] = []
  const sets: unknown[] = []
  let owner = 'account-a'
  let context: ToolPluginContext = { scene: 'studio', canUsePen: true }
  let visiblePlugin: ToolPluginSummary | undefined = plugin
  let nextTimer = 0
  const document = Object.assign(new EventTarget(), {
    activeElement: null,
    hidden: false,
    body: { append: (frame: TestFrame) => { frames.push(frame); frame.dispatchEvent(new Event('load')) } },
    createElement: (tag: string) => tag === 'iframe' ? new TestFrame() : new Control(),
    getElementById(id: string) {
      if (!controls.has(id)) controls.set(id, new Control())
      return controls.get(id)!
    },
  })
  const window = Object.assign(new EventTarget(), {
    setTimeout: (callback: () => void) => { timers.set(++nextTimer, callback); return nextTimer },
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (callback: () => void) => { timers.set(++nextTimer, callback); return nextTimer },
    clearInterval: (id: number) => timers.delete(id),
  })
  const fetch = t.mock.fn(async (path: string) => path === '/api/plugins'
    ? Response.json({ plugins: visiblePlugin ? [visiblePlugin] : [] })
    : Response.json({ plugin: visiblePlugin, source: 'fixture' }))
  const localStorage = {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => { preferences.set(key, value) },
  }
  for (const [name, value] of Object.entries({ document, window, fetch, localStorage, MessageChannel: TestChannel })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const controller = setupToolPlugins({ context: () => context, accountId: () => owner, setPen: change => sets.push(change) })
  const get = (id: string) => document.getElementById(id)
  return {
    controller, document, get, fetch, preferences, sets, frames, timers,
    setContext: (value: ToolPluginContext) => { context = value; controller.updateContext() },
    setOwner: (value: string) => { owner = value },
    setAvailable: (value: ToolPluginSummary | undefined) => { visiblePlugin = value },
    async launch() {
      get('studio-plugins').click(true)
      await settle()
      get('plugins-list').children[0].children.at(-1)!.click(true)
      await settle()
      assert.equal(frames.at(-1)?.attributes.has('sandbox'), true)
      return TestChannel.recent
    },
  }
}

test('tool plugin writes require a trusted action, matching ID, declared permission and current room access', async t => {
  const env = fixture(t)
  env.get('studio-plugins').click(false)
  assert.equal(env.fetch.mock.callCount(), 0)
  const { port1: incoming, port2: out } = await env.launch()
  incoming.receive({ type: 'request', method: 'storage.get', id: 1 })
  assert.equal(out.response()?.ok, true)
  env.setContext({ scene: 'studio', canUsePen: false })
  incoming.receive({ type: 'ready' })
  assert.deepEqual(out.messages.at(-1), { type: 'context', value: { scene: 'studio', canUsePen: false } })
  env.setContext({ scene: 'studio', canUsePen: true })
  incoming.receive({ type: 'panel', panel: { actions: [{ id: 'pen', label: '设置画笔' }] } })
  const action = env.get('plugins-panel').children[2].children[0]
  incoming.receive({ type: 'request', method: 'studio.setPen', id: 2, payload: { color: '#123456' } })
  assert.equal(out.response()?.ok, false)
  action.click(false)
  assert.equal(out.messages.some(message => message.type === 'action'), false)
  action.click(true)
  await settle()
  assert.deepEqual(out.messages.at(-1), { type: 'action', action: 'pen', id: 1 })
  incoming.receive({ type: 'request', id: 3, actionId: 9, method: 'studio.setPen', payload: { brush: 'round' } })
  assert.equal(env.sets.length, 0)
  incoming.receive({ type: 'request', id: 4, actionId: 1, method: 'studio.setPen', payload: { brush: 'round' } })
  incoming.receive({ type: 'request', id: 5, actionId: 1, method: 'studio.setPen', payload: { color: '#123456' } })
  assert.deepEqual(env.sets, [{ brush: 'round', color: undefined }])
  incoming.receive({ type: 'request', id: 6, actionId: 1, method: 'storage.set', payload: { imported: true } })
  assert.deepEqual([...env.preferences.values()], ['{"imported":true}'])
  incoming.receive({ type: 'action-done', id: 1 })

  action.click(true)
  await settle()
  env.setContext({ scene: 'studio', canUsePen: false })
  incoming.receive({ type: 'request', id: 7, actionId: 2, method: 'studio.setPen', payload: { color: '#ffffff' } })
  assert.equal(env.sets.length, 1)
  env.get('plugins-close').click(true)
  assert.equal(env.frames[0].removed, true)
  assert.equal(incoming.closed, true)
  assert.equal(env.timers.size, 0)
  env.setOwner('account-b')
  const next = await env.launch()
  next.port1.receive({ type: 'request', id: 1, method: 'storage.get' })
  assert.equal(next.port2.response()?.value, null)
  env.setOwner('account-a')
  next.port1.receive({ type: 'request', id: 2, method: 'storage.get' })
  assert.equal(next.port2.response()?.id, 1)
  env.controller.close()
  assert.equal(next.port1.closed, true)
})

test('an idle tool directory refreshes without replacing unchanged controls', async t => {
  const env = fixture(t)
  env.get('studio-plugins').click(true)
  await settle()
  const list = env.get('plugins-list')
  const original = list.children[0]
  assert(original)
  const refresh = env.timers.values().next().value!
  refresh()
  await settle()
  assert.equal(list.children[0], original)
  env.setAvailable(undefined)
  refresh()
  await settle()
  assert.equal(list.children.length, 0)
  assert.match(env.get('plugins-status').textContent, /没有启用/)
  env.controller.close()
  assert.equal(env.timers.size, 0)
})

test('revocation, lost visibility and unfinished initialization dispose the active frame', async t => {
  const env = fixture(t, { ...tool, capabilities: [] })
  const first = await env.launch()
  first.port1.receive({ type: 'request', id: 1, method: 'storage.get' })
  assert.equal(first.port2.response()?.ok, false)
  assert.equal(env.timers.size, 1)
  env.timers.values().next().value!()
  assert.equal(env.frames[0].removed, true)
  assert.match(env.get('plugins-status').textContent, /启动超时/)
  env.controller.close()

  const second = await env.launch()
  second.port1.receive({ type: 'ready' })
  second.port1.receive({ type: 'panel', panel: { actions: [{ id: 'pen', label: '设置画笔' }] } })
  env.setAvailable(undefined)
  env.get('plugins-panel').children[2].children[0].click(true)
  await settle()
  assert.equal(second.port1.closed, true)
  assert.equal(second.port2.messages.some(message => message.type === 'action'), false)
  assert.match(env.get('plugins-status').textContent, /已停用/)
  env.controller.close()

  env.setAvailable(tool)
  const reenabled = await env.launch()
  reenabled.port1.receive({ type: 'ready' })
  env.setAvailable({ ...tool, revision: 'fixture-v2' })
  env.timers.values().next().value!()
  await settle()
  assert.equal(reenabled.port1.closed, true)
  assert.match(env.get('plugins-status').textContent, /已停用或更新/)
  env.controller.close()

  env.setAvailable(tool)
  const third = await env.launch()
  env.document.hidden = true
  env.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(env.get('plugins-dialog').open, false)
  assert.equal(third.port1.closed, true)
  assert.equal(env.frames.every(frame => frame.removed), true)
})

test('panel, pen and stored data validate type, duplicates, depth and UTF-8 size', () => {
  assert.equal(parseToolPluginPanel({ html: '<img>' }), undefined)
  assert.equal(parseToolPluginPanel({ actions: [{ id: 'same', label: '一' }, { id: 'same', label: '二' }] }), undefined)
  assert.equal(parseToolPluginPen({ color: 'blue' }), undefined)
  assert.equal(parseToolPluginPen({ brush: 'constructor' }), undefined)
  assert.ok(parseToolPluginPen({ brush: 'round', color: '#12ABEF' }))
  assert.equal(serializeToolPluginPreferences({ text: '字'.repeat(900) }), undefined)
  const cycle = { self: {} }
  cycle.self = cycle
  assert.equal(serializeToolPluginPreferences(cycle), undefined)
  assert.equal(serializeToolPluginPreferences({ palette: ['#12ABEF'], pick: 0 }), '{"palette":["#12ABEF"],"pick":0}')
})
