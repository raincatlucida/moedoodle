import { createHash } from 'node:crypto'
import { toolPluginSourceLimit, type ToolPluginContext, type ToolPluginHostMessage, type ToolPluginMessage, type ToolPluginPanel } from '../../../shared/plugins.js'

// This function is serialized into the sandbox's dedicated worker, without host imports.
function workerSdk() {
  const scope = self
  const send = (message: ToolPluginMessage) => scope.postMessage(message)
  type Api = typeof api
  type Hooks = {
    onStart?: (api: Api) => unknown
    onContextChange?: (context: ToolPluginContext, api: Api) => unknown
    onAction?: (action: string, api: Api) => unknown
  }
  let hooks: Hooks | undefined
  let context: ToolPluginContext | undefined
  let started = false
  let initialPanel: ToolPluginPanel | undefined
  let actionId: number | undefined
  let nextId = 0
  const awaiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  function request(method: Extract<ToolPluginMessage, { type: 'request' }>['method'], payload?: unknown) {
    if (awaiting.size >= 8) return Promise.reject(new Error('插件请求过多'))
    const id = ++nextId
    return new Promise((resolve, reject) => {
      awaiting.set(id, { resolve, reject })
      try {
        send({ type: 'request', id, actionId, method, payload })
      } catch (error) {
        awaiting.delete(id)
        reject(error)
      }
    })
  }

  const api = Object.freeze({
    render(panel: ToolPluginPanel) {
      if (started) send({ type: 'panel', panel })
      else initialPanel = panel
    },
    context: () => context && { ...context },
    storage: Object.freeze({
      get: () => request('storage.get'),
      set: (record: object) => request('storage.set', record),
    }),
    studio: Object.freeze({
      setPen: (pen: { color?: string; brush?: string }) => request('studio.setPen', pen),
    }),
  })
  Object.defineProperty(scope, 'MoewPlugin', {
    value: Object.freeze({
      register(handlers: Hooks) {
        if (hooks || !handlers || typeof handlers !== 'object') throw new Error('每个插件只能注册一次')
        hooks = handlers
      },
    }),
  })
  // Tools use a single disposable worker. Browser CSP remains responsible for network isolation.
  for (const name of ['Worker', 'SharedWorker', 'BroadcastChannel']) Object.defineProperty(scope, name, { value: undefined })

  scope.addEventListener('message', event => {
    const message = (event as MessageEvent<ToolPluginHostMessage>).data
    void (async () => {
      if (message.type === 'response') {
        const pending = awaiting.get(message.id)
        if (!pending) return
        awaiting.delete(message.id)
        if (message.ok) pending.resolve(message.value)
        else pending.reject(new Error(message.error || '请求未获准'))
      } else if (message.type === 'context') {
        if (!hooks) throw new Error('插件缺少注册入口')
        if (!context) {
          context = message.value
          await hooks.onStart?.(api)
          started = true
          send({ type: 'ready' })
          if (initialPanel) send({ type: 'panel', panel: initialPanel })
          initialPanel = undefined
        } else {
          context = message.value
          await hooks.onContextChange?.({ ...context }, api)
        }
      } else if (message.type === 'action' && hooks && started && actionId === undefined) {
        actionId = message.id
        try { await hooks.onAction?.(message.action, api) }
        finally {
          actionId = undefined
          send({ type: 'action-done', id: message.id })
        }
      }
    })().catch(() => send({ type: 'error' }))
  })
  scope.addEventListener('unhandledrejection', () => send({ type: 'error' }))
}

function frameRunner(sourcePrefix: string, maximumSource: number) {
  function connect(event: MessageEvent) {
    if (event.source !== parent || event.origin !== new URL(location.href).origin || event.ports.length !== 1) return
    const data = event.data
    if (data?.type !== 'moew-plugin-connect' || typeof data.source !== 'string' ||
      new TextEncoder().encode(data.source).length > maximumSource || !data.context) return
    window.removeEventListener('message', connect)
    const port = event.ports[0]
    const url = URL.createObjectURL(new Blob([sourcePrefix, data.source, '\n'], { type: 'text/javascript' }))
    let worker: Worker
    try {
      worker = new Worker(url)
    } catch {
      port.postMessage({ type: 'error' })
      return
    } finally {
      URL.revokeObjectURL(url)
    }
    let sent = 0
    let windowStart = performance.now()
    const fail = () => {
      worker.terminate()
      port.postMessage({ type: 'error' })
    }
    worker.onerror = event => { event.preventDefault(); fail() }
    worker.onmessageerror = fail
    worker.onmessage = ({ data }) => {
      const now = performance.now()
      if (now - windowStart >= 1000) { sent = 0; windowStart = now }
      if (++sent > 48) { fail(); return }
      try {
        const payload = JSON.stringify(data)
        if (!payload || payload.length > 8192) { fail(); return }
        port.postMessage(JSON.parse(payload))
      } catch { fail() }
    }
    port.onmessage = ({ data }) => worker.postMessage(data)
    port.onmessageerror = fail
    window.addEventListener('pagehide', () => { worker.terminate(); port.close() }, { once: true })
    worker.postMessage({ type: 'context', value: data.context })
  }
  window.addEventListener('message', connect)
}

function runtimeScript(entry: Function, argumentsSource = '') {
  const body = entry.toString()
  const call = `(${body})(${argumentsSource});`
  // tsx preserves inner function names with an outside helper. Names do not affect the protocol.
  return /\b__name\(/.test(body) ? `{ const __name = value => value; ${call} }` : call
}

const source = runtimeScript(workerSdk) + '\n'
const runner = runtimeScript(frameRunner, `${JSON.stringify(source)}, ${toolPluginSourceLimit}`)
const scriptHash = createHash('sha256').update(runner).digest('base64')
export const pluginSandboxHtml = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>喵朵朵插件运行环境</title><script>${runner}</script></html>`
export const pluginSandboxCsp = `default-src 'none'; script-src 'sha256-${scriptHash}'; worker-src blob:; connect-src 'none'; frame-ancestors 'self'; sandbox allow-scripts; base-uri 'none'; form-action 'none'`
