import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sketchDrawing } from '../src/host/plugins/ai/sketch.js'

const config = { key: 'fixture-key', model: 'fixture-model' }
const remote = { provider: 'openai', style: 'coach' } as const

function modelReport(value: unknown) {
  return Response.json({
    status: 'completed',
    output: [
      { type: 'reasoning' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(value) }] },
    ],
  })
}

test('local AI sketch provides distinct, bounded subject outlines with no network access', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail('local mode opened a connection'))
  const cat = await sketchDrawing({ provider: 'local', style: 'coach' }, '一只猫', config)
  const tree = await sketchDrawing({ provider: 'local', style: 'brief' }, '一棵树', config)
  assert.equal(cat.mode, 'local')
  assert.notDeepEqual(cat.strokes, tree.strokes)
  for (const { strokes } of [cat, tree]) {
    assert(strokes.length > 0 && strokes.length <= 32)
    for (const stroke of strokes) {
      assert(stroke.length >= 2 && stroke.length <= 64)
      assert(stroke.flat().every(value => value >= 0 && value <= 1))
    }
  }
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('OpenAI sketch sends only subject and style to the fixed endpoint and reads text output', async t => {
  const strokes = [[[.1, .2], [.2, .3]]]
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => modelReport({ strokes }))
  assert.deepEqual(await sketchDrawing(remote, '一座美丽的小屋', config), { mode: 'openai', strokes })
  const [url, request] = fetchMock.mock.calls[0].arguments as unknown as [string, RequestInit]
  const body = JSON.parse(String(request.body))
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(request.redirect, 'error')
  assert.equal(request.method, 'POST')
  assert.equal(body.store, false)
  assert.equal(body.model, config.model)
  assert.deepEqual(JSON.parse(body.input), { subject: '一座美丽的小屋', detail: 'coach' })
  assert.equal(body.tools, undefined)
  assert(!String(request.body).includes(config.key))
})

test('out-of-range and oversized model answers fall back, and cancellation propagates', async t => {
  const results = [modelReport({ strokes: [[[.1, .2], [1.01, .3]]] }), new Response(' '.repeat(100_000)), new Response('', { status: 503 })]
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_, init?: RequestInit) => {
    const result = results.shift()
    if (result) return result
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await sketchDrawing(remote, '猫', config)).mode, 'fallback')
  }
  assert.equal((await sketchDrawing(remote, '猫')).mode, 'fallback')
  const controller = new AbortController()
  const request = sketchDrawing(remote, '猫', config, controller.signal)
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  assert.equal(fetchMock.mock.callCount(), 4)
})
