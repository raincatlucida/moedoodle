import { lightningDuration } from '../shared/minigames.js'

/** 服务器按剩余时间计算完整猜中奖励，截止时间及之后不可得分。 */
export function lightningGuessPoints(now: number, deadline: number): number {
  const remaining = deadline - now
  if (remaining <= 0) return 0
  return 5 + Math.min(5, Math.ceil(5 * remaining / (lightningDuration * 1_000)))
}
