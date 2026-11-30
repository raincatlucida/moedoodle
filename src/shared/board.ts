import type { Command, Mark, Point } from './protocol.js'

export type BoardEvent =
  | { type: 'mark'; mark: Mark }
  | { type: 'points'; id: string; points: Point[] }
  | { type: 'end' | 'remove'; id: string }
  | { type: 'board'; marks: Mark[] }

export type BoardMutation = Extract<Command, { type: 'begin' | 'points' | 'end' | 'cancel' | 'undo' | 'redo' }>
export type BoardCommand = BoardMutation | Extract<Command, { type: 'clear' }>

export function isBoardEvent(event: { type: string }): event is BoardEvent {
  return event.type === 'mark' || event.type === 'points' || event.type === 'end' || event.type === 'remove' || event.type === 'board'
}
