import { gamePluginAccountHeader, type GamePluginCatalog, type GamePluginSession, type GamePluginSummary } from '../shared/game-plugins.js'
import { api, ApiResponseError, bind, button, dialog, el, feedback as showFeedback, makeButton } from './api.js'

interface GamePluginsOptions {
  inLobby: () => boolean
  accountId: () => string | undefined
  requireUser: (action: () => void) => void
  refreshIdentity: () => Promise<void>
}

export function setupGamePlugins({ inLobby, accountId, requireUser, refreshIdentity }: GamePluginsOptions) {
  const modal = dialog('game-plugins-dialog')
  const title = el('game-plugins-title')
  const status = el('game-plugins-status')
  const retry = button('game-plugins-retry')
  const catalog = el('game-plugins-list')
  const game = el('game-plugin-play')
  const progress = el('game-plugin-progress')
  const clock = el('game-plugin-timer')
  const feedback = el('game-plugin-feedback')
  const question = el('game-plugin-question')
  const swatch = el('game-plugin-swatch')
  const choices = el('game-plugin-options')
  const result = el('game-plugin-result')
  const replay = button('game-plugin-replay')
  let request: AbortController | undefined
  let retryAction: (() => void) | undefined
  let session: GamePluginSession | undefined
  let timer: number | undefined
  let deadline: number | undefined
  let catalogRefresh: AbortController | undefined
  let catalogStamp = ''

  function stopTimer() {
    window.clearInterval(timer)
    timer = undefined
    deadline = undefined
  }

  function reset() {
    catalogRefresh?.abort()
    catalogRefresh = undefined
    catalogStamp = ''
    request?.abort()
    request = undefined
    stopTimer()
    retryAction = undefined
    session = undefined
    status.textContent = ''
    retry.hidden = true
    catalog.replaceChildren()
    choices.replaceChildren()
    feedback.textContent = ''
    feedback.hidden = true
    result.textContent = ''
    result.hidden = true
    replay.hidden = true
    clock.hidden = true
    clock.textContent = ''
    swatch.hidden = true
    swatch.style.removeProperty('--game-swatch')
    modal.removeAttribute('aria-busy')
  }

  function close() {
    reset()
    if (modal.open) modal.close()
  }

  function syncControls() {
    modal.setAttribute('aria-busy', String(Boolean(request)))
    retry.hidden = !retryAction
    replay.disabled = Boolean(request)
    for (const control of [...catalog.querySelectorAll('button'), ...choices.querySelectorAll('button')]) {
      control.disabled = Boolean(request || retryAction)
    }
  }

  async function run<T>(load: (signal: AbortSignal) => Promise<T>, apply: (value: T, roundTripMs: number) => void,
    again: () => void, loading = '正在加载…') {
    if (request || !modal.open || !inLobby()) return
    const controller = new AbortController()
    request = controller
    retryAction = undefined
    status.textContent = loading
    syncControls()
    try {
      const sentAt = performance.now()
      const value = await load(controller.signal)
      if (request !== controller || !modal.open || !inLobby()) return
      request = undefined
      status.textContent = ''
      apply(value, performance.now() - sentAt)
    } catch (error) {
      if (controller.signal.aborted || !modal.open || !inLobby()) return
      if (error instanceof ApiResponseError && (error.status === 401 || error.code === 'game_plugin_identity_changed')) {
        close()
        showFeedback(error.message)
        void refreshIdentity().catch(() => undefined)
        return
      }
      status.textContent = error instanceof Error ? error.message : '操作失败，请重试'
      if (!game.hidden && error instanceof ApiResponseError && error.status === 404) {
        stopTimer()
        choices.replaceChildren()
        clock.hidden = true
        question.hidden = false
        question.textContent = '请返回目录重新选择游戏。'
      } else {
        retryAction = again
      }
    } finally {
      if (request === controller) request = undefined
      if (!controller.signal.aborted && modal.open) syncControls()
    }
  }

  function renderCatalog({ plugins }: GamePluginCatalog, active: GamePluginSession | null) {
    const stamp = JSON.stringify([plugins, active?.id ?? null])
    if (stamp === catalogStamp) return
    catalogStamp = stamp
    const focused = document.activeElement
    const focusId = focused?.closest<HTMLElement>('[data-game-plugin-id]')?.dataset.gamePluginId
    const resumeFocused = focused?.id === 'game-plugins-resume'
    const items: HTMLLIElement[] = []
    if (active) {
      const item = document.createElement('li')
      const name = document.createElement('h3')
      name.textContent = active.plugin.name
      const detail = document.createElement('p')
      detail.className = 'muted'
      detail.textContent = '开始其他游戏将替换这局进度。'
      const resume = makeButton('继续上次游戏', () => { resumeSession(active) })
      resume.id = 'game-plugins-resume'
      item.append(name, detail, resume)
      items.push(item)
    }
    for (const plugin of plugins) {
      if (plugin.id === active?.plugin.id) continue
      const item = document.createElement('li')
      item.dataset.gamePluginId = plugin.id
      const name = document.createElement('h3')
      name.textContent = plugin.name
      const detail = document.createElement('p')
      detail.className = 'muted'
      detail.textContent = `${plugin.roundCount} 题 · ${plugin.secondsPerQuestion ? `每题 ${plugin.secondsPerQuestion} 秒` : '不限时'}`
      item.append(name, detail)
      if (plugin.description) {
        const description = document.createElement('p')
        description.textContent = plugin.description
        item.append(description)
      }
      item.append(makeButton('开始游戏', () => enter(plugin), `开始游戏 · ${plugin.name}`))
      items.push(item)
    }
    if (!items.length) {
      const empty = document.createElement('li')
      empty.textContent = '暂无可玩的游戏插件。'
      items.push(empty)
    }
    catalog.replaceChildren(...items)
    if (focusId || resumeFocused) {
      const target = resumeFocused ? catalog.querySelector<HTMLButtonElement>('#game-plugins-resume')
        : items.find(item => item.dataset.gamePluginId === focusId)?.querySelector('button')
      const focusTarget = target ?? title
      focusTarget.focus({ preventScroll: true })
    }
  }

  function readCatalog(owner: string | undefined, signal: AbortSignal) {
    return Promise.all([
      api<GamePluginCatalog>('game-plugins', 'GET', undefined, signal),
      owner ? api<GamePluginSession | null>('game-plugin-sessions/current', 'GET', undefined, signal,
        { [gamePluginAccountHeader]: owner }) : null,
    ])
  }

  async function refreshCatalog() {
    if (document.hidden || !modal.open || !inLobby() || catalog.hidden || !catalogStamp || request || catalogRefresh) return
    const owner = accountId()
    const controller = new AbortController()
    catalogRefresh = controller
    try {
      const [published, active] = await readCatalog(owner, AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]))
      if (catalogRefresh === controller && modal.open && !catalog.hidden && !request && accountId() === owner) {
        renderCatalog(published, active)
        syncControls()
      }
    } catch {
      // 保留上一次成功的目录，开局时由服务器再次校验。
    } finally {
      if (catalogRefresh === controller) catalogRefresh = undefined
    }
  }

  function showCatalog() {
    reset()
    title.textContent = '游戏插件'
    catalog.hidden = false
    game.hidden = true
    modal.scrollTop = 0
    title.focus({ preventScroll: true })
    function load() {
      const owner = accountId()
      void run(signal => readCatalog(owner, signal), ([published, active]) => { renderCatalog(published, active) }, load)
    }
    load()
  }

  function showGame(plugin: GamePluginSummary) {
    if (!modal.open) modal.showModal()
    reset()
    title.textContent = plugin.name
    game.hidden = false
    catalog.hidden = true
    progress.textContent = ''
    question.textContent = ''
    question.hidden = true
    modal.scrollTop = 0
    title.focus({ preventScroll: true })
  }

  function begin(plugin: GamePluginSummary) {
    const owner = accountId()
    if (!owner || !inLobby()) return
    showGame(plugin)
    const headers = { [gamePluginAccountHeader]: owner }
    function start() {
      void run(signal => api<GamePluginSession>(`game-plugins/${encodeURIComponent(plugin.id)}/sessions`, 'POST',
        undefined, signal, headers), renderSession, start)
    }
    start()
  }

  function enter(plugin: GamePluginSummary) {
    if (!accountId()) close()
    requireUser(() => { begin(plugin) })
  }

  function loadSession(id: string, owner: string, signal: AbortSignal) {
    return api<GamePluginSession>(`game-plugin-sessions/${encodeURIComponent(id)}`, 'GET', undefined, signal,
      { [gamePluginAccountHeader]: owner })
  }

  function resumeSession(current: GamePluginSession) {
    const owner = accountId()
    if (!owner || !inLobby()) return
    showGame(current.plugin)
    const load = () => {
      void run(signal => loadSession(current.id, owner, signal), renderSession, load)
    }
    load()
  }

  function submitAnswer(option: number | null) {
    const current = session
    const owner = accountId()
    if (!current?.question || !owner) return
    void run(async signal => {
      try {
        const next = await api<GamePluginSession>(`game-plugin-sessions/${encodeURIComponent(current.id)}/answer`, 'POST',
          { step: current.step, option }, signal, { [gamePluginAccountHeader]: owner })
        return { next, resynced: false }
      } catch (error) {
        if (option !== null || !(error instanceof ApiResponseError) || error.code !== 'game_plugin_answer_invalid') throw error
        // 网络延迟会让本地估算提前。重读服务器时间后保留完整剩余时长。
        const next = await loadSession(current.id, owner, signal)
        return { next, resynced: true }
      }
    }, ({ next, resynced }, roundTripMs) => { renderSession(next, resynced ? 0 : roundTripMs) },
    () => { submitAnswer(option) }, '正在提交…')
  }

  function updateTimer() {
    if (deadline === undefined) return
    const remaining = Math.max(0, Math.ceil((deadline - performance.now()) / 1000))
    const label = `剩余 ${remaining} 秒`
    if (clock.textContent !== label) clock.textContent = label
    if (remaining === 0 && !request && !retryAction) {
      stopTimer()
      submitAnswer(null)
    }
  }

  function renderSession(next: GamePluginSession, roundTripMs: number) {
    stopTimer()
    session = next
    const { plugin, score, question: latest, previous, finished, stats } = next
    title.textContent = plugin.name
    progress.textContent = finished
      ? `本局完成 · 答对 ${score} / ${plugin.roundCount} 题`
      : `第 ${next.step + 1} / ${plugin.roundCount} 题 · 已答对 ${score} 题`
    if (previous) {
      const correct = previous.correctLabel
      const verdict = previous.selectedOption === previous.correctOption ? '答对了。'
        : previous.selectedOption === null ? `时间到，正确答案是「${correct}」。` : `正确答案是「${correct}」。`
      feedback.textContent = previous.explanation ? `${verdict}\n${previous.explanation}` : verdict
    }
    feedback.hidden = !previous
    replay.hidden = !finished
    result.hidden = !stats
    result.textContent = stats ? `已完成 ${stats.plays} 局 · 最高正确率 ${stats.bestPercent}%` : ''
    question.hidden = !latest
    question.textContent = latest?.prompt ?? ''
    swatch.hidden = !latest?.swatch
    if (latest?.swatch && /^#[0-9a-f]{6}$/i.test(latest.swatch)) swatch.style.setProperty('--game-swatch', latest.swatch)
    else swatch.style.removeProperty('--game-swatch')
    choices.replaceChildren(...(latest?.options.map((option, index) => {
      const item = document.createElement('li')
      const choose = makeButton(`${index + 1}. ${option}`, () => { submitAnswer(index) })
      choose.dataset.gameOption = String(index)
      item.append(choose)
      return item
    }) ?? []))

    clock.hidden = latest?.deadline === undefined
    if (latest?.deadline !== undefined) {
      deadline = performance.now() + Math.max(0, latest.deadline - next.serverNow - roundTripMs / 2)
      timer = window.setInterval(updateTimer, 200)
      updateTimer()
    }
    modal.scrollTop = 0
    if (latest) question.focus({ preventScroll: true })
    else replay.focus({ preventScroll: true })
  }

  bind('lobby-game-plugins', () => {
    if (!inLobby()) return
    if (!modal.open) modal.showModal()
    showCatalog()
  })
  bind('game-plugin-back', showCatalog)
  bind('game-plugins-retry', () => { retryAction?.() })
  bind('game-plugin-replay', () => { if (session?.finished) begin(session.plugin) })
  window.setInterval(() => { void refreshCatalog() }, 30_000)
  document.addEventListener('visibilitychange', () => { void refreshCatalog() })
  modal.addEventListener('close', () => { if (!modal.open) reset() })

  return { close }
}
