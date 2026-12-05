import type { PersonalAiKind, PersonalAiSettings, PersonalAiSize } from '../shared/ai-plugins.js'
import { pluginCenterAccountHeader } from '../shared/plugin-center.js'
import type { Mark } from '../shared/protocol.js'
import { ApiResponseError, api, bind, button, dialog, el, form, input, select } from './api.js'
import { renderMarksToCanvas } from './board-render.js'

interface PersonalAiConfig {
  settings: PersonalAiSettings
  allowedBaseUrls: string[]
  encryptionReady: boolean
  revision: string | null
  canConfigure?: boolean
  shared?: { baseUrl: string; model: string; revision: string }
}

type AiSource = 'personal' | 'shared'

interface AiDrawingContext {
  id: string
  prompt?: string
  room?: { roomId: string; roundKey: string }
}

interface AiPreview {
  marks: Mark[]
  previewId?: string
  revision: string
}

const endpoint = 'ai-plugins/personal'
const accountHeaders = (owner: string) => ({ [pluginCenterAccountHeader]: owner })
const failureMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.name !== 'TimeoutError' ? error.message : fallback

function availableService(config: PersonalAiConfig, source: AiSource) {
  if (!config.encryptionReady) return
  if (source === 'shared') return config.shared
  const { settings, revision } = config
  if (config.canConfigure !== false && revision && settings.hasKey && settings.model && config.allowedBaseUrls.includes(settings.baseUrl)) {
    return { baseUrl: settings.baseUrl, model: settings.model, revision }
  }
}

export function setupPersonalAi(options: {
  accountId: () => string | undefined
  context: () => AiDrawingContext | undefined
  configure: () => void
  applyLocal: (title: string, marks: Mark[]) => void
  applyOnline: (previewId: string) => boolean
  applied: () => void
}) {
  const modal = dialog('personal-ai-dialog')
  const title = el('personal-ai-title')
  const fields = form('personal-ai-form')
  const source = select('personal-ai-source')
  const sourceField = el('personal-ai-source-field')
  const kind = select('personal-ai-drawing-kind')
  const theme = el<HTMLTextAreaElement>('personal-ai-prompt')
  const hint = el<HTMLTextAreaElement>('personal-ai-hint')
  const consent = input('personal-ai-consent')
  const disclosure = el('personal-ai-disclosure')
  const generate = button('personal-ai-generate')
  const configure = button('personal-ai-configure')
  const retry = button('personal-ai-retry')
  const apply = button('personal-ai-apply')
  const preview = el('personal-ai-preview')
  const canvas = el<HTMLCanvasElement>('personal-ai-canvas')
  const status = el('personal-ai-status')

  const settingsTree = el<HTMLDetailsElement>('personal-ai-settings')
  const settingsForm = form('personal-ai-settings-form')
  const settingsStatus = el('personal-ai-settings-status')
  const settingsRetry = button('personal-ai-settings-retry')
  const baseUrl = select('personal-ai-base-url')
  const model = input('personal-ai-model')
  const key = input('personal-ai-key')
  const size = select('personal-ai-size')
  const defaultKind = select('personal-ai-kind')
  const keyState = el('personal-ai-key-state')
  const remove = button('personal-ai-key-remove')
  let settingsVisible = false
  let settingsRequest: AbortController | undefined
  let savedSettings: PersonalAiSettings | undefined
  let settingsEncryptionReady = false

  let session: { owner: string; context: AiDrawingContext; preferred?: PersonalAiKind } | undefined
  let activeConfig: PersonalAiConfig | undefined
  let request: AbortController | undefined
  let result: (AiPreview & { title: string; source: AiSource }) | undefined
  let applyTimer: number | undefined

  function readSettings(owner: string, signal: AbortSignal) {
    return api<PersonalAiConfig>(endpoint, 'GET', undefined,
      AbortSignal.any([signal, AbortSignal.timeout(8000)]), accountHeaders(owner))
  }

  function renderSettings(config: PersonalAiConfig) {
    const { settings, allowedBaseUrls, encryptionReady } = config
    if (config.canConfigure === false) {
      settingsForm.hidden = true
      settingsStatus.textContent = config.shared
        ? '站点共享 AI 已开放。登录正式账号后可配置个人服务。'
        : '登录正式账号后可配置个人 AI 服务。'
      return
    }
    savedSettings = settings
    settingsEncryptionReady = encryptionReady
    baseUrl.replaceChildren(...allowedBaseUrls.map(url => new Option(url, url)))
    if (!allowedBaseUrls.includes(settings.baseUrl)) {
      const unavailable = new Option(settings.baseUrl + '（已停用）', settings.baseUrl)
      unavailable.disabled = true
      baseUrl.append(unavailable)
    }
    baseUrl.value = settings.baseUrl
    model.value = settings.model
    size.value = settings.size
    defaultKind.value = settings.kind
    key.value = ''
    keyState.textContent = settings.hasKey ? '已保存。填写新密钥可替换。' : '尚未保存密钥。'
    remove.hidden = !settings.hasKey
    settingsForm.hidden = !encryptionReady && !settings.hasKey
    settingsStatus.textContent = !encryptionReady ? '服务器尚未配置密钥加密，请联系管理员。'
      : !allowedBaseUrls.includes(settings.baseUrl) ? '已保存的服务地址已停用，请重新选择。' : ''
    setSettingsBusy(false)
  }

  function setSettingsBusy(busy: boolean) {
    settingsForm.setAttribute('aria-busy', String(busy))
    for (const control of [baseUrl, model, key, size, defaultKind, button('personal-ai-settings-save')]) {
      control.disabled = busy || !settingsEncryptionReady
    }
    remove.disabled = busy
  }

  async function loadSettings() {
    if (!settingsVisible || !settingsTree.open || settingsRequest) return
    settingsRetry.hidden = true
    const owner = options.accountId()
    if (!owner) {
      settingsStatus.textContent = '登录正式账号后可保存个人 AI 设置。'
      return
    }
    const job = new AbortController()
    settingsRequest = job
    settingsStatus.textContent = '正在加载 AI 设置…'
    try {
      const config = await readSettings(owner, job.signal)
      if (settingsRequest === job && owner === options.accountId()) renderSettings(config)
    } catch (error) {
      if (settingsRequest !== job) return
      settingsStatus.textContent = failureMessage(error, '加载 AI 设置失败，请重试。')
      settingsRetry.hidden = false
    } finally {
      if (settingsRequest === job) settingsRequest = undefined
    }
  }

  function resetSettings() {
    settingsRequest?.abort()
    settingsRequest = undefined
    savedSettings = undefined
    settingsEncryptionReady = false
    settingsForm.hidden = true
    settingsRetry.hidden = true
    settingsStatus.textContent = ''
    baseUrl.replaceChildren()
    settingsForm.reset()
    key.value = ''
    keyState.textContent = ''
    setSettingsBusy(false)
  }

  function setSettingsVisible(visible: boolean) {
    if (settingsVisible === visible) return
    settingsVisible = visible
    if (visible) void loadSettings()
    else resetSettings()
  }

  function refreshIdentity() {
    close()
    resetSettings()
    void loadSettings()
  }

  async function saveSettings(deleteKey = false) {
    const owner = options.accountId()
    if (!settingsVisible || !owner || !savedSettings || settingsRequest || settingsForm.hidden
      || (!settingsEncryptionReady && !deleteKey)) return
    const previous = savedSettings
    const values = deleteKey ? previous : {
      baseUrl: baseUrl.value,
      model: model.value.trim(),
      size: size.value as PersonalAiSize,
      kind: defaultKind.value as PersonalAiKind,
    }
    const secret = deleteKey ? null : key.value.trim() || undefined
    if (previous.hasKey && previous.baseUrl !== values.baseUrl && !secret) {
      settingsStatus.textContent = '更换服务地址时，请填写对应的新 API Key。'
      key.focus()
      return
    }
    const job = new AbortController()
    settingsRequest = job
    setSettingsBusy(true)
    settingsStatus.textContent = deleteKey ? '正在删除密钥…' : '正在保存 AI 设置…'
    try {
      const config = await api<PersonalAiConfig>(endpoint, 'PUT', {
        baseUrl: values.baseUrl, model: values.model, size: values.size, kind: values.kind, key: secret,
      }, AbortSignal.any([job.signal, AbortSignal.timeout(8000)]), accountHeaders(owner))
      if (settingsRequest !== job || owner !== options.accountId()) return
      renderSettings(config)
      settingsStatus.textContent = deleteKey ? '已删除 API Key。' : '个人 AI 设置已保存。'
    } catch (error) {
      if (settingsRequest !== job) return
      settingsStatus.textContent = failureMessage(error, '保存 AI 设置失败，请重试。')
      if (error instanceof ApiResponseError && error.code === 'ai_provider_unavailable') settingsRetry.hidden = false
    } finally {
      if (settingsRequest === job) {
        settingsRequest = undefined
        setSettingsBusy(false)
      }
    }
  }

  function current() {
    return Boolean(session && modal.open && options.accountId() === session.owner
      && options.context()?.id === session.context.id)
  }

  function cancelApply() {
    if (applyTimer !== undefined) window.clearTimeout(applyTimer)
    applyTimer = undefined
  }

  function resetPreview() {
    result = undefined
    preview.hidden = true
  }

  function selectedSource(): AiSource {
    return source.value === 'shared' ? 'shared' : 'personal'
  }

  function renderDialog() {
    const mode = selectedSource()
    const service = activeConfig && availableService(activeConfig, mode)
    disclosure.textContent = service
      ? `${mode === 'shared' ? '通过站点共享服务' : '通过个人服务'}发送至 ${service.baseUrl}\n题目：${theme.value.trim() || '请填写主题'}\n附加提示词：${hint.value.trim() || '无'}`
      : ''
    const busy = !!request || applyTimer !== undefined
    source.disabled = kind.disabled = theme.disabled = hint.disabled = consent.disabled = busy
    generate.disabled = busy || !service || !theme.value.trim() || !consent.checked
    apply.disabled = busy
    fields.setAttribute('aria-busy', String(busy))
  }

  function resetDialog() {
    request?.abort()
    request = undefined
    cancelApply()
    session = undefined
    activeConfig = undefined
    resetPreview()
    fields.reset()
    fields.hidden = true
    sourceField.hidden = true
    configure.hidden = true
    retry.hidden = true
    status.textContent = ''
    renderDialog()
  }

  function close() {
    resetDialog()
    if (modal.open) modal.close()
  }

  async function loadDialogConfig() {
    if (!session || !current() || request) return
    const { owner, preferred } = session
    const job = new AbortController()
    request = job
    retry.hidden = true
    configure.hidden = true
    status.textContent = '正在加载 AI 服务…'
    try {
      const config = await readSettings(owner, job.signal)
      if (request !== job || !current()) return
      const { settings } = config
      const hasPersonal = !!availableService(config, 'personal')
      const hasShared = !!availableService(config, 'shared')
      if (hasPersonal || hasShared) {
        activeConfig = config
        source.value = hasPersonal ? 'personal' : 'shared'
        sourceField.hidden = !hasPersonal || !hasShared
        kind.value = preferred ?? settings.kind
        fields.hidden = false
        status.textContent = !hasPersonal && hasShared ? '正在使用站点共享 AI，无需配置 API Key。' : ''
      } else if (!config.encryptionReady) {
        status.textContent = '服务器尚未配置密钥加密，请联系管理员。'
        configure.hidden = config.canConfigure === false || !settings.hasKey
      } else if (config.canConfigure === false) {
        status.textContent = '站点共享 AI 暂不可用。登录正式账号后可配置个人服务。'
      } else if (!config.allowedBaseUrls.includes(settings.baseUrl)) {
        configure.hidden = false
        status.textContent = '已保存的 AI 服务已停用，请在设置中更换服务或删除旧密钥。'
      } else {
        configure.hidden = false
        status.textContent = '请先选择 AI 服务并保存模型和 API Key。'
      }
    } catch (error) {
      if (request !== job || !current()) return
      status.textContent = failureMessage(error, '加载 AI 服务失败，请重试。')
      retry.hidden = false
    } finally {
      if (request === job) {
        request = undefined
        renderDialog()
      }
    }
  }

  function open(preferred?: PersonalAiKind) {
    const owner = options.accountId()
    const context = options.context()
    if (!context || modal.open) return
    resetDialog()
    modal.showModal()
    title.focus()
    if (!owner) {
      status.textContent = '登录或以游客身份进入后，即可使用已开放的 AI 服务。'
      return
    }
    session = { owner, context, preferred }
    theme.value = context.prompt ?? ''
    theme.readOnly = context.prompt !== undefined
    void loadDialogConfig()
  }

  async function generatePreview() {
    if (!session || !current() || !activeConfig || generate.disabled) return
    const mode = selectedSource()
    const service = availableService(activeConfig, mode)
    if (!service) return
    const canConfigure = activeConfig.canConfigure !== false
    const { context, owner } = session
    const job = new AbortController()
    request = job
    resetPreview()
    const topic = theme.value.trim()
    const drawingKind = kind.value as PersonalAiKind
    const drawingTitle = `AI ${drawingKind === 'art' ? '画作' : '草图'} · ${topic.replace(/\s+/g, ' ').slice(0, 30)}`
    const payload = {
      kind: drawingKind, baseUrl: service.baseUrl, source: mode,
      ...context.room,
      prompt: context.room && context.prompt !== undefined ? undefined : topic,
      hint: hint.value.trim() || undefined,
      consent: true,
    }
    consent.checked = false
    status.textContent = '正在生成预览…'
    renderDialog()
    try {
      const response = await api<AiPreview>(endpoint + '/generate', 'POST', payload,
        AbortSignal.any([job.signal, AbortSignal.timeout(25000)]), accountHeaders(owner))
      if (request !== job || !current()) return
      if (context.room && !response.previewId) throw new Error('服务器未返回可上板的预览。')
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('当前浏览器无法显示画作预览。')
      renderMarksToCanvas(ctx, response.marks)
      result = { ...response, title: drawingTitle, source: mode }
      preview.hidden = false
      status.textContent = '预览仅自己可见。'
    } catch (error) {
      if (request !== job || !current()) return
      status.textContent = failureMessage(error, 'AI 生成超时，请重试。')
      if (error instanceof ApiResponseError &&
        ['ai_provider_changed', 'ai_settings_changed', 'ai_settings_required', 'ai_encryption_unavailable', 'ai_shared_unavailable'].includes(error.code ?? '')) {
        activeConfig = undefined
        fields.hidden = true
        retry.hidden = false
        configure.hidden = !canConfigure
      }
    } finally {
      if (request === job) {
        request = undefined
        renderDialog()
        if (result) apply.focus()
      }
    }
  }

  async function applyPreview() {
    if (!current() || !result || !session || apply.disabled) return
    if (!session.context.room) {
      const { title: drawingTitle, marks, revision, source: mode } = result
      const { owner } = session
      const job = new AbortController()
      request = job
      status.textContent = '正在确认 AI 设置…'
      renderDialog()
      try {
        const config = await readSettings(owner, job.signal)
        if (request !== job || !current()) return
        if (availableService(config, mode)?.revision !== revision) {
          resetPreview()
          activeConfig = undefined
          fields.hidden = true
          retry.hidden = false
          configure.hidden = config.canConfigure === false
          status.textContent = 'AI 设置或服务已变化，请重新加载后生成。'
          return
        }
        options.applyLocal(drawingTitle, marks)
        close()
      } catch (error) {
        if (request === job && current()) status.textContent = failureMessage(error, '无法放入画板，请重试。')
      } finally {
        if (request === job) {
          request = undefined
          renderDialog()
        }
      }
      return
    }
    if (!result.previewId || !options.applyOnline(result.previewId)) {
      status.textContent = '画室连接不可用，请重新连接后再试。'
      return
    }
    status.textContent = '正在放入画板…'
    applyTimer = window.setTimeout(() => {
      applyTimer = undefined
      resetPreview()
      status.textContent = '画室未确认上板，检查画板后可重新生成。'
      renderDialog()
    }, 8000)
    renderDialog()
  }

  function accept(previewId: string) {
    if (!result || result.previewId !== previewId || !current()) return
    close()
    options.applied()
  }

  function reject(message: string) {
    if (applyTimer === undefined || !modal.open) return false
    cancelApply()
    status.textContent = message
    renderDialog()
    return true
  }

  function updateContext() {
    if (session && !current()) close()
  }

  settingsTree.addEventListener('toggle', () => {
    if (settingsTree.open && !savedSettings) void loadSettings()
  })
  settingsForm.addEventListener('submit', event => { event.preventDefault(); void saveSettings() })
  bind('personal-ai-settings-retry', loadSettings)
  bind('personal-ai-key-remove', () => saveSettings(true))
  fields.addEventListener('submit', event => { event.preventDefault(); void generatePreview() })
  for (const field of [source, kind, theme, hint]) field.addEventListener('input', () => {
    consent.checked = false
    resetPreview()
    if (activeConfig) status.textContent = ''
    renderDialog()
  })
  consent.addEventListener('change', renderDialog)
  bind('personal-ai-configure', () => { close(); options.configure() })
  bind('personal-ai-retry', loadDialogConfig)
  bind('personal-ai-apply', applyPreview)
  modal.addEventListener('close', () => { if (!modal.open) resetDialog() })

  return { open, close, accept, reject, updateContext, setSettingsVisible, refreshIdentity }
}
