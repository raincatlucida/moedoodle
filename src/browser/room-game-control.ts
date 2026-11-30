import { gameControlTokenLifetime, type GameControlGrant } from '../shared/game-control.js'
import { gamePluginAccountHeader } from '../shared/game-plugins.js'
import { api, bind, button, el, input } from './api.js'

interface GameControlContext {
  roomId: string
  selfId: string
  gameId: string
}

export function setupRoomGameControl() {
  const panel = el<HTMLDetailsElement>('room-game-plugin-control')
  const writeAccess = input('room-game-plugin-control-answer')
  const generate = button('room-game-plugin-control-generate')
  const revoke = button('room-game-plugin-control-revoke')
  const status = el('room-game-plugin-control-status')
  const credentials = el('room-game-plugin-control-credentials')
  const endpoint = input('room-game-plugin-control-endpoint')
  const token = input('room-game-plugin-control-token')
  let context: GameControlContext | undefined
  let pending: AbortController | undefined
  let expiryTimer: number | undefined

  function clearCredentials() {
    window.clearTimeout(expiryTimer)
    expiryTimer = undefined
    credentials.hidden = true
    endpoint.value = ''
    token.value = ''
  }

  function updateControls() {
    const disabled = !context || Boolean(pending)
    writeAccess.disabled = generate.disabled = revoke.disabled = disabled
  }

  function update(next: GameControlContext | undefined) {
    if (context?.roomId === next?.roomId && context?.selfId === next?.selfId && context?.gameId === next?.gameId) return
    pending?.abort()
    pending = undefined
    context = next
    panel.hidden = !next
    panel.open = false
    writeAccess.checked = false
    status.textContent = ''
    clearCredentials()
    updateControls()
  }

  async function run(method: 'POST' | 'DELETE') {
    if (!context || pending) return
    const { roomId, selfId, gameId } = context
    const canAnswer = writeAccess.checked
    const controller = new AbortController()
    const headers = { [gamePluginAccountHeader]: selfId }
    pending = controller
    updateControls()
    status.textContent = method === 'POST' ? '正在生成访问令牌…' : '正在撤销访问令牌…'
    try {
      if (method === 'POST') {
        const grant = await api<GameControlGrant>('game-control/grant', method, { roomId, gameId, canAnswer }, controller.signal, headers)
        if (controller.signal.aborted) return
        clearCredentials()
        endpoint.value = new URL(grant.mcpPath, location.origin).href
        token.value = grant.token
        credentials.hidden = false
        status.textContent = canAnswer ? '令牌可读取本局和提交你的答案。' : '令牌仅可读取本局。'
        const remaining = Math.min(gameControlTokenLifetime, Math.max(0, grant.expiresAt - Date.now()))
        expiryTimer = window.setTimeout(() => {
          clearCredentials()
          status.textContent = '访问令牌已过期。'
        }, remaining)
      } else {
        await api('game-control/grant', method, undefined, controller.signal, headers)
        if (controller.signal.aborted) return
        clearCredentials()
        writeAccess.checked = false
        status.textContent = '已撤销你的访问令牌。'
      }
    } catch (error) {
      if (controller.signal.aborted) return
      status.textContent = error instanceof Error ? error.message : '访问令牌操作失败，请重试。'
    } finally {
      if (pending === controller) {
        pending = undefined
        updateControls()
      }
    }
  }

  updateControls()
  bind('room-game-plugin-control-generate', () => run('POST'))
  bind('room-game-plugin-control-revoke', () => run('DELETE'))
  return { update, collapse: () => { panel.open = false } }
}
