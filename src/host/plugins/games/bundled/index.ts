import { bundledGamePlugins, hasMinigameRuntime, isMinigame, type MinigameModeFor, type MinigamePlayer } from '../../../../shared/minigames.js'
import type { RoomConfig } from '../../../../shared/protocol.js'
import { createChainGame } from './chain-games.js'
import { createDuetGame } from './duet-game.js'
import { LightningGame } from './lightning-game.js'
import type { GuessGameDriver, MinigameDriver, MinigameDriverOptions } from './minigame-driver.js'

type BoardGameMode = MinigameModeFor<'board'>
const drivers: Record<BoardGameMode, (options: MinigameDriverOptions) => MinigameDriver> = {
  relay: options => createChainGame({ ...options, mode: 'relay' }),
  duet: createDuetGame,
  telephone: options => createChainGame({ ...options, mode: 'telephone' }),
}
const guessDrivers: Record<MinigameModeFor<'guess'>, (id: string, players: readonly MinigamePlayer[]) => GuessGameDriver> = {
  lightning: (id, players) => new LightningGame(id, players),
}

export const isBoardGame = (mode: string): mode is BoardGameMode => hasMinigameRuntime(mode, 'board')

export function openBoardGame(mode: BoardGameMode, options: MinigameDriverOptions) {
  return drivers[mode](options)
}

export function openGuessGame(mode: MinigameModeFor<'guess'>, id: string, players: readonly MinigamePlayer[]) {
  return guessDrivers[mode](id, players)
}

export function normalizeRoomGameConfig(config: RoomConfig): RoomConfig {
  const { mode, capacity } = config
  if (!isMinigame(mode)) return config
  const { name, minPlayers, maxPlayers, drawingSeconds } = bundledGamePlugins[mode]
  if (minPlayers === maxPlayers && capacity !== minPlayers) throw new Error(`${name}只支持 ${minPlayers} 人`)
  if (capacity < minPlayers) throw new Error(`${name}至少需要 ${minPlayers} 个席位`)
  if (capacity > maxPlayers) throw new Error(`${name}最多支持 ${maxPlayers} 人`)
  if (!isBoardGame(mode)) return { ...config, seconds: drawingSeconds, artistOrder: 'rotate' }
  return {
    ...config, rounds: 1, seconds: drawingSeconds, artistOrder: 'rotate',
    hints: 'off', wordSource: 'default', privateWords: [],
  }
}
