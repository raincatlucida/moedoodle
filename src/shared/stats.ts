import type { MinigameMode } from './minigames.js'
import type { BrushKind } from './protocol.js'

export const statsRanges = ['7d', '30d', 'all'] as const
export type StatsRange = (typeof statsRanges)[number]

export const colorFamilies = {
  black: { label: '黑色', swatch: '#242329' },
  gray: { label: '灰色', swatch: '#85818d' },
  white: { label: '白色', swatch: '#f9f7f2' },
  red: { label: '红色', swatch: '#d84d55' },
  orange: { label: '橙色', swatch: '#ea8450' },
  yellow: { label: '黄色', swatch: '#efc24b' },
  green: { label: '绿色', swatch: '#63a561' },
  cyan: { label: '青色', swatch: '#44a9ab' },
  blue: { label: '蓝色', swatch: '#527ec8' },
  purple: { label: '紫色', swatch: '#895fb3' },
  pink: { label: '粉色', swatch: '#d964a7' },
} as const

export type ColorFamily = keyof typeof colorFamilies
export const localDrawingSources = ['practice', 'solo'] as const
export type LocalDrawingSource = (typeof localDrawingSources)[number]
export type DrawingSource = LocalDrawingSource | 'online'

export interface DrawingStroke { id: string; brush: BrushKind; color: string }
export interface LocalDrawingStroke extends DrawingStroke { source: LocalDrawingSource }

export const drawingStatsBatchLimit = 80
export const statsAccountHeader = 'X-Moew-Stats-Account'
export const drawingStatsQueueDays = 7
export const drawingStatsReceiptDays = 14

export interface UsageCount<K extends string> { key: K; count: number; players: number }
export interface DrawingStatsSummary {
  strokes: number
  brushes: UsageCount<BrushKind>[]
  colors: UsageCount<ColorFamily>[]
}

export interface GameStatsRow {
  mode: MinigameMode
  starts: number
  participations: number
  players: number
  completed: number
  endedEarly: number
  interrupted: number
  active: number
  averageSeconds: number | null
  durationSamples: number
  backfilled: number
  unknownCompletions: number
  left: number
}

export type GamePluginPlayMode = 'solo' | 'room'
export type GamePluginMatchStatus = 'active' | 'completed' | 'endedEarly' | 'interrupted'

export interface GamePluginStatsRow {
  pluginId: string
  name: string
  session: GamePluginPlayMode
  starts: number
  participations: number
  players: number
  completed: number
  endedEarly: number
  interrupted: number
  active: number
  settlementPending?: number
  left: number
  bestPercent: number | null
}

export interface GamePluginMatch {
  id: string
  pluginId: string
  name: string
  version: string
  session: GamePluginPlayMode
  startedAt: number
  settledAt: number | null
  status: GamePluginMatchStatus
  settlementPending?: true
  score: number | null
  totalRounds: number
}

export interface GamePluginPlayedRound {
  prompt: string
  correctLabel: string
  answered: number
  correct: number
}

export interface GamePluginMatchDetail {
  match: GamePluginMatch
  rounds: GamePluginPlayedRound[]
}

export interface GamePluginReport {
  rows: GamePluginStatsRow[]
  recent: GamePluginMatch[]
  legacyCompleted: number
  legacy: { pluginId: string; name: string; completed: number }[]
}

export interface StatsReport {
  range: StatsRange
  fromDay: string | null
  toDay: string
  drawing: DrawingStatsSummary
  games: GameStatsRow[]
  bundledReplays?: { id: string; title: string; mode: MinigameMode; startedAt: number; version: string | null }[]
  recentBundledGames?: { id: string; mode: MinigameMode; startedAt: number; version: string | null; status: GamePluginMatchStatus }[]
  gamePlugins?: GamePluginReport
}

export interface PublicStats {
  range: '7d'
  fromDay: string
  toDay: string
  brushes: Pick<UsageCount<BrushKind>, 'key' | 'count'>[]
  colors: Pick<UsageCount<ColorFamily>, 'key' | 'count'>[]
  games: Pick<GameStatsRow, 'mode' | 'starts'>[]
}

export const statsDayMs = 86_400_000
const beijingOffset = 8 * 60 * 60 * 1000

export function beijingDay(now: number) {
  return new Date(now + beijingOffset).toISOString().slice(0, 10)
}

export function statsSince(range: StatsRange, now: number) {
  if (range === 'all') return undefined
  const midnight = Math.floor((now + beijingOffset) / statsDayMs) * statsDayMs - beijingOffset
  return midnight - (range === '7d' ? 6 : 29) * statsDayMs
}

// 先按明度和饱和度归入中性色，再用色相区间归入固定色系。
export function drawingColorFamily(color: string): ColorFamily {
  const red = Number.parseInt(color.slice(1, 3), 16) / 255
  const green = Number.parseInt(color.slice(3, 5), 16) / 255
  const blue = Number.parseInt(color.slice(5, 7), 16) / 255
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const light = (max + min) / 2
  if (light <= 0.12) return 'black'
  if (light >= 0.90) return 'white'
  const difference = max - min
  if (difference / (1 - Math.abs(2 * light - 1)) < 0.15) return 'gray'
  const sector = max === red ? (green - blue) / difference
    : max === green ? 2 + (blue - red) / difference : 4 + (red - green) / difference
  const hue = (sector * 60 + 360) % 360
  if (hue < 15 || hue >= 345) return 'red'
  if (hue < 45) return 'orange'
  if (hue < 65) return 'yellow'
  if (hue < 155) return 'green'
  if (hue < 200) return 'cyan'
  if (hue < 255) return 'blue'
  if (hue < 290) return 'purple'
  return 'pink'
}
