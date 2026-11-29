import { el, input, readPreference, select, writePreference } from './api.js'

const colorNames = ['accent', 'paper', 'panel', 'ink'] as const
type Scheme = 'light' | 'dark'
const customRoles = ['primary', 'surface', 'surface-container', 'on-surface']
const role = (name: string) => '--md-sys-color-' + name

function foreground(color: string) {
  const channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16) / 255)
  const [r, g, b] = channels.map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
  return .2126 * r + .7152 * g + .0722 * b > .179 ? '#000000' : '#ffffff'
}

export function setupAppearance() {
  const root = document.documentElement
  const schemeControl = input('settings-dark')
  const preset = select('theme-preset')
  const customColors = el('theme-custom-colors')
  const glassEnabled = input('glass-enabled')
  const glassStrength = input('glass-strength')
  const animationSpeed = input('animation-speed')
  const colorInputs = colorNames.map(name => input('theme-' + name))
  const scheme = (): Scheme => schemeControl.checked ? 'dark' : 'light'
  const customKey = () => 'moew-theme-custom-' + scheme()

  function applyColors() {
    root.dataset.theme = scheme()
    const custom = preset.value === 'custom'
    root.dataset.palette = preset.value
    root.toggleAttribute('data-custom-palette', custom)
    customColors.hidden = !custom

    for (const name of customRoles) root.style.removeProperty(role(name))
    root.style.removeProperty(role('on-primary'))
    if (custom) {
      const saved = (readPreference(customKey()) ?? '').split(',')
      const defaults = getComputedStyle(root)
      const colors = customRoles.map((name, index) => {
        const value = saved[index]
        return /^#[0-9a-f]{6}$/i.test(value) ? value : defaults.getPropertyValue(role(name)).trim()
      })
      colors.forEach((value, index) => { colorInputs[index].value = value })
      applyCustom(colors)
    }
  }

  function applyCustom(colors: string[]) {
    customRoles.forEach((name, index) => root.style.setProperty(role(name), colors[index]))
    root.style.setProperty(role('on-primary'), foreground(colors[0]))
  }

  schemeControl.checked = readPreference('moew-theme') !== 'light'
  const savedPreset = readPreference('moew-theme-preset')
  if (savedPreset && Array.from(preset.options).some(option => option.value === savedPreset)) preset.value = savedPreset
  applyColors()
  schemeControl.addEventListener('change', () => {
    writePreference('moew-theme', scheme())
    applyColors()
  })
  preset.addEventListener('change', () => {
    writePreference('moew-theme-preset', preset.value)
    applyColors()
  })
  for (const control of colorInputs) {
    control.addEventListener('input', () => {
      const colors = colorInputs.map(color => color.value)
      writePreference(customKey(), colors.join(','))
      applyCustom(colors)
    })
  }

  function range(id: string, apply: (value: number) => void) {
    const control = input(id)
    const stored = readPreference('moew-' + id)
    if (stored !== null && stored.trim() !== '' && Number.isFinite(Number(stored))) control.value = stored
    apply(control.valueAsNumber)
    control.addEventListener('input', () => {
      writePreference('moew-' + id, control.value)
      apply(control.valueAsNumber)
    })
  }

  glassEnabled.checked = readPreference('moew-glass-enabled') !== 'off'
  function applyGlass() {
    root.toggleAttribute('data-glass-off', !glassEnabled.checked)
    glassStrength.disabled = !glassEnabled.checked
    root.style.setProperty('--glass-strength', glassStrength.value)
    el('glass-strength-value').textContent = glassStrength.value
  }
  range('glass-strength', applyGlass)
  glassEnabled.addEventListener('change', () => {
    writePreference('moew-glass-enabled', glassEnabled.checked ? 'on' : 'off')
    applyGlass()
  })
  range('button-opacity', value => {
    root.style.setProperty('--ui-opacity', value + '%')
    el('button-opacity-value').textContent = value + '%'
  })
  range('animation-speed', value => {
    root.style.setProperty('--animation-speed', String(value))
    el('animation-speed-value').textContent = String(value)
  })
  return { animationSpeed: () => animationSpeed.valueAsNumber }
}
