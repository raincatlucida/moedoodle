import { bundledGamePlugins, type MinigamePlayer, type MinigameReplayStep, type MinigameResult } from '../../../../shared/minigames.js'
import type { MinigameDriver, MinigameDriverOptions } from './minigame-driver.js'

export function createDuetGame({ id, participants, prompt, now, readBoard }: MinigameDriverOptions): MinigameDriver {
  const seats = participants.map(player => ({ ...player }))
  const players = new Map(seats.map(player => [player.id, player]))
  if (seats.length !== 2 || players.size !== 2) throw new Error('双人默契画恰好需要两位玩家')

  const stepId = `${id}:1`
  const closesAt = now + bundledGamePlugins.duet.drawingSeconds * 1_000
  const submissions = new Map<string, MinigameReplayStep>()
  let result: MinigameResult | null = null

  function finalize(player: MinigamePlayer, status: MinigameReplayStep['status']) {
    if (submissions.has(player.id)) return
    submissions.set(player.id, {
      kind: 'drawing',
      playerId: player.id,
      playerName: player.name,
      status,
      prompt,
      marks: structuredClone([...readBoard(player.id)]),
    })
    if (submissions.size !== seats.length) return
    const steps = seats.map(seat => submissions.get(seat.id)!)
    result = { prompt, endedEarly: steps.some(step => step.status === 'left' || step.status === 'ended'), steps }
  }

  function tick(at: number) {
    if (result || at < closesAt) return
    for (const player of seats) finalize(player, 'timeout')
  }

  return {
    id,
    mode: 'duet',
    participants: seats,
    get phase() { return result ? 'finished' : 'drawing' },
    get deadline() { return result ? null : closesAt },
    get result() { return result },
    view(viewerId) {
      const status = submissions.get(viewerId)?.status
      const isParticipant = players.has(viewerId) && status !== 'left'
      return {
        id, mode: 'duet', phase: result ? 'finished' : 'drawing', stepId,
        step: Math.min(submissions.size + 1, seats.length), totalSteps: seats.length,
        task: result ? 'finished' : isParticipant && !status ? 'draw' : 'wait',
        ...(isParticipant && !result ? { prompt, submitted: status === 'submitted' } : {}),
      }
    },
    boardKey(viewerId) {
      return !result && players.has(viewerId) && submissions.get(viewerId)?.status !== 'left' ? viewerId : null
    },
    drawingBoard(playerId) {
      return !result && players.has(playerId) && !submissions.has(playerId) ? playerId : null
    },
    submit(playerId, action, at) {
      tick(at)
      const player = players.get(playerId)
      if (result || action.stepId !== stepId) throw new Error('作画阶段已结束')
      if (!player || submissions.has(playerId) || action.action !== 'submit') throw new Error('当前无法提交画作')
      finalize(player, 'submitted')
    },
    tick,
    remove(playerId, at) {
      tick(at)
      const player = players.get(playerId)
      if (!result && player) finalize(player, 'left')
    },
    finish(at) {
      tick(at)
      if (result) return
      for (const player of seats) finalize(player, 'ended')
    },
  }
}
