import { appearanceAccentForeground, appearancePluginColorPattern, type AppearancePluginCatalog } from '../shared/appearance-plugins.js'
import { api, button, el, input, readPreference, select, writePreference } from './api.js'

const colorNames = ['accent', 'paper', 'panel', 'ink'] as const
type Scheme = 'light' | 'dark'
const customRoles = ['primary', 'surface', 'surface-container', 'on-surface']
const role = (name: string) => '--md-sys-color-' + name

const installedPrefix = 'plugin:'

export function setupAppearance() {
  const root = document.documentElement
  const schemeControl = input('settings-dark')
  const preset = select('theme-preset')
  const customColors = el('theme-custom-colors')
  const previewPanel = el('theme-plugin-preview')
  const glassEnabled = input('glass-enabled')
  const glassStrength = input('glass-strength')
  const animationSpeed = input('animation-speed')
  const colorInputs = colorNames.map(name => input('theme-' + name))
  const scheme = (): Scheme => schemeControl.checked ? 'dark' : 'light'
  const customKey = () => 'moew-theme-custom-' + scheme()
  const localPresets = [...preset.options]
  let applied = readPreference('moew-theme-preset') ?? 'site'
  let preview: string | undefined
  let catalog: AppearancePluginCatalog = { plugins: [], defaultPluginId: null }
  let catalogStamp = ''
  let loading: Promise<void> | undefined

  function currentPreset() {
    const choice = preview ?? applied
    return [...preset.options].some(option => option.value === choice) ? choice : 'site'
  }

  function pluginFor(choice: string, source: AppearancePluginCatalog) {
    const id = choice === 'site' ? source.defaultPluginId
      : choice.startsWith(installedPrefix) ? choice.slice(installedPrefix.length) : null
    return source.plugins.find(plugin => plugin.id === id)
  }

  function applyColors() {
    const choice = currentPreset()
    preset.value = choice
    root.dataset.theme = scheme()
    const custom = choice === 'custom'
    const installed = pluginFor(choice, catalog)?.palette[scheme()]
    root.dataset.palette = custom || localPresets.some(option => option.value === choice && choice !== 'site') ? choice : 'default'
    root.toggleAttribute('data-custom-palette', custom || Boolean(installed))
    customColors.hidden = !custom
    previewPanel.hidden = preview === undefined

    for (const name of customRoles) root.style.removeProperty(role(name))
    root.style.removeProperty(role('on-primary'))
    if (installed) {
      applyCustom([installed.accent, installed.surface, installed.panel, installed.ink])
    } else if (custom) {
      const saved = (readPreference(customKey()) ?? '').split(',')
      const defaults = getComputedStyle(root)
      const colors = customRoles.map((name, index) => {
        const value = saved[index]
        return appearancePluginColorPattern.test(value) ? value : defaults.getPropertyValue(role(name)).trim()
      })
      colors.forEach((value, index) => { colorInputs[index].value = value })
      applyCustom(colors)
    }
  }

  function applyCustom(colors: string[]) {
    customRoles.forEach((name, index) => root.style.setProperty(role(name), colors[index]))
    root.style.setProperty(role('on-primary'), appearanceAccentForeground(colors[0]))
  }

  function remember(next: string) {
    applied = next
    preview = undefined
    writePreference('moew-theme-preset', next)
    applyColors()
  }

  function cancelPreview() {
    if (preview === undefined) return
    preview = undefined
    applyColors()
  }

  function refresh() {
    loading ??= api<AppearancePluginCatalog>('appearance-plugins', 'GET', undefined, AbortSignal.timeout(6000))
      .then(value => {
        const stamp = JSON.stringify(value)
        if (stamp === catalogStamp) return
        if (preview !== undefined) {
          const before = pluginFor(preview, catalog)
          const after = pluginFor(preview, value)
          if (JSON.stringify(before) !== JSON.stringify(after)) preview = undefined
        }
        catalogStamp = stamp
        catalog = value
        preset.replaceChildren(...localPresets, ...catalog.plugins.map(plugin => new Option(plugin.name, installedPrefix + plugin.id)))
        if (preview !== undefined && currentPreset() !== preview) preview = undefined
        applyColors()
      })
      .catch(() => { /* 已选中的配色可在暂时断网时继续使用。 */ })
      .finally(() => { loading = undefined })
    return loading
  }

  schemeControl.checked = readPreference('moew-theme') !== 'light'
  applyColors()
  void refresh()
  window.addEventListener('focus', () => { void refresh() })
  window.setInterval(() => { if (!document.hidden) void refresh() }, 30_000)
  schemeControl.addEventListener('change', () => {
    writePreference('moew-theme', scheme())
    applyColors()
  })
  preset.addEventListener('change', () => {
    const choice = preset.value
    if ((choice === 'site' || choice.startsWith(installedPrefix)) && choice !== applied) {
      preview = choice
      applyColors()
    } else remember(choice)
  })
  button('theme-plugin-apply').addEventListener('click', () => { if (preview !== undefined) remember(preview) })
  button('theme-plugin-cancel').addEventListener('click', cancelPreview)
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
  return { animationSpeed: () => animationSpeed.valueAsNumber, refresh, cancelPreview }
}
