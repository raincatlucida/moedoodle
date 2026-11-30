import type { Express, Request, Response } from 'express'
import { z } from 'zod'
import { gameControlMcpPath } from '../../../shared/game-control.js'
import type { RoomGamePluginView } from '../../../shared/game-plugins.js'
import { PluginError } from '../../plugin-archive.js'
import { gameControlAnswerInput } from './control.js'

const protocolVersion = '2025-11-25'
const jsonObject = z.record(z.string(), z.unknown())
const requestFrame = z.strictObject({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1),
  params: jsonObject.optional(),
})
const initializeParams = z.object({
  protocolVersion: z.string().min(1),
  capabilities: jsonObject,
  clientInfo: z.object({ name: z.string().min(1), version: z.string().min(1) }),
})
const toolCallParams = z.object({ name: z.string().min(1), arguments: jsonObject.optional() })
const noArguments = z.strictObject({})
const tools = [
  {
    name: 'game_status',
    description: '读取当前已授权画室的插件对局状态。',
    inputSchema: z.toJSONSchema(noArguments),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'game_quiz_answer',
    description: '以当前身份提交本题的一个选项。题号和选项均从 0 开始。',
    inputSchema: z.toJSONSchema(gameControlAnswerInput),
    annotations: { destructiveHint: false },
  },
] as const

interface GameMcpControl<Access> {
  authorize(request: Request): Access
  status(access: Access): RoomGamePluginView | null
  answer(access: Access, command: z.infer<typeof gameControlAnswerInput>): RoomGamePluginView | null
}

type RequestId = NonNullable<z.infer<typeof requestFrame>['id']>

function rpcError(response: Response, id: RequestId | null, code: number, message: string, status = 200) {
  response.status(status).json({ jsonrpc: '2.0', id, error: { code, message } })
}

function rpcResult(response: Response, id: RequestId, result: object) {
  response.json({ jsonrpc: '2.0', id, result })
}

function toolError(response: Response, id: RequestId, message: string) {
  rpcResult(response, id, { isError: true, content: [{ type: 'text', text: message }] })
}

function toolResult(response: Response, id: RequestId, game: RoomGamePluginView | null) {
  const structuredContent = { game }
  rpcResult(response, id, { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] })
}

function callTool<Access>(control: GameMcpControl<Access>, access: Access, response: Response, id: RequestId, params: unknown) {
  const call = toolCallParams.safeParse(params)
  if (!call.success) return rpcError(response, id, -32602, '工具调用参数无效')
  const { name, arguments: args = {} } = call.data
  try {
    if (name === 'game_status') {
      if (!noArguments.safeParse(args).success) return toolError(response, id, '读取对局状态无需参数')
      return toolResult(response, id, control.status(access))
    }
    if (name === 'game_quiz_answer') {
      const input = gameControlAnswerInput.safeParse(args)
      if (!input.success) return toolError(response, id, '请提供有效局号、题号和选项')
      return toolResult(response, id, control.answer(access, input.data))
    }
    return rpcError(response, id, -32602, '未知工具')
  } catch (error) {
    if (error instanceof PluginError) return toolError(response, id, error.message)
    console.error('MCP 游戏工具运行失败', error)
    return rpcError(response, id, -32603, '游戏工具暂时无法使用')
  }
}

export function registerGameMcp<Access>(app: Express, control: GameMcpControl<Access>) {
  app.all(gameControlMcpPath, (request, response) => {
    const access = control.authorize(request)
    const version = request.get('MCP-Protocol-Version')
    if (version !== undefined && version !== protocolVersion) {
      rpcError(response, null, -32600, '不支持该 MCP 协议版本', 400)
      return
    }
    if (request.method !== 'POST') {
      response.set('Allow', 'POST').status(405).end()
      return
    }
    if (!request.is('application/json')) {
      rpcError(response, null, -32600, 'MCP 消息须使用 application/json', 415)
      return
    }
    if (!request.accepts('application/json')) {
      rpcError(response, null, -32600, '客户端须接受 application/json', 406)
      return
    }
    const message = requestFrame.safeParse(request.body)
    if (!message.success) {
      rpcError(response, null, -32600, '无效的 JSON-RPC 请求', 400)
      return
    }
    const { id, method, params } = message.data
    if (id === undefined) {
      // 无请求编号的消息不能代替工具调用。
      response.status(202).end()
      return
    }
    if (method === 'initialize') {
      if (!initializeParams.safeParse(params).success) return rpcError(response, id, -32602, '初始化参数无效')
      return rpcResult(response, id, {
        protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'moewdoodle-games', version: '1.0.0' },
      })
    }
    if (method === 'ping') return rpcResult(response, id, {})
    if (method === 'tools/list') return rpcResult(response, id, { tools })
    if (method === 'tools/call') return callTool(control, access, response, id, params)
    return rpcError(response, id, -32601, '未知的 MCP 方法')
  })
}
