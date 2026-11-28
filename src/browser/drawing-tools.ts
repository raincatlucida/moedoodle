import { legacyBrush } from '../shared/legacy-strokes.js'
import { brushes, type Pen } from '../shared/protocol.js'
import { drawStroke } from './brushes.js'
import type { DrawingCanvas } from './canvas.js'

type BrushOptions = Pick<Pen, 'width'> & { opacity: number; pressure: boolean; smoothing?: number }
interface Settings {
  brush?: Pen['brush']
  color?: string
  palette: string[]
  shortcuts: boolean
  options: Partial<Record<Pen['brush'], BrushOptions>>
}

const storageKey = 'moew-drawing-tools'
const colorPattern = /^#[0-9a-f]{6}$/i
const defaultPalette = ['#152633', '#ffffff', '#d84543', '#f4943c', '#f1cb47', '#379355', '#2783be', '#7652a8']
const brushDefaults: Record<Pen['brush'], BrushOptions> = {
  round: { width: 7, opacity: 1, pressure: true },
  pencil: { width: 6, opacity: 0.65, pressure: true },
  marker: { width: 7, opacity: 1, pressure: true },
  watercolor: { width: 7, opacity: 1, pressure: true },
  spray: { width: 7, opacity: 1, pressure: true },
  glow: { width: 10, opacity: 1, pressure: true },
  fine: { width: 5, opacity: 1, pressure: true },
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
  eraser: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 19h12"/><path d="M4.5 14.5l7.5-7.5 5.5 5.5-5 5H7l-2.5-3z"/></svg>',
  fill: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l7-7 6 6-7 7-6-6z"/><path d="M18.5 14.5s2 2.2 2 3.5a2 2 0 1 1-4 0c0-1.3 2-3.5 2-3.5z"/></svg>',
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
  const initial: Settings = { palette: defaultPalette.slice(), shortcuts: true, options: {} }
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
    if (typeof parsed.color === 'string' && colorPattern.test(parsed.color)) initial.color = parsed.color
    if (typeof parsed.shortcuts === 'boolean') initial.shortcuts = parsed.shortcuts
    if (Array.isArray(parsed.palette)) {
      const clean = parsed.palette.filter(color => typeof color === 'string' && colorPattern.test(color)).slice(0, 16)
      if (clean.length) initial.palette = clean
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
      }
    }
  } catch { /* 浏览器可能禁用存储。 */ }
  return initial
}

export function setupDrawingTools(painter: DrawingCanvas, canvas: HTMLCanvasElement) {
  const color = document.getElementById('pen-color') as HTMLInputElement
  const width = document.getElementById('pen-width') as HTMLInputElement
  const widthOutput = document.getElementById('pen-width-value') as HTMLOutputElement
  const pick = document.getElementById('pick') as HTMLButtonElement
  const undo = document.getElementById('undo') as HTMLButtonElement
  const redo = document.getElementById('redo') as HTMLButtonElement
  const quickPalette = document.getElementById('quick-palette')!
  const icons = document.getElementById('brush-icons')!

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
    control.innerHTML = brushSvgs[kind]
    control.setAttribute('aria-label', label)
    control.addEventListener('click', () => selectBrush(kind))
    icons.append(control)
    brushButtons.set(kind, control)
  }

  const panel = document.createElement('details')
  panel.className = 'advanced-drawing'
  panel.innerHTML = `
    <summary>笔刷参数与色板管理</summary>
    <fieldset>
      <legend class="drawing-fieldset-label">画笔参数</legend>
      <div class="drawing-tool-row">
        <label>不透明度 <input data-opacity type="range" min="5" max="100" value="100"><output data-opacity-value>100%</output></label>
        <label>平滑度 <input data-smoothing type="range" min="0" max="100" value="100"></label>
        <label><input data-pressure type="checkbox"> 压感</label>
        <button type="button" data-reset-brush>重置笔刷</button>
      </div>
      <figure class="brush-preview">
        <canvas data-brush-preview width="480" height="84" aria-label="当前笔刷的轻重效果预览"></canvas>
        <figcaption data-brush-caption></figcaption>
      </figure>
      <div class="drawing-tool-row">
        <span>笔号</span>
        <button type="button" data-width="3" title="3 px">S</button>
        <button type="button" data-width="7" title="7 px">M</button>
        <button type="button" data-width="15" title="15 px">L</button>
        <button type="button" data-width="28" title="28 px">XL</button>
        <button type="button" data-save-color>收藏当前色</button>
        <button type="button" data-remove-color>移除当前色</button>
      </div>
    </fieldset>
    <div class="drawing-tool-row">
      <label><input data-shortcuts type="checkbox"> 键盘快捷键</label>
      <small>B 圆笔 · E 橡皮 · F 填充 · I 吸管 · Ctrl/⌘+Z 撤销 · Shift+Ctrl/⌘+Z 重做 · 空格拖拽</small>
    </div>`
  icons.closest('.tools')!.after(panel)

  const opacity = panel.querySelector<HTMLInputElement>('[data-opacity]')!
  const opacityValue = panel.querySelector<HTMLOutputElement>('[data-opacity-value]')!
  const smoothing = panel.querySelector<HTMLInputElement>('[data-smoothing]')!
  const pressure = panel.querySelector<HTMLInputElement>('[data-pressure]')!
  const shortcuts = panel.querySelector<HTMLInputElement>('[data-shortcuts]')!
  const saveColor = panel.querySelector<HTMLButtonElement>('[data-save-color]')!
  const removeColor = panel.querySelector<HTMLButtonElement>('[data-remove-color]')!
  const fieldset = panel.querySelector('fieldset')!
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
      context.globalAlpha = pen.opacity ?? 1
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
    for (const swatch of quickPalette.querySelectorAll('button')) {
      swatch.setAttribute('aria-pressed', String(swatch.value.toLowerCase() === current))
    }
    const exists = settings.palette.some(item => item.toLowerCase() === current)
    saveColor.disabled = settings.palette.length >= 16 || exists
    removeColor.disabled = settings.palette.length <= 1 || !exists
  }

  function drawPalette() {
    quickPalette.replaceChildren(...settings.palette.map(swatch => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'has-tip'
      item.dataset.tip = swatch
      item.value = swatch
      item.style.backgroundColor = swatch
      item.setAttribute('aria-label', '颜色 ' + swatch)
      item.addEventListener('click', () => {
        color.value = swatch
        if (selected === 'eraser') selectBrush(lastPaintBrush)
        else updatePen()
      })
      return item
    }))
    markSelectedColor()
  }

  function updatePen() {
    const options = { width: Number(width.value), opacity: Number(opacity.value) / 100, pressure: pressure.checked, smoothing: Number(smoothing.value) / 100 }
    settings.options[selected] = options
    settings.brush = selected
    settings.color = color.value
    opacityValue.value = opacity.value + '%'
    widthOutput.value = width.value
    width.setAttribute('aria-valuetext', width.value + ' 像素')
    markSelectedColor()
    pen = { brush: selected, color: color.value, ...options }
    painter.setPen(pen)
    drawPreview()
    save()
  }

  function selectBrush(name: Pen['brush']) {
    if (name !== 'eraser') lastPaintBrush = name
    selected = name
    pick.setAttribute('aria-pressed', 'false')
    for (const [kind, control] of brushButtons) control.setAttribute('aria-pressed', String(kind === name))
    const options = settings.options[name] ?? brushDefaults[name]
    width.value = String(options.width)
    opacity.value = String(Math.round(options.opacity * 100))
    pressure.checked = options.pressure
    smoothing.value = String(Math.round((options.smoothing ?? 1) * 100))
    smoothing.disabled = name === 'fill'
    width.disabled = fieldset.disabled || name === 'fill'
    pressure.disabled = name === 'fill'
    updatePen()
  }

  color.value = settings.color ?? color.value
  shortcuts.checked = settings.shortcuts
  painter.setShortcutsEnabled(settings.shortcuts)
  drawPalette()
  selectBrush(selected)

  for (const control of [color, width, opacity, pressure, smoothing]) control.addEventListener('input', updatePen)
  color.addEventListener('input', () => {
    if (selected === 'eraser') selectBrush(lastPaintBrush)
  })
  pick.addEventListener('click', () => {
    const active = pick.getAttribute('aria-pressed') === 'true'
    pick.setAttribute('aria-pressed', String(!active))
    painter.pickColor(value => {
      pick.setAttribute('aria-pressed', 'false')
      color.value = value
      if (selected === 'eraser') selectBrush(lastPaintBrush)
      else updatePen()
    })
  })
  for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-width]')) {
    button.addEventListener('click', () => { if (!width.disabled) { width.value = button.dataset.width!; updatePen() } })
  }
  saveColor.addEventListener('click', () => { settings.palette.push(color.value); drawPalette(); save() })
  removeColor.addEventListener('click', () => {
    settings.palette = settings.palette.filter(swatch => swatch.toLowerCase() !== color.value.toLowerCase())
    drawPalette()
    save()
  })
  shortcuts.addEventListener('change', () => {
    settings.shortcuts = shortcuts.checked
    painter.setShortcutsEnabled(settings.shortcuts)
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
    const keys = { b: 'round', e: 'eraser', f: 'fill' } as const
    if (key === 'i') { event.preventDefault(); pick.click(); return }
    if (!Object.hasOwn(keys, key)) return
    event.preventDefault()
    selectBrush(keys[key as keyof typeof keys])
  })

  return {
    setEnabled(enabled: boolean) {
      fieldset.disabled = !enabled
      for (const control of brushButtons.values()) control.disabled = !enabled
      for (const swatch of quickPalette.querySelectorAll('button')) swatch.disabled = !enabled
      if (!enabled) pick.setAttribute('aria-pressed', 'false')
      width.disabled = !enabled || selected === 'fill'
    },
  }
}
