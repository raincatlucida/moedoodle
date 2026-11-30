import type { AiPluginSummary } from '../shared/ai-plugins.js'
import { pluginCenterAccountHeader } from '../shared/plugin-center.js'
import type { Mark } from '../shared/protocol.js'
import { ApiResponseError, api, bind, button, dialog, el, form, input, select } from './api.js'
import { renderMarksToCanvas } from './board-render.js'

interface SketchResult {
  marks: Mark[]
  mode: 'local' | 'openai' | 'fallback'
}

export function setupAiSketch(options: {
  accountId: () => string | undefined
  requireUser: (action: () => void) => void
  openDrawing: (title: string, marks: Mark[]) => void
}) {
  const modal = dialog('ai-sketch-dialog')
  const fields = form('ai-sketch-form')
  const pluginSelect = select('ai-sketch-plugin')
  const prompt = el<HTMLTextAreaElement>('ai-sketch-prompt')
  const consentRow = el('ai-sketch-consent-row')
  const consent = input('ai-sketch-consent')
  const generate = button('ai-sketch-generate')
  const retry = button('ai-sketch-retry')
  const status = el('ai-sketch-status')
  const preview = el('ai-sketch-preview')
  const canvas = el<HTMLCanvasElement>('ai-sketch-canvas')
  let plugins: AiPluginSummary[] = []
  let pending: AbortController | undefined
  let catalogRefresh: AbortController | undefined
  let catalogStamp = ''
  let drawing: { title: string; marks: Mark[]; owner: string } | undefined

  function selectedPlugin() {
    return plugins.find(plugin => plugin.id === pluginSelect.value)
  }

  function clearPreview() {
    preview.hidden = true
    drawing = undefined
  }

  function updateForm() {
    const plugin = selectedPlugin()
    const hosted = plugin?.provider === 'openai'
    consentRow.hidden = !hosted
    consent.disabled = !hosted || !!pending
    generate.disabled = !!pending || !plugin || !prompt.value.trim() || (hosted && !consent.checked)
    pluginSelect.disabled = !!pending
    prompt.disabled = !!pending
    fields.setAttribute('aria-busy', String(!!pending))
  }

  function reset() {
    pending?.abort()
    pending = undefined
    catalogRefresh?.abort()
    catalogRefresh = undefined
    catalogStamp = ''
    plugins = []
    pluginSelect.replaceChildren()
    prompt.value = ''
    consent.checked = false
    status.textContent = ''
    fields.hidden = true
    retry.hidden = true
    clearPreview()
    updateForm()
  }

  function close() {
    reset()
    if (modal.open) modal.close()
  }

  function isCurrent(request: AbortController, owner: string) {
    return pending === request && modal.open && options.accountId() === owner
  }

  function applyCatalog(source: AiPluginSummary[]) {
    const published = source.filter(plugin => plugin.enabled)
    const stamp = JSON.stringify(published)
    if (stamp !== catalogStamp) {
      const previous = selectedPlugin()
      catalogStamp = stamp
      plugins = published
      pluginSelect.replaceChildren(...plugins.map(plugin => new Option(plugin.name, plugin.id)))
      pluginSelect.value = plugins.find(plugin => plugin.id === previous?.id)?.id
        ?? plugins.find(plugin => plugin.provider === 'local')?.id ?? plugins[0]?.id ?? ''
      if (JSON.stringify(previous) !== JSON.stringify(selectedPlugin())) consent.checked = false
    }
    fields.hidden = plugins.length === 0
    retry.hidden = plugins.length > 0
  }

  function readCatalog(signal: AbortSignal) {
    return api<{ plugins: AiPluginSummary[] }>('ai-plugins', 'GET', undefined, AbortSignal.any([signal, AbortSignal.timeout(7000)]))
  }

  async function loadPlugins() {
    const owner = options.accountId()
    if (!owner || pending) return
    catalogRefresh?.abort()
    catalogRefresh = undefined
    const request = new AbortController()
    pending = request
    status.textContent = '正在加载草图插件…'
    retry.hidden = true
    fields.hidden = true
    updateForm()
    try {
      const result = await readCatalog(request.signal)
      if (!isCurrent(request, owner)) return
      consent.checked = false
      applyCatalog(result.plugins)
      status.textContent = plugins.length ? '' : '当前没有启用的 AI 草图插件。'
    } catch {
      if (!isCurrent(request, owner)) return
      status.textContent = '暂时无法加载草图插件，请重试。'
      retry.hidden = false
    } finally {
      if (pending === request) {
        pending = undefined
        updateForm()
      }
    }
  }

  async function refreshCatalog() {
    const owner = options.accountId()
    if (!owner || !modal.open || document.hidden || pending || catalogRefresh || !catalogStamp) return
    const request = new AbortController()
    catalogRefresh = request
    try {
      const result = await readCatalog(request.signal)
      if (catalogRefresh !== request || pending || !modal.open || options.accountId() !== owner) return
      const before = catalogStamp
      applyCatalog(result.plugins)
      if (before !== catalogStamp && !drawing) {
        status.textContent = plugins.length ? '可用的草图插件已更新。' : '当前没有启用的 AI 草图插件。'
      }
      updateForm()
    } catch {
      // 目录请求暂时失败时保留当前表单，生成请求仍由服务端校验。
    } finally {
      if (catalogRefresh === request) catalogRefresh = undefined
    }
  }

  async function generateSketch() {
    const owner = options.accountId()
    const plugin = selectedPlugin()
    const topic = prompt.value.trim()
    if (!owner || !plugin || !topic || pending || generate.disabled) return
    catalogRefresh?.abort()
    catalogRefresh = undefined
    const request = new AbortController()
    const body = { pluginId: plugin.id, prompt: topic, ...(plugin.provider === 'openai' && consent.checked && { allowHosted: true }) }
    pending = request
    consent.checked = false
    clearPreview()
    status.textContent = '正在生成草图…'
    updateForm()
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12000)])
      const result = await api<SketchResult>('ai-plugins/sketch', 'POST', body, signal, { [pluginCenterAccountHeader]: owner })
      if (!isCurrent(request, owner)) return
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('当前浏览器无法显示草图预览。')
      renderMarksToCanvas(ctx, result.marks)
      drawing = { title: `AI 草图 · ${topic.replace(/\s+/g, ' ').slice(0, 30)}`, marks: result.marks, owner }
      preview.hidden = false
      status.textContent = result.mode === 'fallback' ? '已用本地模板生成草图。' : '草图已生成。'
    } catch (error) {
      if (!isCurrent(request, owner)) return
      status.textContent = error instanceof Error ? error.message : '草图生成失败，请重试。'
      if (error instanceof ApiResponseError &&
        (error.code === 'ai_plugin_disabled' || error.code === 'ai_plugin_changed' || error.code === 'ai_hosted_consent')) {
        fields.hidden = true
        retry.hidden = false
      }
    } finally {
      if (pending === request) {
        pending = undefined
        updateForm()
      }
    }
  }

  bind('lobby-ai-sketch', () => options.requireUser(() => {
    if (modal.open) return
    reset()
    modal.showModal()
    el('ai-sketch-title').focus()
    void loadPlugins()
  }))
  bind('ai-sketch-retry', loadPlugins)
  bind('ai-sketch-open', () => {
    if (!modal.open || !drawing || options.accountId() !== drawing.owner) return
    const { title, marks } = drawing
    close()
    options.openDrawing(title, marks)
  })
  fields.addEventListener('submit', event => {
    event.preventDefault()
    void generateSketch()
  })
  pluginSelect.addEventListener('change', () => {
    consent.checked = false
    updateForm()
  })
  prompt.addEventListener('input', () => {
    consent.checked = false
    updateForm()
  })
  consent.addEventListener('change', updateForm)
  window.setInterval(() => { void refreshCatalog() }, 30_000)
  document.addEventListener('visibilitychange', () => { void refreshCatalog() })
  modal.addEventListener('close', () => { if (!modal.open) reset() })
  return { close }
}
