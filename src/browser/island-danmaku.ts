import type { ChatLine } from '../shared/protocol.js'

const maxQueuedLines = 8

export function createDanmakuTrack(
  track: HTMLElement,
  options: { isBlocked: (id: string) => boolean; reducedMotion: () => boolean; animationSpeed: () => number },
) {
  const queue: ChatLine[] = []
  let author: string | undefined
  let timer: number | undefined

  function clearCurrent() {
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
    author = undefined
    track.replaceChildren()
  }

  function advance() {
    if (timer !== undefined) return
    let line = queue.shift()
    while (line && (!line.from || options.isBlocked(line.from))) line = queue.shift()
    if (!line?.from) return

    author = line.from
    const item = document.createElement('li')
    const name = document.createElement('strong')
    name.textContent = line.name
    item.append(name, document.createTextNode(line.text))
    track.replaceChildren(item)
    const width = track.clientWidth
    const distance = width + item.scrollWidth
    const roll = width > 0 && !options.reducedMotion()
    const duration = roll ? Math.max(3000, Math.min(16000, distance * 10 / options.animationSpeed())) : 3500
    if (roll) {
      item.style.setProperty('--danmaku-track-width', `${width}px`)
      item.style.setProperty('--danmaku-duration', `${duration}ms`)
      item.classList.add('is-rolling')
    }
    timer = window.setTimeout(() => {
      clearCurrent()
      advance()
    }, duration)
  }

  return {
    push(line: ChatLine) {
      if (!line.from || options.isBlocked(line.from)) return
      if (queue.length === maxQueuedLines) queue.shift()
      queue.push(line)
      advance()
    },
    removeAuthor(id: string) {
      for (let index = queue.length - 1; index >= 0; index--) {
        if (queue[index].from === id) queue.splice(index, 1)
      }
      if (author === id) {
        clearCurrent()
        advance()
      }
    },
    clear() {
      queue.length = 0
      clearCurrent()
    },
  }
}
