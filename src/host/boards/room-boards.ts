import type { BoardEvent, BoardMutation } from '../../shared/board.js'
import type { Mark } from '../../shared/protocol.js'
import type { DrawingStroke } from '../../shared/stats.js'

const maxBoardPoints = 16_000
const maxMarks = 600
const maxStrokePoints = 2048

// undefined 是公共画板；null 只用于观看权限，表示当前没有可见画板。
export type BoardKey = string | undefined
type BoardSnapshot = Extract<BoardEvent, { type: 'board' }>
interface Board { marks: Map<string, Mark>; points: number }
interface DrawingSeat {
  active?: { id: string; board: BoardKey }
  redo: Mark[]
  redoBoard?: BoardKey
  visible?: BoardKey | null
}
const newBoard = (): Board => ({ marks: new Map(), points: 0 })

export class RoomBoards {
  private readonly main = newBoard()
  private readonly privateBoards = new Map<string, Board>()
  private readonly seats = new Map<string, DrawingSeat>()

  constructor(
    private readonly emit: (event: BoardEvent, board: BoardKey) => void,
    private readonly onComplete: (actor: string, stroke: DrawingStroke) => void,
  ) {}

  appendCompleted(actor: string, key: BoardKey, marks: Mark[]) {
    const seat = this.seat(actor)
    const board = this.openBoard(key)
    if (seat.active) throw new Error('请先结束当前笔画')
    const points = marks.reduce((total, mark) => total + mark.points.length, 0)
    if (board.marks.size + marks.length > maxMarks || board.points + points > maxBoardPoints) {
      throw new Error('画板剩余空间不足，无法放入完整画作')
    }
    if (new Set(marks.map(mark => mark.id)).size !== marks.length || marks.some(mark => board.marks.has(mark.id))) {
      throw new Error('这些笔迹已在画板中')
    }
    seat.redo = []
    seat.redoBoard = key
    for (const mark of marks) {
      this.add(board, key, { ...mark, owner: actor, complete: true })
    }
  }

  apply(actor: string, key: BoardKey, command: BoardMutation) {
    const board = this.openBoard(key)
    const seat = this.seat(actor)
    if (seat.redoBoard !== key) {
      seat.redo = []
      seat.redoBoard = key
    }
    switch (command.type) {
      case 'begin': {
        if (seat.active || board.marks.has(command.id)) throw new Error('笔画已存在')
        if (board.marks.size >= maxMarks || board.points >= maxBoardPoints) throw new Error('画布已满，可撤销笔画')
        const mark: Mark = { id: command.id, owner: actor, pen: command.pen, points: [command.point], complete: false }
        seat.redo = []
        seat.active = { id: mark.id, board: key }
        this.add(board, key, mark)
        return
      }
      case 'points': {
        if (seat.active?.id !== command.id || seat.active.board !== key) return
        const mark = board.marks.get(command.id)
        if (!mark || mark.pen.brush === 'fill') return
        const points = command.points.slice(0, Math.min(maxStrokePoints - mark.points.length, maxBoardPoints - board.points))
        if (points.length) {
          mark.points.push(...points)
          board.points += points.length
          this.emit({ type: 'points', id: mark.id, points }, key)
        }
        return
      }
      case 'end':
      case 'cancel': {
        if (seat.active?.id !== command.id || seat.active.board !== key) return
        if (command.type === 'end') this.finish(actor)
        else {
          seat.active = undefined
          this.remove(board, key, command.id)
        }
        return
      }
      case 'undo': {
        if (seat.active) return
        let latest: Mark | undefined
        for (const mark of board.marks.values()) {
          if (mark.owner === actor && mark.complete) latest = mark
        }
        if (latest) {
          seat.redo.push(latest)
          this.remove(board, key, latest.id)
        }
        return
      }
      case 'redo': {
        const mark = seat.redo.at(-1)
        if (!mark || board.marks.has(mark.id) || board.marks.size >= maxMarks || board.points + mark.points.length > maxBoardPoints) return
        seat.redo.pop()
        this.add(board, key, mark)
      }
    }
  }

  finish(actor: string) {
    const seat = this.seats.get(actor)
    if (!seat?.active) return
    const { id, board } = seat.active
    seat.active = undefined
    const mark = this.getBoard(board)?.marks.get(id)
    if (!mark || mark.complete) return
    mark.complete = true
    this.emit({ type: 'end', id }, board)
    this.onComplete(actor, { id, brush: mark.pen.brush, color: mark.pen.color })
  }

  forget(actor: string) {
    this.finish(actor)
    this.seats.delete(actor)
  }

  // 宿主根据房间规则选定观看范围。回放或延迟调用收到独立的笔迹快照。
  sync(actor: string, key: BoardKey | null, force = false): BoardSnapshot | undefined {
    const seat = this.seat(actor)
    if (!force && seat.visible === key) return
    if (seat.visible !== key) seat.redo = []
    seat.visible = key
    const board = key === null ? undefined : this.getBoard(key)
    return { type: 'board', marks: board ? structuredClone([...board.marks.values()]) : [] }
  }

  completed(key?: string): Mark[] {
    const board = this.getBoard(key)
    return board ? structuredClone([...board.marks.values()].filter(mark => mark.complete)) : []
  }

  clearPrivate(actor: string, key: string) {
    if (this.seats.get(actor)?.active?.board === key) this.finish(actor)
    this.privateBoards.delete(key)
    // 清空后撤销历史和未提交笔迹不能重新落到同一画板。
    for (const seat of this.seats.values()) {
      if (seat.active?.board === key) seat.active = undefined
      if (seat.redoBoard === key) seat.redo = []
    }
    this.emit({ type: 'board', marks: [] }, key)
  }

  resetMain() {
    this.clearMain()
    for (const seat of this.seats.values()) {
      if (seat.active?.board === undefined) seat.active = undefined
      if (seat.redoBoard === undefined) seat.redo = []
    }
    this.emit({ type: 'board', marks: [] }, undefined)
  }

  discardPrivate() {
    this.privateBoards.clear()
    for (const seat of this.seats.values()) {
      if (seat.active?.board !== undefined) seat.active = undefined
      if (seat.visible !== null && seat.visible !== undefined) seat.visible = undefined
      seat.redo = []
    }
  }

  dispose() {
    this.clearMain()
    this.privateBoards.clear()
    this.seats.clear()
  }

  private clearMain() {
    this.main.marks.clear()
    this.main.points = 0
  }

  private seat(actor: string) {
    let seat = this.seats.get(actor)
    if (!seat) {
      seat = { redo: [] }
      this.seats.set(actor, seat)
    }
    return seat
  }

  private getBoard(key?: string) {
    return key === undefined ? this.main : this.privateBoards.get(key)
  }

  private openBoard(key: BoardKey) {
    if (key === undefined) return this.main
    const existing = this.privateBoards.get(key)
    if (existing) return existing
    const board = newBoard()
    this.privateBoards.set(key, board)
    return board
  }

  private add(board: Board, key: BoardKey, mark: Mark) {
    board.marks.set(mark.id, mark)
    board.points += mark.points.length
    // 逐点事件会紧随新笔画发送，初始事件只拥有自己当时的一组点。
    this.emit({ type: 'mark', mark: { ...mark, points: [...mark.points] } }, key)
  }

  private remove(board: Board, key: BoardKey, id: string) {
    const mark = board.marks.get(id)
    if (!mark) return
    board.points -= mark.points.length
    board.marks.delete(id)
    this.emit({ type: 'remove', id }, key)
  }
}
