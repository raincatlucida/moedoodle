import assert from 'node:assert/strict'
import test from 'node:test'
import { clampRatio, clampView, toleranceFloodFill } from '../src/browser/canvas-math.js'

test('clamps normalized coordinates and view pan bounds', () => {
  assert.equal(clampRatio(-0.2), 0)
  assert.equal(clampRatio(1.4), 1)
  assert.equal(clampRatio(0.123456), 0.1235)

  assert.deepEqual(clampView(50, -50, 1, 800, 600), { x: 0, y: 0 })
  assert.deepEqual(clampView(40, 20, 2, 800, 600), { x: 0, y: 0 })
  assert.deepEqual(clampView(-1000, -800, 2, 800, 600), { x: -800, y: -600 })
  assert.deepEqual(clampView(-240, -180, 2, 800, 600), { x: -240, y: -180 })
})

test('toleranceFloodFill fills anti-aliased fringe without leaking across dark border', () => {
  const width = 5
  const height = 5
  const data = new Uint8ClampedArray(width * height * 4)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4
      const isBorder = x === 2
      const isFringe = x === 1 && y === 2
      const value = isBorder ? 20 : isFringe ? 240 : 255
      data[off] = value
      data[off + 1] = value
      data[off + 2] = value
      data[off + 3] = 255
    }
  }

  const changed = toleranceFloodFill(data, width, height, 0, 0, '#305dba', 1)
  assert.equal(changed, true)

  const leftOff = (2 * width + 1) * 4
  assert.deepEqual([data[leftOff], data[leftOff + 1], data[leftOff + 2]], [0x30, 0x5d, 0xba])

  const borderOff = (2 * width + 2) * 4
  assert.deepEqual([data[borderOff], data[borderOff + 1], data[borderOff + 2]], [20, 20, 20])

  const rightOff = (2 * width + 3) * 4
  assert.deepEqual([data[rightOff], data[rightOff + 1], data[rightOff + 2]], [255, 255, 255])
})

import { brushes } from '../src/shared/protocol.js'
import { penSchema } from '../src/shared/validation.js'
import { brushWidths } from '../src/browser/brushes.js'

test('all brushes are registered in protocol, validation schema, and brushWidths', () => {
  for (const name of Object.keys(brushes)) {
    assert.equal(typeof brushWidths[name as keyof typeof brushes], 'number')
    const parsed = penSchema.safeParse({ brush: name, color: '#152633', width: 8 })
    assert.equal(parsed.success, true, `penSchema should accept brush "${name}"`)
  }
})
