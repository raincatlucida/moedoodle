import { legacyBrush } from '../shared/legacy-strokes.js'
import { brushes, type Pen } from '../shared/protocol.js'
import { drawStroke, penInkOpacity } from './brushes.js'
import type { DrawingCanvas } from './canvas.js'

type BrushOptions = Pick<Pen, 'width' | 'smoothing' | 'strength'> & { opacity: number; pressure: boolean }
interface Settings {
  brush?: Pen['brush']
  color?: string
  palette: string[]
  recentColors: string[]
  paletteVersion?: number
  shortcuts: boolean
  options: Partial<Record<Pen['brush'], BrushOptions>>
}

const storageKey = 'moew-drawing-tools'
const colorPattern = /^#[0-9a-f]{6}$/i
const recentColorLabels = ['上个颜色', '上上个颜色']
export const defaultPalette = [
  '#152633', '#4b5563', '#9ca3af', '#ffffff',
  '#d84543', '#f4943c', '#f1cb47', '#84cc16',
  '#379355', '#14b8a6', '#2783be', '#3b82f6',
  '#6366f1', '#7652a8', '#ec4899', '#8b5a2b',
] as const

const defaultPaletteSet = new Set(defaultPalette.map(color => color.toLowerCase()))

function normalizeHexColor(color: string): string | null {
  const trimmed = color.trim().toLowerCase()
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`
  }
  return null
}

export function isDefaultPaletteColor(color: string): boolean {
  const normalized = normalizeHexColor(color)
  return normalized !== null && defaultPaletteSet.has(normalized)
}
const brushDefaults: Record<Pen['brush'], BrushOptions> = {
  round: { width: 7, opacity: 1, pressure: true },
  pencil: { width: 6, opacity: 0.65, pressure: true },
  marker: { width: 7, opacity: 0.78, pressure: true },
  watercolor: { width: 7, opacity: 0.72, pressure: true },
  spray: { width: 7, opacity: 0.85, pressure: true },
  glow: { width: 10, opacity: 0.9, pressure: true },
  fine: { width: 5, opacity: 1, pressure: true },
  crayon: { width: 9, opacity: 0.9, pressure: true },
  calligraphy: { width: 10, opacity: 1, pressure: true },
  pixel: { width: 10, opacity: 1, pressure: false },
  fountain: { width: 7, opacity: 1, pressure: true },
  eraser: { width: 16, opacity: 1, pressure: true },
  fill: { width: 1, opacity: 1, pressure: false },
}

const brushSvgs: Record<Pen['brush'], string> = {
  round: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="currentColor" stroke="none"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l4.5-1 10-10-3.5-3.5-10 10L4 20z"/><path d="M13.5 6.5l3.5 3.5"/></svg>',
  marker: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19l3-1 9.5-9.5-2-2L6 16l-1 3z"/><path d="M15.5 6.5l2.5-2.5 2 2-2.5 2.5"/></svg>',
  watercolor: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5C9 8 6.5 11.2 6.5 14.5a5.5 5.5 0 0 0 11 0C17.5 11.2 15 8 12 3.5z"/></svg>',
  spray: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7" cy="7" r="1.1" fill="currentColor" stroke="none"/><circle cx="12" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="16" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="11" r="1.3" fill="currentColor" stroke="none"/><circle cx="14" cy="13" r="1.2" fill="currentColor" stroke="none"/><circle cx="7" cy="16" r="1.1" fill="currentColor" stroke="none"/><circle cx="12" cy="17" r="1.3" fill="currentColor" stroke="none"/><circle cx="17" cy="16" r="1" fill="currentColor" stroke="none"/></svg>',
  glow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4L12 3z"/></svg>',
  fine: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19L19 5"/><circle cx="5" cy="19" r="1.2" fill="currentColor" stroke="none"/></svg>',
  crayon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l2-6 9.5-9.5 4 4L10 18l-6 2z"/><path d="M13.5 6.5l4 4"/></svg>',
  calligraphy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 4c-4.5 1-8.5 5-11 10l-3 5 5-3c5-2.5 9-6.5 10-11z"/></svg>',
  pixel: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="6"/><rect x="10" y="10" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/></svg>',
  fountain: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16.5 3.5 4 4-4 4-4-4 4-4zM13.2 8.2 7 10l-3.5 10.5L14 17l1.8-6.2M3.5 20.5l6.2-6.2"/><circle cx="11" cy="13" r="1"/></svg>',
  eraser: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 19h12"/><path d="M4.5 14.5l7.5-7.5 5.5 5.5-5 5H7l-2.5-3z"/></svg>',
  fill: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l7-7 6 6-7 7-6-6z"/><path d="M18.5 14.5s2 2.2 2 3.5a2 2 0 1 1-4 0c0-1.3 2-3.5 2-3.5z"/></svg>',
}

export function brushIcon(kind: Pen['brush']): string {
  return brushSvgs[kind]
}

const toolSvgs = {
  pick: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5l5 5-9.5 9.5H5v-4.5L14 5z"/><path d="M12 7l5 5"/></svg>',
  undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14l-5-5 5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  redo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>',
}

function readLegacySettings(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem('moewdoodle_settings_v1') ?? 'null')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

export function legacyDrawingPreference(key: string): string | null {
  const legacy = readLegacySettings()
  if (key === 'moew-theme') {
    const dark = legacy.darkMode ?? legacy.dark_mode
    return typeof dark === 'boolean' ? (dark ? 'dark' : 'light') : null
  }
  if (key === 'moew-sound') return typeof legacy.soundEnabled === 'boolean' ? (legacy.soundEnabled ? 'on' : 'off') : null
  if (key === 'moew-reduce-motion') return typeof legacy.reduceMotion === 'boolean' ? (legacy.reduceMotion ? 'on' : 'off') : null
  if (key === 'moew-pen-only') return typeof legacy.stylusOnly === 'boolean' ? (legacy.stylusOnly ? 'on' : 'off') : null
  if (key === 'moew-display-name' && typeof legacy.displayName === 'string') return legacy.displayName.trim() || null
  return null
}

function readSettings(): Settings {
  const initial: Settings = { palette: defaultPalette.slice(), recentColors: [], paletteVersion: 2, shortcuts: true, options: {} }
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<Settings> | null
    if (!parsed || typeof parsed !== 'object') {
      const legacy = readLegacySettings()
      if (typeof legacy.brushStyleId === 'number' || typeof legacy.brushWidth === 'number') {
        initial.brush = legacyBrush(legacy.brushStyleId)
        const brush = initial.brush
        const width = typeof legacy.brushWidth === 'number' && Number.isFinite(legacy.brushWidth) ?
          Math.max(2, Math.min(32, Math.round(legacy.brushWidth))) : brushDefaults[brush].width
        initial.options[brush] = { ...brushDefaults[brush], width, smoothing: 0.65 }
      }
      return initial
    }
    if (typeof parsed.brush === 'string' && Object.hasOwn(brushes, parsed.brush)) initial.brush = parsed.brush
    if (typeof parsed.color === 'string' && colorPattern.test(parsed.color)) initial.color = parsed.color.toLowerCase()
    if (typeof parsed.shortcuts === 'boolean') initial.shortcuts = parsed.shortcuts
    if (Array.isArray(parsed.palette)) {
      const clean = parsed.palette.filter(color => typeof color === 'string' && colorPattern.test(color)).slice(0, 24)
      const merged: string[] = [...defaultPalette]
      for (const c of clean) {
        if (!merged.some(m => m.toLowerCase() === c.toLowerCase())) merged.push(c)
      }
      initial.palette = merged.slice(0, 24)
    }
    if (Array.isArray(parsed.recentColors)) {
      const recentColors = new Set<string>()
      for (const value of parsed.recentColors) {
        if (typeof value !== 'string' || !colorPattern.test(value)) continue
        const swatch = value.toLowerCase()
        if (swatch !== initial.color) recentColors.add(swatch)
        if (recentColors.size === recentColorLabels.length) break
      }
      initial.recentColors = [...recentColors]
    }
    for (const name of Object.keys(brushes) as Pen['brush'][]) {
      const options = parsed.options?.[name]
      if (!options) continue
      const defaults = brushDefaults[name]
      initial.options[name] = {
        width: Number.isInteger(options.width) && options.width >= 1 && options.width <= 80 ? options.width : defaults.width,
        opacity: typeof options.opacity === 'number' && options.opacity >= 0.05 && options.opacity <= 1 ? options.opacity : defaults.opacity,
        pressure: typeof options.pressure === 'boolean' ? options.pressure : defaults.pressure,
        smoothing: typeof options.smoothing === 'number' && options.smoothing >= 0 && options.smoothing <= 1 ? options.smoothing : 1,
        strength: typeof options.strength === 'number' && options.strength >= 0 && options.strength <= 1 ? options.strength : 1,
      }
    }
  } catch { /* 浏览器可能禁用存储。 */ }
  return initial
}

export function setupDrawingTools(painter: DrawingCanvas, canvas: HTMLCanvasElement, touchFeedback?: () => void) {
  const color = document.getElementById('pen-color') as HTMLInputElement
  const width = document.getElementById('pen-width') as HTMLInputElement
  const widthOutput = document.getElementById('pen-width-value') as HTMLOutputElement
  const pick = document.getElementById('pick') as HTMLButtonElement
  const undo = document.getElementById('undo') as HTMLButtonElement
  const redo = document.getElementById('redo') as HTMLButtonElement
  const quickPalette = document.getElementById('quick-palette')!
  const icons = document.getElementById('brush-icons')!
  const moreBrushes = document.getElementById('more-brushes') as HTMLDetailsElement
  const moreIcons = document.getElementById('more-brush-icons')!
  const coreBrushes = new Set<Pen['brush']>(['round', 'pencil', 'marker', 'eraser', 'fill'])

  pick.innerHTML = toolSvgs.pick
  undo.innerHTML = toolSvgs.undo
  redo.innerHTML = toolSvgs.redo

  const settings = readSettings()
  const brushButtons = new Map<Pen['brush'], HTMLButtonElement>()
  for (const [kind, label] of Object.entries(brushes) as [Pen['brush'], string][]) {
    const control = document.createElement('button')
    control.type = 'button'
    control.className = 'has-tip'
    control.dataset.tip = label
    control.innerHTML = brushIcon(kind)
    control.setAttribute('aria-label', label)
    control.addEventListener('click', () => selectBrush(kind))
    ;(coreBrushes.has(kind) ? icons : moreIcons).append(control)
    brushButtons.set(kind, control)
  }
  if (settings.brush && !coreBrushes.has(settings.brush)) moreBrushes.open = true

  const panel = document.createElement('details')
  panel.className = 'advanced-drawing'
  panel.innerHTML = `
    <summary>笔刷参数与色板管理</summary>
    <fieldset>
      <legend class="drawing-fieldset-label">画笔参数</legend>
      <div class="drawing-tool-row">
        <label>不透明度 <input data-opacity type="range" min="5" max="100" value="100"><output data-opacity-value>100%</output></label>
        <label>力度 <input data-strength type="range" min="0" max="100" value="100"><output data-strength-value>100%</output></label>
        <label>平滑度 <input data-smoothing type="range" min="0" max="100" value="100"></label>
        <label><input data-pressure type="checkbox"> 压感</label>
        <button type="button" data-reset-brush>重置笔刷</button>
      </div>
      <figure class="brush-preview">
        <canvas data-brush-preview width="480" height="84" aria-label="当前笔刷的轻重效果预览"></canvas>
        <figcaption data-brush-caption></figcaption>
      </figure>
      <div class="drawing-tool-row">
        <button type="button" data-save-color>收藏当前色</button>
        <button type="button" data-remove-color>移除当前色</button>
      </div>
    </fieldset>`
  icons.closest('.tools')!.after(panel)

  const opacity = panel.querySelector<HTMLInputElement>('[data-opacity]')!
  const opacityValue = panel.querySelector<HTMLOutputElement>('[data-opacity-value]')!
  const strength = panel.querySelector<HTMLInputElement>('[data-strength]')!
  const strengthValue = panel.querySelector<HTMLOutputElement>('[data-strength-value]')!
  const smoothing = panel.querySelector<HTMLInputElement>('[data-smoothing]')!
  const pressure = panel.querySelector<HTMLInputElement>('[data-pressure]')!
  const saveColor = panel.querySelector<HTMLButtonElement>('[data-save-color]')!
  const removeColor = panel.querySelector<HTMLButtonElement>('[data-remove-color]')!
  const fieldset = panel.querySelector('fieldset')!
  const recentColorButtons = recentColorLabels.map(label => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'recent-color has-tip'
    button.dataset.recentColor = label
    button.setAttribute('aria-label', label)
    button.addEventListener('click', () => {
      if (button.value) selectColor(button.value)
    })
    return button
  })
  const preview = panel.querySelector<HTMLCanvasElement>('[data-brush-preview]')!
  const caption = panel.querySelector<HTMLElement>('[data-brush-caption]')!
  const sample = Array.from({ length: 47 }, (_, index): [number, number, number] => {
    const progress = index / 46
    return [0.08 + progress * 0.84, 0.5 + Math.sin(progress * 2 * Math.PI) * 0.16,
      0.1 + Math.sin(progress * Math.PI) * 0.86]
  })
  let selected: Pen['brush'] = settings.brush ?? 'round'
  let lastPaintBrush: Pen['brush'] = selected === 'eraser' ? 'round' : selected
  let pen: Pen

  function drawPreview() {
    if (!panel.open || !pen) return
    const context = preview.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, preview.width, preview.height)
    if (pen.brush === 'fill') {
      context.globalAlpha = penInkOpacity(pen)
      context.fillStyle = pen.color
      context.fillRect(28, 16, preview.width - 56, 52)
      context.globalAlpha = 1
    } else {
      if (pen.brush === 'eraser') {
        context.fillStyle = '#6483a2'
        context.fillRect(28, 10, preview.width - 56, 64)
      }
      drawStroke(context, { id: 'brush-preview', owner: '', pen, points: sample, complete: true }, 560)
    }
    caption.textContent = pen.brush === 'fill' ? '容差填充效果' :
      pen.pressure === false ? '固定力度' : '轻 → 重 → 轻 · 支持压感'
  }

  panel.addEventListener('toggle', drawPreview)
  panel.querySelector('[data-reset-brush]')!.addEventListener('click', () => {
    delete settings.options[selected]
    selectBrush(selected)
  })

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify(settings)) } catch { /* 保留本次会话的设置。 */ }
  }

  function markSelectedColor() {
    const current = color.value.toLowerCase()
    for (const [index, button] of recentColorButtons.entries()) {
      const swatch = settings.recentColors[index] ?? ''
      button.value = swatch
      button.style.backgroundColor = swatch || 'transparent'
      button.dataset.tip = swatch ? `${recentColorLabels[index]} · ${swatch}` : recentColorLabels[index]
    }
    for (const swatch of quickPalette.querySelectorAll('button')) {
      swatch.disabled = fieldset.disabled || !swatch.value
      if (!swatch.dataset.recentColor) swatch.setAttribute('aria-pressed', String(swatch.value.toLowerCase() === current))
    }
    const exists = settings.palette.some(item => item.toLowerCase() === current)
    const isDefault = isDefaultPaletteColor(current)
    saveColor.disabled = settings.palette.length >= 24 || exists
    removeColor.disabled = settings.palette.length <= 1 || !exists || isDefault
  }

  function drawPalette() {
    const swatches = settings.palette.map(swatch => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'has-tip'
      item.dataset.tip = swatch
      item.value = swatch
      item.style.backgroundColor = swatch
      item.setAttribute('aria-label', '颜色 ' + swatch)
      item.addEventListener('click', () => selectColor(swatch))
      return item
    })
    quickPalette.replaceChildren(...recentColorButtons, ...swatches)
    markSelectedColor()
  }

  function selectColor(value: string) {
    color.value = value
    if (selected === 'eraser') selectBrush(lastPaintBrush)
    else updatePen()
  }

  function updatePen() {
    const options = {
      width: Number(width.value), opacity: Number(opacity.value) / 100, strength: Number(strength.value) / 100,
      pressure: pressure.checked, smoothing: Number(smoothing.value) / 100,
    }
    settings.options[selected] = options
    settings.brush = selected
    const current = color.value.toLowerCase()
    if (settings.color && current !== settings.color) {
      settings.recentColors = [settings.color, ...settings.recentColors]
        .filter(swatch => swatch !== current).slice(0, recentColorLabels.length)
    }
    settings.color = current
    opacityValue.value = opacity.value + '%'
    strengthValue.value = strength.value + '%'
    strength.setAttribute('aria-valuetext', strengthValue.value)
    widthOutput.value = width.value
    width.setAttribute('aria-valuetext', width.value + ' 像素')
    markSelectedColor()
    pen = { brush: selected, color: color.value, ...options }
    painter.setPen(pen)
    canvas.dispatchEvent(new CustomEvent('penchange', { detail: pen }))
    drawPreview()
    save()
  }

  function selectBrush(name: Pen['brush']) {
    if (name !== 'eraser') lastPaintBrush = name
    selected = name
    if (!coreBrushes.has(name)) moreBrushes.open = true
    pick.setAttribute('aria-pressed', 'false')
    for (const [kind, control] of brushButtons) control.setAttribute('aria-pressed', String(kind === name))
    const options = settings.options[name] ?? brushDefaults[name]
    width.value = String(options.width)
    opacity.value = String(Math.round(options.opacity * 100))
    strength.value = String(Math.round((options.strength ?? 1) * 100))
    pressure.checked = options.pressure
    smoothing.value = String(Math.round((options.smoothing ?? 1) * 100))
    smoothing.disabled = name === 'fill'
    width.disabled = fieldset.disabled || name === 'fill'
    pressure.disabled = name === 'fill'
    updatePen()
  }

  color.value = settings.color ?? color.value
  settings.color = color.value.toLowerCase()
  settings.recentColors = settings.recentColors.filter(swatch => swatch !== settings.color)
  painter.setShortcutsEnabled(settings.shortcuts)
  drawPalette()
  selectBrush(selected)

  for (const control of [width, opacity, strength, pressure, smoothing]) control.addEventListener('input', updatePen)
  color.addEventListener('input', () => selectColor(color.value))
  pick.addEventListener('click', () => {
    const active = pick.getAttribute('aria-pressed') === 'true'
    pick.setAttribute('aria-pressed', String(!active))
    painter.pickColor(value => {
      pick.setAttribute('aria-pressed', 'false')
      selectColor(value)
    })
  })
  saveColor.addEventListener('click', () => {
    const current = color.value.toLowerCase()
    if (settings.palette.length >= 24 || settings.palette.some(item => item.toLowerCase() === current)) return
    settings.palette.push(color.value)
    drawPalette()
    save()
  })
  removeColor.addEventListener('click', () => {
    const current = color.value
    if (isDefaultPaletteColor(current)) {
      markSelectedColor()
      return
    }
    settings.palette = settings.palette.filter(swatch => swatch.toLowerCase() !== current.toLowerCase())
    drawPalette()
    save()
  })
  canvas.addEventListener('keydown', event => {
    if (!settings.shortcuts || event.defaultPrevented || event.isComposing || event.repeat || fieldset.disabled) return
    const key = event.key.toLowerCase()
    if (event.ctrlKey || event.metaKey) {
      if (key !== 'z' && key !== 'y') return
      event.preventDefault()
      if (key === 'y' || event.shiftKey) painter.redo()
      else painter.undo()
      return
    }
    if (event.altKey) return
    if (key === '[' || key === ']') {
      if (width.disabled) return
      event.preventDefault()
      const delta = key === '[' ? -2 : 2
      width.value = String(Math.min(80, Math.max(1, Number(width.value) + delta)))
      updatePen()
      return
    }
    const keys = { b: 'round', e: 'eraser', f: 'fill' } as const
    if (key === 'i') { event.preventDefault(); pick.click(); touchFeedback?.(); return }
    if (!Object.hasOwn(keys, key)) return
    event.preventDefault()
    selectBrush(keys[key as keyof typeof keys])
    touchFeedback?.()
  })

  function mountShortcutTools(kind: 'brush' | 'color', container: HTMLElement) {
    const controls = kind === 'brush'
      ? [icons, moreBrushes, width.closest('label')!, panel]
      : [quickPalette.closest('.palette-row')!, saveColor.closest('.drawing-tool-row')!]
    // 现有控件带着事件与状态一起移动，关闭时回到原工具面板。
    const placeholders = controls.map(control => {
      const placeholder = document.createComment('')
      control.before(placeholder)
      container.append(control)
      return placeholder
    })
    const wasOpen = panel.open
    if (kind === 'brush') {
      panel.open = true
      drawPreview()
    }
    return () => {
      placeholders.forEach((placeholder, index) => placeholder.replaceWith(controls[index]))
      if (kind === 'brush') panel.open = wasOpen
    }
  }

  return {
    selectBrush,
    selectColor,
    getPen: () => pen,
    getPreviousColor: (): string | undefined => settings.recentColors[0],
    mountShortcutTools,
    getShortcutsEnabled: () => settings.shortcuts,
    setShortcutsEnabled(enabled: boolean) {
      settings.shortcuts = enabled
      painter.setShortcutsEnabled(enabled)
      save()
    },
    setEnabled(enabled: boolean) {
      fieldset.disabled = !enabled
      for (const control of brushButtons.values()) control.disabled = !enabled
      markSelectedColor()
      if (!enabled) pick.setAttribute('aria-pressed', 'false')
      width.disabled = !enabled || selected === 'fill'
    },
  }
}

export type DrawingToolsController = ReturnType<typeof setupDrawingTools>
