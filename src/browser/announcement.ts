function appendInline(parent: HTMLElement, value: string) {
  const pattern = /\[([^\]]+)\]\(([^\s()]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`/g
  let cursor = 0
  for (const match of value.matchAll(pattern)) {
    parent.append(value.slice(cursor, match.index))
    cursor = match.index + match[0].length
    if (match[1]) {
      try {
        const address = new URL(match[2], location.origin)
        if (!['https:', 'http:'].includes(address.protocol)) throw new Error('unsupported link')
        const link = document.createElement('a')
        link.href = address.href
        link.rel = 'noopener noreferrer'
        link.textContent = match[1]
        parent.append(link)
      } catch { parent.append(match[0]) }
    } else {
      const element = document.createElement(match[3] ? 'strong' : match[4] ? 'em' : 'code')
      element.textContent = match[3] ?? match[4] ?? match[5]
      parent.append(element)
    }
  }
  parent.append(value.slice(cursor))
}

export function renderAnnouncement(container: HTMLElement, value: string) {
  container.replaceChildren()
  let list: HTMLUListElement | undefined
  for (const line of value.split(/\r?\n/)) {
    const item = /^\s*[-*]\s+(.+)$/.exec(line)
    if (item) {
      if (!list) {
        list = document.createElement('ul')
        container.append(list)
      }
      const row = document.createElement('li')
      appendInline(row, item[1])
      list.append(row)
      continue
    }
    list = undefined
    if (!line.trim()) continue
    if (/^\s*---+\s*$/.test(line)) { container.append(document.createElement('hr')); continue }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line)
    const quoted = /^>\s?(.*)$/.exec(line)
    const block = document.createElement(heading ? 'h' + (heading[1].length + 1) : quoted ? 'blockquote' : 'p')
    appendInline(block, heading?.[2] ?? quoted?.[1] ?? line)
    container.append(block)
  }
}
