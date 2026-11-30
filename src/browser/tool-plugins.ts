import { brushes, type BrushKind } from '../shared/protocol.js'
import {
  toolPluginApiVersion, toolPluginIdPattern, toolPluginSourceLimit,
  type ToolPluginBundle, type ToolPluginCapability, type ToolPluginCatalog,
  type ToolPluginContext, type ToolPluginHostMessage, type ToolPluginPanel, type ToolPluginSummary,
} from '../shared/plugins.js'
import { api, button, dialog, el } from './api.js'

const permissionLabels = { 'studio.pen': '更改画室的本机画笔与颜色', storage: '读取并保存本插件的本机偏好' } satisfies Record<ToolPluginCapability, string>
const actionIdPattern = /^[A-Za-z0-9_-]{1,40}$/
const colorPattern = /^#[0-9a-f]{6}$/i
const requestTimeout = 6000
const actionTimeout = 4000
const checkInterval = 15000
const storageLimit = 2048
const encoder = new TextEncoder()

type PenChange = { color?: string; brush?: BrushKind }

interface ToolPluginOptions {
  context: () => ToolPluginContext | undefined
  accountId: () => string | undefined
  setPen: (change: PenChange) => void
}

interface PluginAction {
  id: number
  started: boolean
  used: Set<string>
  timer?: number
}

interface PluginSession {
  plugin: ToolPluginSummary
  controller: AbortController
  owner: string | undefined
  context: ToolPluginContext
  frame?: HTMLIFrameElement
  port?: MessagePort
  startup?: number
  check?: number
  lastRequestId: number
  nextActionId: number
  budget: { at: number; count: number }
  ready: boolean
  action?: PluginAction
  actions: HTMLElement
  message: HTMLElement
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

function sequenceId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function parseToolPluginPanel(value: unknown): ToolPluginPanel | undefined {
  if (!record(value) || Object.keys(value).some(key => key !== 'text' && key !== 'actions')) return
  const { text, actions } = value
  if (text !== undefined && (typeof text !== 'string' || text.length > 400)) return
  if (actions !== undefined && (!Array.isArray(actions) || actions.length > 8)) return
  const buttons: NonNullable<ToolPluginPanel['actions']> = []
  const ids = new Set<string>()
  for (const item of actions ?? []) {
    if (!record(item) || typeof item.id !== 'string' || !actionIdPattern.test(item.id) || ids.has(item.id) ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 60 ||
        (item.disabled !== undefined && typeof item.disabled !== 'boolean')) return
    ids.add(item.id)
    buttons.push({ id: item.id, label: item.label, disabled: item.disabled })
  }
  return { text, actions: buttons }
}

export function serializeToolPluginPreferences(value: unknown): string | undefined {
  if (!record(value)) return
  let remaining = 64
  function valid(item: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 8) return false
    if (item === null || typeof item === 'boolean') return true
    if (typeof item === 'number') return Number.isFinite(item)
    if (typeof item === 'string') return item.length <= storageLimit
    if (Array.isArray(item)) return item.length <= remaining && [...item].every(child => valid(child, depth + 1))
    if (!record(item)) return false
    for (const key in item) {
      if (key.length > storageLimit || !valid(item[key], depth + 1)) return false
    }
    return true
  }
  if (!valid(value, 0)) return
  const serialized = JSON.stringify(value)
  if (encoder.encode(serialized).byteLength <= storageLimit) return serialized
}

export function parseToolPluginPen(value: unknown): PenChange | undefined {
  if (!record(value) || Object.keys(value).some(key => key !== 'color' && key !== 'brush')) return
  const { color, brush } = value
  if (color === undefined && brush === undefined) return
  if (color !== undefined && (typeof color !== 'string' || !colorPattern.test(color))) return
  if (brush !== undefined && (typeof brush !== 'string' || !Object.hasOwn(brushes, brush))) return
  return { color, brush: brush as BrushKind | undefined }
}

function describesSamePlugin(received: ToolPluginSummary | undefined, approved: ToolPluginSummary) {
  return received?.enabled === true && received.apiVersion === toolPluginApiVersion &&
    received.id === approved.id && received.revision === approved.revision &&
    received.capabilities.length === approved.capabilities.length &&
    received.capabilities.every(capability => approved.capabilities.includes(capability))
}

function makeButton(label: string) {
  const control = document.createElement('button')
  control.type = 'button'
  control.textContent = label
  return control
}

function preferenceKey(owner: string | undefined, pluginId: string) {
  return 'moew-tool-plugin:' + JSON.stringify([owner ?? null, pluginId])
}

export function setupToolPlugins(options: ToolPluginOptions) {
  const sheet = dialog('plugins-dialog')
  const status = el('plugins-status')
  const list = el('plugins-list')
  const panel = el('plugins-panel')
  let catalogRequest: AbortController | undefined
  let catalogTimer: number | undefined
  let catalogStamp: string | undefined
  let active: PluginSession | undefined

  function cleanup() {
    catalogRequest?.abort()
    catalogRequest = undefined
    window.clearInterval(catalogTimer)
    catalogTimer = undefined
    catalogStamp = undefined
    dispose()
    list.replaceChildren()
    status.textContent = ''
  }

  function close() {
    cleanup()
    if (sheet.open) sheet.close()
  }

  function dispose() {
    const session = active
    active = undefined
    if (session) {
      session.controller.abort()
      window.clearTimeout(session.startup)
      window.clearTimeout(session.action?.timer)
      window.clearInterval(session.check)
      session.port?.close()
      session.frame?.remove()
    }
    panel.hidden = true
    panel.replaceChildren()
  }

  function fail(session: PluginSession, reason: string) {
    if (active !== session) return
    dispose()
    scheduleCatalog()
    status.textContent = reason
  }

  function current(session: PluginSession) {
    return active === session && sheet.open && !document.hidden && !session.controller.signal.aborted &&
      session.owner === options.accountId() && session.context.scene === options.context()?.scene
  }

  function catalog(signal: AbortSignal) {
    return api<ToolPluginCatalog>('plugins', 'GET', undefined, AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]))
  }

  function renderCatalog(plugins: ToolPluginSummary[]) {
    const stamp = JSON.stringify(plugins)
    if (catalogStamp === stamp) return false
    catalogStamp = stamp
    list.replaceChildren(...plugins.filter(plugin => plugin.enabled && plugin.apiVersion === toolPluginApiVersion &&
      toolPluginIdPattern.test(plugin.id)).map(plugin => {
      const row = document.createElement('li')
      const name = document.createElement('strong')
      name.textContent = plugin.name + ' · ' + plugin.version
      const description = document.createElement('p')
      description.textContent = plugin.description ?? ''
      const permissions = document.createElement('p')
      const labels = plugin.capabilities.map(capability => permissionLabels[capability])
      permissions.textContent = labels.length ? '权限：' + labels.join('、') : '仅在此面板显示工具内容'
      const run = makeButton('运行 ' + plugin.name)
      run.addEventListener('click', event => {
        if (event.isTrusted) void start(plugin)
      })
      row.append(name)
      if (description.textContent) row.append(description)
      row.append(permissions, run)
      return row
    }))
    return true
  }

  function listError(reason: string) {
    catalogStamp = undefined
    status.textContent = reason
    const row = document.createElement('li')
    const retry = makeButton('重新加载工具插件')
    retry.addEventListener('click', () => { void loadCatalog() })
    row.append(retry)
    list.replaceChildren(row)
  }

  function scheduleCatalog() {
    if (catalogTimer !== undefined) return
    catalogTimer = window.setInterval(() => {
      if (sheet.open && !document.hidden && !active && !catalogRequest) void loadCatalog(true)
    }, 30_000)
  }

  async function loadCatalog(background = false) {
    catalogRequest?.abort()
    const request = new AbortController()
    catalogRequest = request
    if (!background) status.textContent = '正在加载工具插件…'
    try {
      const { plugins } = await catalog(request.signal)
      if (request !== catalogRequest || !sheet.open || (background && active)) return
      if (renderCatalog(plugins) || !background) {
        status.textContent = list.childElementCount ? '选择工具并确认它申请的权限。' : '当前没有启用的工具插件。'
      }
    } catch {
      if (!request.signal.aborted && sheet.open && !background) listError('工具插件暂时无法加载。')
    } finally {
      if (catalogRequest === request) catalogRequest = undefined
    }
  }

  function open(event: MouseEvent) {
    if (!event.isTrusted || !options.context() || sheet.open) return
    sheet.showModal()
    scheduleCatalog()
    void loadCatalog()
  }

  async function verifyInstalled(session: PluginSession) {
    try {
      const { plugins } = await catalog(session.controller.signal)
      if (!current(session)) return false
      if (describesSamePlugin(plugins.find(plugin => plugin.id === session.plugin.id), session.plugin)) return true
      fail(session, '工具插件已停用或更新，请重新选择。')
      renderCatalog(plugins)
    } catch {
      if (current(session)) {
        fail(session, '暂时无法确认工具插件可用，请重新加载。')
        listError('暂时无法确认工具插件可用，请重新加载。')
      }
    }
    return false
  }

  function send(session: PluginSession, message: ToolPluginHostMessage) {
    session.port?.postMessage(message)
  }

  async function runAction(session: PluginSession, actionName: string) {
    if (!current(session) || !session.ready || session.action) return
    const action: PluginAction = { id: ++session.nextActionId, started: false, used: new Set() }
    session.action = action
    session.actions.toggleAttribute('inert', true)
    if (!await verifyInstalled(session) || !current(session)) return
    action.started = true
    action.timer = window.setTimeout(() => fail(session, '插件操作超时，已停止运行。'), actionTimeout)
    send(session, { type: 'action', action: actionName, id: action.id })
  }

  function renderPanel(session: PluginSession, definition: ToolPluginPanel) {
    session.message.textContent = definition.text ?? ''
    const focused = (document.activeElement as HTMLElement | null)?.dataset.pluginAction
    const controls = (definition.actions ?? []).map(action => {
      const control = makeButton(action.label)
      control.dataset.pluginAction = action.id
      control.disabled = action.disabled ?? false
      control.addEventListener('click', event => {
        if (event.isTrusted) void runAction(session, action.id)
      })
      return control
    })
    session.actions.replaceChildren(...controls)
    controls.find(control => control.dataset.pluginAction === focused && !control.disabled)?.focus()
  }

  function handleRequest(session: PluginSession, message: Record<string, unknown>) {
    const id = message.id
    const method = message.method
    if (!sequenceId(id) || id <= session.lastRequestId || typeof method !== 'string') {
      fail(session, '插件发送了无效请求，已停止运行。')
      return
    }
    session.lastRequestId = id
    const answer = (ok: boolean, value?: unknown, error?: string) => send(session, { type: 'response', id, ok, value, error })
    const reject = (reason: string) => answer(false, undefined, reason)
    const action = session.action
    const canWrite = action?.started && message.actionId === action.id && !action.used.has(method)
    const key = preferenceKey(session.owner, session.plugin.id)
    if (method === 'storage.get' || method === 'storage.set') {
      if (!session.plugin.capabilities.includes('storage')) { reject('此插件未获得存储权限'); return }
      try {
        if (method === 'storage.get') {
          const stored = localStorage.getItem(key)
          const data = stored && stored.length <= storageLimit ? JSON.parse(stored) : null
          answer(true, serializeToolPluginPreferences(data) === undefined ? null : data)
        } else {
          if (!canWrite) { reject('请先点击插件操作按钮'); return }
          const data = serializeToolPluginPreferences(message.payload)
          if (data === undefined) { reject('本机偏好必须是 2 KiB 以内的 JSON 对象'); return }
          action.used.add(method)
          localStorage.setItem(key, data)
          answer(true)
        }
      } catch { reject('本机存储不可用') }
      return
    }
    if (method === 'studio.setPen') {
      if (!session.plugin.capabilities.includes('studio.pen')) { reject('此插件未获得画笔权限'); return }
      if (!canWrite || !options.context()?.canUsePen) { reject('请在可绘画的画室点击插件操作按钮'); return }
      const change = parseToolPluginPen(message.payload)
      if (!change) { reject('画笔参数无效'); return }
      action.used.add(method)
      options.setPen(change)
      answer(true)
      return
    }
    reject('未知插件接口')
  }

  function onMessage(session: PluginSession, data: unknown) {
    if (!current(session)) return
    const now = performance.now()
    if (now - session.budget.at >= 1000) session.budget = { at: now, count: 0 }
    if (++session.budget.count > 24 || !record(data) || data.type === 'error') {
      fail(session, '工具插件运行失败，已停止运行。')
      return
    }
    if (data.type === 'ready' && !session.ready) {
      session.ready = true
      window.clearTimeout(session.startup)
      status.textContent = '工具插件已运行。'
      session.check = window.setInterval(() => { void verifyInstalled(session) }, checkInterval)
      updateContext()
      return
    }
    if (session.ready && data.type === 'panel') {
      const definition = parseToolPluginPanel(data.panel)
      if (definition) { renderPanel(session, definition); return }
    }
    if (data.type === 'request' && (session.ready || data.method === 'storage.get')) { handleRequest(session, data); return }
    if (session.ready && data.type === 'action-done' && session.action?.started && data.id === session.action.id) {
      window.clearTimeout(session.action.timer)
      session.action = undefined
      session.actions.removeAttribute('inert')
      return
    }
    fail(session, '插件发送了无效消息，已停止运行。')
  }

  async function start(plugin: ToolPluginSummary) {
    const context = options.context()
    if (!context || !sheet.open || document.hidden) return
    catalogRequest?.abort()
    catalogRequest = undefined
    window.clearInterval(catalogTimer)
    catalogTimer = undefined
    dispose()
    const title = document.createElement('h3')
    title.textContent = plugin.name
    const message = document.createElement('p')
    const actions = document.createElement('div')
    actions.className = 'actions'
    const stop = makeButton('停止插件')
    stop.className = 'quiet'
    stop.addEventListener('click', () => { dispose(); scheduleCatalog(); status.textContent = '工具插件已停止。' })
    const session: PluginSession = {
      plugin, actions, message, context, owner: options.accountId(), controller: new AbortController(),
      lastRequestId: 0, nextActionId: 0, ready: false, budget: { at: performance.now(), count: 0 },
    }
    active = session
    panel.hidden = false
    panel.replaceChildren(title, message, actions, stop)
    status.textContent = '正在启动工具插件…'
    try {
      const { plugin: latest, source } = await api<ToolPluginBundle>('plugins/' + plugin.id, 'GET', undefined,
        AbortSignal.any([session.controller.signal, AbortSignal.timeout(requestTimeout)]))
      if (!current(session)) return
      if (!describesSamePlugin(latest, plugin) || typeof source !== 'string' ||
          !source.length || source.length > toolPluginSourceLimit || encoder.encode(source).byteLength > toolPluginSourceLimit) {
        fail(session, '工具插件已更新，请重新加载后再运行。')
        listError('工具插件已更新，请重新加载后再运行。')
        return
      }
      const frame = document.createElement('iframe')
      frame.hidden = true
      frame.title = '工具插件隔离环境'
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.src = '/plugin-runtime/v1'
      const { port1, port2 } = new MessageChannel()
      session.frame = frame
      session.port = port1
      session.controller.signal.addEventListener('abort', () => { port2.close() }, { once: true })
      port1.onmessage = event => onMessage(session, event.data)
      port1.onmessageerror = () => fail(session, '插件消息无法读取，已停止运行。')
      session.startup = window.setTimeout(() => fail(session, '工具插件启动超时。'), requestTimeout)
      frame.addEventListener('load', () => {
        if (!current(session)) return
        session.context = options.context()!
        try {
          frame.contentWindow?.postMessage({ type: 'moew-plugin-connect', source, context: session.context }, '*', [port2])
        } catch { fail(session, '工具插件隔离环境无法启动。') }
      }, { once: true })
      document.body.append(frame)
    } catch {
      if (current(session)) {
        fail(session, '工具插件无法启动，请重新加载。')
        listError('工具插件无法启动，请重新加载。')
      }
    }
  }

  function updateContext() {
    const next = options.context()
    const session = active
    if (!next || (session && next.scene !== session.context.scene)) { if (sheet.open) close(); return }
    if (!session?.ready || !current(session) || next.canUsePen === session.context.canUsePen) return
    session.context = next
    send(session, { type: 'context', value: next })
  }

  for (const id of ['lobby-plugins', 'studio-plugins']) button(id).addEventListener('click', open)
  button('plugins-close').addEventListener('click', close)
  sheet.addEventListener('cancel', event => { event.preventDefault(); close() })
  sheet.addEventListener('close', () => { if (!sheet.open) cleanup() })
  document.addEventListener('visibilitychange', () => { if (document.hidden && sheet.open) close() })
  window.addEventListener('pagehide', close)
  return { close, updateContext }
}
