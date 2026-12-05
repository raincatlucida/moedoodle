import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { setupMinigameUi } from '../src/browser/minigames.js'
import { reviewAccountHeader } from '../src/shared/review-posts.js'

class Control extends EventTarget {
  children: Control[] = []
  attributes = new Map<string, string>()
  value = ''
  textContent = ''
  checked = false
  disabled = false
  hidden = false

  get childElementCount() { return this.children.length }
  add(node: Control) { this.append(node) }
  append(...nodes: Control[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: Control[]) { this.children = nodes }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
}

test('minigame history retains date and favorite filters through paging and pin changes', async t => {
  const nodes = new Map<string, Control>()
  function control(id: string) {
    let node = nodes.get(id)
    if (!node) {
      node = new Control()
      nodes.set(id, node)
    }
    return node
  }
  const create = () => new Control()
  for (const [key, value] of [
    ['document', { getElementById: control, createElement: create, activeElement: null }],
    ['Option', class extends Control {}],
  ] as const) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before)
      else Reflect.deleteProperty(globalThis, key)
    })
  }

  const query: URLSearchParams[] = []
  const older = { id: 'older', title: '较早回放', mode: 'duet', createdAt: 1, stepCount: 3, favorite: false }
  const newer = { ...older, id: 'newer', title: '最近回放', createdAt: 2 }
  t.mock.method(globalThis, 'fetch', (path: string, request: RequestInit) => {
    if (request.method === 'PATCH') {
      assert.equal(path, '/api/minigame-replays/older/favorite')
      assert.equal(new Headers(request.headers).get(reviewAccountHeader), 'fixture-owner')
      older.favorite = JSON.parse(String(request.body)).favorite
      return Promise.resolve(Response.json({ favorite: older.favorite }))
    }
    const parameters = new URL(path, 'https://example.test').searchParams
    query.push(parameters)
    const offset = Number(parameters.get('offset'))
    if (parameters.get('favorite') === 'only') {
      return Promise.resolve(Response.json({ replays: older.favorite ? [older] : [], total: Number(older.favorite), hasMore: false }))
    }
    const rows = older.favorite ? [older, newer] : [newer, older]
    return Promise.resolve(Response.json({ replays: rows.slice(offset, offset + 1), total: 2, hasMore: offset === 0 }))
  })
  const ui = setupMinigameUi({
    accountId: () => 'fixture-owner', viewingHistory: () => true, viewingStudio: () => false,
    openRoom() {}, send: () => true, finishStroke() {}, notice() {},
  })
  control('review-source').value = 'minigames'
  control('review-period').value = 'week'
  control('review-search').value = '回放'
  control('minigame-history-mode').value = 'duet'
  await ui.loadHistory()
  await ui.loadHistory(false)
  assert.deepEqual([...query[1]], [
    ['offset', '1'], ['limit', '24'], ['period', 'week'], ['favorite', 'all'], ['q', '回放'], ['mode', 'duet'],
  ])

  const list = control('minigame-history-list')
  const favorite = list.children[1].children[1].children[1]
  assert.equal(favorite.textContent, '收藏并置顶')
  favorite.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(older.favorite, true)
  assert.equal(list.children[0].children[0].children[0].textContent, older.title)
  assert.equal(list.children[0].children[1].children[1].attributes.get('aria-pressed'), 'true')
  control('review-favorites').checked = true
  await ui.loadHistory()
  assert.equal(query.at(-1)?.get('favorite'), 'only')
  assert.equal(query.at(-1)?.get('period'), 'week')
  assert.equal(list.childElementCount, 1)
  ui.hideHistory()
})
