import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { setupAdminUpdate } from '../src/browser/admin-update.js'

class UpdateElement extends EventTarget {
  textContent = ''
  title = ''
  href = ''
  hidden = false
  disabled = false
  open = false
  opened = 0

  removeAttribute(name: string) {
    if (name === 'href') this.href = ''
  }

  showModal() {
    this.open = true
    this.opened++
  }

  close() { this.open = false }
}

test('admin update notices are scoped to the admin view, with one automatic popup per release', async t => {
  const nodes = new Map<string, UpdateElement>()
  const node = (id: string) => {
    let element = nodes.get(id)
    if (!element) {
      element = new UpdateElement()
      nodes.set(id, element)
    }
    return element
  }
  const popup = node('admin-update-dialog')
  const check = node('admin-update-check')
  const details = node('admin-update-details')
  const status = node('admin-update-status')
  const storage = new Map<string, string>()
  let operator: string | undefined = 'admin'
  let path: RequestInfo | URL | undefined
  let signal: AbortSignal | null | undefined
  let resolveResponse: (response: Response) => void = () => undefined
  function replaceGlobal(key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  replaceGlobal('window', { setInterval: () => 1, clearInterval: () => undefined })
  replaceGlobal('document', { getElementById: node, querySelector: () => (popup.open ? popup : null) })
  replaceGlobal('sessionStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) })
  replaceGlobal('fetch', (url: RequestInfo | URL, request?: RequestInit) => {
    path = url
    signal = request?.signal
    return new Promise<Response>(resolve => { resolveResponse = resolve })
  })
  const updates = setupAdminUpdate(() => operator)
  const tag = 'v1.2.3'
  const url = 'https://github.com/raincatlucida/moedoodle/releases/tag/' + tag
  const release = (candidateUrl = url) => Response.json({
    currentVersion: 'v1.0.1', platform: 'docker',
    release: { tag, url: candidateUrl, downloadUrl: `https://github.com/raincatlucida/moedoodle/releases/download/${tag}/moedoodle-${tag}.zip` },
    checkedAt: 1953850800000,
  })

  updates.enter('admin')
  assert.equal(path, '/api/admin/update')
  assert.equal(check.disabled, true)
  resolveResponse(release())
  await setImmediate()
  assert.equal(popup.opened, 1)
  assert.equal(node('admin-update-command').textContent, './update.sh --release v1.2.3')
  assert.equal(node('admin-update-release').href, url)
  assert.equal(details.hidden, false)

  popup.close()
  check.dispatchEvent(new Event('click'))
  await setImmediate()
  resolveResponse(release())
  await setImmediate()
  assert.equal(popup.opened, 1)
  details.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(popup.opened, 2)

  check.dispatchEvent(new Event('click'))
  await setImmediate()
  operator = undefined
  updates.leave()
  assert.equal(signal?.aborted, true)
  resolveResponse(release())
  await setImmediate()
  assert.equal(popup.open, false)
  assert.equal(status.textContent, '')

  operator = 'admin'
  updates.enter('admin')
  resolveResponse(release('https://example.com/unverified'))
  await setImmediate()
  assert.equal(details.hidden, true)
  assert.equal(status.textContent, '暂时无法检查更新')

  check.dispatchEvent(new Event('click'))
  await setImmediate()
  const downloadUrl = `https://github.com/raincatlucida/moedoodle/releases/download/${tag}/moedoodle-${tag}-win.zip`
  resolveResponse(Response.json({ platform: 'windows', currentVersion: '1.2.2', checkedAt: 1953850800000, release: { tag, url, downloadUrl } }))
  await setImmediate()
  assert.equal(node('admin-update-command-box').hidden, true)
  assert.equal(node('admin-update-download').href, downloadUrl)
  assert.match(node('admin-update-instructions').textContent, /Update.cmd/)
  updates.leave()
})
