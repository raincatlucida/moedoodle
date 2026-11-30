import { bundledGamePlugins, type MinigamePlayer, type MinigameReplayStep, type MinigameResult, type MinigameScore, type MinigameView } from '../../../../shared/minigames.js'
import type { GuessGameDrawing, GuessGameDriver, GuessGameRound, GuessGameViewer } from './minigame-driver.js'

/** 服务器按剩余时间计算完整猜中奖励，截止时间及之后不可得分。 */
export function lightningGuessPoints(now: number, deadline: number): number {
  const remaining = deadline - now
  if (remaining <= 0) return 0
  return 5 + Math.min(5, Math.ceil(5 * remaining / (bundledGamePlugins.lightning.drawingSeconds * 1_000)))
}

export class LightningGame implements GuessGameDriver {
  private readonly steps: MinigameReplayStep[] = []
  private readonly departed = new Set<string>()
  private readonly scores: MinigameScore[]
  private archivedStep?: string
  private endedEarly = false

  constructor(readonly id: string, players: readonly MinigamePlayer[]) {
    this.scores = players.map(player => ({ ...player, score: 0 }))
  }

  get participants(): readonly MinigameScore[] { return this.scores }

  remove(id: string) { this.departed.add(id) }
  hasLeft(id: string) { return this.departed.has(id) }
  endEarly() { this.endedEarly = true }
  stepId(round: number, choiceSetId: number) { return `${this.id}:${round}:${choiceSetId}` }
  guessPoints(now: number, deadline: number) { return lightningGuessPoints(now, deadline) }

  award(guesser: string, artist: string | null, points: number) {
    for (const player of this.scores) {
      player.score += player.id === guesser ? points : player.id === artist ? 3 : 0
    }
    return this.scores
  }

  view(viewer: GuessGameViewer, round: GuessGameRound): MinigameView {
    const { phase, step, totalSteps, choiceSetId, artist, prompt } = round
    const isArtist = viewer.id === artist
    const task = phase === 'finished' ? 'finished'
      : phase !== 'drawing' || viewer.guessed || viewer.spectator ? 'wait' : isArtist ? 'draw' : 'guess'
    return {
      id: this.id, mode: 'lightning', phase, task, stepId: this.stepId(step, choiceSetId), step, totalSteps,
      ...(artist ? { actorId: artist } : {}),
      ...(phase === 'drawing' && isArtist && prompt ? { prompt } : {}),
      ...(viewer.guessed ? { submitted: true } : {}),
      scores: this.rankings(),
    }
  }

  recordDrawing(stepId: string, artist: string, drawing: GuessGameDrawing) {
    if (this.archivedStep === stepId) return
    const { status, authorName, prompt, marks, correctPlayers } = drawing
    this.steps.push({
      kind: 'drawing', playerId: artist,
      playerName: authorName ?? this.scores.find(player => player.id === artist)?.name ?? '画师',
      status, prompt, marks: structuredClone([...marks].filter(mark => mark.complete)), correctPlayers,
    })
    this.archivedStep = stepId
  }

  result(completedRounds: number, totalRounds: number): MinigameResult {
    return { steps: this.steps, scores: this.rankings(), endedEarly: this.endedEarly || completedRounds < totalRounds }
  }

  private rankings() {
    return [...this.scores].sort((a, b) => b.score - a.score)
  }
}
