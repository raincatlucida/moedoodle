import { toolPluginArchiveLimit, type ToolPluginCatalog, type ToolPluginSummary } from '../shared/plugins.js'
import { api, button, dialog, el, form, input, makeButton } from './api.js'

const endpoint = 'admin/plugins'
const permissions = { 'studio.pen': '修改当前笔刷与颜色', storage: '保存此插件的本机偏好' }

export async function renderAdminPlugins(signal: AbortSignal) {
  const section = el('admin-plugins')
  const uploadForm = form('admin-plugins-upload')
  const file = input('admin-plugins-file')
  const list = el('admin-plugins-list')
  const status = el('admin-plugins-status')
  const retry = button('admin-plugins-retry')
  const modal = dialog('admin-plugins-remove')
  let pending = false
  let loaded = false
  let removing: ToolPluginSummary | undefined

  function syncControls() {
    section.setAttribute('aria-busy', String(pending))
    for (const control of section.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) {
      control.disabled = pending || (!loaded && control !== retry)
    }
  }

  function render(catalog: ToolPluginCatalog) {
    const rows = catalog.plugins.map(plugin => {
      const item = document.createElement('li')
      item.dataset.pluginId = plugin.id
      const title = document.createElement('strong')
      title.textContent = plugin.name
      const detail = document.createElement('p')
      detail.className = 'muted'
      detail.textContent = `${plugin.enabled ? '已启用' : '已停用'} · ${plugin.id} · ${plugin.version} · API ${plugin.apiVersion}`
      const calls = document.createElement('p')
      calls.textContent = plugin.capabilities.length ? plugin.capabilities.map(name => permissions[name]).join('、') : '基础面板'
      const actions = document.createElement('div')
      actions.className = 'actions'
      actions.append(makeButton(plugin.enabled ? '停用' : '启用', () => {
        void run(() => api(`${endpoint}/${plugin.id}`, 'PATCH', { enabled: !plugin.enabled }, signal), plugin.enabled ? '插件已停用' : '插件已启用')
      }), makeButton('移除', () => {
        removing = plugin
        el('admin-plugins-remove-text').textContent = `移除「${plugin.name}」？`
        modal.returnValue = ''
        modal.showModal()
      }))
      item.append(title, detail, calls, actions)
      return item
    })
    if (!rows.length) {
      const item = document.createElement('li')
      item.textContent = '还没有安装工具插件。'
      rows.push(item)
    }
    list.replaceChildren(...rows)
  }

  async function run(action: () => Promise<ToolPluginCatalog>, message: string) {
    if (pending || signal.aborted) return
    pending = true
    retry.hidden = true
    status.textContent = '处理中…'
    syncControls()
    try {
      const catalog = await action()
      if (signal.aborted) return
      loaded = true
      render(catalog)
      status.textContent = message
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error instanceof Error ? error.message : '处理失败，请重试'
      retry.hidden = false
    } finally {
      pending = false
      if (!signal.aborted) syncControls()
    }
  }

  const load = () => run(() => api(endpoint, 'GET', undefined, signal), '')
  uploadForm.addEventListener('submit', event => {
    event.preventDefault()
    const archive = file.files?.[0]
    if (!archive) return
    void run(async () => {
      if (archive.size > toolPluginArchiveLimit) throw new Error('ZIP 不能超过 256 KiB')
      const response = await fetch('/api/' + endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: archive, signal,
      })
      if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('服务器暂时无法接收插件')
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '上传失败')
      if (!signal.aborted) file.value = ''
      return result
    }, '插件已安装，可以启用。')
  }, { signal })
  modal.addEventListener('close', () => {
    const plugin = removing
    removing = undefined
    if (plugin && modal.returnValue === 'remove') void run(() => api(`${endpoint}/${plugin.id}`, 'DELETE', undefined, signal), '插件已移除')
  }, { signal })
  retry.addEventListener('click', () => { void load() }, { signal })
  signal.addEventListener('abort', () => {
    if (modal.open) modal.close()
    file.value = ''
    list.replaceChildren()
    status.textContent = ''
  }, { once: true })
  await load()
}
