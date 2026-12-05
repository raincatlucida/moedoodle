import { api, button, el, form, input, select } from './api.js'

interface SharedAiSettings {
  enabled: boolean
  baseUrl: string
  model: string
  hasKey: boolean
  dailyLimit: number
  encryptionReady: boolean
  allowedBaseUrls: string[]
}

export function setupAdminSharedAi(signal: AbortSignal, headers: Record<string, string>) {
  const endpoint = 'admin/ai-shared'
  const details = el<HTMLDetailsElement>('admin-ai-shared')
  const settingsForm = form('admin-ai-shared-form')
  const enabled = input('admin-ai-shared-enabled')
  const url = select('admin-ai-shared-url')
  const model = input('admin-ai-shared-model')
  const key = input('admin-ai-shared-key')
  const limit = input('admin-ai-shared-limit')
  const save = button('admin-ai-shared-save')
  const remove = button('admin-ai-shared-remove')
  const reload = button('admin-ai-shared-retry')
  const keyStatus = el('admin-ai-shared-key-state')
  const status = el('admin-ai-shared-status')
  let settings: SharedAiSettings | undefined
  let busy = false

  function synchronizeControls() {
    settingsForm.setAttribute('aria-busy', String(busy))
    for (const control of [enabled, url, model, key, limit, save]) {
      control.disabled = busy || !settings?.encryptionReady
    }
    remove.hidden = !settings?.hasKey
    remove.disabled = reload.disabled = busy
  }

  function showSettings(next: SharedAiSettings) {
    settings = next
    enabled.checked = next.enabled
    url.replaceChildren(...next.allowedBaseUrls.map(baseUrl => new Option(baseUrl, baseUrl)))
    if (!next.allowedBaseUrls.includes(next.baseUrl)) {
      const removedUrl = new Option(next.baseUrl + '（已停用）', next.baseUrl)
      removedUrl.disabled = true
      url.append(removedUrl)
    }
    url.value = next.baseUrl
    model.value = next.model
    limit.value = String(next.dailyLimit)
    key.value = ''
    keyStatus.textContent = next.hasKey ? '已加密保存。填写新密钥可替换。' : '尚未保存共享密钥。'
    settingsForm.hidden = false
  }

  async function run(update = false, removeKey = false) {
    if (busy || signal.aborted || (update && !settings)) return
    const draft = removeKey && settings ? {
      enabled: false, baseUrl: settings.baseUrl, model: settings.model, dailyLimit: settings.dailyLimit, key: null,
    } : {
      enabled: enabled.checked, baseUrl: url.value, model: model.value.trim(),
      dailyLimit: Number(limit.value), key: key.value.trim() || undefined,
    }
    if (update && !removeKey) {
      if (!draft.key && settings?.hasKey && draft.baseUrl !== settings.baseUrl) {
        status.textContent = '更换服务地址时，请填写对应的新 API Key。'
        key.focus()
        return
      }
      if (draft.enabled && (!draft.model || (!draft.key && !settings?.hasKey))) {
        status.textContent = '开放共享服务前，请填写模型并保存 API Key。'
        return
      }
    }
    busy = true
    synchronizeControls()
    status.textContent = update ? '正在保存共享服务…' : '正在加载共享服务…'
    try {
      const next = await api<SharedAiSettings>(endpoint, update ? 'PUT' : 'GET', update ? draft : undefined,
        AbortSignal.any([signal, AbortSignal.timeout(8000)]), headers)
      if (signal.aborted) return
      showSettings(next)
      if (!next.encryptionReady) status.textContent = '服务器尚未配置密钥加密。'
      else if (removeKey) status.textContent = '共享密钥已删除，服务已停用。'
      else if (update) status.textContent = '共享服务已保存。'
      else status.textContent = ''
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof Error && error.name !== 'TimeoutError'
        ? error.message : '操作超时，请重试。'
    } finally {
      busy = false
      if (!signal.aborted) synchronizeControls()
    }
  }

  details.addEventListener('toggle', () => {
    if (details.open) void run()
    else key.value = ''
  }, { signal })
  reload.addEventListener('click', () => { void run() }, { signal })
  settingsForm.addEventListener('submit', event => {
    event.preventDefault()
    void run(true)
  }, { signal })
  remove.addEventListener('click', () => { void run(true, true) }, { signal })
  signal.addEventListener('abort', () => {
    details.open = false
    settingsForm.hidden = true
    key.value = ''
    keyStatus.textContent = ''
    status.textContent = ''
  }, { once: true })
}
