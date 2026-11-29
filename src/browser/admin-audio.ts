import { audioArchiveLimit, builtInTrack, type AdminAudioCatalog, type AudioCue, type InstalledAudioPlugin } from '../shared/audio.js'
import { api, button, dialog, el, form, input, makeButton, select } from './api.js'

const endpoint = 'admin/audio/plugins'
const cueNames: Record<AudioCue, string> = {
  'round-start': '回合开始', reveal: '揭晓', countdown: '倒计时', correct: '猜中', hint: '线索',
}

async function upload(file: File, signal: AbortSignal): Promise<AdminAudioCatalog> {
  if (file.size > audioArchiveLimit) throw new Error('ZIP 不能超过 20 MiB')
  const response = await fetch('/api/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file, signal,
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('服务器暂时无法接收插件')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '插件上传失败')
  return result
}

export async function renderAdminAudio(signal: AbortSignal) {
  const section = el('admin-audio')
  const uploadForm = form('admin-audio-upload')
  const defaultForm = form('admin-audio-default')
  const file = input('admin-audio-file')
  const tracks = select('admin-audio-track')
  const list = el('admin-audio-plugins')
  const status = el('admin-audio-status')
  const retry = button('admin-audio-retry')
  const removeDialog = dialog('admin-audio-remove')
  let catalog: AdminAudioCatalog | undefined
  let pending = false
  let removing: InstalledAudioPlugin | undefined

  function syncControls() {
    section.setAttribute('aria-busy', String(pending))
    for (const control of section.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')) {
      control.disabled = pending || (!catalog && control !== retry)
    }
  }

  function render() {
    if (!catalog) return
    const enabled = catalog.plugins.filter(plugin => plugin.enabled)
    const options = [new Option(builtInTrack.title + '（内置）', builtInTrack.id)]
    for (const plugin of enabled) {
      for (const track of plugin.tracks) options.push(new Option(track.title + ' · ' + plugin.name, track.id))
    }
    tracks.replaceChildren(...options)
    tracks.value = catalog.defaultTrackId
    const rows = catalog.plugins.map(plugin => {
      const row = document.createElement('li')
      row.dataset.pluginId = plugin.id
      const title = document.createElement('strong')
      title.textContent = plugin.name
      const detail = document.createElement('p')
      detail.className = 'muted'
      detail.textContent = `${plugin.enabled ? '已启用' : '已停用'} · ${plugin.id} · v${plugin.version} · ${Math.ceil(plugin.bytes / 1024)} KiB`
      const contents = document.createElement('p')
      contents.textContent = [...plugin.tracks.map(track => track.title), ...plugin.effects.map(cue => cueNames[cue])].join('、')
      const actions = document.createElement('div')
      actions.className = 'actions'
      const toggle = makeButton(plugin.enabled ? '停用' : '启用', () => {
        void run(() => api(endpoint + '/' + plugin.id, 'PATCH', { enabled: !plugin.enabled }, signal), plugin.enabled ? '插件已停用' : '插件已启用')
      })
      const remove = makeButton('移除', () => {
        removing = plugin
        el('admin-audio-remove-description').textContent = '移除「' + plugin.name + '」及它的曲目和音效？'
        removeDialog.returnValue = ''
        removeDialog.showModal()
      })
      actions.append(toggle, remove)
      row.append(title, detail, contents, actions)
      return row
    })
    if (!rows.length) {
      const empty = document.createElement('li')
      empty.textContent = '还没有安装音频插件。'
      rows.push(empty)
    }
    list.replaceChildren(...rows)
  }

  async function run(action: () => Promise<AdminAudioCatalog>, message: string) {
    if (pending || signal.aborted) return
    pending = true
    retry.hidden = true
    status.textContent = '处理中…'
    syncControls()
    try {
      const next = await action()
      if (signal.aborted) return
      catalog = next
      render()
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
      const result = await upload(archive, signal)
      if (!signal.aborted) file.value = ''
      return result
    }, '插件已安装，可以启用。')
  }, { signal })
  defaultForm.addEventListener('submit', event => {
    event.preventDefault()
    void run(() => api('admin/audio/default-track', 'PATCH', { trackId: tracks.value }, signal), '推荐曲目已保存')
  }, { signal })
  removeDialog.addEventListener('close', () => {
    const plugin = removing
    removing = undefined
    if (plugin && removeDialog.returnValue === 'remove') {
      void run(() => api(endpoint + '/' + plugin.id, 'DELETE', undefined, signal), '插件已移除')
    }
  }, { signal })
  retry.addEventListener('click', () => { void load() }, { signal })
  signal.addEventListener('abort', () => {
    if (removeDialog.open) removeDialog.close()
    file.value = ''
    list.replaceChildren()
    tracks.replaceChildren()
    status.textContent = ''
  }, { once: true })
  await load()
}
