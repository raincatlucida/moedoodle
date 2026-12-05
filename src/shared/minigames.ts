import type { Mark } from './protocol.js'

const telephoneGuessSeconds = 20
const relaySeconds = 30
const lightningSeconds = 30
const duetSeconds = 60
const telephoneSeconds = 45

// 键值同时用于房间协议、历史回放和统计，发布后保持稳定。
export const bundledGamePlugins = {
  relay: {
    runtime: 'board',
    name: '接龙共画', version: '1.0.0', minPlayers: 2, maxPlayers: 8, drawingSeconds: relaySeconds, privatePlay: false,
    canClearBoard: false, submitLabel: '交棒', autoReplay: false,
    description: `轮流在同一张画布接画，每人 ${relaySeconds} 秒`,
  },
  lightning: {
    runtime: 'guess',
    name: '闪电猜画', version: '1.0.0', minPlayers: 2, maxPlayers: 8, drawingSeconds: lightningSeconds, privatePlay: true,
    canClearBoard: true, submitLabel: null, autoReplay: false,
    description: `每轮 ${lightningSeconds} 秒，越快猜中得分越高`,
  },
  duet: {
    runtime: 'board',
    name: '双人默契画', version: '1.0.0', minPlayers: 2, maxPlayers: 2, drawingSeconds: duetSeconds, privatePlay: true,
    canClearBoard: true, submitLabel: '交卷', autoReplay: true,
    description: `同题各画 ${duetSeconds} 秒，交卷后并排揭晓`,
  },
  telephone: {
    runtime: 'board',
    guessSeconds: telephoneGuessSeconds,
    name: '画猜接龙', version: '1.0.0', minPlayers: 3, maxPlayers: 8, drawingSeconds: telephoneSeconds, privatePlay: true,
    canClearBoard: true, submitLabel: '交棒', autoReplay: true,
    description: `交替画 ${telephoneSeconds} 秒、猜 ${telephoneGuessSeconds} 秒，结束后按顺序回放`,
  },
} as const

export type MinigameMode = keyof typeof bundledGamePlugins
type MinigameRuntime = (typeof bundledGamePlugins)[MinigameMode]['runtime']
export type MinigameModeFor<Runtime extends MinigameRuntime> = {
  [Mode in MinigameMode]: (typeof bundledGamePlugins)[Mode]['runtime'] extends Runtime ? Mode : never
}[MinigameMode]
export const minigameModes = Object.keys(bundledGamePlugins) as MinigameMode[]
export const roomModes = ['guess', 'together', 'host', ...minigameModes] as const
export const isMinigame = (mode: string): mode is MinigameMode => Object.hasOwn(bundledGamePlugins, mode)

export function hasMinigameRuntime<Runtime extends MinigameRuntime>(mode: string, runtime: Runtime): mode is MinigameModeFor<Runtime> {
  return isMinigame(mode) && bundledGamePlugins[mode].runtime === runtime
}

export const isGuessRoomMode = (mode: string) => mode === 'guess' || hasMinigameRuntime(mode, 'guess')

export interface BundledGamePluginSummary {
  id: MinigameMode
  name: string
  description: string
  enabled: boolean
}

export interface BundledGamePluginCatalog { plugins: BundledGamePluginSummary[] }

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
  favorite?: boolean
}

export interface MinigameReplay extends MinigameReplaySummary, MinigameResult {}
