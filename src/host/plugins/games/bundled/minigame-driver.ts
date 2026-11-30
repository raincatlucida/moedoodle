import type { MinigameAction, MinigameModeFor, MinigamePlayer, MinigameReplayStep, MinigameResult, MinigameScore, MinigameView } from '../../../../shared/minigames.js'
import type { Mark } from '../../../../shared/protocol.js'

export interface MinigameDriver {
  readonly id: string
  readonly mode: MinigameModeFor<'board'>
  readonly participants: MinigamePlayer[]
  readonly phase: 'drawing' | 'guessing' | 'finished'
  readonly deadline: number | null
  readonly result: MinigameResult | null
  view(viewerId: string): MinigameView
  boardKey(viewerId: string): string | null
  drawingBoard(playerId: string): string | null
  submit(playerId: string, action: MinigameAction, now: number): void
  tick(now: number): void
  remove(playerId: string, now: number): void
  finish(now: number): void
}

export interface MinigameDriverOptions {
  id: string
  participants: MinigamePlayer[]
  prompt: string
  now: number
  readBoard: (key: string) => readonly Mark[]
}

export interface GuessGameViewer {
  id: string
  guessed: boolean
  spectator: boolean
}

export interface GuessGameRound {
  phase: 'choosing' | 'drawing' | 'reveal' | 'finished'
  step: number
  totalSteps: number
  choiceSetId: number
  artist: string | null
  prompt?: string
}

export interface GuessGameDrawing {
  status: MinigameReplayStep['status']
  authorName?: string
  prompt?: string
  marks: Iterable<Mark>
  correctPlayers: string[]
}

export interface GuessGameDriver {
  readonly id: string
  readonly participants: readonly MinigameScore[]
  remove(id: string): void
  hasLeft(id: string): boolean
  endEarly(): void
  stepId(round: number, choiceSetId: number): string
  guessPoints(now: number, deadline: number): number
  award(guesser: string, artist: string | null, points: number): readonly MinigameScore[]
  view(viewer: GuessGameViewer, round: GuessGameRound): MinigameView
  recordDrawing(stepId: string, artist: string, drawing: GuessGameDrawing): void
  result(completedRounds: number, totalRounds: number): MinigameResult
}
