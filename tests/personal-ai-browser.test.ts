import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { setupAdminSharedAi } from '../src/browser/admin-shared-ai.js'
import { setupPersonalAi } from '../src/browser/personal-ai.js'

class Control extends EventTarget {
  hidden = false
  open = false
  disabled = false
  checked = false
  readOnly = false
  value = ''
  textContent = ''
  setAttribute() {}
  replaceChildren() {}
  append() {}
  focus() {}
  reset() {}
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  getContext() { return { canvas: { width: 0, height: 0 } } }
}

function browserControls(t: TestContext) {
  const controls = new Map<string, Control>()
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control())
    return controls.get(id)!
  }
  for (const [name, value] of [
    ['document', { getElementById: control }],
    ['window', { setTimeout, clearTimeout }],
    ['Option', class extends Control { constructor(text: string, value: string) { super(); this.textContent = text; this.value = value } }],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  return { control, emit: (id: string, event: string) => control(id).dispatchEvent(new Event(event)) }
}

test('personal AI previews privately and rejects stale rounds and local settings', async t => {
  const { control, emit } = browserControls(t)
  const baseUrl = 'https://api.example.com/v1'
  let revision = 'provider-a:settings-a'
  const generate: { body: Record<string, unknown>; signal: AbortSignal; respond: () => void }[] = []
  t.mock.method(globalThis, 'fetch', (_url: string, request: RequestInit) => {
    if (request.method === 'GET') {
      return Promise.resolve(Response.json({
        settings: { baseUrl, model: 'test-model', size: 'medium', kind: 'sketch', hasKey: true },
        allowedBaseUrls: [baseUrl], encryptionReady: true, revision,
      }))
    }
    return new Promise<Response>(resolve => generate.push({
      body: JSON.parse(String(request.body)),
      signal: request.signal!,
      respond: () => resolve(Response.json({ marks: [], previewId: 'preview', revision })),
    }))
  })
  let round = 'r1'
  let local = false
  let confirmed = false
  let localApplies = 0
  const applied: string[] = []
  const ai = setupPersonalAi({
    accountId: () => 'artist',
    context: () => local ? { id: 'practice', prompt: '雨中的猫' }
      : { id: round, prompt: '雨中的猫', room: { roomId: 'ROOM22', roundKey: round } },
    configure: () => assert.fail('configured account should not need to open settings'),
    applyLocal: () => { localApplies++ },
    applyOnline: previewId => { applied.push(previewId); return true },
    applied: () => { confirmed = true },
  })
  t.after(ai.close)
  ai.open('art')
  await setImmediate()
  assert.equal(control('personal-ai-prompt').readOnly, true)
  assert.equal(control('personal-ai-drawing-kind').value, 'art')
  control('personal-ai-hint').value = '暖色背景'
  emit('personal-ai-hint', 'input')
  assert.match(control('personal-ai-disclosure').textContent, /api\.example\.com.*\n题目：雨中的猫\n附加提示词：暖色背景/)
  emit('personal-ai-form', 'submit')
  assert.equal(generate.length, 0)
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  assert.deepEqual(generate[0].body, { kind: 'art', baseUrl, source: 'personal', roomId: 'ROOM22', roundKey: 'r1', hint: '暖色背景', consent: true })
  round = 'r2'
  ai.updateContext()
  assert.equal(generate[0].signal.aborted, true)
  generate[0].respond()
  await setImmediate()
  assert.equal(control('personal-ai-preview').hidden, true)
  assert.deepEqual(applied, [])

  ai.open()
  await setImmediate()
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  generate[1].respond()
  await setImmediate()
  assert.equal(control('personal-ai-preview').hidden, false)
  assert.deepEqual(applied, [], 'generation does not put any marks on the room board')
  emit('personal-ai-apply', 'click')
  await setImmediate()
  assert.deepEqual(applied, ['preview'])
  assert.equal(control('personal-ai-dialog').open, true)
  ai.accept('preview')
  assert.equal(confirmed, true)
  assert.equal(control('personal-ai-dialog').open, false)
  assert.equal(localApplies, 0)

  local = true
  ai.open()
  await setImmediate()
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  generate[2].respond()
  await setImmediate()
  revision = 'provider-b:settings-a'
  emit('personal-ai-apply', 'click')
  await setImmediate()
  assert.equal(localApplies, 0)
  assert.equal(control('personal-ai-preview').hidden, true)
  assert.match(control('personal-ai-status').textContent, /AI 设置或服务已变化/)

  emit('personal-ai-retry', 'click')
  await setImmediate()
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  generate[3].respond()
  await setImmediate()
  emit('personal-ai-apply', 'click')
  await setImmediate()
  assert.equal(localApplies, 1)
  assert.equal(control('personal-ai-dialog').open, false)
})

test('shared AI opens for guests without a key and rechecks the shared revision before applying', async t => {
  const { control, emit } = browserControls(t)
  const personalBaseUrl = 'https://personal.example.com/v1'
  const sharedBaseUrl = 'https://shared.example.com/v1'
  let canConfigure = false
  let sharedRevision = 'shared-1'
  const calls: Record<string, unknown>[] = []
  const config = () => ({
    settings: { baseUrl: personalBaseUrl, model: 'personal-model', size: 'medium', kind: 'sketch', hasKey: canConfigure },
    canConfigure, allowedBaseUrls: [personalBaseUrl], encryptionReady: true, revision: 'personal-1',
    shared: { baseUrl: sharedBaseUrl, model: 'shared-model', revision: sharedRevision },
  })
  t.mock.method(globalThis, 'fetch', (_url: string, request: RequestInit) => {
    if (request.method === 'GET') return Promise.resolve(Response.json(config()))
    const body = JSON.parse(String(request.body))
    calls.push(body)
    return Promise.resolve(Response.json({ marks: [], revision: body.source === 'shared' ? sharedRevision : 'personal-1' }))
  })
  let applied = 0
  const ai = setupPersonalAi({
    accountId: () => canConfigure ? 'member' : 'guest',
    context: () => ({ id: 'lobby', prompt: '橘猫' }),
    configure: () => assert.fail('shared mode should not require personal settings'),
    applyLocal: () => { applied++ },
    applyOnline: () => assert.fail('lobby preview is local'),
    applied: () => {},
  })
  t.after(ai.close)
  ai.open()
  await setImmediate()
  assert.equal(control('personal-ai-source-field').hidden, true)
  assert.equal(control('personal-ai-source').value, 'shared')
  assert.match(control('personal-ai-disclosure').textContent, /站点共享.*shared\.example\.com/)
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  await setImmediate()
  assert.deepEqual(calls[0], { baseUrl: sharedBaseUrl, source: 'shared', kind: 'sketch', prompt: '橘猫', consent: true })
  sharedRevision = 'shared-2'
  emit('personal-ai-apply', 'click')
  await setImmediate()
  assert.equal(applied, 0)
  assert.equal(control('personal-ai-preview').hidden, true)

  ai.close()
  canConfigure = true
  ai.open()
  await setImmediate()
  assert.equal(control('personal-ai-source-field').hidden, false)
  assert.equal(control('personal-ai-source').value, 'personal')
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  control('personal-ai-source').value = 'shared'
  emit('personal-ai-source', 'input')
  assert.equal(control('personal-ai-consent').checked, false)
  assert.equal(control('personal-ai-generate').disabled, true)
  control('personal-ai-consent').checked = true
  emit('personal-ai-consent', 'change')
  emit('personal-ai-form', 'submit')
  await setImmediate()
  emit('personal-ai-apply', 'click')
  await setImmediate()
  assert.equal(applied, 1)
})

test('administrator saves a shared service without retaining the key in the form', async t => {
  const { control, emit } = browserControls(t)
  const baseUrl = 'https://shared.example.com/v1'
  const writes: unknown[] = []
  let settings = { baseUrl, model: '', hasKey: false, enabled: false, dailyLimit: 50, allowedBaseUrls: [baseUrl], encryptionReady: true }
  t.mock.method(globalThis, 'fetch', (url: string, request: RequestInit) => {
    assert.equal(url, '/api/admin/ai-shared')
    if (request.method === 'PUT') {
      const { baseUrl, model, key, enabled, dailyLimit } = JSON.parse(String(request.body))
      writes.push({ baseUrl, model, key, enabled, dailyLimit })
      settings = { ...settings, baseUrl, model, enabled, dailyLimit, hasKey: key !== null }
    }
    return Promise.resolve(Response.json(settings))
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  setupAdminSharedAi(controller.signal, {})
  control('admin-ai-shared').open = true
  emit('admin-ai-shared', 'toggle')
  await setImmediate()
  control('admin-ai-shared-enabled').checked = true
  control('admin-ai-shared-model').value = 'fixture-model'
  control('admin-ai-shared-key').value = 'fixture-key'
  emit('admin-ai-shared-form', 'submit')
  await setImmediate()
  assert.deepEqual(writes[0], { baseUrl, model: 'fixture-model', key: 'fixture-key', enabled: true, dailyLimit: 50 })
  assert.equal(control('admin-ai-shared-key').value, '')
  assert.equal(control('admin-ai-shared-remove').hidden, false)
  emit('admin-ai-shared-remove', 'click')
  await setImmediate()
  assert.deepEqual(writes[1], { baseUrl, model: 'fixture-model', key: null, enabled: false, dailyLimit: 50 })
  assert.equal(control('admin-ai-shared-remove').hidden, true)
})
