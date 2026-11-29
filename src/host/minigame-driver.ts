import type { MinigameAction, MinigameMode, MinigamePlayer, MinigameResult, MinigameView } from '../shared/minigames.js'
import type { Mark } from '../shared/protocol.js'

export interface MinigameDriver {
  readonly id: string
  readonly mode: Exclude<MinigameMode, 'lightning'>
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
  readBoard: (key: string) => Mark[]
}
