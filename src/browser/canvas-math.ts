export function clampRatio(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000
}

export function clampView(
  x: number,
  y: number,
  zoom: number,
  boardWidth: number,
  boardHeight: number,
  viewport = { width: boardWidth, height: boardHeight },
): { x: number; y: number } {
  const scale = Math.max(1, zoom)
  const freeX = viewport.width - boardWidth * scale
  const freeY = viewport.height - boardHeight * scale
  return {
    x: freeX >= 0 ? freeX / 2 : Math.max(freeX, Math.min(0, x)),
    y: freeY >= 0 ? freeY / 2 : Math.max(freeY, Math.min(0, y)),
  }
}

export function parseHexColor(color: string): [number, number, number] {
  return [
    Number.parseInt(color.slice(1, 3), 16),
    Number.parseInt(color.slice(3, 5), 16),
    Number.parseInt(color.slice(5, 7), 16),
  ]
}

export function toleranceFloodFill(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  startX: number,
  startY: number,
  color: string,
  opacity: number,
  tolerance = 36,
): { x: number; y: number; width: number; height: number } | undefined {
  if (startX < 0 || startX >= width || startY < 0 || startY >= height) return
  const startOffset = (startY * width + startX) * 4
  const sr = data[startOffset]
  const sg = data[startOffset + 1]
  const sb = data[startOffset + 2]
  const sa = data[startOffset + 3]

  const baseAlpha = sa / 255
  const alpha = opacity + baseAlpha * (1 - opacity)
  if (alpha <= 0) return
  const blend = (channel: number, previous: number) =>
    Math.round((channel * opacity + previous * baseAlpha * (1 - opacity)) / alpha)
  const [cr, cg, cb] = parseHexColor(color)
  const rr = blend(cr, sr)
  const rg = blend(cg, sg)
  const rb = blend(cb, sb)
  const ra = Math.round(alpha * 255)

  if (Math.abs(rr - sr) <= 2 && Math.abs(rg - sg) <= 2 && Math.abs(rb - sb) <= 2 && Math.abs(ra - sa) <= 2) {
    return
  }

  const maxDistSq = tolerance * tolerance * 4
  const visited = new Uint8Array(width * height)

  const matches = (idx: number) => {
    const off = idx * 4
    const dr = data[off] - sr
    const dg = data[off + 1] - sg
    const db = data[off + 2] - sb
    const da = data[off + 3] - sa
    return dr * dr + dg * dg + db * db + da * da <= maxDistSq
  }

  const stack = [startY * width + startX]
  let minX = startX
  let maxX = startX
  let minY = startY
  let maxY = startY
  while (stack.length) {
    const seed = stack.pop()!
    if (visited[seed] || !matches(seed)) continue

    const row = Math.floor(seed / width)
    const rowStart = row * width
    const rowEnd = rowStart + width - 1
    let left = seed
    while (left > rowStart && !visited[left - 1] && matches(left - 1)) left--
    let right = seed
    while (right < rowEnd && !visited[right + 1] && matches(right + 1)) right++
    minX = Math.min(minX, left - rowStart)
    maxX = Math.max(maxX, right - rowStart)
    minY = Math.min(minY, row)
    maxY = Math.max(maxY, row)

    let above = false
    let below = false
    for (let pixel = left; pixel <= right; pixel++) {
      visited[pixel] = 1
      const off = pixel * 4
      data[off] = rr
      data[off + 1] = rg
      data[off + 2] = rb
      data[off + 3] = ra

      const matchAbove = pixel >= width && !visited[pixel - width] && matches(pixel - width)
      if (matchAbove && !above) stack.push(pixel - width)
      above = matchAbove

      const matchBelow = pixel < width * height - width && !visited[pixel + width] && matches(pixel + width)
      if (matchBelow && !below) stack.push(pixel + width)
      below = matchBelow
    }
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}
