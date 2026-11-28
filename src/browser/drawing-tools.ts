import { legacyBrush } from '../shared/legacy-strokes.js'
import { brushes, type Pen } from '../shared/protocol.js'
import { drawStroke } from './brushes.js'
import type { DrawingCanvas } from './canvas.js'
import './drawing-tools.css'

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
      initial.palette = parsed.palette.filter(color => typeof color === 'string' && colorPattern.test(color)).slice(0, 20)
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
  const brush = document.getElementById('brush') as HTMLSelectElement
  const color = document.getElementById('pen-color') as HTMLInputElement
  const width = document.getElementById('pen-width') as HTMLInputElement
  const pick = document.getElementById('pick') as HTMLButtonElement
  const settings = readSettings()
  const icons = document.getElementById('brush-icons')!
  const symbols: Record<Pen['brush'], string> = {
    round: '●', pencil: '✎', marker: '▱', watercolor: '◕', spray: '⠿', glow: '✦', fine: '╱', eraser: '▰', fill: '◩',
  }
  const brushButtons = new Map<Pen['brush'], HTMLButtonElement>()
  for (const [kind, label] of Object.entries(brushes) as [Pen['brush'], string][]) {
    const control = document.createElement('button')
    control.type = 'button'
    control.textContent = symbols[kind]
    control.title = label
    control.setAttribute('aria-label', label)
    control.addEventListener('click', () => selectBrush(kind))
    icons.append(control)
    brushButtons.set(kind, control)
  }
  const panel = document.createElement('details')
  panel.className = 'advanced-drawing'
  panel.innerHTML = `
    <summary>色板与笔刷设置</summary>
    <fieldset>
      <legend class="drawing-fieldset-label">画笔参数</legend>
      <div class="drawing-tool-row">
        <label>不透明度 <input data-opacity type="range" min="5" max="100" value="100"><output data-opacity-value>100%</output></label>
        <label>平滑度 <input data-smoothing type="range" min="0" max="100" value="100"></label>
        <label><input data-pressure type="checkbox"> 触控笔压感</label>
        <button type="button" data-reset-brush>恢复当前笔刷</button>
      </div>
      <figure class="brush-preview">
        <canvas data-brush-preview width="480" height="96" aria-label="当前笔刷的轻重效果预览"></canvas>
        <figcaption data-brush-caption></figcaption>
      </figure>
      <div class="drawing-tool-row">
        <span>笔号</span>
        <button type="button" data-width="3" title="3 px">S</button>
        <button type="button" data-width="7" title="7 px">M</button>
        <button type="button" data-width="15" title="15 px">L</button>
        <button type="button" data-width="28" title="28 px">XL</button>
      </div>
      <div class="drawing-tool-row">
        <span>色板</span><div class="drawing-palette" aria-label="已保存的颜色"></div>
        <button type="button" data-save-color>保存当前颜色</button>
        <button type="button" data-remove-color>从色板移除当前颜色</button>
      </div>
    </fieldset>
    <div class="drawing-tool-row">
      <label><input data-shortcuts type="checkbox"> 键盘快捷键</label>
      <small>B 圆笔 · E 橡皮 · F 填充 · I 吸管 · Ctrl/⌘+Z 撤销 · Shift+Ctrl/⌘+Z 重做 · 空格拖动画布</small>
    </div>`
  brush.closest('.tools')!.after(panel)

  const opacity = panel.querySelector<HTMLInputElement>('[data-opacity]')!
  const opacityValue = panel.querySelector<HTMLOutputElement>('[data-opacity-value]')!
  const smoothing = panel.querySelector<HTMLInputElement>('[data-smoothing]')!
  const pressure = panel.querySelector<HTMLInputElement>('[data-pressure]')!
  const shortcuts = panel.querySelector<HTMLInputElement>('[data-shortcuts]')!
  const palette = panel.querySelector<HTMLElement>('.drawing-palette')!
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
  let selected = settings.brush ?? 'round'
  let pen: Pen

  function drawPreview() {
    if (!panel.open || !pen) return
    const context = preview.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, preview.width, preview.height)
    if (pen.brush === 'fill') {
      context.globalAlpha = pen.opacity ?? 1
      context.fillStyle = pen.color
      context.fillRect(28, 19, preview.width - 56, 58)
      context.globalAlpha = 1
    } else {
      if (pen.brush === 'eraser') {
        context.fillStyle = '#6483a2'
        context.fillRect(28, 10, preview.width - 56, 76)
      }
      drawStroke(context, { id: 'brush-preview', owner: '', pen, points: sample, complete: true }, 560)
    }
    caption.textContent = pen.brush === 'fill' ? '填充效果' :
      pen.pressure === false ? '固定力度' : '轻 → 重 → 轻 · 触控笔支持实时压感'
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
    for (const swatch of palette.querySelectorAll('button')) {
      swatch.setAttribute('aria-pressed', String(swatch.value === color.value))
    }
    saveColor.disabled = settings.palette.length >= 20 || settings.palette.includes(color.value)
    removeColor.disabled = !settings.palette.includes(color.value)
  }

  function drawPalette() {
    palette.replaceChildren(...settings.palette.map(swatch => {
      const item = document.createElement('button')
      item.type = 'button'
      item.value = swatch
      item.style.backgroundColor = swatch
      item.title = swatch
      item.setAttribute('aria-label', swatch)
      item.addEventListener('click', () => { color.value = swatch; updatePen() })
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
    width.setAttribute('aria-valuetext', width.value + ' 像素')
    markSelectedColor()
    pen = { brush: selected, color: color.value, ...options }
    painter.setPen(pen)
    drawPreview()
    save()
  }

  function selectBrush(name: Pen['brush']) {
    selected = name
    brush.value = name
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

  for (const [value, title] of Object.entries(brushes)) brush.add(new Option(title, value))
  width.max = '80'
  color.value = settings.color ?? color.value
  shortcuts.checked = settings.shortcuts
  painter.setShortcutsEnabled(settings.shortcuts)
  drawPalette()
  selectBrush(selected)

  brush.addEventListener('change', () => selectBrush(brush.value as Pen['brush']))
  for (const control of [color, width, opacity, pressure, smoothing]) control.addEventListener('input', updatePen)
  pick.addEventListener('click', () => painter.pickColor(value => {
    color.value = value
    if (selected === 'eraser') selectBrush('round')
    else updatePen()
  }))
  for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-width]')) {
    button.addEventListener('click', () => { if (!width.disabled) { width.value = button.dataset.width!; updatePen() } })
  }
  saveColor.addEventListener('click', () => { settings.palette.push(color.value); drawPalette(); save() })
  removeColor.addEventListener('click', () => {
    settings.palette = settings.palette.filter(swatch => swatch !== color.value)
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
    setDefaultInk(dark: boolean) {
      painter.setDarkCanvas(dark)
      if (['#152633', '#eaf2ff'].includes(color.value.toLowerCase())) {
        color.value = dark ? '#eaf2ff' : '#152633'
        updatePen()
      }
    },
    setEnabled(enabled: boolean) {
      fieldset.disabled = !enabled
      for (const control of brushButtons.values()) control.disabled = !enabled
      width.disabled = !enabled || selected === 'fill'
    },
  }
}
