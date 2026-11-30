import type { MinigameDriver, MinigameDriverOptions } from './minigame-driver.js'
import { bundledGamePlugins, type MinigamePlayer, type MinigameReplayStep, type MinigameResult, type MinigameView } from '../../../../shared/minigames.js'

interface ChainGameOptions extends MinigameDriverOptions {
  mode: 'relay' | 'telephone'
}

type Turn = {
  player: MinigamePlayer
  kind: 'drawing' | 'guess'
  board: string
  duration: number
}

const sharedBoard = 'shared'
const relayDuration = bundledGamePlugins.relay.drawingSeconds * 1_000
const drawDuration = bundledGamePlugins.telephone.drawingSeconds * 1_000
const guessDuration = bundledGamePlugins.telephone.guessSeconds * 1_000

export function createChainGame({ id, mode, participants, prompt, now, readBoard }: ChainGameOptions): MinigameDriver {
  const relay = mode === 'relay'
  const minimum = bundledGamePlugins[mode].minPlayers
  if (participants.length < minimum || participants.length > 8 || new Set(participants.map(player => player.id)).size !== participants.length) {
    throw new Error(`需要 ${minimum}–8 位玩家开始游戏`)
  }
  if (!prompt.trim()) throw new Error('没有可用的题目')

  const players = participants.map(player => ({ ...player }))
  const turns: Turn[] = players.map((player, index) => {
    if (relay) return { player, kind: 'drawing', board: sharedBoard, duration: relayDuration }
    return index % 2 === 0
      ? { player, kind: 'drawing', board: `turn-${index + 1}`, duration: drawDuration }
      : { player, kind: 'guess', board: `turn-${index}`, duration: guessDuration }
  })
  const finalTurn = turns[turns.length - 1]
  if (!relay && finalTurn.kind === 'drawing') {
    turns.push({ player: players[1], kind: 'guess', board: finalTurn.board, duration: guessDuration })
  }

  const departed = new Set<string>()
  const steps: MinigameReplayStep[] = []
  let cursor = 0
  let deadline: number | null = now + turns[0].duration
  let lastText = prompt
  let lastDrawingHasInk = false
  let result: MinigameResult | null = null
  const stepId = () => `${id}:${cursor + 1}`

  function record(turn: Turn, status: MinigameReplayStep['status'], text?: string) {
    const player = turn.player
    if (turn.kind === 'drawing') {
      const marks = structuredClone(readBoard(turn.board).filter(mark => mark.complete))
      lastDrawingHasInk = marks.length > 0
      steps.push({ kind: 'drawing', playerId: player.id, playerName: player.name, status, prompt: lastText, marks })
      return
    }
    if (text) lastText = text
    steps.push({ kind: 'guess', playerId: player.id, playerName: player.name, status, ...(text ? { text } : {}) })
  }

  function conclude(endedEarly: boolean) {
    deadline = null
    result = { prompt, endedEarly, steps: steps.slice() }
  }

  function advance(at: number) {
    while (++cursor < turns.length) {
      const turn = turns[cursor]
      if (departed.has(turn.player.id)) record(turn, 'left')
      else if (turn.kind === 'guess' && !lastDrawingHasInk) record(turn, 'skipped')
      else {
        deadline = at + turn.duration
        return
      }
    }
    conclude(departed.size === players.length)
  }

  function tick(at: number) {
    if (deadline === null || at < deadline) return
    record(turns[cursor], 'timeout')
    advance(at)
  }

  function phase() {
    return result ? 'finished' : turns[cursor].kind === 'drawing' ? 'drawing' : 'guessing'
  }

  function view(viewerId: string): MinigameView {
    const step = Math.min(cursor + 1, turns.length)
    if (result) return { id, mode, phase: 'finished', stepId: `${id}:${step}`, step, totalSteps: turns.length, task: 'finished' }
    const turn = turns[cursor]
    const acting = turn.player.id === viewerId
    return {
      id, mode, phase: phase(), stepId: stepId(), step, totalSteps: turns.length, actorId: turn.player.id,
      task: acting ? turn.kind === 'drawing' ? 'draw' : 'guess' : 'wait',
      ...(relay || (acting && turn.kind === 'drawing') ? { prompt: lastText } : {}),
    }
  }

  return {
    id, mode, participants: players,
    get phase() { return phase() },
    get deadline() { return deadline },
    get result() { return result },
    view,
    boardKey(viewerId) {
      if (relay) return sharedBoard
      return !result && turns[cursor].player.id === viewerId ? turns[cursor].board : null
    },
    drawingBoard(playerId) {
      if (result) return null
      const turn = turns[cursor]
      return turn.kind === 'drawing' && turn.player.id === playerId ? turn.board : null
    },
    submit(playerId, submission, at) {
      if (deadline === null || submission.stepId !== stepId() || at >= deadline) throw new Error('这一棒已经结束')
      const turn = turns[cursor]
      if (turn.player.id !== playerId) throw new Error('还没有轮到你')
      if (turn.kind === 'drawing' && submission.action !== 'submit') throw new Error('当前需要交棒')
      const text = submission.text?.trim()
      if (turn.kind === 'guess' && (submission.action !== 'guess' || !text)) throw new Error('请输入猜到的内容')
      record(turn, 'submitted', text)
      advance(at)
    },
    tick,
    remove(playerId, at) {
      if (result || departed.has(playerId) || !players.some(player => player.id === playerId)) return
      tick(at)
      if (result) return
      departed.add(playerId)
      if (turns[cursor].player.id !== playerId) return
      record(turns[cursor], 'left')
      advance(at)
    },
    finish(at) {
      if (deadline === null) return
      record(turns[cursor], at >= deadline ? 'timeout' : 'ended')
      conclude(true)
    },
  }
}
