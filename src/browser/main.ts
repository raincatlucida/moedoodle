/// <reference types="vite/client" />
import './style.css'
import { renderAnnouncement } from './announcement.js'
import type { LocalReview } from './local-boards.js'
import { modeLabels, type ChatLine, type Command, type Mark, type Review, type RoomConfig, type RoomEditableConfig, type RoomPreset, type RoomEvent, type RoomState, type RoomSummary, type User } from '../shared/protocol.js'
import { DrawingCanvas } from './canvas.js'
import { legacyDrawingPreference, setupDrawingTools } from './drawing-tools.js'

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const button = (id: string) => el<HTMLButtonElement>(id)
const form = (id: string) => el<HTMLFormElement>(id)
const dialog = (id: string) => el<HTMLDialogElement>(id)
const input = (id: string) => el<HTMLInputElement>(id)
const select = (id: string) => el<HTMLSelectElement>(id)
const canvas = el<HTMLCanvasElement>('drawing')
const mainViews = ['lobby', 'studio', 'reviews', 'admin'] as const

let user: User | null = null
let pendingLogin: (() => void) | undefined
let state: RoomState | null = null
let view: typeof mainViews[number] = 'lobby'
let studioMode: 'online' | 'practice' | 'solo' | 'replay' = 'online'
let exercise: { words: string[]; index: number; seconds: number; deadline: number; records: ExerciseRecord[] } | undefined
type ExerciseRecord = { answer: string | null; marks: Mark[]; painter?: string }
let feedbackTimer: number
interface RoomConnection {
  room: string
  password: string
  socket?: WebSocket
  joined: boolean
  retries: number
  timer?: number
}
const lastRoomKey = 'moew-active-room'
let roomConnection: RoomConnection | null = null
let lines = new Map<number, ChatLine>()
let unreadChat = 0
let chatNotice: ChatLine | undefined
let chatNoticeTimer: number
let publicRooms: RoomSummary[] = []
let navigationTimer: number
let wakeLock: WakeLockSentinel | undefined
let requestingWakeLock = false
const blocked = new Set<string>()
let replayFrame = 0
let replayMarks: Mark[] = []
let replayRecords: ExerciseRecord[] = []
let finishedExercise: LocalReview | undefined
let activeMatchRecords: ExerciseRecord[] = []
let activeMatchRecorded = new Set<number>()
let replayingExercise = false
let matchReplayBoard: Mark[] | undefined
let replayMarkIndex = 0
let replayPointIndex = 0
let replayPlaying = false
let replayNextAt = 0
let reviewCursor: number | undefined
let reviewRequest = 0
let reviewLoaded = 0
let localReviewCount = 0
let reviewLoading = false
let replayReturn: 'reviews' | 'admin' | 'lobby' = 'reviews'
let adminTab = 'rooms'
let maxLocalReviews = 20
let audio: AudioContext | undefined
function readPreference(key: string) {
  try { return localStorage.getItem(key) ?? legacyDrawingPreference(key) } catch { return null }
}
function writePreference(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 本次会话仍可应用偏好。 */ }
}
let soundEnabled = readPreference('moew-sound') !== 'off'

function feedback(message: string) {
  const output = el('feedback')
  output.textContent = message
  output.hidden = false
  clearTimeout(feedbackTimer)
  feedbackTimer = window.setTimeout(() => { output.hidden = true }, 4200)
}

function showError(error: unknown) { feedback(error instanceof Error ? error.message : '操作失败，请重试') }
async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api/' + path, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) throw new Error('服务器暂时无法响应，请稍后重试')
  const result = await response.json()
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : '请求失败')
  return result as T
}

function bind(id: string, action: () => void | Promise<void>) {
  button(id).addEventListener('click', () => { void Promise.resolve().then(action).catch(showError) })
}

function submit(id: string, action: (data: FormData) => void | Promise<void>) {
  form(id).addEventListener('submit', event => {
    event.preventDefault()
    const fields = new FormData(form(id))
    const submitter = event.submitter as HTMLButtonElement | null
    if (submitter?.disabled) return
    if (submitter) submitter.disabled = true
    void Promise.resolve().then(() => action(fields)).catch(showError).finally(() => {
      if (submitter) submitter.disabled = false
    })
  })
}

function makeButton(text: string, action: () => void, label?: string) {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = text
  if (label) element.setAttribute('aria-label', label)
  element.addEventListener('click', () => {
    try { action() } catch (error) { showError(error) }
  })
  return element
}

function updateUser(account: User | null) {
  user = account
  button('user-link').textContent = account?.name ?? '登录'
}

function requireUser(action: () => void) {
  if (user) action()
  else { pendingLogin = action; openAccount('guest') }
}

function selectAuth(kind: 'guest' | 'login' | 'register') {
  const accountForm = form('account-form')
  accountForm.dataset.kind = kind
  button('quick-guest').hidden = kind !== 'guest'
  const needed = { name: kind !== 'login', username: kind !== 'guest', password: kind !== 'guest' }
  for (const field of ['name', 'username', 'password'] as const) {
    el(field + '-field').hidden = !needed[field]
    const control = accountForm.elements.namedItem(field) as HTMLInputElement
    control.required = needed[field]
    control.disabled = !needed[field]
    if (field === 'password') control.autocomplete = kind === 'register' ? 'new-password' : 'current-password'
  }
  document.querySelectorAll<HTMLButtonElement>('[data-auth]').forEach(tab => {
    tab.setAttribute('aria-pressed', String(tab.dataset.auth === kind))
  })
}

function openAccount(kind: 'guest' | 'login' | 'register') {
  selectAuth(kind)
  const nickname = form('account-form').elements.namedItem('name') as HTMLInputElement
  if (kind !== 'login' && !nickname.value) nickname.value = readPreference('moew-display-name') ?? ''
  el('account-title').textContent = user ? `当前身份 · ${user.name}` : '进入喵朵朵'
  button('logout').hidden = !user
  if (!dialog('account-dialog').open) dialog('account-dialog').showModal()
}

function rememberRoom(room?: string) {
  try {
    if (room) sessionStorage.setItem(lastRoomKey, room)
    else sessionStorage.removeItem(lastRoomKey)
  } catch { /* 当前浏览器可能禁用会话存储。 */ }
}

function rememberedRoom() {
  try { return sessionStorage.getItem(lastRoomKey) } catch { return null }
}

function closeConnection() {
  const connection = roomConnection
  roomConnection = null
  if (connection) {
    clearTimeout(connection.timer)
    if (connection.joined && connection.socket?.readyState === WebSocket.OPEN) {
      connection.socket.send(JSON.stringify({ type: 'leave' }))
    }
    rememberRoom()
    connection.socket?.close()
  }
}

function setNavigation(open: boolean) {
  clearTimeout(navigationTimer)
  const header = el('site-header')
  header.classList.toggle('is-open', open)
  header.inert = !open
  button('nav-toggle').setAttribute('aria-expanded', String(open))
  button('nav-toggle').setAttribute('aria-label', open ? '收起导航' : '展开导航')
  if (open) scheduleNavigationClose()
}

function scheduleNavigationClose() {
  clearTimeout(navigationTimer)
  navigationTimer = window.setTimeout(() => {
    if (!el('site-header').contains(document.activeElement)) setNavigation(false)
  }, 2600)
}

function renderJoinRooms() {
  const list = el('join-rooms')
  list.replaceChildren(...publicRooms.map(room => {
    const row = document.createElement('li')
    const title = document.createElement('span')
    title.textContent = room.title + ' · ' + room.count + '/' + room.capacity
    row.append(title, makeButton('加入', () => {
      const join = form('join-form')
      ;(join.elements.namedItem('room') as HTMLInputElement).value = room.id
      const password = join.elements.namedItem('password') as HTMLInputElement
      password.value = ''
      if (room.locked) password.focus()
      else join.requestSubmit(join.querySelector('button[type=submit]') as HTMLButtonElement)
    }, '加入 ' + room.title))
    return row
  }))
}
function openJoin(room?: string) {
  const join = form('join-form')
  if (room) (join.elements.namedItem('room') as HTMLInputElement).value = room
  const modal = dialog('join-dialog')
  if (!modal.open) modal.showModal()
  renderJoinRooms()
  const focus = join.elements.namedItem(room ? 'password' : 'room') as HTMLInputElement
  focus.focus()
}

function setChatOpen(open: boolean) {
  el('chat-panel').hidden = !open
  button('chat-toggle').setAttribute('aria-expanded', String(open))
  if (open) {
    unreadChat = 0
    chatNotice = undefined
    clearTimeout(chatNoticeTimer)
    renderMessages()
    el('messages').scrollTop = el('messages').scrollHeight
  }
}

function show(next: typeof mainViews[number]) {
  if (next !== 'studio') {
    matchReplayBoard = undefined
    if (exercise && studioMode === 'solo') { captureExercise(); saveExercise(exercise.records) }
    exercise = undefined
    setChatOpen(false)
    painter.setEnabled(false)
    closeConnection()
    cancelAnimationFrame(replayFrame)
    replayPlaying = false
  }
  setNavigation(false)
  view = next
  document.body.classList.toggle('studio-open', next === 'studio')
  document.body.classList.toggle('studio-online', next === 'studio' && studioMode === 'online')
  for (const name of mainViews) el(name).hidden = name !== next
  window.scrollTo(0, 0)
  void updateWakeLock()
}

function setInvite(room?: string) {
  const address = new URL(location.href)
  if (room) address.searchParams.set('room', room)
  else address.searchParams.delete('room')
  history.replaceState(null, '', address)
}

function lobby() {
  replayingExercise = false
  show('lobby')
  setInvite()
  void loadRooms().catch(showError)
}

function send(command: Command) {
  const socket = roomConnection?.socket
  if (!roomConnection?.joined || socket?.readyState !== WebSocket.OPEN) return false
  if (socket.bufferedAmount > 131_072) { socket.close(4000, 'buffered connection'); return false }
  socket.send(JSON.stringify(command))
  return true
}

const painter = new DrawingCanvas(canvas, send)
const drawingTools = setupDrawingTools(painter, canvas)
const artUrls = import.meta.glob('../../assets/*.jpg', { query: '?url', import: 'default', eager: true }) as Record<string, string>
const artNames = {
  'monet-water-lilies-1906': '克劳德·莫奈 / 《睡莲》 / 1906',
  'van-gogh-starry-night': '文森特·梵高 / 《星夜》 / 1889',
  'hokusai-great-wave': '葛饰北斋 / 《神奈川冲浪里》 / 约 1830–32',
  'cezanne-mont-sainte-victoire': '保罗·塞尚 / 《圣维克多山》 / 1882–85',
  'hiroshige-sudden-shower': '歌川广重 / 《庄野·白雨》 / 约 1833–34',
  'van-gogh-wheat-field': '文森特·梵高 / 《麦田与柏树》 / 1889',
  'hiroshige-ohashi': '歌川广重 / 《大桥安宅骤雨》 / 1857',
  'homer-gulf-stream': '温斯洛·霍默 / 《墨西哥湾流》 / 1899',
  'turner-venice': '威廉·特纳 / 《眺望威尼斯》 / 约 1835',
  'degas-woman-flowers': '埃德加·德加 / 《坐在花瓶旁的女子》 / 1865',
  'renoir-charpentier': '雷诺阿 / 《夏庞蒂埃夫人》 / 1878',
  'cezanne-apples-primroses': '保罗·塞尚 / 《苹果与报春花静物》 / 约 1890',
} as const

function startArt() {
  const assets = Object.entries(artNames).flatMap(([name, credit]) => {
    const url = artUrls['../../assets/' + name + '.jpg']
    return url ? [{ url, credit }] : []
  })
  const art = document.querySelector('.hero-art')!
  let index = Math.floor(Math.random() * assets.length)
  let requested = 0
  function swap() {
    const generation = ++requested
    const { url, credit } = assets[index++ % assets.length]
    const image = new Image()
    image.alt = ''
    image.src = url
    void image.decode().then(() => {
      if (generation !== requested) return
      const previous = art.lastElementChild
      art.append(image)
      requestAnimationFrame(() => requestAnimationFrame(() => image.classList.add('visible')))
      el('art-credit').textContent = credit
      if (previous) window.setTimeout(() => previous.remove(), 700)
    }).catch(() => undefined)
  }
  if (assets.length) {
    bind('art-credit', swap)
    swap()
    window.setInterval(() => {
      if (view === 'lobby' && !document.hidden && !reducedMotion()) swap()
    }, 12_000)
  }
}

async function loadRooms() {
  const result = await api<{ rooms: RoomSummary[] }>('rooms')
  publicRooms = result.rooms
  if (dialog('join-dialog').open) renderJoinRooms()
  const list = el('rooms')
  list.replaceChildren()
  for (const room of result.rooms) {
    const row = document.createElement('li')
    const caption = document.createElement('div')
    const title = document.createElement('strong')
    title.textContent = room.title
    const detail = document.createElement('small')
    detail.textContent = `${modeLabels[room.mode]} · ${room.id} · ${room.count}/${room.capacity}${room.locked ? ' · 密码房' : ''}`
    caption.append(title, detail)
    row.append(caption, makeButton('加入', () => {
      const join = form('join-form')
      ;(join.elements.namedItem('room') as HTMLInputElement).value = room.id
      if (room.locked) openJoin(room.id)
      else requireUser(() => joinRoom(room.id, ''))
    }, `加入 ${room.title}`))
    list.append(row)
  }
  if (!result.rooms.length) {
    const empty = document.createElement('li')
    empty.textContent = '大厅暂无画室'
    list.append(empty)
  }
}

async function loadHome() {
  const result = await api<{ announcement: string; categories: string[]; featured: Review[]; maxLocalReviews: number }>('home')
  maxLocalReviews = result.maxLocalReviews
  button('featured-link').hidden = !result.featured.length
  el('featured-shelf').hidden = !result.featured.length
  el('featured-cards').replaceChildren(...result.featured.slice(0, 12).map(review => {
    const item = document.createElement('li')
    item.append(makeButton(review.title, () => { void openReplay(review.id).catch(showError) }, '回放 ' + review.title))
    return item
  }))
  renderAnnouncement(el('announcement'), result.announcement)
  el('announcement').hidden = !result.announcement
  const categories = select('categories')
  const previous = categories.value
  categories.replaceChildren(...result.categories.map(category => new Option(category, category)))
  if (result.categories.includes(previous)) categories.value = previous
  select('solo-categories').replaceChildren(...result.categories.map(category => new Option(category, category)))
}

function setupStudio(mode: typeof studioMode, title: string) {
  painter.setEnabled(false)
  closeConnection()
  cancelAnimationFrame(replayFrame)
  replayPlaying = false
  studioMode = mode
  finishedExercise = undefined
  activeMatchRecords = []
  activeMatchRecorded = new Set()
  state = null
  lines = new Map()
  unreadChat = 0
  setChatOpen(false)
  chatNotice = undefined
  clearTimeout(chatNoticeTimer)
  el('chat-summary').textContent = '聊天'
  el('chat-unread').hidden = true
  el('chat-island').hidden = mode !== 'online'
  el('messages').replaceChildren()
  el('players').replaceChildren()
  el('clock').textContent = ''
  el('round-overlay').hidden = true
  el('round-progress').hidden = true
  el('round-choices').hidden = true
  button('suggest-link').hidden = true
  el('round-results').hidden = true
  el('connection').hidden = true
  el('room-title').textContent = title
  el('room-mode').textContent = mode === 'solo' ? '单人练习' : mode === 'practice' ? '自由绘画' : mode === 'replay' ? '画室复盘' : '多人画室'
  el('room-sidebar').hidden = mode !== 'online'
  el('studio-grid').classList.toggle('solo', mode !== 'online')
  button('invite').hidden = mode !== 'online'
  button('leave').textContent = mode === 'replay' ? '返回' : '回大厅'
  button('room-settings').hidden = true
  button('start').hidden = true
  button('save-review').hidden = true
  el('replay-controls').hidden = mode !== 'replay'
  const local = mode === 'practice' || mode === 'solo'
  button('save-review').hidden = mode !== 'practice'
  for (const id of ['import-board', 'export-board']) button(id).hidden = !local
  button('solo-next').hidden = mode !== 'solo'
  painter.setLocal(local)
  painter.resetView()
  painter.accept({ type: 'board', marks: [] })
  painter.setEnabled(local)
  updateTools(local, local)
  show('studio')
  el('round-status').textContent = mode === 'practice' ? '在画布上开始作画' : mode === 'replay' ? '正在回放' : '正在加入画室'
}

function updateTools(canDraw: boolean, canClear: boolean) {
  drawingTools.setEnabled(canDraw)
  for (const id of ['undo', 'redo', 'brush', 'pen-color', 'pen-width', 'pick']) {
    el<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(id).disabled = !canDraw
  }
  button('clear').disabled = !canClear
}

function joinRoom(room: string, password: string) {
  setupStudio('online', room)
  setInvite(room)
  const connection: RoomConnection = { room, password, joined: false, retries: 0 }
  roomConnection = connection
  connect(connection)
}

function connectionStatus(message: string) {
  const online = !message
  for (const id of ['hint', 'flower', 'skip', 'restart', 'toggle-host-draw', 'room-settings', 'save-review', 'start', 'phase-start']) button(id).disabled = !online
  const chat = form('chat-form')
  for (const control of chat.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = !online
  el('connection').textContent = message
  el('connection').hidden = !message
}

function connect(connection: NonNullable<typeof roomConnection>) {
  if (roomConnection !== connection) return
  connection.joined = false
  let rejected = false
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(`${scheme}//${location.host}/ws`)
  connection.socket = socket
  const current = () => roomConnection === connection && connection.socket === socket
  const joinDeadline = window.setTimeout(() => {
    if (current() && !connection.joined) socket.close(4000, 'join timeout')
  }, 9000)
  connectionStatus(connection.retries ? '连接已中断，正在重连…' : '正在连接画室…')
  socket.addEventListener('open', () => {
    if (!current()) return
    lines.clear()
    el('messages').replaceChildren()
    socket.send(JSON.stringify({ type: 'join', room: connection.room, password: connection.password }))
  })
  socket.addEventListener('message', message => {
    if (!current()) return
    const event = JSON.parse(String(message.data)) as RoomEvent
    if (event.type === 'guess-feedback') {
      feedback(event.feedback === 'close'
        ? '很接近了！对了 ' + (event.matchedChars ?? 0) + ' 个字' + (event.sameLength ? '，字数一致' : '')
        : '还没猜中，再想想')
      return
    }
    if (event.type === 'error') {
      if (!connection.joined) {
        rejected = true
        lobby()
        openJoin(connection.room)
      }
      feedback(event.message)
      return
    }
    if (event.type === 'closed') {
      rejected = true
      lobby()
      feedback(event.message)
      return
    }
    if (event.type === 'state') {
      if (!connection.joined) {
        connection.joined = true
        clearTimeout(joinDeadline)
        rememberRoom(connection.room)
      }
      connection.retries = 0
      connectionStatus('')
      if (matchReplayBoard && event.state.phase === 'finished') return
      if (matchReplayBoard) finishMatchReplay(false)
      updateState(event.state)
    } else if (event.type === 'message') {
      if (connection.joined && el('chat-panel').hidden && (!event.line.from || !blocked.has(event.line.from))) {
        if (event.line.from !== user?.id) unreadChat++
        chatNotice = event.line
        clearTimeout(chatNoticeTimer)
        chatNoticeTimer = window.setTimeout(() => { chatNotice = undefined; renderMessages() }, 3500)
      }
      if (connection.joined && event.line.from === null) {
        if (event.line.text.includes('猜中了')) [523, 659, 784].forEach((note, index) => tone(note, index * .085))
        else if (event.line.text.startsWith('线索')) [492, 586].forEach((note, index) => tone(note, index * .085))
      }
      lines.set(event.line.id, event.line)
      if (lines.size > 40) lines.delete(lines.keys().next().value!)
      renderMessages()
    } else if (matchReplayBoard && event.type === 'board') matchReplayBoard = event.marks
    else painter.accept(event)
  })
  socket.addEventListener('close', event => {
    clearTimeout(joinDeadline)
    if (!current() || rejected) return
    connection.joined = false
    painter.setEnabled(false)
    updateTools(false, false)
    if (event.code === 4001 || event.code === 4003) {
      lobby()
      feedback(event.code === 4001 ? '此身份已在另一页面接管画室' : '当前画室连接已结束')
      return
    }
    if (connection.retries >= 7) {
      connectionStatus('连接失败')
      el('connection').append(' ', makeButton('重新连接', () => {
        if (!current()) return
        connection.retries = 0
        connect(connection)
      }))
      return
    }
    connectionStatus('连接已中断，正在重连…')
    const retryIn = Math.min(500 * 2 ** connection.retries++, 6000)
    connection.timer = window.setTimeout(() => connect(connection), retryIn)
  })
}

function renderMessages() {
  const chat = el('messages')
  const following = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 35
  const previousScroll = chat.scrollTop
  const visible = [...lines.values()].filter(line => !line.from || !blocked.has(line.from))
  const notice = chatNotice && (!chatNotice.from || !blocked.has(chatNotice.from)) ? chatNotice : undefined
  el('chat-summary').textContent = notice ? (notice.from ? notice.name + ' · ' : '') + notice.text : state ? el('round-status').textContent || '聊天' : '聊天'
  button('chat-toggle').classList.toggle('has-notice', Boolean(notice))
  el('chat-unread').textContent = String(Math.min(99, unreadChat))
  el('chat-unread').hidden = !unreadChat
  const rendered = visible.map(line => {
    const row = document.createElement('li')
    if (!line.from) row.className = 'system'
    const name = document.createElement('strong')
    name.textContent = line.name
    row.append(name, document.createTextNode(line.text))
    return row
  })
  if (!rendered.length) {
    const empty = document.createElement('li')
    empty.textContent = '暂无消息'
    rendered.push(empty)
  }
  chat.replaceChildren(...rendered)
  chat.scrollTop = following ? chat.scrollHeight : previousScroll
}

function tone(frequency: number, delay = 0) {
  if (!audio || audio.state !== 'running' || !soundEnabled) return
  const oscillator = audio.createOscillator()
  const gain = audio.createGain()
  const start = audio.currentTime + delay
  oscillator.frequency.value = frequency
  gain.gain.setValueAtTime(.045, start)
  gain.gain.exponentialRampToValueAtTime(.001, start + .15)
  oscillator.connect(gain).connect(audio.destination)
  oscillator.start(start)
  oscillator.stop(start + .16)
}

function updateState(next: RoomState) {
  if (state?.phase !== next.phase && next.phase === 'drawing') tone(430)
  if (next.round === 1 && (next.phase === 'choosing' || next.phase === 'drawing') &&
    (state?.phase === 'finished' || (state?.phase === 'reveal' && state.round >= 1))) {
    activeMatchRecords = []
    activeMatchRecorded = new Set()
  }
  if (next.phase === 'reveal' && !activeMatchRecorded.has(next.round)) {
    activeMatchRecorded.add(next.round)
    const marks = painter.snapshot()
    if (marks.length) activeMatchRecords.push({
      answer: next.prompt, marks, painter: next.players.find(player => player.id === next.artist)?.name,
    })
  }
  if (next.room.mode === 'guess' && next.phase === 'finished' && state?.phase !== 'finished' && activeMatchRecords.length) {
    const records = activeMatchRecords.slice()
    void import('./local-boards.js').then(module => module.saveLocalReviewSession(next.room.title, records, maxLocalReviews)).catch(showError)
  }
  if (state?.phase !== next.phase && next.phase === 'reveal') tone(660)
  state = next
  el('room-title').textContent = next.room.title
  el('room-mode').textContent = [modeLabels[next.room.mode], next.room.id,
    next.room.visibility === 'invite' ? '仅邀请' : '',
    next.room.mode === 'guess' && next.artistOrder === 'host' ? '固定房主出画' : '',
  ].filter(Boolean).join(' · ')
  button('room-settings').hidden = next.host !== user?.id || !['lobby', 'finished'].includes(next.phase)
  painter.setEnabled(next.canDraw)
  updateTools(next.canDraw, next.canDraw && (next.host === user?.id || next.artist === user?.id))
  button('start').hidden = next.room.mode !== 'guess' || next.host !== user?.id || !['lobby', 'finished'].includes(next.phase)
  button('save-review').hidden = next.room.mode === 'guess' || !next.canDraw
  button('start').disabled = next.players.filter(player => player.online).length < 2
  button('toggle-host-draw').hidden = next.room.mode === 'guess' || next.host !== user?.id
  button('toggle-host-draw').textContent = next.room.mode === 'host' ? '开放共画' : '仅房主画'
  button('hint').hidden = next.room.mode !== 'guess' || next.hints === 'off' || next.phase !== 'drawing'
  button('flower').hidden = next.phase !== 'drawing' || !next.artist || next.artist === user?.id
  button('skip').hidden = next.room.mode !== 'guess' || next.phase !== 'drawing' || next.artist === user?.id
  button('restart').hidden = next.room.mode !== 'guess' || next.phase === 'lobby'
  el('room-overflow').hidden = button('restart').hidden
  el('round-status').textContent = next.room.mode !== 'guess' ? (next.canDraw ? '用画笔开始创作' : '正在观看房主作画') :
    next.phase === 'lobby' ? '等待房主开始游戏' :
      next.phase === 'choosing' ? (next.choices ? '从候选题中选一个' : '画师正在选题') :
      next.phase === 'drawing' ? `第 ${next.round}/${next.rounds} 轮 · ${next.prompt ? '题目：' + next.prompt : '从聊天框猜答案'}` :
        next.phase === 'reveal' ? `答案：${next.prompt ?? ''}` : '对局结束'
  renderRoomPhase(next)
  if (!chatNotice) el('chat-summary').textContent = el('round-status').textContent || '聊天'
  const players = el('players')
  players.replaceChildren()
  for (const player of next.players.slice().sort((left, right) => right.score - left.score)) {
    const row = document.createElement('li')
    const description = document.createElement('span')
    const role = [player.id === next.host && '房主', player.id === next.artist && '画师', player.guessed && '已猜中', ('spectator' in player && player.spectator) && '旁观', !player.online && '重连中'].filter(Boolean).join(' · ')
    description.textContent = `${player.name}${role ? `（${role}）` : ''}${next.room.mode === 'guess' ? ` · ${player.score} 分` : ''}`
    row.append(description)
    if (user?.id !== player.id) {
      const block = makeButton(blocked.has(player.id) ? '取消屏蔽' : '屏蔽', () => {
        if (!blocked.delete(player.id)) blocked.add(player.id)
        renderMessages()
        updateState(next)
      }, `切换屏蔽 ${player.name}`)
      const actions = document.createElement('details')
      actions.className = 'player-actions'
      const summary = document.createElement('summary')
      summary.textContent = '⋯'
      summary.setAttribute('aria-label', player.name + '的操作')
      actions.append(summary, block)
      row.append(actions)
      if (player.id !== next.host && player.online) actions.append(makeButton('移出投票', () => {
        send({ type: 'vote', action: 'kick', target: player.id })
      }, `投票移出 ${player.name}`))
    }
    players.append(row)
  }
  updateClock()
}

function renderRoomPhase(next: RoomState) {
  const overlay = el('round-overlay')
  const { phase } = next
  overlay.hidden = next.room.mode !== 'guess' || phase === 'drawing'
  if (overlay.hidden) return
  const lobbyPhase = phase === 'lobby'
  const choosing = phase === 'choosing'
  const reveal = phase === 'reveal'
  const results = phase === 'finished'
  const online = next.players.filter(player => player.online).length
  const isHost = user?.id === next.host
  const answer = el('phase-answer')
  answer.hidden = !reveal
  answer.textContent = reveal ? next.prompt ?? '' : ''
  el('phase-heading').textContent = lobbyPhase ? '联机等待大厅' : choosing ? '选词环节' : reveal ? '本轮答案揭晓' : '对局结算'
  el('phase-description').textContent = lobbyPhase
    ? '房间编号 ' + next.room.id + ' · 在线 ' + online + '/' + next.room.capacity + ' 人 · ' +
      (online < 2 ? '至少需要 2 人开始对局' : isHost ? '可以开始对局' : '等待房主开始')
    : choosing ? (next.choices?.length ? '请选择本轮要画的词语' : '画手正在选词…')
      : reveal ? (next.round < next.rounds ? '即将进入下一轮' : '即将结算') : ''
  el('phase-players').replaceChildren(...(lobbyPhase ? next.players : []).map(player => {
    const item = document.createElement('li')
    item.textContent = player.name + (player.id === next.host ? ' · 房主' : '') + (player.online ? '' : ' · 重连中')
    return item
  }))
  button('phase-start').hidden = !(isHost && (lobbyPhase || results))
  button('phase-start').disabled = online < 2
  button('phase-start').textContent = results ? '再来一局' : '开始对局'
  button('phase-share').hidden = !lobbyPhase
  button('suggest-link').hidden = !reveal || !next.prompt
  button('phase-review').hidden = !results || !activeMatchRecords.length
  button('phase-leave').hidden = !results
  const choices = el('round-choices')
  choices.hidden = !choosing || !next.choices?.length
  choices.replaceChildren(...(next.choices ?? []).map((choice, index) => makeButton(choice, () => {
    send({ type: 'choose', index })
  })))
  const scores = el('round-results')
  scores.hidden = !results
  if (!results) return
  const list = document.createElement('ol')
  const ranks = ['🥇', '🥈', '🥉']
  next.players.slice().sort((left, right) => right.score - left.score).forEach((player, index) => {
    const row = document.createElement('li')
    row.textContent = (ranks[index] ?? String(index + 1)) + ' ' + player.name + ' · ' + player.score + ' 分'
    list.append(row)
  })
  scores.replaceChildren(list)
}

function showProgress(seconds: number, total = 0) {
  const progress = el<HTMLProgressElement>('round-progress')
  progress.hidden = !total
  progress.max = total || 1
  progress.value = seconds
  progress.classList.toggle('urgent', seconds <= 10)
}

let lastClock = -1
function updateClock() {
  if (view === 'studio' && studioMode === 'solo' && exercise) {
    if (!exercise.seconds) { el('clock').textContent = ''; showProgress(0); return }
    const seconds = Math.max(0, Math.ceil((exercise.deadline - Date.now()) / 1000))
    el('clock').textContent = seconds + ' 秒'
    showProgress(seconds, exercise.seconds)
    if (seconds !== lastClock && seconds > 0 && seconds <= 10) tone(260)
    lastClock = seconds
    if (seconds === 0) nextExercise()
    return
  }
  if (!state?.deadline) { el('clock').textContent = ''; lastClock = -1; showProgress(0); return }
  const seconds = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000))
  showProgress(seconds, state.phase === 'drawing' ? state.drawSeconds ?? 75 : 0)
  if (seconds !== lastClock) {
    el('clock').textContent = seconds + ' 秒'
    if (seconds <= 10 && seconds > 0 && state.phase === 'drawing') tone(260)
    lastClock = seconds
  }
}

async function loadReviews(reset: boolean) {
  if (!reset && reviewLoading) return
  reviewLoading = true
  const generation = ++reviewRequest
  const url = new URLSearchParams()
  if (!reset && reviewCursor) url.set('before', String(reviewCursor))
  const source = select('review-source').value
  if (source === 'featured') url.set('featured', '1')
  const [result, local] = await Promise.all([
    source === 'local' ? Promise.resolve({ reviews: [] as Review[], total: 0 }) : api<{ reviews: Review[]; total: number }>('reviews?' + url),
    reset && source !== 'featured' ? import('./local-boards.js').then(module => module.localReviews()) : Promise.resolve([] as LocalReview[]),
  ]).finally(() => { if (generation === reviewRequest) reviewLoading = false })
  if (generation !== reviewRequest || view !== 'reviews') return
  const list = el('review-list')
  if (reset) {
    list.replaceChildren()
    reviewLoaded = 0
    localReviewCount = local.length
  }
  for (const item of [...local, ...result.reviews].sort((left, right) => right.createdAt - left.createdAt)) {
    const row = document.createElement('li')
    const label = document.createElement('div')
    const title = document.createElement('strong')
    const detail = document.createElement('small')
    title.textContent = item.title
    const cloud = 'featured' in item
    const description = !cloud && item.records?.length ? item.records.length + ' 题' : item.answer ?? '共画'
    detail.textContent = `${new Date(item.createdAt).toLocaleString()} · ${description}${cloud ? (item.featured ? ' · 精选' : '') : ' · 本机'}`
    label.append(title, detail)
    const actions = document.createElement('div')
    actions.className = 'actions'
    actions.append(makeButton('播放', () => { if (cloud) void openReplay(item.id).catch(showError); else playReview(item) }, `播放 ${item.title}`))
    const localId = !cloud ? item.id : undefined
    if (localId) actions.append(makeButton('删除', () => {
      if (!window.confirm('删除这一条本机复盘？')) return
      void import('./local-boards.js').then(async module => {
        module.deleteLocalReview(localId)
        await loadReviews(true)
      }).catch(showError)
    }, `删除 ${item.title}`))
    row.append(label, actions)
    list.append(row)
  }
  if (reset && !result.reviews.length && !local.length) {
    const empty = document.createElement('li')
    empty.textContent = '暂无可用复盘'
    list.append(empty)
  }
  reviewCursor = result.reviews.at(-1)?.id
  reviewLoaded += result.reviews.length + local.length
  const total = result.total + localReviewCount
  el('review-count').textContent = '已加载 ' + reviewLoaded + ' / ' + total
  button('review-more').hidden = !reviewCursor || reviewLoaded >= total
}

async function openReplay(id: number) {
  const origin = view
  const { review } = await api<{ review: Review & { marks: Mark[] } }>('reviews/' + id)
  if (!['reviews', 'admin', 'lobby'].includes(origin) || origin !== view) return
  playReview({ title: review.title, answer: review.answer, marks: review.marks, createdAt: review.createdAt })
}

function showReplayRecord(index: number) {
  const record = replayRecords[index]
  if (!record) return
  const title = record.answer ? '答案：' + record.answer : '茶绘复盘'
  el('round-status').textContent = (replayRecords.length > 1 ? '第 ' + (index + 1) + ' 题 · ' : '') +
    title + (record.painter ? ' · ' + record.painter : '')
  select('replay-round').value = String(index)
  replayMarks = record.marks
  input('replay-progress').max = String(replayMarks.length)
  resetReplay()
}

function playReview(review: LocalReview) {
  if (view === 'studio' && studioMode === 'online') {
    matchReplayBoard = painter.snapshot()
    painter.setEnabled(false)
    studioMode = 'replay'
    el('round-overlay').hidden = true
    el('replay-controls').hidden = false
    el('room-sidebar').hidden = true
    el('studio-grid').classList.add('solo')
    button('leave').textContent = '返回画室'
    showProgress(0)
  } else {
    replayReturn = view === 'admin' || view === 'lobby' ? view : 'reviews'
    setupStudio('replay', review.title)
    setInvite()
  }
  replayRecords = review.records?.length ? review.records : [review]
  el('replay-round-field').hidden = replayRecords.length < 2
  select('replay-round').replaceChildren(...replayRecords.map((record, index) =>
    new Option('第 ' + (index + 1) + ' 题' + (record.answer ? ' · ' + record.answer : ''), String(index))))
  showReplayRecord(0)
}
function finishMatchReplay(restoreState: boolean) {
  if (!matchReplayBoard) return
  setReplayPlaying(false)
  const update = state
  painter.accept({ type: 'board', marks: matchReplayBoard })
  matchReplayBoard = undefined
  studioMode = 'online'
  el('replay-controls').hidden = true
  el('room-sidebar').hidden = false
  el('studio-grid').classList.remove('solo')
  button('leave').textContent = '回大厅'
  if (restoreState && update) updateState(update)
}

select('replay-round').addEventListener('change', () => showReplayRecord(Number(select('replay-round').value)))

function resetReplay() {
  painter.accept({ type: 'board', marks: [] })
  replayMarkIndex = 0
  replayPointIndex = 0
  input('replay-progress').value = '0'
  setReplayPlaying(true)
}

function setReplayPlaying(playing: boolean) {
  replayPlaying = playing
  cancelAnimationFrame(replayFrame)
  button('replay-play').textContent = playing ? '暂停' : '播放'
  if (playing) {
    replayNextAt = 0
    replayFrame = requestAnimationFrame(replay)
  }
}

function replay(now: number) {
  if (!replayPlaying || view !== 'studio' || studioMode !== 'replay') return
  const speed = Number(select('replay-speed').value)
  const step = 27 / speed
  if (!replayNextAt || now - replayNextAt > 250) replayNextAt = now
  for (let steps = 0; steps < 8 && now >= replayNextAt; steps++) {
    const mark = replayMarks[replayMarkIndex]
    if (!mark) { setReplayPlaying(false); return }
    if (!replayPointIndex) {
      painter.accept({ type: 'mark', mark: { ...mark, points: mark.points.slice(0, 1), complete: false } })
      replayPointIndex = 1
    } else {
      const end = Math.min(mark.points.length, replayPointIndex + 4)
      const added = mark.points.slice(replayPointIndex, end)
      if (added.length) painter.accept({ type: 'points', id: mark.id, points: added })
      replayPointIndex = end
    }
    if (replayPointIndex >= mark.points.length) {
      painter.accept({ type: 'end', id: mark.id })
      replayMarkIndex++
      input('replay-progress').value = String(replayMarkIndex)
      replayPointIndex = 0
    }
    replayNextAt += step
  }
  replayFrame = requestAnimationFrame(replay)
}

interface AdminOverview {
  rooms: RoomSummary[]
  users: { id: string; name: string; role: string; banned: number; email?: string; verified?: number }[]
  words: { id: number; category: string; word: string; aliases: string[] }[]
  reviews: Review[]
}

async function manage(action: Record<string, unknown>) {
  await api('admin/action', 'POST', action)
  feedback('操作已保存')
  if (view === 'admin') await renderAdmin()
}

async function renderAdmin() {
  const tab = adminTab
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
    button.setAttribute('aria-pressed', String(button.dataset.admin === tab))
  }
  form('service-form').hidden = tab !== 'settings'
  form('notice-form').hidden = !['rooms', 'settings'].includes(tab)
  form('broadcast-form').hidden = tab !== 'rooms'
  form('word-form').hidden = tab !== 'words'
  el('word-filter-label').hidden = tab !== 'words'
  el('admin-data').hidden = tab !== 'data'
  const area = el('admin-lists')
  area.replaceChildren()
  if (tab === 'data') {
    const data = await api<{ bytes: number; counts: Record<string, number> }>('admin/data')
    if (adminTab !== tab || view !== 'admin') return
    el('data-stats').textContent = 'SQLite 占用 ' + Math.round(data.bytes / 1024) + ' KB'
    const names: Record<string, string> = {
      accounts: '账号', web_sessions: '登录会话', web_reviews: '云端复盘', custom_words: '题库词条',
      word_suggestions: '词条建议', match_logs: '对局日志', room_presets: '画室预设', admin_audit: '管理记录',
      solo_reviews: '单人复盘', multi_reviews: '多人复盘', featured_reviews: '首页精选',
    }
    el('data-counts').replaceChildren(...Object.entries(data.counts).map(([key, count]) => {
      const tile = document.createElement('div')
      const label = document.createElement('dt')
      const value = document.createElement('dd')
      label.textContent = names[key] ?? key
      value.textContent = String(count)
      tile.append(label, value)
      return tile
    }))
    return
  }
  if (tab === 'settings') {
    const settings = await api<Record<string, boolean | number>>('admin/settings')
    if (adminTab !== tab || view !== 'admin') return
    for (const [key, value] of Object.entries(settings)) {
      const field = form('service-form').elements.namedItem(key)
      if (!(field instanceof HTMLInputElement)) continue
      if (typeof value === 'boolean') field.checked = value
      else field.value = String(value)
    }
  }
  const [data, home, suggestionData, overview] = await Promise.all([
    api<AdminOverview>('admin'),
    api<{ announcement: string }>('home'),
    tab === 'words' ? api<{ suggestions: WordSuggestion[] }>('admin/suggestions') : Promise.resolve({ suggestions: [] as WordSuggestion[] }),
    tab === 'rooms' ? api<{ totalUsers: number; activeRooms: number; onlinePlayers: number; uptimeSeconds: number }>('admin/overview') : Promise.resolve(undefined),
  ])
  if (view !== 'admin' || adminTab !== tab) return
  const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
  if (document.activeElement !== notice) notice.value = home.announcement
  function section(title: string, rows: { caption: string; label?: string; action?: Record<string, unknown>; review?: number; extra?: HTMLButtonElement[] }[]) {
    const heading = document.createElement('h2')
    heading.textContent = title
    const list = document.createElement('ul')
    list.className = 'room-list'
    for (const row of rows) {
      const item = document.createElement('li')
      item.textContent = row.caption
      if (row.review) item.append(makeButton('预览', () => { void openReplay(row.review!).catch(showError) }),
        makeButton('删除', () => {
          if (window.confirm('删除这条云端复盘？')) void manage({ type: 'review-remove', id: row.review }).catch(showError)
        }))
      if (row.action && row.label) item.append(makeButton(row.label, () => {
        void manage(row.action!).catch(showError)
      }, `${row.label} ${row.caption}`))
      if (row.extra) item.append(...row.extra)
      list.append(item)
    }
    if (!rows.length) {
      const item = document.createElement('li')
      item.textContent = '暂无记录'
      list.append(item)
    }
    area.append(heading, list)
  }
  if (overview) {
    const metricList = document.createElement('dl')
    metricList.className = 'data-counts'
    for (const [name, value] of [
      ['注册与游客账号', overview.totalUsers], ['活跃画室', overview.activeRooms],
      ['当前在线', overview.onlinePlayers], ['运行时间', Math.floor(overview.uptimeSeconds / 60) + ' 分钟'],
    ]) {
      const tile = document.createElement('div')
      const term = document.createElement('dt')
      const amount = document.createElement('dd')
      term.textContent = String(name)
      amount.textContent = String(value)
      tile.append(term, amount)
      metricList.append(tile)
    }
    area.append(metricList)
  }
  if (tab === 'rooms') section('在线画室', data.rooms.map(room => ({ caption: room.title + (room.visibility === 'invite' ? ' · 仅邀请' : ''), label: '关闭', action: { type: 'room-close', id: room.id } })))
  if (tab === 'users') section('成员', data.users.map(account => ({
    caption: account.name + ' · ' + ({ admin: '管理员', guest: '游客', member: '成员' }[account.role] ?? account.role)
      + (account.email ? ' · ' + account.email + (account.verified ? '（已验证）' : '（待验证）') : ''),
    extra: [
      ...(account.email ? [makeButton(account.verified ? '取消验证' : '标记已验证', () => {
        void manage({ type: 'email-verify', id: account.id, enabled: !account.verified }).catch(showError)
      })] : []),
      ...(account.id !== user?.id && account.role !== 'guest' && !account.banned ? [makeButton(account.role === 'admin' ? '取消管理员' : '设为管理员', () => {
        if (window.confirm('确认修改此账号的管理权限？')) {
          void manage({ type: 'account-role', id: account.id, role: account.role === 'admin' ? 'member' : 'admin' }).catch(showError)
        }
      })] : []),
      ...(account.role !== 'admin' ? [makeButton('注销', () => {
        if (window.confirm('永久注销此账号？')) void manage({ type: 'account-remove', id: account.id }).catch(showError)
      })] : []),
    ],
    label: account.role === 'admin' ? undefined : account.banned ? '解除封禁' : '封禁',
    action: { type: 'ban', id: account.id, enabled: !account.banned },
  })))
  if (tab === 'reviews') section('复盘', data.reviews.map(review => ({
    caption: review.title, review: review.id, label: review.featured ? '取消精选' : '设为精选',
    action: { type: 'feature', id: review.id, enabled: !review.featured },
  })))
  if (tab !== 'words') return
  const words = document.createElement('div')
  words.id = 'managed-words'
  area.append(words)
  managedWords = data.words
  renderManagedWords()
  if (suggestionData.suggestions.length) section('待处理的词条建议', suggestionData.suggestions.map(suggestion => {
    const original = managedWords.find(word => word.word === suggestion.answer)
    return {
      caption: [suggestion.answer, suggestion.alias && '别名：' + suggestion.alias, suggestion.hint && '提示：' + suggestion.hint]
        .filter(Boolean).join(' · '),
      extra: [
        ...(original && suggestion.alias ? [makeButton('编辑并采用别名', () => {
          editWord({ ...original, aliases: [...new Set([...(original.aliases ?? []), suggestion.alias])] })
          editingSuggestion = suggestion.id
        })] : []),
        makeButton('忽略建议', () => {
          void api('admin/suggestions/' + suggestion.id, 'DELETE').then(() => renderAdmin()).catch(showError)
        }),
      ],
    }
  }))
}

interface WordSuggestion { id: number; answer: string; alias: string; hint: string; createdAt: number }
let managedWords: AdminOverview['words'] = []
function renderManagedWords() {
  const area = document.getElementById('managed-words')
  if (!area) return
  const query = input('word-filter').value.trim().toLocaleLowerCase()
  const list = document.createElement('ul')
  list.className = 'room-list'
  const words = managedWords.filter(word => !query ||
    [word.category, word.word, ...(word.aliases ?? [])].some(value => value.toLocaleLowerCase().includes(query))
  )
  for (const word of words) {
    const row = document.createElement('li')
    const caption = document.createElement('span')
    caption.textContent = [word.category, word.word, ...(word.aliases ?? [])].join(' · ')
    const controls = document.createElement('div')
    controls.className = 'actions'
    controls.append(makeButton('编辑', () => editWord(word), '编辑 ' + word.word),
      makeButton('移除', () => { void manage({ type: 'word-remove', id: word.id }).catch(showError) }, '移除 ' + word.word))
    row.append(caption, controls)
    list.append(row)
  }
  if (!words.length) {
    const empty = document.createElement('li')
    empty.textContent = '没有匹配的题目'
    list.append(empty)
  }
  const heading = document.createElement('h2')
  heading.textContent = '全站默认题库'
  area.replaceChildren(heading, list)
}

const authButtons = document.querySelectorAll<HTMLButtonElement>('[data-auth]')
for (const tab of authButtons) tab.addEventListener('click', () => selectAuth(tab.dataset.auth as 'guest' | 'login' | 'register'))
document.querySelectorAll<HTMLButtonElement>('[data-close]').forEach(close => close.addEventListener('click', () => dialog(close.dataset.close!).close()))
dialog('account-dialog').addEventListener('close', () => { pendingLogin = undefined })
submit('account-form', async fields => {
  const kind = form('account-form').dataset.kind
  const values = Object.fromEntries(fields)
  if (kind !== 'login' && !String(values.name ?? '').trim()) throw new Error('请输入昵称')
  const result = await api<{ user: User }>('auth/' + kind, 'POST', values)
  updateUser(result.user)
  const next = pendingLogin
  pendingLogin = undefined
  dialog('account-dialog').close()
  form('account-form').reset()
  next?.()
  if (!next && view === 'studio' && studioMode === 'online') lobby()
})
bind('quick-guest', async () => {
  const name = '游客' + Array.from(crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, '0')).join('')
  const result = await api<{ user: User }>('auth/guest', 'POST', { name })
  updateUser(result.user)
  const next = pendingLogin
  pendingLogin = undefined
  dialog('account-dialog').close()
  next?.()
})
bind('user-link', () => openAccount(user ? 'login' : 'guest'))
bind('logout', async () => {
  await api('auth/logout', 'POST')
  updateUser(null)
  dialog('account-dialog').close()
  lobby()
})
bind('lobby-link', lobby)
el('home-link').addEventListener('click', event => { event.preventDefault(); lobby() })
async function showReviews() { show('reviews'); setInvite(); await loadReviews(true) }
bind('review-link', showReviews)
bind('home-reviews', showReviews)
bind('review-more', () => loadReviews(false))
new IntersectionObserver(entries => {
  if (view === 'reviews' && !button('review-more').hidden && entries.some(entry => entry.isIntersecting)) {
    void loadReviews(false).catch(showError)
  }
}, { rootMargin: '120px' }).observe(button('review-more'))
select('review-source').addEventListener('change', () => { void loadReviews(true).catch(showError) })
for (const control of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
  control.addEventListener('click', () => { adminTab = control.dataset.admin!; void renderAdmin().catch(showError) })
}
async function cleanupReviews(scope: 'all' | 'unfeatured' | 'logs') {
  const label = scope === 'logs' ? '清空对局日志' : scope === 'all' ? '清空全部云端复盘' : '清理非精选云端复盘'
  if (!window.confirm(label + '？') || !window.confirm('再次确认。删除后无法恢复。')) return
  const result = await api<{ deleted: number }>('admin/data/cleanup', 'POST', { scope, confirmed: true })
  feedback('已删除 ' + result.deleted + ' 条记录')
  await renderAdmin()
}
bind('preview-data', async () => {
  const data = await api('admin/data/export')
  el('data-preview-content').textContent = JSON.stringify(data, null, 2)
  dialog('data-preview-dialog').showModal()
})
bind('cleanup-unfeatured', () => cleanupReviews('unfeatured'))
bind('cleanup-logs', () => cleanupReviews('logs'))
bind('cleanup-all', () => cleanupReviews('all'))
submit('service-form', async fields => {
  await api('admin/settings', 'POST', {
    maxRooms: Number(fields.get('maxRooms')), maxCloudReviews: Number(fields.get('maxCloudReviews')),
    maxSoloCloudReviews: Number(fields.get('maxSoloCloudReviews')),
    maxLocalReviews: Number(fields.get('maxLocalReviews')), showRooms: fields.has('showRooms'), showFeatured: fields.has('showFeatured'),
  })
  feedback('服务配置已保存')
  await loadHome()
})
async function showAdmin() {
  if (user?.role !== 'admin') { feedback('此账号没有管理员权限'); return }
  show('admin')
  setInvite()
  await renderAdmin()
}

bind('admin-link', async () => {
  if (user?.role === 'admin') { await showAdmin(); return }
  const setup = await api<{ available: boolean; initialized: boolean }>('auth/setup-status')
  setNavigation(false)
  if (setup.available) { dialog('setup-dialog').showModal(); return }
  if (!setup.initialized) { feedback('尚未初始化管理员，请使用部署初始化配置'); return }
  pendingLogin = () => { void showAdmin().catch(showError) }
  openAccount('login')
  el('account-title').textContent = '管理员登录'
})
submit('notice-form', fields => manage({ type: 'announcement', value: fields.get('value') }))
submit('broadcast-form', async fields => { await manage({ type: 'broadcast', value: fields.get('value') }); form('broadcast-form').reset() })
let editingWord: number | undefined
let editingSuggestion: number | undefined
input('word-filter').addEventListener('input', renderManagedWords)
function resetWordEditor() {
  editingSuggestion = undefined
  editingWord = undefined
  form('word-form').reset()
  button('cancel-word-edit').hidden = true
}
bind('cancel-word-edit', resetWordEditor)
function editWord(word: AdminOverview['words'][number]) {
  editingSuggestion = undefined
  editingWord = word.id
  button('cancel-word-edit').hidden = false
  const wordForm = form('word-form')
  for (const [key, value] of Object.entries({ word: word.word, category: word.category, aliases: (word.aliases ?? []).join(', ') })) {
    ;(wordForm.elements.namedItem(key) as HTMLInputElement).value = value
  }
  ;(wordForm.elements.namedItem('word') as HTMLInputElement).focus()
}
submit('word-form', async fields => {
  const aliases = String(fields.get('aliases') ?? '').split(/[,，]/).map(alias => alias.trim()).filter(Boolean)
  const suggestion = editingSuggestion
  await manage({ type: editingWord ? 'word-update' : 'word-add', id: editingWord, word: fields.get('word'), category: fields.get('category'), aliases })
  if (suggestion) await api('admin/suggestions/' + suggestion, 'DELETE')
  resetWordEditor()
  if (suggestion && view === 'admin') await renderAdmin()
})
bind('refresh-rooms', loadRooms)
let editingRoom: string | undefined
let roomPresets: RoomPreset[] = []

function roomField(name: string) {
  return form('create-form').elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
}

function updateRoomFields() {
  const guess = roomField('mode').value === 'guess'
  const source = roomField('wordSource').value
  el<HTMLFieldSetElement>('guess-fields').hidden = !guess
  el('private-word-field').hidden = source === 'default'
  roomField('category').disabled = source === 'private'
  roomField('privateWords').disabled = source === 'default'
}

function readRoomConfig(fields: FormData): RoomConfig & { password?: string } {
  const values = Object.fromEntries(fields)
  const privateWords = String(values.privateWords ?? '').split(/\r?\n/).map(line => {
    const [word, ...aliases] = line.split('|').map(text => text.trim())
    return { word, aliases: aliases.filter(Boolean) }
  }).filter(entry => entry.word)
  const password = String(values.password ?? '')
  return {
    title: String(values.title), mode: values.mode as RoomConfig['mode'],
    visibility: values.visibility as RoomConfig['visibility'],
    capacity: Number(values.capacity), rounds: Number(values.rounds), seconds: Number(values.seconds),
    category: String(values.category ?? '全部'), chooseWord: Boolean(values.chooseWord), artistOrder: values.artistOrder as RoomConfig['artistOrder'],
    hints: values.hints as RoomConfig['hints'], wordSource: values.wordSource as RoomConfig['wordSource'],
    privateWords, ...(password || values.clearPassword ? { password } : {}),
  }
}

function fillRoomConfig(config: RoomConfig) {
  for (const key of ['title', 'mode', 'visibility', 'capacity', 'rounds', 'seconds', 'category', 'artistOrder', 'hints', 'wordSource'] as const) {
    const field = roomField(key)
    const value = String(config[key])
    if (field instanceof HTMLSelectElement && key === 'category' && ![...field.options].some(option => option.value === value)) {
      field.add(new Option(value, value))
    }
    field.value = value
  }
  ;(roomField('chooseWord') as HTMLInputElement).checked = config.chooseWord ?? false
  roomField('privateWords').value = config.privateWords.map(entry => [entry.word, ...entry.aliases].join(' | ')).join('\n')
  roomField('password').value = ''
  ;(roomField('clearPassword') as HTMLInputElement).checked = false
  updateRoomFields()
}

async function loadPresets(selected = '') {
  const identity = user?.id
  if (!identity || user?.role === 'guest') return
  const { presets } = await api<{ presets: RoomPreset[] }>('presets')
  if (user?.id !== identity) return
  roomPresets = presets
  select('preset-select').replaceChildren(new Option('新建预设', ''), ...presets.map(preset => new Option(preset.name, String(preset.id))))
  select('preset-select').value = selected
  updatePresetSelection()
}

function updatePresetSelection() {
  const selected = roomPresets.find(preset => String(preset.id) === select('preset-select').value)
  input('preset-name').value = selected?.name ?? ''
  button('preset-apply').disabled = !selected
  button('preset-delete').disabled = !selected
}

async function openRoomForm(room?: string) {
  const config = room ? (await api<{ config: RoomEditableConfig }>('rooms/' + room + '/config')).config : undefined
  editingRoom = room
  form('create-form').reset()
  el<HTMLDetailsElement>('room-advanced').open = Boolean(room)
  el('room-form-heading').textContent = room ? '画室设置' : '创建画室'
  button('room-submit').textContent = room ? '保存设置' : '开画'
  el('clear-room-password').hidden = !config?.hasPassword
  const canUsePresets = Boolean(user && user.role !== 'guest')
  el('room-presets').hidden = !canUsePresets
  if (config) fillRoomConfig(config)
  else {
    roomField('title').value = (user?.name ?? '我的') + '的画室'
    updateRoomFields()
  }
  dialog('create-dialog').showModal()
  await Promise.all([loadHome(), canUsePresets ? loadPresets() : Promise.resolve()])
}

bind('create-link', () => requireUser(() => { void openRoomForm().catch(showError) }))
bind('room-settings', async () => { if (state) await openRoomForm(state.room.id) })
for (const [value, title] of Object.entries(modeLabels)) select('room-mode-select').add(new Option(title, value))
roomField('mode').addEventListener('change', updateRoomFields)
roomField('wordSource').addEventListener('change', updateRoomFields)
select('preset-select').addEventListener('change', updatePresetSelection)
bind('preset-apply', () => {
  const preset = roomPresets.find(entry => String(entry.id) === select('preset-select').value)
  if (preset) fillRoomConfig(preset.config)
})
bind('preset-save', async () => {
  const name = input('preset-name').value.trim()
  if (!name) throw new Error('请输入预设名称')
  const { password: _password, ...config } = readRoomConfig(new FormData(form('create-form')))
  const selected = select('preset-select').value
  const result = await api<{ preset: RoomPreset }>('presets' + (selected ? '/' + selected : ''), selected ? 'PUT' : 'POST', { name, config })
  await loadPresets(String(result.preset.id))
  feedback('预设已保存')
})
bind('preset-delete', async () => {
  const selected = select('preset-select').value
  if (!selected) return
  await api('presets/' + selected, 'DELETE')
  await loadPresets()
  feedback('预设已删除')
})
submit('create-form', async fields => {
  const config = readRoomConfig(fields)
  if (editingRoom) {
    await api('rooms/' + editingRoom + '/config', 'PATCH', config)
    dialog('create-dialog').close()
    feedback('画室设置已保存')
    return
  }
  const result = await api<{ room: RoomSummary }>('rooms', 'POST', config)
  dialog('create-dialog').close()
  joinRoom(result.room.id, config.password ?? '')
})
async function verifyAndJoin(code: string, password: string) {
  try {
    await api('rooms/verify', 'POST', { code, password })
    if (dialog('join-dialog').open) dialog('join-dialog').close()
    joinRoom(code, password)
  } catch (error) {
    openJoin(code)
    showError(error)
  }
}
submit('join-form', async fields => {
  const code = String(fields.get('room')).trim().toUpperCase()
  const password = String(fields.get('password') ?? '')
  if (user) await verifyAndJoin(code, password)
  else {
    dialog('join-dialog').close()
    requireUser(() => { void verifyAndJoin(code, password) })
  }
})
bind('practice-link', () => { setInvite(); setupStudio('practice', '自由试画') })
bind('leave', () => {
  if (studioMode === 'replay') {
    if (matchReplayBoard) { finishMatchReplay(true); return }
    if (replayingExercise && finishedExercise) {
      const review = finishedExercise
      replayingExercise = false
      setupStudio('solo', '单人练习')
      finishedExercise = review
      painter.accept({ type: 'board', marks: review.records?.at(-1)?.marks ?? review.marks })
      displayExerciseFinish()
      return
    }
    show(replayReturn)
    if (replayReturn === 'admin') void renderAdmin().catch(showError)
    else if (replayReturn === 'reviews') void loadReviews(true).catch(showError)
    else void loadRooms().catch(showError)
  }
  else lobby()
})
bind('invite', async () => {
  if (!roomConnection) return
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(location.href)
    feedback('邀请链接已复制')
  } else {
    const link = document.createElement('input')
    link.value = location.href
    link.readOnly = true
    el('connection').replaceChildren(link)
    el('connection').hidden = false
    link.select()
  }
})
bind('start', () => { send({ type: 'start' }) })
bind('phase-start', () => { send({ type: 'start' }) })
bind('phase-leave', lobby)
bind('phase-review', () => {
  if (finishedExercise) {
    const review = finishedExercise
    playReview(review)
    replayingExercise = true
    finishedExercise = review
  } else if (activeMatchRecords.length) {
    const records = activeMatchRecords.slice()
    playReview({ title: state?.room.title ?? '对局复盘', answer: records[0].answer, marks: records[0].marks, records, createdAt: Date.now() })
  }
})
bind('phase-share', async () => {
  if (!roomConnection) return
  const text = '来《喵朵朵》一起画画！房间编号：' + roomConnection.room +
    (roomConnection.password ? '，密码：' + roomConnection.password : '') + '，邀请：' + location.href
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    feedback('已复制房间邀请')
  } else {
    const field = document.createElement('input')
    field.value = text
    field.readOnly = true
    el('connection').replaceChildren(field)
    el('connection').hidden = false
    field.select()
  }
})
let suggestedAnswer = ''
bind('suggest-link', () => {
  if (state?.phase !== 'reveal' || !state.prompt) return
  suggestedAnswer = state.prompt
  el('suggest-answer').textContent = suggestedAnswer
  form('suggest-form').reset()
  dialog('suggest-dialog').showModal()
})
submit('suggest-form', async fields => {
  await api('words/suggest', 'POST', { answer: suggestedAnswer, alias: fields.get('alias'), hint: fields.get('hint') })
  dialog('suggest-dialog').close()
  feedback('建议已提交')
})
bind('toggle-host-draw', () => { send({ type: 'toggle-host-draw' }) })
bind('hint', () => { send({ type: 'hint' }) })
bind('flower', () => { send({ type: 'flower' }) })
bind('skip', () => { send({ type: 'vote', action: 'skip' }) })
bind('restart', () => { send({ type: 'vote', action: 'restart' }) })
submit('chat-form', fields => {
  if (send({ type: 'chat', text: String(fields.get('message')) })) form('chat-form').reset()
  else feedback('画室连接暂不可用')
})
bind('undo', () => painter.undo())
bind('redo', () => painter.redo())
bind('clear', () => painter.clear())
bind('export', () => painter.exportPng(select('export-background').value === 'dark' ? 'dark' : 'white'))
bind('save-review', async () => {
  if (studioMode === 'online') { send({ type: 'save' }); return }
  const { saveLocalReview } = await import('./local-boards.js')
  feedback(saveLocalReview('自由试画', null, painter.snapshot(), maxLocalReviews) ? '本机复盘已保存' : '先画一点再保存')
})
bind('import-board', () => input('board-file').click())
input('board-file').addEventListener('change', () => {
  const file = input('board-file').files?.[0]
  input('board-file').value = ''
  if (!file) return
  const mode = studioMode
  void import('./local-boards.js').then(module => module.importBoard(file)).then(marks => {
    if (view === 'studio' && studioMode === mode && (mode === 'practice' || mode === 'solo')) {
      painter.accept({ type: 'board', marks })
      feedback('笔迹已导入')
    }
  }).catch(showError)
})
bind('export-board', async () => {
  const { exportBoard } = await import('./local-boards.js')
  exportBoard(painter.snapshot())
})

function captureExercise() {
  if (!exercise) return
  const answer = exercise.words[exercise.index]
  const marks = painter.snapshot()
  exercise.records.push({ answer, marks, painter: user?.name })
  if (user && marks.length) {
    void api('reviews', 'POST', { title: '单人练习', answer, marks }).catch(error => {
      showError(error)
    })
  }
}

function saveExercise(records: ExerciseRecord[]) {
  if (!records.length) return
  const captured = records.slice()
  void import('./local-boards.js').then(module =>
    module.saveLocalReviewSession('单人练习 · ' + captured.length + ' 题', captured, maxLocalReviews)).catch(showError)
}

function displayExerciseFinish() {
  painter.setEnabled(false)
  updateTools(false, false)
  el('round-status').textContent = '练习完成'
  el('clock').textContent = ''
  showProgress(0)
  button('solo-next').hidden = true
  el('round-overlay').hidden = false
  el('phase-heading').textContent = '单人练习完成'
  el('phase-description').textContent = '本次完成 ' + (finishedExercise?.records?.length ?? 0) + ' 题'
  el('phase-answer').hidden = true
  el('phase-players').replaceChildren()
  el('round-choices').hidden = true
  el('round-results').hidden = true
  button('phase-start').hidden = true
  button('phase-share').hidden = true
  button('suggest-link').hidden = true
  button('phase-review').hidden = !finishedExercise?.records?.some(record => record.marks.length)
  button('phase-leave').hidden = false
}

function nextExercise() {
  if (!exercise) return
  captureExercise()
  exercise.index++
  if (exercise.index >= exercise.words.length) {
    const { records } = exercise
    exercise = undefined
    finishedExercise = { title: '单人练习复盘', answer: records[0].answer, marks: records[0].marks, records, createdAt: Date.now() }
    saveExercise(records)
    displayExerciseFinish()
    return
  }
  exercise.deadline = Date.now() + exercise.seconds * 1000
  painter.accept({ type: 'board', marks: [] })
  el('round-status').textContent = '第 ' + (exercise.index + 1) + '/' + exercise.words.length + ' 题 · ' + exercise.words[exercise.index]
}
bind('solo-link', () => dialog('solo-dialog').showModal())
bind('solo-next', nextExercise)
submit('solo-form', async fields => {
  const query = new URLSearchParams({ category: String(fields.get('category')), rounds: String(fields.get('rounds')) })
  const { words } = await api<{ words: string[] }>('practice?' + query)
  const seconds = fields.has('untimed') ? 0 : Number(fields.get('seconds'))
  dialog('solo-dialog').close()
  setInvite()
  setupStudio('solo', '单人练习')
  exercise = { words, index: 0, seconds, deadline: Date.now() + seconds * 1000, records: [] }
  el('round-status').textContent = '第 1/' + words.length + ' 题 · ' + words[0]
})
bind('zoom-in', () => painter.zoomBy(1.2))
bind('zoom-out', () => painter.zoomBy(1 / 1.2))
bind('reset-view', () => painter.resetView())
bind('nudge-left', () => painter.nudge(-24, 0))
bind('nudge-right', () => painter.nudge(24, 0))
bind('nudge-up', () => painter.nudge(0, -24))
bind('nudge-down', () => painter.nudge(0, 24))
bind('hand-mode', () => {
  const control = button('hand-mode')
  const enabled = control.getAttribute('aria-pressed') !== 'true'
  control.setAttribute('aria-pressed', String(enabled))
  painter.setHandMode(enabled)
})
select('guides').addEventListener('change', () => {
  painter.setGuide(select('guides').value as 'none' | 'thirds' | 'symmetry' | 'perspective')
})
bind('replay-play', () => {
  if (replayMarkIndex >= replayMarks.length) resetReplay()
  else setReplayPlaying(!replayPlaying)
})
bind('replay-reset', resetReplay)
input('replay-progress').addEventListener('input', () => {
  setReplayPlaying(false)
  replayMarkIndex = Number(input('replay-progress').value)
  replayPointIndex = 0
  painter.accept({ type: 'board', marks: replayMarks.slice(0, replayMarkIndex) })
})
bind('leaderboard-link', async () => {
  setNavigation(false)
  const container = el('leaderboard-content')
  container.textContent = '正在加载…'
  dialog('leaderboard-dialog').showModal()
  type Entry = { name: string; score: number; flowers: number }
  const ranking = await api<{ score: Entry[]; flowers: Entry[] }>('leaderboard')
  container.replaceChildren()
  for (const key of ['score', 'flowers'] as const) {
    const section = document.createElement('section')
    const heading = document.createElement('h2')
    heading.textContent = key === 'score' ? '积分' : '小红花'
    const list = document.createElement('ol')
    ranking[key].forEach((entry, index) => {
      const item = document.createElement('li')
      item.textContent = (index + 1) + '. ' + entry.name + ' · ' + entry[key]
      list.append(item)
    })
    if (!ranking[key].length) {
      const item = document.createElement('li')
      item.textContent = '暂无记录'
      list.append(item)
    }
    section.append(heading, list)
    container.append(section)
  }
})
bind('join-link', () => openJoin())
bind('nav-toggle', () => setNavigation(button('nav-toggle').getAttribute('aria-expanded') !== 'true'))
el('site-header').addEventListener('pointerenter', () => clearTimeout(navigationTimer))
el('site-header').addEventListener('pointerleave', scheduleNavigationClose)
el('site-header').addEventListener('focusout', scheduleNavigationClose)
document.addEventListener('pointerdown', event => {
  const target = event.target as Node
  if (!el('site-header').contains(target) && !button('nav-toggle').contains(target)) setNavigation(false)
})
bind('chat-close', () => { setChatOpen(false); button('chat-toggle').focus() })
bind('chat-toggle', () => {
  const open = Boolean(el('chat-panel').hidden)
  setChatOpen(open)
  if (open) (form('chat-form').elements.namedItem('message') as HTMLInputElement).focus()
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing) return
  if (button('nav-toggle').getAttribute('aria-expanded') === 'true') { setNavigation(false); button('nav-toggle').focus() }
  else if (!el('chat-panel').hidden) { setChatOpen(false); button('chat-toggle').focus() }
})

async function updateWakeLock() {
  if (!navigator.wakeLock) return
  const wanted = () => view === 'studio' && !document.hidden && input('wake-lock').checked
  if (!wanted()) {
    if (wakeLock && !wakeLock.released) await wakeLock.release().catch(() => undefined)
    wakeLock = undefined
    return
  }
  if (requestingWakeLock || (wakeLock && !wakeLock.released)) return
  requestingWakeLock = true
  try {
    const lock = await navigator.wakeLock.request('screen')
    if (wanted()) wakeLock = lock
    else await lock.release()
  } catch { /* 系统或浏览器可能不允许保持屏幕常亮。 */ }
  finally { requestingWakeLock = false }
}

el('wake-lock-setting').hidden = !navigator.wakeLock
input('wake-lock').checked = readPreference('moew-wake-lock') === 'on'
input('wake-lock').addEventListener('change', () => {
  writePreference('moew-wake-lock', input('wake-lock').checked ? 'on' : 'off')
  void updateWakeLock()
})
document.addEventListener('visibilitychange', () => { void updateWakeLock() })

function reducedMotion() {
  return input('reduce-motion').checked || matchMedia('(prefers-reduced-motion: reduce)').matches
}
input('reduce-motion').checked = readPreference('moew-reduce-motion') === 'on'
input('pen-only').checked = readPreference('moew-pen-only') === 'on'
document.documentElement.classList.toggle('reduced-motion', input('reduce-motion').checked)
painter.setPenOnly(input('pen-only').checked)
input('reduce-motion').addEventListener('change', () => {
  const enabled = input('reduce-motion').checked
  document.documentElement.classList.toggle('reduced-motion', enabled)
  writePreference('moew-reduce-motion', enabled ? 'on' : 'off')
})
input('pen-only').addEventListener('change', () => {
  const enabled = input('pen-only').checked
  painter.setPenOnly(enabled)
  writePreference('moew-pen-only', enabled ? 'on' : 'off')
})
function setEmailStatus(profile: { email: string | null; verified: boolean }) {
  ;(form('email-form').elements.namedItem('email') as HTMLInputElement).value = profile.email ?? ''
  el('email-status').textContent = profile.email ? (profile.verified ? '邮箱已验证' : '邮箱尚未验证') : ''
  form('verify-email-form').hidden = !profile.email || profile.verified
}
async function openPreferences() {
  setNavigation(false)
  form('nickname-form').hidden = false
  form('verify-email-form').hidden = true
  form('email-form').hidden = !user || user.role === 'guest'
  form('password-form').hidden = form('email-form').hidden
  ;(form('nickname-form').elements.namedItem('name') as HTMLInputElement).value = user?.name ?? readPreference('moew-display-name') ?? ''
  dialog('settings-dialog').showModal()
  if (!form('email-form').hidden) setEmailStatus(await api('user/profile'))
}
bind('settings-link', openPreferences)
bind('studio-preferences', openPreferences)
submit('nickname-form', async fields => {
  const name = String(fields.get('name') ?? '').trim()
  if (!name) throw new Error('请输入昵称')
  if (user) {
    const result = await api<{ user: User }>('user/profile', 'POST', { name })
    updateUser(result.user)
  }
  writePreference('moew-display-name', name)
  feedback('昵称已更新')
})
submit('email-form', async fields => {
  setEmailStatus(await api('user/bind-email', 'POST', { email: fields.get('email') }))
  feedback('邮箱已绑定')
})
bind('request-email-code', async () => {
  await api('user/request-email-verification', 'POST', {})
  feedback('验证邮件已发送')
})
submit('verify-email-form', async fields => {
  setEmailStatus(await api('user/verify-email', 'POST', { token: fields.get('token') }))
  form('verify-email-form').reset()
  feedback('邮箱已验证')
})
submit('password-form', async fields => {
  await api('user/change-password', 'POST', Object.fromEntries(fields))
  form('password-form').reset()
  feedback('密码已更换，旧登录会话已失效')
})

function theme(dark: boolean) {
  drawingTools.setDefaultInk(dark)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  button('theme-toggle').setAttribute('aria-pressed', String(dark))
  button('theme-toggle').textContent = dark ? '浅色' : '深色'
  input('settings-dark').checked = dark
}
theme(readPreference('moew-theme') !== 'light')
bind('theme-toggle', () => {
  const dark = document.documentElement.dataset.theme !== 'dark'
  writePreference('moew-theme', dark ? 'dark' : 'light')
  theme(dark)
})
input('settings-dark').addEventListener('change', () => {
  const dark = input('settings-dark').checked
  writePreference('moew-theme', dark ? 'dark' : 'light')
  theme(dark)
})
function updateSoundButton() {
  button('sound-toggle').setAttribute('aria-pressed', String(soundEnabled))
  button('sound-toggle').textContent = soundEnabled ? '音效开' : '音效关'
  input('settings-sound').checked = soundEnabled
}
updateSoundButton()
input('settings-sound').addEventListener('change', () => {
  soundEnabled = input('settings-sound').checked
  writePreference('moew-sound', soundEnabled ? 'on' : 'off')
  updateSoundButton()
})
bind('sound-toggle', () => {
  soundEnabled = !soundEnabled
  writePreference('moew-sound', soundEnabled ? 'on' : 'off')
  updateSoundButton()
})
document.addEventListener('pointerdown', () => {
  try { audio ??= new AudioContext(); void audio.resume().catch(() => undefined) } catch { /* optional sound */ }
}, { once: true })
window.setInterval(updateClock, 200)
window.setInterval(() => { if (view === 'lobby' && !document.hidden) void loadRooms().catch(() => undefined) }, 15_000)
startArt()
void Promise.all([
  api<{ user: User | null }>('me').then(result => {
    updateUser(result.user)
    const invite = new URL(location.href).searchParams.get('room')?.trim().toUpperCase()
    if (/^[A-Z2-9]{6}$/.test(invite ?? '')) {
      const field = form('join-form').elements.namedItem('room') as HTMLInputElement
      field.value = invite!
      if (result.user && rememberedRoom() === invite && view === 'lobby' && !roomConnection) joinRoom(invite!, '')
      else if (view === 'lobby') openJoin(invite!)
    }
  }),
  loadRooms(),
  loadHome(),
]).catch(showError)
submit('setup-form', async fields => {
  const result = await api<{ user: User }>('auth/setup-admin', 'POST', Object.fromEntries(fields))
  updateUser(result.user)
  form('setup-form').reset()
  dialog('setup-dialog').close()
  feedback('管理员已初始化')
  await showAdmin()
})
bind('featured-link', async () => {
  select('review-source').value = 'featured'
  show('reviews')
  await loadReviews(true)
})
