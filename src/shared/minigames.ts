import type { Mark } from './protocol.js'

export const minigameModes = ['relay', 'lightning', 'duet', 'telephone'] as const
export type MinigameMode = (typeof minigameModes)[number]
export const roomModes = ['guess', 'together', 'host', ...minigameModes] as const

export const isMinigame = (mode: string): mode is MinigameMode => minigameModes.some(value => value === mode)
export const minigameMinimum: Record<MinigameMode, number> = { relay: 2, lightning: 2, duet: 2, telephone: 3 }
export const lightningDuration = 30
export const minigameDrawingSeconds: Record<MinigameMode, number> = {
  relay: 30, lightning: lightningDuration, duet: 60, telephone: 45,
}
export const telephoneGuessSeconds = 20

export interface MinigamePlayer { id: string; name: string }
export interface MinigameScore extends MinigamePlayer { score: number }

export interface MinigameAction {
  stepId: string
  action: 'submit' | 'guess'
  text?: string
}

export interface MinigameView {
  id: string
  mode: MinigameMode
  phase: 'choosing' | 'drawing' | 'guessing' | 'reveal' | 'finished'
  stepId: string
  step: number
  totalSteps: number
  actorId?: string
  task: 'draw' | 'guess' | 'wait' | 'finished'
  prompt?: string
  replayId?: string
  submitted?: boolean
  scores?: MinigameScore[]
}

export interface MinigameReplayStep {
  kind: 'drawing' | 'guess'
  playerId: string
  playerName: string
  status: 'submitted' | 'timeout' | 'skipped' | 'left' | 'ended'
  prompt?: string
  text?: string
  marks?: Mark[]
  correctPlayers?: string[]
}

export interface MinigameResult {
  prompt?: string
  endedEarly: boolean
  steps: MinigameReplayStep[]
  scores?: MinigameScore[]
}

export interface MinigameReplaySummary {
  id: string
  title: string
  mode: MinigameMode
  createdAt: number
  stepCount: number
  endedEarly: boolean
}

export interface MinigameReplay extends MinigameReplaySummary, MinigameResult {}
