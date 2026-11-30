export const gameControlMcpPath = '/api/game-control/mcp'
export const gameControlTokenLifetime = 10 * 60 * 1000

export interface GameControlGrant {
  token: string
  expiresAt: number
  mcpPath: typeof gameControlMcpPath
}
