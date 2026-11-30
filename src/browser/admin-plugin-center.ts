import { audioArchiveLimit } from '../shared/audio.js'
import { toolPluginArchiveLimit } from '../shared/plugins.js'
import {
  pluginCenterAccountHeader, pluginCenterKinds,
  type PluginCenterActivity, type PluginCenterCatalog, type PluginCenterEntry, type PluginCenterKind,
} from '../shared/plugin-center.js'
import { api, button, dialog, el, form, input, makeButton, select } from './api.js'

const endpoint = 'admin/plugin-center'
const kindLabels = { game: '游戏', audio: '音频', tool: '工具', appearance: '外观', ai: 'AI' } satisfies Record<PluginCenterKind, string>
const actions = { install: '安装', upgrade: '升级', enable: '启用', disable: '停用', remove: '移除' } satisfies Record<PluginCenterActivity['action'], string>
const originLabels = { bundled: '内置', installed: '已安装' }
const changeTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' })

function route(plugin: PluginCenterEntry) {
  return [plugin.kind, plugin.origin, encodeURIComponent(plugin.id)].join('/')
}

async function uploadZip(file: File, kind: PluginCenterKind, upgrade: boolean, headers: Record<string, string>, signal: AbortSignal) {
  if (kind === 'audio' ? file.size > audioArchiveLimit : file.size > toolPluginArchiveLimit) {
    throw new Error(kind === 'audio' ? '音频 ZIP 不能超过 20 MiB' : '插件 ZIP 不能超过 256 KiB')
  }
  const query = new URLSearchParams({ kind })
  if (upgrade) query.set('replace', 'true')
  const response = await fetch('/api/' + endpoint + '?' + query, {
    method: 'POST', headers: { 'Content-Type': 'application/zip', ...headers }, body: file, signal,
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('服务器暂时无法接收插件')
  const result = await response.json() as PluginCenterCatalog & { error?: string }
  if (!response.ok) throw new Error(result.error || '上传失败，请重试')
  return result
}

export async function renderAdminPluginCenter(signal: AbortSignal, ownerId: string) {
  const headers = { [pluginCenterAccountHeader]: ownerId }
  const section = el('admin-plugin-center')
  const uploadForm = form('admin-plugin-upload')
  const uploadKind = select('admin-plugin-upload-kind')
  const submitUpload = button('admin-plugin-upload-submit')
  const archive = input('admin-plugin-file')
  const replace = input('admin-plugin-replace')
  const filter = select('admin-plugin-filter')
  const refresh = button('admin-plugin-refresh')
  const status = el('admin-plugin-status')
  const list = el('admin-plugin-list')
  const audioForm = form('admin-plugin-audio')
  const tracks = select('admin-plugin-track')
  const appearanceForm = form('admin-plugin-appearance')
  const themes = select('admin-plugin-theme')
  const audit = el<HTMLDetailsElement>('admin-plugin-audit')
  const auditList = el('admin-plugin-audit-list')
  const removal = dialog('admin-plugin-remove')
  const toggles = new Map<string, HTMLButtonElement>()
  const cards = new Map<string, { row: HTMLLIElement; content: string }>()
  const emptyCard = document.createElement('li')
  emptyCard.className = 'admin-plugin-empty'
  emptyCard.hidden = true
  emptyCard.textContent = '这个类别还没有插件。'
  list.append(emptyCard)
  let catalog: PluginCenterCatalog | undefined
  let removing: PluginCenterEntry | undefined
  let pending = false
  let trackSignature = ''
  let themeSignature = ''
  let auditSignature = ''

  function options() { return pluginCenterKinds.map(kind => new Option(kindLabels[kind], kind)) }
  uploadKind.replaceChildren(...options())
  filter.replaceChildren(new Option('全部类别', ''), ...options())

  function request(path = endpoint, method = 'GET', body?: unknown) {
    return api<PluginCenterCatalog>(path, method, body, signal, headers)
  }

  function syncControls() {
    list.setAttribute('aria-busy', String(pending))
    for (const control of section.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')) {
      const disabled = pending || (!catalog && control !== refresh)
      if (control.disabled !== disabled) control.disabled = disabled
    }
  }

  function renderEntry(plugin: PluginCenterEntry) {
    const row = document.createElement('li')
    const key = route(plugin)
    row.dataset.pluginKind = plugin.kind
    row.dataset.pluginOrigin = plugin.origin
    row.dataset.pluginId = plugin.id
    const heading = document.createElement('div')
    heading.className = 'admin-plugin-card-heading'
    const name = document.createElement('h3')
    name.textContent = plugin.name
    const state = document.createElement('span')
    state.className = 'admin-plugin-state'
    state.dataset.enabled = String(plugin.enabled)
    state.textContent = plugin.enabled ? '已启用' : '已停用'
    heading.append(name, state)
    const metadata = document.createElement('p')
    metadata.className = 'admin-plugin-card-meta'
    metadata.textContent = [kindLabels[plugin.kind], originLabels[plugin.origin], plugin.version].join(' · ')
    const id = document.createElement('code')
    id.className = 'admin-plugin-card-id'
    id.textContent = plugin.id
    row.append(heading, metadata, id)
    if (plugin.description) {
      const description = document.createElement('p')
      description.className = 'admin-plugin-card-description'
      description.textContent = plugin.description
      row.append(description)
    }
    const permissions = document.createElement('p')
    permissions.className = 'admin-plugin-card-capabilities'
    permissions.textContent = plugin.capabilities.length ? plugin.capabilities.join(' · ') : '无额外权限'
    const controls = document.createElement('div')
    controls.className = 'admin-plugin-card-actions'
    const action = plugin.enabled ? '停用' : '启用'
    const toggle = makeButton(action, () => {
      const focused = document.activeElement === toggle
      void run(() => request(endpoint + '/' + key, 'PATCH', { enabled: !plugin.enabled }), `已${action}「${plugin.name}」。`,
        focused ? () => toggles.get(key)?.focus({ preventScroll: true }) : undefined)
    }, `${action}「${plugin.name}」`)
    if (!plugin.enabled) toggle.className = 'primary'
    controls.append(toggle)
    toggles.set(key, toggle)
    if (plugin.origin === 'installed') {
      const remove = makeButton('移除', () => {
        removing = plugin
        el('admin-plugin-remove-text').textContent = `移除「${plugin.name}」（${kindLabels[plugin.kind]} · ${plugin.id}）？`
        removal.returnValue = ''
        removal.showModal()
      }, `移除「${plugin.name}」`)
      remove.className = 'quiet admin-plugin-remove-action'
      controls.append(remove)
    }
    row.append(permissions, controls)
    return row
  }

  function render() {
    if (!catalog) return
    const kind = filter.value
    const keys = new Set(catalog.plugins.map(route))
    for (const [key, card] of cards) {
      if (keys.has(key)) continue
      card.row.remove()
      cards.delete(key)
      toggles.delete(key)
    }
    let visible = 0
    for (const [index, plugin] of catalog.plugins.entries()) {
      const key = route(plugin)
      const content = JSON.stringify([plugin.name, plugin.version, plugin.description, plugin.enabled, plugin.capabilities])
      let card = cards.get(key)
      if (card?.content !== content) {
        const row = renderEntry(plugin)
        card?.row.replaceWith(row)
        card = { row, content }
        cards.set(key, card)
      }
      const before = list.children[index]
      if (before !== card.row) list.insertBefore(card.row, before ?? emptyCard)
      const hidden = Boolean(kind && kind !== plugin.kind)
      if (card.row.hidden !== hidden) card.row.hidden = hidden
      if (!hidden) visible++
    }
    emptyCard.hidden = visible > 0
    const nextTracks = JSON.stringify(catalog.audio)
    if (trackSignature !== nextTracks) {
      trackSignature = nextTracks
      tracks.replaceChildren(...catalog.audio.tracks.map(track => new Option(track.title, track.id)))
      tracks.value = catalog.audio.defaultTrackId
    }
    audioForm.hidden = Boolean(kind && kind !== 'audio')
    const enabledThemes = catalog.plugins.filter(plugin => plugin.kind === 'appearance' && plugin.enabled)
    const defaultTheme = catalog.appearance.defaultPluginId ?? ''
    const nextThemes = JSON.stringify([defaultTheme, enabledThemes.map(({ id, name }) => [id, name])])
    if (themeSignature !== nextThemes) {
      themeSignature = nextThemes
      themes.replaceChildren(new Option('经典紫', ''), ...enabledThemes.map(plugin => new Option(plugin.name, plugin.id)))
      themes.value = defaultTheme
    }
    appearanceForm.hidden = Boolean(kind && kind !== 'appearance')
    renderAudit()
  }

  function renderAudit() {
    if (!catalog) return
    const kind = filter.value
    const changes = catalog.activity.filter(change => !kind || kind === change.kind)
    audit.hidden = changes.length === 0
    if (!audit.open) return
    const names = new Map(catalog.plugins.map(plugin => [route(plugin), plugin.name]))
    const entries = changes.map(change => [
      change,
      names.get([change.kind, change.origin, encodeURIComponent(change.pluginId)].join('/')) ?? change.pluginId,
    ] as const)
    const signature = JSON.stringify(entries)
    if (signature === auditSignature) return
    auditSignature = signature
    auditList.replaceChildren(...entries.map(([change, name]) => {
      const { kind, origin, pluginId, at, actorName, actorId } = change
      const item = document.createElement('li')
      const timestamp = document.createElement('time')
      timestamp.dateTime = new Date(at).toISOString()
      timestamp.textContent = changeTime.format(at)
      const identity = name === pluginId ? name : `${name}（${pluginId}）`
      item.append(`${actions[change.action]}「${identity}」 · ${kindLabels[kind]} · ${originLabels[origin]} · ${actorName ?? actorId} · `, timestamp)
      return item
    }))
  }

  async function run(operation: () => Promise<PluginCenterCatalog>, message: string, restoreFocus?: () => void) {
    if (pending || signal.aborted) return
    pending = true
    status.textContent = '正在处理…'
    syncControls()
    try {
      const result = await operation()
      if (signal.aborted) return
      catalog = result
      render()
      status.textContent = message
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error instanceof Error ? error.message : '操作失败，请重试'
    } finally {
      pending = false
      if (!signal.aborted) {
        syncControls()
        restoreFocus?.()
      }
    }
  }

  const load = () => run(() => request(), '插件目录已更新。')
  const updateUploadAction = () => { submitUpload.textContent = replace.checked ? '升级插件' : '安装插件' }
  refresh.addEventListener('click', () => { void load() }, { signal })
  filter.addEventListener('change', () => {
    if (filter.value) uploadKind.value = filter.value
    render()
  }, { signal })
  audit.addEventListener('toggle', renderAudit, { signal })
  replace.addEventListener('change', updateUploadAction, { signal })
  uploadForm.addEventListener('submit', event => {
    event.preventDefault()
    const file = archive.files?.[0]
    if (!file) return
    const kind = uploadKind.value as PluginCenterKind
    const upgrade = replace.checked
    void run(async () => {
      const result = await uploadZip(file, kind, upgrade, headers, signal)
      if (!signal.aborted) {
        archive.value = ''
        replace.checked = false
        if (filter.value) filter.value = kind
        updateUploadAction()
      }
      return result
    }, upgrade ? '插件已升级。' : '插件已安装，可在列表中启用。')
  }, { signal })
  audioForm.addEventListener('submit', event => {
    event.preventDefault()
    void run(() => request(endpoint + '/audio-default', 'PATCH', { trackId: tracks.value }), '全站推荐曲目已保存。')
  }, { signal })
  appearanceForm.addEventListener('submit', event => {
    event.preventDefault()
    void run(() => request(endpoint + '/appearance-default', 'PATCH', { pluginId: themes.value || null }), '全站推荐配色已保存。')
  }, { signal })
  removal.addEventListener('close', () => {
    const plugin = removing
    removing = undefined
    if (plugin && removal.returnValue === 'remove') {
      void run(() => request(endpoint + '/' + route(plugin), 'DELETE'), `已移除「${plugin.name}」。`, () => {
        (toggles.get(route(plugin)) ?? filter).focus({ preventScroll: true })
      })
    }
  }, { signal })
  signal.addEventListener('abort', () => {
    if (removal.open) removal.close()
    uploadForm.reset()
    updateUploadAction()
    list.replaceChildren()
    auditList.replaceChildren()
    audit.open = false
    audit.hidden = true
    tracks.replaceChildren()
    audioForm.hidden = true
    appearanceForm.hidden = true
    status.textContent = ''
  }, { once: true })
  await load()
}
