import { z } from 'zod'
import {
  appearanceContrastRatio, appearancePluginApiVersion, appearancePluginArchiveLimit, appearancePluginColorPattern,
  type AppearancePalette, type AppearancePluginManifest,
} from '../../../shared/appearance-plugins.js'
import { PluginError, pluginManifestFields, readPluginArchive } from '../../plugin-archive.js'

const paletteLimit = 8 * 1024
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(appearancePluginApiVersion),
  kind: z.literal('appearance'),
  ...pluginManifestFields,
  entry: z.literal('appearance.json'),
})
const color = z.string().regex(appearancePluginColorPattern).transform(value => value.toLowerCase())
const colors = z.strictObject({ accent: color, surface: color, panel: color, ink: color })
const paletteSchema = z.strictObject({ light: colors, dark: colors })

export async function readAppearancePluginArchive(
  buffer: Buffer, signal: AbortSignal,
): Promise<{ manifest: AppearancePluginManifest; palette: AppearancePalette }> {
  const files = await readPluginArchive(buffer, signal, {
    entry: 'appearance.json',
    archiveLimit: appearancePluginArchiveLimit,
    entryLimit: paletteLimit,
    sizeError: '外观插件 ZIP、清单或配色超过大小限制',
  })
  const decode = new TextDecoder('utf-8', { fatal: true })
  let manifest: AppearancePluginManifest
  try {
    manifest = manifestSchema.parse(JSON.parse(decode.decode(files.manifest)))
  } catch {
    throw new PluginError(400, 'plugin_manifest_invalid', '外观插件清单无效或接口版本不受支持')
  }
  let palette: AppearancePalette
  try {
    palette = paletteSchema.parse(JSON.parse(decode.decode(files.entry)))
  } catch {
    throw new PluginError(400, 'appearance_palette_invalid', '配色需包含浅色和深色方案，只允许六位十六进制颜色')
  }
  // WCAG 2.2 1.4.3 普通文字对比度最低为 4.5:1。
  for (const [scheme, { ink, surface, panel }] of Object.entries(palette)) {
    if (appearanceContrastRatio(ink, surface) < 4.5 || appearanceContrastRatio(ink, panel) < 4.5) {
      const label = scheme === 'light' ? '浅色' : '深色'
      throw new PluginError(400, 'appearance_contrast_low', `${label}方案的文字色与页面、卡片背景对比度须达到 4.5:1`)
    }
  }
  return { manifest, palette }
}
