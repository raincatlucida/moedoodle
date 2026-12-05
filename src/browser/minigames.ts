import { bundledGamePlugins, isMinigame, minigameModes, type BundledGamePluginCatalog, type MinigameMode, type MinigameReplay, type MinigameReplayStep, type MinigameReplaySummary, type MinigameScore } from '../shared/minigames.js'
import { modeLabels, type Command, type RoomState } from '../shared/protocol.js'
import { reviewAccountHeader } from '../shared/review-posts.js'
import { api, bind, button, dialog, el, form, input, makeButton, select, showError, submit } from './api.js'
import { renderMarksToCanvas } from './board-render.js'

export const privateMinigameStage = (state: RoomState | null) =>
  Boolean(state?.minigame && bundledGamePlugins[state.minigame.mode].privatePlay && !['finished', 'reveal'].includes(state.minigame.phase))

export function minigameRoomStatus(room: RoomState, viewerId?: string) {
  const mode = room.room.mode
  if (!isMinigame(mode)) return undefined
  const active = room.minigame
  if (!active) {
    const online = room.players.filter(player => player.online).length
    if (room.room.minigameEnabled === false) return '管理员已停用此游戏'
    const needed = bundledGamePlugins[mode].minPlayers
    return online < needed ? `等待玩家 · 至少 ${needed} 人开局`
      : room.host === viewerId ? '玩家已就绪，可以开始' : '等待房主开局'
  }
  if (active.phase === 'finished') {
    const leader = active.scores?.slice().sort((a, b) => b.score - a.score)[0]
    return leader ? `对局结束 · 最高 ${leader.score} 分` : active.replayId ? '对局结束，可以看回放' : '对局结束'
  }
  if (active.phase === 'reveal') return active.prompt || room.prompt ? `答案：${active.prompt ?? room.prompt}` : '本轮揭晓'
  if (active.phase === 'choosing') return room.choices?.length ? '请选择本轮题目' : '画师正在选题'
  if (active.submitted && mode === 'duet') return '已交卷，等待另一位画师'

  const progress = mode === 'duet' ? '' : `第 ${active.step}/${active.totalSteps} ${mode === 'lightning' ? '轮' : '棒'} · `
  if (active.task === 'draw') return progress + (active.prompt ? `题目：${active.prompt}` : '轮到你作画')
  if (active.task === 'guess') return progress + '看画猜词'
  if (active.submitted && mode === 'lightning') return progress + '已猜中，等待其他玩家'
  if (mode === 'relay' && active.prompt) return progress + `题目：${active.prompt}`
  if (room.players.some(player => player.id === viewerId && player.spectator)) return progress + '旁观中'
  return progress + (mode === 'telephone' && active.phase === 'guessing' ? '等待猜手交棒' : '等待画手完成')
}

function seats(mode: MinigameMode) {
  const { minPlayers, maxPlayers } = bundledGamePlugins[mode]
  return minPlayers === maxPlayers ? `${minPlayers} 人` : `${minPlayers}–${maxPlayers} 人`
}

const stepStatus: Record<MinigameReplayStep['status'], string> = {
  submitted: '已提交', timeout: '超时', skipped: '跳过', left: '离开', ended: '提前结束',
}

function stamp(date: number) {
  return new Date(date).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' })
}

function scoreRows(scores: MinigameScore[]) {
  const sorted = scores.slice().sort((a, b) => b.score - a.score)
  let rank = 1
  return sorted.map((score, index) => {
    if (index && sorted[index - 1].score !== score.score) rank = index + 1
    const item = document.createElement('li')
    item.textContent = `第 ${rank} 名 · ${score.name} · ${score.score} 分`
    return item
  })
}

function stepCard(replay: MinigameReplay, step: MinigameReplayStep) {
  const card = document.createElement('article')
  card.className = 'minigame-step-card'
  const meta = document.createElement('h3')
  meta.textContent = `${step.playerName} · ${step.kind === 'drawing' ? '作画' : '猜词'} · ${stepStatus[step.status]}`
  card.append(meta)
  const descriptions = [
    step.prompt ? `题目：${step.prompt}` : '',
    step.text ? `猜测：${step.text}` : '',
    step.correctPlayers ? `答对：${step.correctPlayers.length ? step.correctPlayers.map(id => replay.scores?.find(score => score.id === id)?.name ?? id).join('、') : '本轮无人答对'}` : '',
  ].filter(Boolean)
  for (const text of descriptions) {
    const value = document.createElement('p')
    value.textContent = text
    card.append(value)
  }
  if (step.marks?.length) {
    const canvas = document.createElement('canvas')
    canvas.width = 480
    canvas.height = 360
    canvas.setAttribute('role', 'img')
    canvas.setAttribute('aria-label', step.playerName + '的画作')
    const ctx = canvas.getContext('2d')
    if (ctx) renderMarksToCanvas(ctx, step.marks, canvas.width)
    card.append(canvas)
  } else if (step.kind === 'drawing') {
    const empty = document.createElement('p')
    empty.className = 'minigame-empty-board'
    empty.textContent = '这一步没有笔迹'
    card.append(empty)
  }
  return card
}

function renderReplay(replay: MinigameReplay) {
  const body = el('minigame-replay-body')
  body.replaceChildren()
  const details = document.createElement('p')
  details.className = 'minigame-replay-meta'
  details.textContent = [modeLabels[replay.mode], stamp(replay.createdAt), replay.endedEarly ? '提前结束' : '', replay.prompt ? '起始题目：' + replay.prompt : ''].filter(Boolean).join(' · ')
  body.append(details)
  if (replay.scores?.length) {
    const scores = document.createElement('ol')
    scores.className = 'minigame-scores'
    scores.setAttribute('aria-label', '本局排名')
    scores.append(...scoreRows(replay.scores))
    body.append(scores)
  }
  if (!replay.steps.length) {
    const empty = document.createElement('p')
    empty.textContent = '这局没有留下可回放的步骤'
    body.append(empty)
    return
  }
  if (replay.mode === 'duet') {
    const comparison = document.createElement('div')
    comparison.className = 'minigame-comparison'
    comparison.append(...replay.steps.map(step => stepCard(replay, step)))
    body.append(comparison)
    return
  }
  const controls = document.createElement('div')
  controls.className = 'minigame-replay-controls'
  const label = document.createElement('label')
  label.textContent = '回放进度'
  const steps = document.createElement('select')
  label.append(steps)
  const frame = document.createElement('div')
  steps.replaceChildren(...replay.steps.map((step, index) => new Option(
    `${index + 1}. ${step.playerName} · ${step.kind === 'drawing' ? '作画' : '猜词'}`, String(index),
  )))
  const previous = makeButton('上一步', () => render(Number(steps.value) - 1))
  const next = makeButton('下一步', () => render(Number(steps.value) + 1))
  function render(index: number) {
    if (index < 0 || index >= replay.steps.length) return
    steps.value = String(index)
    previous.disabled = index === 0
    next.disabled = index === replay.steps.length - 1
    frame.replaceChildren(stepCard(replay, replay.steps[index]))
  }
  steps.addEventListener('change', () => render(Number(steps.value)))
  controls.append(previous, label, next)
  body.append(controls, frame)
  render(0)
}

interface MinigameUiOptions {
  accountId: () => string | undefined
  viewingHistory: () => boolean
  viewingStudio: () => boolean
  openRoom: (mode: MinigameMode) => void
  send: (command: Command) => boolean
  finishStroke: () => void
  notice: (message: string) => void
}

export function setupMinigameUi(options: MinigameUiOptions) {
  let current: RoomState | undefined
  let connected = false
  let offset = 0
  let historyRequest: AbortController | undefined
  const favoriteControls = new Map<string, HTMLButtonElement>()
  const changingFavorite = new Set<string>()
  let detailRequest: AbortController | undefined
  let available: Set<MinigameMode> | undefined
  let catalogRequest: Promise<void> | undefined
  const cards = new Map<MinigameMode, HTMLButtonElement>()
  const catalogStatus = el('minigame-lobby-status')
  const list = el('minigame-history-list')
  const listStatus = el('minigame-history-status')
  const filter = select('minigame-history-mode')
  const periodFilter = select('review-period')
  const favoriteFilter = input('review-favorites')
  const modal = dialog('minigame-replay-dialog')
  const guessForm = form('minigame-guess-form')
  const dateMode = (summary: MinigameReplaySummary) =>
    `${modeLabels[summary.mode]} · ${stamp(summary.createdAt)} · ${summary.stepCount} 步${summary.endedEarly ? ' · 提前结束' : ''}${summary.favorite ? ' · 已收藏置顶' : ''}`

  for (const mode of minigameModes) {
    const entry = makeButton('', () => options.openRoom(mode))
    entry.className = 'entry-card minigame-entry'
    entry.id = `minigame-open-${mode}`
    entry.hidden = true
    const name = document.createElement('strong')
    name.textContent = modeLabels[mode]
    const count = document.createElement('span')
    count.className = 'minigame-seats'
    count.textContent = seats(mode)
    const rule = document.createElement('span')
    rule.className = 'minigame-rule'
    rule.textContent = bundledGamePlugins[mode].description
    entry.append(name, count, rule)
    el('minigame-lobby-cards').append(entry)
    cards.set(mode, entry)
    filter.add(new Option(modeLabels[mode], mode))
  }

  function refreshCatalog() {
    catalogRequest ??= api<BundledGamePluginCatalog>('bundled-game-plugins', 'GET', undefined, AbortSignal.timeout(7000)).then(({ plugins }) => {
      available = new Set(plugins.filter(plugin => plugin.enabled).map(plugin => plugin.id))
      for (const [mode, card] of cards) card.hidden = !available.has(mode)
      catalogStatus.hidden = Boolean(available.size)
      catalogStatus.textContent = available.size ? '' : '暂无已启用的内置小游戏'
    }).catch(() => {
      catalogStatus.hidden = false
      catalogStatus.textContent = '未能刷新小游戏列表，可点击在线画室的「刷新」重试。'
    }).finally(() => { catalogRequest = undefined })
    return catalogRequest
  }

  function allowsNewRoom(mode: string) {
    return !isMinigame(mode) || (available?.has(mode) ?? true)
  }

  function renderRoom(room?: RoomState, online = false) {
    const previous = current?.minigame
    if (room?.minigame?.stepId !== previous?.stepId) guessForm.reset()
    current = room
    connected = online
    const mode = room?.room.mode
    const active = room?.minigame
    const start = button('minigame-start')
    const submitStep = button('minigame-submit')
    const replay = button('minigame-replay')
    const choices = el('minigame-choices')
    const results = el('minigame-results')
    const game = mode && isMinigame(mode) ? bundledGamePlugins[mode] : undefined
    const enabled = Boolean(game)
    const lobby = enabled && (!active || active.phase === 'finished')
    start.hidden = !lobby || room?.host !== options.accountId()
    const unavailable = room?.room.minigameEnabled === false
    start.disabled = unavailable || !online || !game
      || (room?.players.filter(player => player.online).length ?? 0) < game.minPlayers
    start.textContent = unavailable ? '游戏已停用' : active?.phase === 'finished' ? '再来一局' : '开始对局'
    submitStep.hidden = active?.task !== 'draw' || !game?.submitLabel
    submitStep.disabled = !online || !room?.canDraw
    submitStep.textContent = game?.submitLabel ?? ''
    replay.hidden = !active?.replayId
    replay.disabled = !online
    guessForm.hidden = active?.task !== 'guess'
    input('minigame-guess').disabled = !online
    guessForm.querySelector<HTMLButtonElement>('button')!.disabled = !online
    choices.hidden = active?.phase !== 'choosing' || !room?.choices?.length
    choices.replaceChildren(...(choices.hidden ? [] : room?.choices ?? []).map((choice, index) => {
      const element = makeButton(choice, () => send({ type: 'choose', index, choiceSetId: room?.choiceSetId }))
      element.className = 'quiet compact-btn'
      element.disabled = !online
      return element
    }))
    const row = el('minigame-controls').querySelector<HTMLElement>('.minigame-actions')!
    row.hidden = start.hidden && submitStep.hidden && replay.hidden
    el('minigame-controls').hidden = row.hidden && guessForm.hidden && choices.hidden
    results.hidden = active?.phase !== 'finished' || !active.scores?.length
    results.replaceChildren(...(results.hidden ? [] : scoreRows(active?.scores ?? [])))
    if (game?.autoReplay && active?.replayId && active.phase === 'finished' &&
      previous?.id === active.id && previous.phase !== 'finished' && options.viewingStudio() && !document.querySelector('dialog[open]')) {
      void openReplay(active.replayId)
    }
  }

  function send(command: Command) {
    if (!connected || !options.send(command)) options.notice('画室连接暂不可用')
  }

  bind('minigame-start', () => send({ type: 'start' }))
  bind('minigame-submit', () => {
    const active = current?.minigame
    if (active?.task !== 'draw' || !connected) return
    options.finishStroke()
    send({ type: 'minigame-action', stepId: active.stepId, action: 'submit' })
  })
  submit('minigame-guess-form', data => {
    const active = current?.minigame
    const text = String(data.get('text') ?? '').trim()
    if (active?.task !== 'guess' || !text) return
    send({ type: 'minigame-action', stepId: active.stepId, action: 'guess', text })
    guessForm.reset()
  })
  bind('minigame-replay', () => {
    if (current?.minigame?.replayId) return openReplay(current.minigame.replayId)
  })

  async function openReplay(id: string) {
    detailRequest?.abort()
    const request = new AbortController()
    detailRequest = request
    const owner = options.accountId()
    el('minigame-replay-title').textContent = '对局回放'
    el('minigame-replay-status').textContent = '正在读取回放…'
    el('minigame-replay-body').replaceChildren()
    if (!modal.open) modal.showModal()
    try {
      const { replay } = await api<{ replay: MinigameReplay }>('minigame-replays/' + encodeURIComponent(id), 'GET', undefined, request.signal)
      if (detailRequest !== request || options.accountId() !== owner || !modal.open) return
      el('minigame-replay-title').textContent = replay.title
      el('minigame-replay-status').textContent = ''
      renderReplay(replay)
    } catch (error) {
      if (request.signal.aborted || !modal.open) return
      el('minigame-replay-status').textContent = error instanceof Error ? error.message : '回放加载失败'
      el('minigame-replay-body').append(makeButton('重试', () => { void openReplay(id) }))
    }
  }

  modal.addEventListener('close', () => {
    detailRequest?.abort()
    el('minigame-replay-body').replaceChildren()
  })

  function hideHistory() {
    historyRequest?.abort()
    historyRequest = undefined
    favoriteControls.clear()
    list.setAttribute('aria-busy', 'false')
    el('minigame-history').hidden = true
    filter.hidden = true
  }

  function isHistoryOpen() {
    return options.viewingHistory() && select('review-source').value === 'minigames'
  }

  function renderHistoryRow(summary: MinigameReplaySummary, owner: string) {
    const row = document.createElement('li')
    const title = document.createElement('strong')
    title.textContent = summary.title
    const detail = document.createElement('small')
    detail.textContent = dateMode(summary)
    const info = document.createElement('div')
    info.append(title, detail)
    const actions = document.createElement('div')
    actions.className = 'actions'
    const playback = makeButton('播放', () => { void openReplay(summary.id) }, `播放 ${summary.title}`)
    const label = summary.favorite ? '取消收藏' : '收藏并置顶'
    const favorite = makeButton(label, () => {
      if (options.accountId() !== owner || changingFavorite.has(summary.id)) return
      const focused = document.activeElement === favorite
      changingFavorite.add(summary.id)
      favorite.disabled = true
      void api(`minigame-replays/${encodeURIComponent(summary.id)}/favorite`, 'PATCH', {
        favorite: !summary.favorite,
      }, undefined, { [reviewAccountHeader]: owner }).then(() => {
        if (options.accountId() === owner && isHistoryOpen()) return loadHistory()
      }).catch(error => {
        if (options.accountId() === owner && isHistoryOpen()) showError(error)
      }).finally(() => {
        changingFavorite.delete(summary.id)
        if (options.accountId() !== owner || !isHistoryOpen()) return
        const control = favoriteControls.get(summary.id)
        if (control) control.disabled = false
        if (focused) (control ?? input('review-search')).focus({ preventScroll: true })
      })
    }, `${label} · ${summary.title}`)
    favorite.setAttribute('aria-pressed', String(Boolean(summary.favorite)))
    favorite.title = '收藏的回放会置顶并保留'
    favorite.disabled = changingFavorite.has(summary.id)
    favoriteControls.set(summary.id, favorite)
    actions.append(playback, favorite)
    row.append(info, actions)
    return row
  }

  async function loadHistory(reset = true) {
    if (!isHistoryOpen() || (!reset && historyRequest)) return
    historyRequest?.abort()
    const owner = options.accountId()
    const more = button('minigame-history-more')
    const retry = button('minigame-history-retry')
    el('minigame-history').hidden = false
    filter.hidden = false
    more.hidden = true
    retry.hidden = true
    if (reset) {
      favoriteControls.clear()
      list.replaceChildren()
      offset = 0
    }
    if (!owner) {
      historyRequest = undefined
      list.setAttribute('aria-busy', 'false')
      listStatus.textContent = '登录后可查看参与过的小游戏'
      return
    }
    const request = new AbortController()
    historyRequest = request
    listStatus.textContent = '正在读取小游戏回放…'
    list.setAttribute('aria-busy', 'true')
    const q = input('review-search').value.trim()
    const period = periodFilter.value || 'all'
    const favorite = favoriteFilter.checked ? 'only' : 'all'
    const query = new URLSearchParams({ offset: String(offset), limit: '24', period, favorite })
    if (q) query.set('q', q)
    if (filter.value) query.set('mode', filter.value)
    try {
      const response = await api<{ replays: MinigameReplaySummary[]; total: number; hasMore: boolean }>('minigame-replays?' + query, 'GET', undefined, request.signal)
      if (request.signal.aborted || options.accountId() !== owner) return
      const rows = response.replays.filter(summary => !favoriteControls.has(summary.id)).map(summary => renderHistoryRow(summary, owner))
      list.append(...rows)
      offset += response.replays.length
      listStatus.textContent = response.total ? `已加载 ${list.childElementCount} / ${response.total}`
        : q || filter.value || period !== 'all' || favorite === 'only' ? '没有符合筛选的小游戏回放' : '还没有小游戏回放'
      more.hidden = !response.hasMore || !response.replays.length
    } catch {
      if (request.signal.aborted) return
      listStatus.textContent = '小游戏回放加载失败，请重试'
      retry.hidden = false
    } finally {
      if (historyRequest === request) {
        historyRequest = undefined
        list.setAttribute('aria-busy', 'false')
      }
    }
  }

  filter.addEventListener('change', () => { void loadHistory().catch(showError) })
  bind('minigame-history-more', () => loadHistory(false))
  bind('minigame-history-retry', () => loadHistory(!offset))

  return {
    renderRoom, loadHistory, hideHistory, refreshCatalog, allowsNewRoom, openReplay,
    resetHistory() { filter.value = ''; hideHistory() },
    accountChanged() {
      detailRequest?.abort()
      if (modal.open) modal.close()
      el('minigame-replay-body').replaceChildren()
      hideHistory()
      list.replaceChildren()
      list.removeAttribute('aria-busy')
      listStatus.textContent = ''
    },
  }
}
