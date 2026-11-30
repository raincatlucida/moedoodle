export { toolPluginArchiveLimit as appearancePluginArchiveLimit } from './plugins.js'

export const appearancePluginApiVersion = 1
export const appearancePluginColorPattern = /^#[0-9a-f]{6}$/i

export interface AppearancePluginManifest {
  schemaVersion: 1
  apiVersion: typeof appearancePluginApiVersion
  kind: 'appearance'
  id: string
  name: string
  version: string
  description?: string
  entry: 'appearance.json'
}

export interface AppearanceColors {
  accent: string
  surface: string
  panel: string
  ink: string
}

export interface AppearancePalette {
  light: AppearanceColors
  dark: AppearanceColors
}

export interface AppearancePluginSummary extends Pick<AppearancePluginManifest, 'id' | 'name' | 'version' | 'description'> {
  enabled: boolean
  palette: AppearancePalette
}

export interface AppearancePluginCatalog {
  plugins: AppearancePluginSummary[]
  defaultPluginId: string | null
}

function luminance(color: string) {
  const [red, green, blue] = [1, 3, 5].map(index => {
    const channel = Number.parseInt(color.slice(index, index + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return red * 0.2126 + green * 0.7152 + blue * 0.0722
}

export function appearanceContrastRatio(foreground: string, background: string) {
  const first = luminance(foreground)
  const second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

export function appearanceAccentForeground(color: string): '#000000' | '#ffffff' {
  const brightness = luminance(color)
  return (brightness + 0.05) / 0.05 >= 1.05 / (brightness + 0.05) ? '#000000' : '#ffffff'
}
