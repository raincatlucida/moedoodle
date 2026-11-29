import { brushes, type BrushKind } from '../shared/protocol.js'
import { brushIcon, defaultPalette, type DrawingToolsController } from './drawing-tools.js'

const shortcutLabels = {
  brush: '当前笔刷',
  color: '当前色',
  previousColor: '上个颜色',
  pinnedBrush: '固定笔刷',
  pinnedColor: '固定颜色',
}
type ShortcutItem = keyof typeof shortcutLabels

export interface StudioShortcuts {
  order: ShortcutItem[]
  pinnedBrush?: BrushKind
  pinnedColor?: string
}

export function defaultStudioShortcuts(): StudioShortcuts {
  return { order: ['brush', 'color', 'previousColor'] }
}

export function parseStudioShortcuts(raw: unknown): StudioShortcuts {
  const result = defaultStudioShortcuts()
  if (raw === null || typeof raw !== 'object') return result
  const { order, pinnedBrush, pinnedColor } = raw as Record<string, unknown>
  if (typeof pinnedBrush === 'string' && Object.hasOwn(brushes, pinnedBrush)) {
    result.pinnedBrush = pinnedBrush as BrushKind
    result.order.push('pinnedBrush')
  }
  if (typeof pinnedColor === 'string' && /^#[\da-f]{6}$/i.test(pinnedColor)) {
    result.pinnedColor = pinnedColor.toLowerCase()
    result.order.push('pinnedColor')
  }
  if (Array.isArray(order)) {
    const allowed = result.order
    result.order = [...new Set([
      ...order.filter((item): item is ShortcutItem => allowed.includes(item)),
      ...allowed,
    ])]
  }
  return result
}

export function renderShortcutEditor(
  container: HTMLElement,
  config: StudioShortcuts,
  onChange: (config: StudioShortcuts) => void,
) {
  function update(changes: Partial<StudioShortcuts>, focus: string) {
    const next = parseStudioShortcuts({ ...config, ...changes })
    onChange(next)
    renderShortcutEditor(container, next, onChange)
    for (const control of container.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, select, input')) {
      if (control.dataset.shortcutFocus !== focus || control.disabled) continue
      control.focus({ preventScroll: true })
      break
    }
  }

  const ordered = document.createElement('ol')
  ordered.className = 'shortcut-editor-order'
  config.order.forEach((item, index) => {
    const row = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = shortcutLabels[item]
    row.append(label)
    for (const [offset, direction, glyph] of [[-1, '上移', '↑'], [1, '下移', '↓']] as const) {
      const move = document.createElement('button')
      const nextIndex = index + offset
      move.type = 'button'
      move.className = 'quiet compact-btn'
      move.dataset.shortcutFocus = item
      move.textContent = glyph
      move.disabled = nextIndex < 0 || nextIndex >= config.order.length
      move.setAttribute('aria-label', direction + shortcutLabels[item])
      move.addEventListener('click', () => {
        const order = config.order.slice()
        ;[order[index], order[nextIndex]] = [order[nextIndex], order[index]]
        update({ order }, item)
      })
      row.append(move)
    }
    ordered.append(row)
  })

  const pins = document.createElement('div')
  pins.className = 'shortcut-editor-pins'
  const brushLabel = document.createElement('label')
  const brush = document.createElement('select')
  brush.dataset.shortcutFocus = 'brush-select'
  brush.add(new Option('无', ''))
  for (const [kind, label] of Object.entries(brushes)) brush.add(new Option(label, kind))
  brush.value = config.pinnedBrush ?? ''
  brush.addEventListener('change', () => {
    update({ pinnedBrush: brush.value ? brush.value as BrushKind : undefined }, 'brush-select')
  })
  brushLabel.append('固定笔刷', brush)

  const colorLabel = document.createElement('label')
  const addColor = document.createElement('input')
  addColor.type = 'checkbox'
  addColor.dataset.shortcutFocus = 'pin-color'
  addColor.checked = config.pinnedColor !== undefined
  addColor.addEventListener('change', () => {
    update({ pinnedColor: addColor.checked ? defaultPalette[0] : undefined }, 'pin-color')
  })
  colorLabel.append(addColor, '固定颜色')
  const color = document.createElement('input')
  color.type = 'color'
  color.setAttribute('aria-label', '选择固定颜色')
  color.dataset.shortcutFocus = 'pinned-color-value'
  color.value = config.pinnedColor ?? defaultPalette[0]
  color.disabled = !addColor.checked
  color.addEventListener('change', () => update({ pinnedColor: color.value }, 'pinned-color-value'))
  pins.append(brushLabel, colorLabel, color)
  container.replaceChildren(ordered, pins)
}

export function setupStudioShortcuts(tools: DrawingToolsController, canvas: HTMLCanvasElement) {
  const shortcuts = document.getElementById('mobile-pen-tools')!
  const panel = document.getElementById('studio-shortcut-panel')!
  const content = document.getElementById('studio-shortcut-content')!
  const title = document.getElementById('studio-shortcut-title')!
  const dismiss = panel.querySelector<HTMLButtonElement>('.studio-shortcut-close')!
  const buttons = new Map<ShortcutItem, HTMLButtonElement>()
  let config = defaultStudioShortcuts()
  let enabled = false
  let current: { kind: 'brush' | 'color'; anchor: HTMLButtonElement; restore: () => void } | undefined

  function close(restoreFocus = false) {
    if (!current) return
    const { anchor, restore } = current
    current = undefined
    panel.hidden = true
    restore()
    anchor.setAttribute('aria-expanded', 'false')
    if (restoreFocus && !anchor.disabled && anchor.getClientRects().length) anchor.focus({ preventScroll: true })
  }

  function position() {
    if (!current) return
    const anchor = current.anchor.getBoundingClientRect()
    const viewport = window.visualViewport
    const margin = 8
    const left = (viewport?.offsetLeft ?? 0) + margin
    const top = (viewport?.offsetTop ?? 0) + margin
    const width = (viewport?.width ?? window.innerWidth) - 2 * margin
    const bottom = top + (viewport?.height ?? window.innerHeight) - 2 * margin
    const above = anchor.top - top - margin
    const below = bottom - anchor.bottom - margin
    const openingUp = above >= Math.min(panel.scrollHeight, 380) || above > below
    panel.style.maxWidth = Math.max(0, width) + 'px'
    panel.style.maxHeight = Math.max(0, openingUp ? above : below) + 'px'
    panel.style.left = Math.max(left, Math.min(anchor.left + (anchor.width - panel.offsetWidth) / 2,
      left + width - panel.offsetWidth)) + 'px'
    panel.style.top = openingUp ? 'auto' : anchor.bottom + margin + 'px'
    panel.style.bottom = openingUp ? window.innerHeight - anchor.top + margin + 'px' : 'auto'
  }

  function open(kind: 'brush' | 'color', anchor: HTMLButtonElement) {
    const wasOpen = current?.kind === kind
    close()
    if (wasOpen) return
    title.textContent = kind === 'brush' ? '笔刷细则' : '快捷选色'
    panel.hidden = false
    current = { kind, anchor, restore: tools.mountShortcutTools(kind, content) }
    anchor.setAttribute('aria-expanded', 'true')
    position()
    dismiss.focus({ preventScroll: true })
  }

  function sync() {
    const pen = tools.getPen()
    for (const [item, value] of [
      ['brush', pen.brush], ['pinnedBrush', config.pinnedBrush],
    ] as const) {
      const control = buttons.get(item)!
      if (value && control.dataset.brush !== value) {
        control.dataset.brush = value
        control.innerHTML = brushIcon(value)
      }
      const label = value ? shortcutLabels[item] + ' · ' + brushes[value] : shortcutLabels[item]
      control.setAttribute('aria-label', label)
      control.title = label
      control.disabled = !enabled || !value
      if (item === 'pinnedBrush') control.setAttribute('aria-pressed', String(pen.brush === value))
    }
    for (const [item, value] of [
      ['color', pen.color], ['previousColor', tools.getPreviousColor()], ['pinnedColor', config.pinnedColor],
    ] as const) {
      const control = buttons.get(item)!
      control.style.setProperty('--shortcut-swatch', value ?? 'transparent')
      const label = value ? shortcutLabels[item] + ' · ' + value : shortcutLabels[item]
      control.setAttribute('aria-label', label)
      control.title = label
      control.disabled = !enabled || !value
      if (item === 'pinnedColor') control.setAttribute('aria-pressed', String(pen.color === value))
    }
  }

  for (const item of Object.keys(shortcutLabels) as ShortcutItem[]) {
    const button = document.createElement('button')
    button.type = 'button'
    button.id = 'studio-shortcut-' + item
    button.className = 'quiet studio-icon-button'
    button.dataset.shortcut = item
    if (item === 'brush' || item === 'color') {
      button.setAttribute('aria-controls', panel.id)
      button.setAttribute('aria-expanded', 'false')
      button.addEventListener('click', () => open(item, button))
    } else {
      button.addEventListener('click', () => {
        close()
        if (item === 'pinnedBrush' && config.pinnedBrush) tools.selectBrush(config.pinnedBrush)
        if (item === 'pinnedColor' && config.pinnedColor) tools.selectColor(config.pinnedColor)
        if (item === 'previousColor') {
          const previous = tools.getPreviousColor()
          if (previous) tools.selectColor(previous)
        }
      })
    }
    if (item === 'color' || item === 'previousColor' || item === 'pinnedColor') button.classList.add('shortcut-color')
    buttons.set(item, button)
  }

  dismiss.addEventListener('click', () => close(true))
  content.addEventListener('click', event => {
    if (current?.kind === 'color' && (event.target as Element).closest('#quick-palette button:not(:disabled)')) close(true)
  })
  document.addEventListener('pointerdown', event => {
    const target = event.target as Node
    if (current && !panel.contains(target) && !shortcuts.contains(target)) close()
  }, true)
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !current) return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }, true)
  window.addEventListener('resize', position)
  window.visualViewport?.addEventListener('resize', position)
  canvas.addEventListener('penchange', sync)

  function setConfig(next: StudioShortcuts) {
    close()
    config = next
    shortcuts.replaceChildren(...config.order.map(item => buttons.get(item)!))
    sync()
  }
  setConfig(config)
  return {
    close,
    setConfig,
    setEnabled(next: boolean) {
      if (enabled === next) return
      enabled = next
      if (!enabled) close()
      sync()
    },
  }
}
