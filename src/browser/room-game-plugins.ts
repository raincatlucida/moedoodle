import type { GamePluginCatalog, RoomGamePluginMember, RoomGamePluginView } from '../shared/game-plugins.js'
import type { RoomGamePluginCommand } from '../shared/validation.js'
import { api, bind, button, dialog, el, input, makeButton } from './api.js'
import { setupRoomGameControl } from './room-game-control.js'

export interface RoomGamePluginContext {
  roomId: string
  selfId: string
  hostId?: string
  connected: boolean
  visible: boolean
  canInvite: boolean
  canControlGame: boolean
  members: RoomGamePluginMember[]
}

interface RoomGamePluginOptions {
  send(command: RoomGamePluginCommand): boolean
  copyInvite(fallback: HTMLInputElement): Promise<boolean>
}

const phaseText = {
  waiting: '正在招募玩家',
  question: '正在答题',
  reveal: '答案揭晓',
  finished: '游戏结束',
} as const

export function setupRoomGamePlugins({ send, copyInvite }: RoomGamePluginOptions) {
  const toggle = button('room-game-plugin-toggle')
  const announcer = el('room-game-plugin-announcer')
  const modal = dialog('room-game-plugin-dialog')
  const title = el('room-game-plugin-title')
  const phase = el('room-game-plugin-phase')
  const status = el('room-game-plugin-status')
  const connection = el('room-game-plugin-connection')
  const catalog = el('room-game-plugin-catalog')
  const catalogStatus = el('room-game-plugin-catalog-status')
  const catalogRetry = button('room-game-plugin-catalog-retry')
  const play = el('room-game-plugin-play')
  const roster = el('room-game-plugin-players')
  const prompt = el('room-game-plugin-prompt')
  const choices = el('room-game-plugin-options')
  const swatch = el('room-game-plugin-swatch')
  const clock = el('room-game-plugin-timer')
  const revealed = el('room-game-plugin-reveal')
  const join = button('room-game-plugin-join')
  const decline = button('room-game-plugin-decline')
  const start = button('room-game-plugin-start')
  const next = button('room-game-plugin-next')
  const closeGame = button('room-game-plugin-close-game')
  const share = button('room-game-plugin-share')
  const shareField = input('room-game-plugin-share-field')
  const gameControl = setupRoomGameControl()
  let context: RoomGamePluginContext | undefined
  let game: RoomGamePluginView | null = null
  let ready = false
  let declinedGame: string | undefined
  let pending: RoomGamePluginCommand | undefined
  let commandTimer: number | undefined
  let clockTimer: number | undefined
  let deadlineAt: number | undefined
  let catalogRequest: AbortController | undefined
  let catalogLoaded = false
  let catalogFailed = false
  let catalogStamp = ''
  let lastRoster = ''
  let lastQuestion = ''

  function setText(element: HTMLElement, text: string) {
    if (element.textContent !== text) element.textContent = text
  }

  function canUseControls() {
    return Boolean(context?.connected && ready && !pending)
  }

  function isHost() {
    return Boolean(context && context.selfId === context.hostId)
  }

  function clearPending() {
    window.clearTimeout(commandTimer)
    commandTimer = undefined
    pending = undefined
  }

  function cancelCatalog() {
    catalogRequest?.abort()
    catalogRequest = undefined
    catalogLoaded = catalogFailed = false
    catalogStamp = ''
    catalog.replaceChildren()
    setText(catalogStatus, '')
    catalogRetry.hidden = true
  }

  function stopClock() {
    window.clearInterval(clockTimer)
    clockTimer = undefined
  }

  function closeDialog() {
    cancelCatalog()
    gameControl.collapse()
    if (modal.open) modal.close()
    toggle.setAttribute('aria-expanded', 'false')
  }

  function update(nextContext: RoomGamePluginContext | undefined) {
    const newIdentity = context?.roomId !== nextContext?.roomId || context?.selfId !== nextContext?.selfId
    context = nextContext
    if (newIdentity) {
      clearPending()
      ready = false
      game = null
      deadlineAt = declinedGame = undefined
      setText(announcer, '')
      closeDialog()
    }
    if (!context?.connected) {
      ready = false
      if (pending) {
        clearPending()
        setText(status, '')
      }
    }
    if (!context?.visible && modal.open) closeDialog()
    render()
  }

  function confirmed(command: RoomGamePluginCommand, nextView: RoomGamePluginView | null): boolean {
    if (command.type === 'room-game-plugin-invite') return nextView !== null
    if (!nextView || nextView.id !== command.gameId) return true
    if (command.type === 'room-game-plugin-join') return nextView.phase !== 'waiting' || nextView.joined === command.joined
    if (command.type === 'room-game-plugin-start') return nextView.phase !== 'waiting'
    if (command.type === 'room-game-plugin-next') return nextView.phase !== 'reveal' || nextView.step !== command.step
    if (command.type === 'room-game-plugin-answer') {
      return nextView.phase !== 'question' || nextView.step !== command.step
        || nextView.players.some(player => player.id === context?.selfId && player.answered)
    }
    return false
  }

  function accept(nextView: RoomGamePluginView | null) {
    if (!context) return
    const advanced = nextView?.id !== game?.id || nextView?.phase !== game?.phase || nextView?.step !== game?.step
    if (nextView?.id !== game?.id) {
      declinedGame = undefined
      setText(status, '')
      shareField.hidden = true
      if (nextView?.phase === 'waiting' && !nextView.joined) setText(announcer, `收到「${nextView.plugin.name}」邀请，可在灵动岛打开。`)
      else setText(announcer, '')
    }
    if (pending && confirmed(pending, nextView)) {
      clearPending()
      setText(status, '')
    }
    ready = true
    game = nextView
    deadlineAt = nextView?.deadline != null ? performance.now() + (nextView.deadline - nextView.serverNow) : undefined
    if (game && (catalogLoaded || catalogFailed || catalogRequest)) cancelCatalog()
    render()
    if (advanced && modal.open) {
      const focused = document.activeElement
      if (!modal.contains(focused) || focused?.closest('[hidden]')) (prompt.hidden ? title : prompt).focus()
    }
  }

  function reject(message: string) {
    if (!pending) return false
    if (pending.type === 'room-game-plugin-join' && !pending.joined) declinedGame = undefined
    clearPending()
    setText(status, message)
    render()
    return modal.open
  }

  function submit(command: RoomGamePluginCommand) {
    if (!canUseControls()) return
    if (!send(command)) {
      setText(status, '连接暂不可用，请稍后再试。')
      return
    }
    pending = command
    setText(status, '正在提交…')
    commandTimer = window.setTimeout(() => { reject('等待画室确认超时，请重试。') }, 7000)
    render()
  }

  function renderToggle() {
    const inviting = game?.phase === 'waiting' && !game.joined && declinedGame !== game.id
    const active = Boolean(game) && !(game?.phase === 'waiting' && !game.joined && declinedGame === game.id)
    const answered = game?.players.some(player => player.id === context?.selfId && player.answered)
    toggle.hidden = !context?.visible || !(game || (context.canInvite && isHost()))
    toggle.classList.toggle('is-active', active)
    const caption = game?.phase === 'waiting' ? (inviting ? '受邀' : game.joined ? '准备' : '游戏')
      : game?.phase === 'question' && game.joined ? (answered ? '已答' : '答题')
        : game?.phase === 'reveal' ? '揭晓' : game?.phase === 'finished' ? '赛果' : '游戏'
    setText(toggle, caption)
    const label = game ? `${game.plugin.name} · ${inviting ? '收到游戏邀请' : phaseText[game.phase]}` : '房间游戏插件'
    toggle.title = label
    toggle.setAttribute('aria-label', label)
  }

  function renderRoster(view: RoomGamePluginView) {
    const members = view.phase === 'waiting' ? (context?.members ?? []) : [...view.players]
    if (view.phase === 'finished') {
      const scores = new Map(view.players.map(player => [player.id, player.score]))
      members.sort((left, right) => (scores.get(right.id) ?? 0) - (scores.get(left.id) ?? 0))
    }
    const players = new Map(view.players.map(player => [player.id, player]))
    const rows = members.map(member => {
      const player = players.get(member.id)
      const participation = view.phase === 'waiting' ? (player ? '已准备' : '尚未加入')
        : view.phase === 'question' ? (player?.answered ? '已作答' : '待作答') : ''
      const note = [
        member.id === context?.hostId && '房主', member.id === context?.selfId && '你',
        !member.online && '离线', participation, view.phase !== 'waiting' && `${player?.score ?? 0} 分`,
      ].filter(Boolean).join(' · ')
      return { name: member.name, note }
    })
    const signature = JSON.stringify(rows)
    if (signature === lastRoster) return
    lastRoster = signature
    roster.replaceChildren(...rows.map(({ name, note }) => {
      const item = document.createElement('li')
      const player = document.createElement('strong')
      player.textContent = name
      const detail = document.createElement('span')
      detail.textContent = note
      item.append(player, detail)
      return item
    }))
  }

  function renderQuestion(view: RoomGamePluginView) {
    const question = view.question
    const show = Boolean(question) && (view.phase === 'question' || view.phase === 'reveal')
    const key = show ? `${view.id}:${view.step}` : ''
    if (key !== lastQuestion) {
      lastQuestion = key
      setText(prompt, question?.prompt ?? '')
      const color = question?.swatch
      if (color && /^#[0-9a-f]{6}$/i.test(color)) swatch.style.setProperty('--game-swatch', color)
      else swatch.style.removeProperty('--game-swatch')
      choices.replaceChildren(...(question?.options.map((label, index) => {
        const item = document.createElement('li')
        const option = makeButton(`${index + 1}. ${label}`, () => {
          submit({ type: 'room-game-plugin-answer', gameId: view.id, step: view.step, option: index })
        })
        option.dataset.option = String(index)
        item.append(option)
        return item
      }) ?? []))
    }
    prompt.hidden = !show
    swatch.hidden = !show || !question?.swatch
    choices.hidden = !show || view.phase !== 'question'
  }

  function renderClock() {
    clock.hidden = toggle.hidden || game?.phase !== 'question' || deadlineAt === undefined
    if (clock.hidden || deadlineAt === undefined) return
    const seconds = Math.max(0, Math.ceil((deadlineAt - performance.now()) / 1000))
    const answered = game?.players.some(player => player.id === context?.selfId && player.answered)
    if (game?.joined && !answered) setText(toggle, seconds ? `${seconds}秒` : '等待')
    setText(clock, seconds ? `剩余 ${seconds} 秒` : '等待揭晓')
    if (modal.open) renderChoiceStates(seconds === 0)
  }

  function renderChoiceStates(expired = deadlineAt !== undefined && performance.now() >= deadlineAt) {
    const answered = game?.players.some(player => player.id === context?.selfId && player.answered)
    const disabled = game?.phase !== 'question' || !canUseControls() || Boolean(answered) || expired
    for (const choice of choices.querySelectorAll('button')) choice.disabled = disabled
  }

  function renderGame(view: RoomGamePluginView) {
    setText(title, view.plugin.name)
    const onlineReady = view.players.filter(player => player.online).length
    const answered = view.players.some(player => player.id === context?.selfId && player.answered)
    const description = view.phase === 'waiting'
      ? `${onlineReady} 人已准备 · ${onlineReady >= 2 ? '房主可以开局' : '至少 2 人开始'}`
      : view.phase === 'question' ? (!view.joined ? '报名玩家正在答题' : answered ? '答案已提交 · 等待揭晓' : '请选择答案')
        : view.phase === 'finished' ? (view.endReason === 'players-left' ? '参赛玩家离开，本局结束。'
          : view.endReason === 'expired' ? '对局已到期。' : '本局结束') : '本题结束'
    setText(phase, view.phase === 'question' || view.phase === 'reveal'
      ? `第 ${view.step + 1} / ${view.plugin.roundCount} 题 · ${description}` : description)
    renderRoster(view)
    renderQuestion(view)
    renderChoiceStates()
    const answer = view.reveal
    const verdict = !answer || !view.joined ? '' : answer.selectedOption === answer.correctOption ? '你答对了。'
      : answer.selectedOption === null ? '你未提交答案。' : '你的答案不正确。'
    revealed.hidden = !answer
    setText(revealed, answer ? [`正确答案是「${answer.correctLabel}」。`, verdict, answer.explanation].filter(Boolean).join('\n') : '')
    join.hidden = view.phase !== 'waiting' || view.joined
    decline.hidden = view.phase !== 'waiting' || isHost() || (!view.joined && declinedGame === view.id)
    setText(decline, view.joined ? '取消准备' : '暂不参加')
    start.hidden = view.phase !== 'waiting' || !isHost()
    next.hidden = view.phase !== 'reveal' || !isHost()
    setText(next, view.step + 1 >= view.plugin.roundCount ? '结束游戏' : '下一题')
    closeGame.hidden = !isHost()
    setText(closeGame, view.phase === 'finished' ? '关闭结果' : '取消游戏')
    share.hidden = view.phase !== 'waiting' || !isHost()
    if (share.hidden) shareField.hidden = true
    for (const control of [join, decline, start, next, closeGame, share]) control.disabled = !canUseControls()
    if (onlineReady < 2) start.disabled = true
  }

  function render() {
    renderToggle()
    const controlContext = context?.visible && context.connected && context.canControlGame && ready
      && game?.joined && (game.phase === 'question' || game.phase === 'reveal')
      ? { roomId: context.roomId, selfId: context.selfId, gameId: game.id }
      : undefined
    gameControl.update(controlContext)
    renderClock()
    if (!clock.hidden && clockTimer === undefined) clockTimer = window.setInterval(renderClock, 200)
    else if (clock.hidden) stopClock()
    if (!modal.open) return
    connection.hidden = Boolean(context?.connected && ready)
    const choose = !game && isHost() && Boolean(context?.canInvite)
    catalog.hidden = !choose
    catalogStatus.hidden = !choose
    catalogRetry.hidden = !choose || !catalogFailed
    play.hidden = !game
    if (game) renderGame(game)
    else {
      setText(title, '房间游戏插件')
      if (!choose) {
        setText(status, '等待房主发起游戏。')
        cancelCatalog()
      } else if (!catalogLoaded && !catalogRequest && !catalogFailed && canUseControls()) {
        void loadCatalog()
      }
    }
    for (const control of catalog.querySelectorAll('button')) control.disabled = !canUseControls()
    catalogRetry.disabled = !canUseControls()
  }

  async function loadCatalog() {
    const controller = new AbortController()
    catalogRequest = controller
    catalogFailed = false
    catalogRetry.hidden = true
    if (!catalogLoaded) setText(catalogStatus, '正在加载游戏插件…')
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)])
      const { plugins } = await api<GamePluginCatalog>('game-plugins', 'GET', undefined, signal)
      if (controller.signal.aborted || !modal.open || game) return
      catalogLoaded = true
      setText(catalogStatus, plugins.length ? '选择一个游戏发送邀请。' : '暂无已启用的游戏插件。')
      const stamp = JSON.stringify(plugins)
      if (stamp === catalogStamp) return
      catalogStamp = stamp
      const focused = document.activeElement?.closest<HTMLElement>('[data-plugin-id]')?.dataset.pluginId
      catalog.replaceChildren(...plugins.map(plugin => {
        const item = document.createElement('li')
        item.dataset.pluginId = plugin.id
        const name = document.createElement('h3')
        name.textContent = plugin.name
        const info = document.createElement('p')
        info.textContent = `${plugin.roundCount} 题 · ${plugin.secondsPerQuestion ? `每题 ${plugin.secondsPerQuestion} 秒` : '房间采用默认限时'}`
        item.append(name, info)
        if (plugin.description) {
          const detail = document.createElement('p')
          detail.textContent = plugin.description
          item.append(detail)
        }
        item.append(makeButton('发起邀请', () => {
          submit({ type: 'room-game-plugin-invite', pluginId: plugin.id })
        }, `发起「${plugin.name}」`))
        return item
      }))
      if (focused) {
        const retained = [...catalog.children].find(item => (item as HTMLElement).dataset.pluginId === focused)
        const focusTarget = retained?.querySelector('button') ?? title
        focusTarget.focus({ preventScroll: true })
      }
    } catch (error) {
      if (controller.signal.aborted) return
      catalogFailed = true
      setText(catalogStatus, error instanceof Error ? error.message : '加载失败，请重试。')
    } finally {
      if (catalogRequest === controller) {
        catalogRequest = undefined
        render()
      }
    }
  }

  bind('room-game-plugin-toggle', () => {
    if (toggle.hidden || modal.open) return
    setText(status, pending ? '正在提交…' : '')
    shareField.hidden = true
    modal.showModal()
    toggle.setAttribute('aria-expanded', 'true')
    render()
    title.focus({ preventScroll: true })
  })
  function refreshVisibleCatalog() {
    if (!document.hidden && modal.open && !game && isHost() && context?.canInvite && canUseControls() && !catalogRequest) {
      void loadCatalog()
    }
  }
  window.setInterval(refreshVisibleCatalog, 30_000)
  document.addEventListener('visibilitychange', refreshVisibleCatalog)
  bind('room-game-plugin-catalog-retry', () => {
    if (canUseControls() && !catalogRequest) void loadCatalog()
  })
  bind('room-game-plugin-join', () => {
    if (!game) return
    declinedGame = undefined
    submit({ type: 'room-game-plugin-join', gameId: game.id, joined: true })
  })
  bind('room-game-plugin-decline', () => {
    if (!game || !canUseControls()) return
    const command = { type: 'room-game-plugin-join', gameId: game.id, joined: false } as const
    if (game.joined) submit(command)
    else if (send(command)) {
      // 未报名的拒绝不会改变服务器名单，在本地收起邀请状态。
      declinedGame = game.id
      closeDialog()
      renderToggle()
    } else setText(status, '连接暂不可用，请稍后再试。')
  })
  bind('room-game-plugin-start', () => {
    if (game) submit({ type: 'room-game-plugin-start', gameId: game.id })
  })
  bind('room-game-plugin-next', () => {
    if (game) submit({ type: 'room-game-plugin-next', gameId: game.id, step: game.step })
  })
  bind('room-game-plugin-close-game', () => {
    if (game) submit({ type: 'room-game-plugin-close', gameId: game.id })
  })
  bind('room-game-plugin-share', async () => {
    if (!canUseControls()) return
    const roomId = context?.roomId
    const copied = await copyInvite(shareField)
    if (modal.open && context?.roomId === roomId) {
      setText(status, copied ? '画室邀请链接已复制。' : '请复制画室邀请链接。')
    }
  })
  modal.addEventListener('close', () => {
    if (!modal.open) closeDialog()
  })

  return { update, accept, reject }
}
