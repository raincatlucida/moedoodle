import { createHash, randomBytes } from 'node:crypto'
import type { Express, Request } from 'express'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { gameControlMcpPath, gameControlTokenLifetime, type GameControlGrant } from '../../../shared/game-control.js'
import { gamePluginAccountHeader } from '../../../shared/game-plugins.js'
import type { User } from '../../../shared/protocol.js'
import { roomId } from '../../../shared/validation.js'
import { PluginError } from '../../plugin-archive.js'
import type { Room } from '../../rooms.js'

const grantInput = z.strictObject({ roomId, gameId: z.uuid(), canAnswer: z.boolean() })
export const gameControlAnswerInput = z.strictObject({
  gameId: z.uuid(), step: z.number().int().min(0).max(29), option: z.number().int().min(0).max(5),
})
const authorization = /^Bearer ([A-Za-z0-9_-]{43})$/i
const maxGrants = 800
const digest = (token: string) => createHash('sha256').update(token).digest('base64url')

interface Connection {
  actor: string
  room: Room
  socket: WebSocket
}

interface Grant extends Connection {
  gameId: string
  expiresAt: number
  canAnswer: boolean
}

interface GameControlOptions {
  account: (request: Request) => User | undefined
  findConnection: (request: Request, account: User, roomId: string) => Connection | undefined
  active: (connection: Connection) => boolean
  origin: (request: Request) => string
  allow: (key: string, max: number) => boolean
}

export function registerGameControl(app: Express, options: GameControlOptions) {
  const grants = new Map<string, Grant>()
  const byAccount = new Map<string, string>()

  function revoke(actor: string) {
    const key = byAccount.get(actor)
    if (key) grants.delete(key)
    byAccount.delete(actor)
  }

  function account(request: Request) {
    const actor = options.account(request)
    if (!actor || actor.role === 'guest') throw new PluginError(actor ? 403 : 401, 'game_control_login', '请先登录正式账号')
    const expected = request.get(gamePluginAccountHeader)
    if (expected !== undefined && expected !== actor.id) throw new PluginError(409, 'game_control_identity', '登录账号已变化')
    return actor
  }

  function status(grant: Grant) {
    return grant.room.gameControlState(grant.actor, grant.socket, grant.gameId) ?? null
  }

  function authorize(request: Request) {
    if (request.headers.origin !== undefined && request.headers.origin !== options.origin(request)) {
      throw new PluginError(403, 'game_control_origin', '请求来源不匹配')
    }
    const token = authorization.exec(request.get('Authorization') ?? '')?.[1]
    const grant = token ? grants.get(digest(token)) : undefined
    if (!grant || grant.expiresAt <= Date.now() || !options.active(grant) || !status(grant)) {
      if (grant) revoke(grant.actor)
      throw new PluginError(401, 'game_control_token', '访问令牌无效或参赛会话已结束')
    }
    if (!options.allow('game-control:' + grant.actor, 120)) {
      throw new PluginError(429, 'game_control_rate', '操作过于频繁，请稍后再试')
    }
    return grant
  }

  function answer(grant: Grant, input: z.infer<typeof gameControlAnswerInput>) {
    if (!grant.canAnswer) throw new PluginError(403, 'game_control_read_only', '访问令牌只有读取权限')
    if (input.gameId !== grant.gameId) throw new PluginError(403, 'game_control_game_scope', '令牌只允许操作原对局')
    if (!options.allow('room-game-plugin:' + grant.actor, 180)) {
      throw new PluginError(429, 'game_control_rate', '操作过于频繁，请稍后再试')
    }
    try { grant.room.command(grant.actor, grant.socket, { type: 'room-game-plugin-answer', ...input }) }
    catch (error) {
      if (!(error instanceof Error)) throw error
      throw new PluginError(409, 'game_control_answer', error.message)
    }
    return status(grant)
  }

  app.post('/api/game-control/grant', (request, response) => {
    const actor = account(request)
    if (!options.allow('game-control-grant:' + actor.id, 8)) {
      throw new PluginError(429, 'game_control_rate', '生成令牌过于频繁，请稍后再试')
    }
    const input = grantInput.parse(request.body)
    const connection = options.findConnection(request, actor, input.roomId)
    const now = Date.now()
    const game = connection?.room.gameControlState(actor.id, connection.socket, input.gameId)
    if (!connection || !game || (game.phase !== 'question' && game.phase !== 'reveal')) {
      throw new PluginError(403, 'game_control_participant', '只有正在进行对局的参赛者可以授权')
    }
    for (const grant of grants.values()) {
      if (grant.expiresAt <= now || !options.active(grant)) revoke(grant.actor)
    }
    revoke(actor.id)
    if (grants.size >= maxGrants) throw new PluginError(503, 'game_control_capacity', '授权数量已达上限，请稍后再试')
    const token = randomBytes(32).toString('base64url')
    const key = digest(token)
    const expiresAt = now + gameControlTokenLifetime
    grants.set(key, { ...connection, gameId: input.gameId, canAnswer: input.canAnswer, expiresAt })
    byAccount.set(actor.id, key)
    response.status(201).json({ token, expiresAt, mcpPath: gameControlMcpPath } satisfies GameControlGrant)
  })
  app.delete('/api/game-control/grant', (request, response) => {
    revoke(account(request).id)
    response.json({ revoked: true })
  })
  app.get('/api/game-control/status', (request, response) => {
    response.json({ game: status(authorize(request)) })
  })
  app.post('/api/game-control/answer', (request, response) => {
    const grant = authorize(request)
    response.json({ game: answer(grant, gameControlAnswerInput.parse(request.body)) })
  })
  return { authorize, status, answer }
}
