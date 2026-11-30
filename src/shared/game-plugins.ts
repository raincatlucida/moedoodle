export { toolPluginArchiveLimit as gamePluginArchiveLimit } from './plugins.js'

export const gamePluginAccountHeader = 'X-Moew-Game-Account'

export interface GamePluginManifest {
  schemaVersion: 1
  apiVersion: 1
  kind: 'game'
  id: string
  name: string
  version: string
  description?: string
  entry: 'game.json'
}

export interface GamePluginRound {
  prompt: string
  options: string[]
  correct: number
  explanation?: string
  swatch?: string
}

export interface GamePluginDefinition {
  secondsPerQuestion: number
  rounds: GamePluginRound[]
}

export interface GamePluginSummary extends GamePluginManifest {
  enabled: boolean
  revision: string
  roundCount: number
  secondsPerQuestion: number
}

export interface GamePluginCatalog { plugins: GamePluginSummary[] }
export interface GamePluginBundle { plugin: GamePluginSummary; game: GamePluginDefinition }
export interface GamePluginStats { plays: number; bestPercent: number }

export interface GamePluginQuestion {
  prompt: string
  options: string[]
  swatch?: string
  deadline?: number
}

export interface GamePluginAnswer {
  correctOption: number
  correctLabel: string
  selectedOption: number | null
  explanation?: string
}

export interface GamePluginSession {
  serverNow: number
  id: string
  plugin: GamePluginSummary
  score: number
  step: number
  finished: boolean
  question?: GamePluginQuestion
  previous?: GamePluginAnswer
  stats?: GamePluginStats
}

export interface RoomGamePluginMember {
  id: string
  name: string
  online: boolean
}

export interface RoomGamePluginView {
  id: string
  plugin: GamePluginSummary
  phase: 'waiting' | 'question' | 'reveal' | 'finished'
  step: number
  serverNow: number
  deadline: number | null
  players: (RoomGamePluginMember & { score: number; answered: boolean })[]
  joined: boolean
  question?: Omit<GamePluginQuestion, 'deadline'>
  reveal?: GamePluginAnswer
  endReason?: 'expired' | 'players-left'
}
