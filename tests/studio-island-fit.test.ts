import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeChatPanelShiftX, resizeStudioCard, shouldChatExpandUpward } from '../src/browser/studio-layout.js'

test('island panels respect asymmetric visual viewport safe areas', () => {
  assert.equal(computeChatPanelShiftX({ left: 20, width: 180 }, 180, 320, 8, { left: 44, right: 16 }), 24)
  assert.equal(computeChatPanelShiftX({ left: 145, width: 160 }, 160, 320, 8, { left: 16, right: 44 }), -29)
  assert.equal(shouldChatExpandUpward({ top: 190, bottom: 235 }, 440, 250, 12, { bottom: 40 }), true)
})

test('resizing a floating island leaves enough room for the physical screen edges', () => {
  assert.deepEqual(resizeStudioCard({ x: 50, y: 35, width: 180, height: 64 }, { x: 200, y: 200 },
    { width: 320, height: 240 }, { width: 162, height: 32 }, { right: 28, bottom: 20 }),
  { x: 50, y: 35, width: 234, height: 177 })
})
