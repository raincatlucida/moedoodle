import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { renderAdminPluginCenter } from '../src/browser/admin-plugin-center.js'
import type { PluginCenterCatalog, PluginCenterEntry } from '../src/shared/plugin-center.js'

class Element extends EventTarget {
  children: Element[] = []
  parent?: Element
  dataset: Record<string, string> = {}
  textContent = ''
  value = ''
  hidden = false
  disabled = false
  open = false
  tag = ''
  setAttribute() {}
  focus() {}
  reset() {}
  querySelectorAll() { return [] }
  get lastElementChild() { return this.children.at(-1) }
  append(...items: (Element | string)[]) {
    for (const item of items) if (typeof item !== 'string') this.insertBefore(item, null)
  }
  insertBefore(item: Element, before: Element | null) {
    if (item === before) return
    item.remove()
    const index = before ? this.children.indexOf(before) : this.children.length
    this.children.splice(index, 0, item)
    item.parent = this
  }
  remove() {
    if (!this.parent) return
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = undefined
  }
  replaceWith(other: Element) {
    this.parent?.insertBefore(other, this)
    this.remove()
  }
  replaceChildren(...items: Element[]) {
    for (const child of [...this.children]) child.remove()
    this.append(...items)
  }
}

function replaceGlobal(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  })
}

test('plugin center preserves unaffected cards when a plugin switch changes', async t => {
  const nodes = new Map<string, Element>()
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Element())
    return nodes.get(id)!
  }
  let cardsCreated = 0
  replaceGlobal(t, 'document', {
    getElementById: node,
    createElement(tag: string) {
      if (tag === 'li') cardsCreated++
      const element = new Element()
      element.tag = tag
      return element
    },
  })
  replaceGlobal(t, 'Option', class extends Element {
    constructor(text: string, value: string) { super(); this.textContent = text; this.value = value }
  })
  const plugins: PluginCenterEntry[] = Array.from({ length: 72 }, (_, index) => ({
    id: 'sample-' + index, name: '验收插件 ' + index, kind: (['audio', 'game', 'tool'] as const)[index % 3],
    origin: 'installed', version: '1.0.0', enabled: false, capabilities: ['验收能力'],
  }))
  let catalog: PluginCenterCatalog = { plugins, audio: { defaultTrackId: '', tracks: [] }, appearance: { defaultPluginId: null }, activity: [] }
  t.mock.method(globalThis, 'fetch', (url: string, request: RequestInit) => {
    if (request.method === 'PATCH') {
      catalog = { ...catalog, plugins: catalog.plugins.map((plugin, index) => index === 36 ? { ...plugin, enabled: true } : plugin) }
    }
    if (request.method === 'POST' && url.endsWith('/plugin-center/github')) {
      assert.deepEqual(JSON.parse(String(request.body)), {
        kind: 'audio', repository: 'owner/plugins', assetName: 'audio.zip', pluginId: 'sample-36',
      })
      catalog = { ...catalog, plugins: catalog.plugins.map((plugin, index) => index === 36 ? {
        ...plugin, releaseSource: { repository: 'owner/plugins', assetName: 'audio.zip', tag: 'v1.0.0' },
      } : plugin) }
    }
    if (request.method === 'POST' && url.endsWith('/audio/installed/sample-36/github')) {
      catalog = { ...catalog, plugins: catalog.plugins.map((plugin, index) => index === 36 && plugin.releaseSource ? {
        ...plugin, version: '1.1.0', releaseSource: { ...plugin.releaseSource, tag: 'v1.1.0' },
      } : plugin) }
    }
    return Promise.resolve(Response.json(catalog))
  })
  await renderAdminPluginCenter(new AbortController().signal, 'fixture-admin')
  const list = node('admin-plugin-list')
  const unchanged = list.children[0]
  const target = list.children[36]
  const controls = target.children.at(-1)!
  cardsCreated = 0
  controls.children[0].dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(node('admin-plugin-status').textContent, '已启用「验收插件 36」。')
  assert.equal(cardsCreated, 1, 'a toggle should only recreate its own card')
  assert.equal(list.children[0], unchanged)
  assert.equal(list.children[36].children.at(-1)?.children[0].textContent, '停用')

  node('admin-plugin-github-kind').value = 'audio'
  node('admin-plugin-github-kind').dispatchEvent(new Event('change'))
  node('admin-plugin-github-target').value = 'sample-36'
  node('admin-plugin-github-repo').value = 'owner/plugins'
  node('admin-plugin-github-asset').value = 'audio.zip'
  node('admin-plugin-github').dispatchEvent(new Event('submit', { cancelable: true }))
  await setImmediate()
  assert.equal(node('admin-plugin-status').textContent, '已保存「验收插件 36」的 GitHub 来源，当前版本无需更新。')
  const update = list.children[36].children.at(-1)?.children.find(control => control.textContent === '从 GitHub 更新')
  assert(update)
  assert.equal(list.children[0], unchanged)
  update.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(node('admin-plugin-status').textContent, '「验收插件 36」已更新至 1.1.0。')
})
