/// <reference types="vite/client" />
import { setupAdmin } from './admin.js'
import { renderAnnouncement } from './announcement.js'
import { api, bind, button, dialog, el, feedback, form, initAudio, input, makeButton, readPreference, select, setSoundEnabled, showError, soundEnabled, submit, tone, writePreference } from './api.js'
import { downloadMarksPng, renderMarksToCanvas } from './board-render.js'
import { DrawingCanvas } from './canvas.js'
import { setupDrawingTools } from './drawing-tools.js'
import type { LocalReview } from './local-boards.js'
import { exportReviewPdf } from './pdf-export.js'
import { createReplayController, type ExerciseRecord, type ReplayReturnTarget } from './replay.js'
import { setupStudioLayout } from './studio-layout.js'
import { RoomVoiceClient, type VoiceClientState } from './voice.js'
import {
  brushes, galleryTags, modeLabels,
  type BrushKind, type ChatLine, type Command, type LeaderboardEntry, type Mark,
  type Player, type PublicProfile, type Review, type ReviewDetail, type ReviewMode, type RoomConfig,
  type RoomEditableConfig, type RoomEvent, type RoomPlayer, type RoomPreset, type RoomState, type RoomSummary,
  type RoomVoteState, type User, type UserProfile, type VoteKind,
} from '../shared/protocol.js'

export const hashRoutes = ['lobby', 'gallery', 'profile', 'reviews', 'leaderboard', 'settings', 'admin'] as const
export type HashRoute = (typeof hashRoutes)[number]

const hashRouteSet = new Set<string>(hashRoutes)

export function parseHashRoute(hash: string): HashRoute | null {
  const cleaned = hash.trim().replace(/^#/, '').toLowerCase()
  return hashRouteSet.has(cleaned) ? (cleaned as HashRoute) : null
}

export function serializeHashRoute(route: HashRoute): string {
  return '#' + route
}

export function parseAuthorHash(hash: string): string | null {
  const match = /^#?author=([^&#\s]+)$/i.exec(hash.trim())
  if (!match) return null
  try {
    const decoded = decodeURIComponent(match[1]).trim()
    return /^[a-zA-Z0-9_-]{1,80}$/.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

export function serializeAuthorHash(authorId: string): string {
  return '#author=' + encodeURIComponent(authorId)
}

export function sanitizeHttpUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    if (parsed.username || parsed.password) return ''
    return parsed.href
  } catch {
    return ''
  }
}

export function safeHexColor(color?: string): string {
  const trimmed = color?.trim() ?? ''
  return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed : '#3b82f6'
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function buildGalleryQuery(opts: {
  sort: 'latest' | 'likes' | 'views'
  tag: string
  q: string
  offset: number
  limit?: number
}): string {
  const params = new URLSearchParams()
  params.set('featured', '1')
  params.set('sort', opts.sort)
  if (opts.tag && opts.tag !== '全部') params.set('tag', opts.tag)
  const q = opts.q.trim()
  if (q) params.set('q', q)
  params.set('offset', String(Math.max(0, Math.trunc(opts.offset))))
  params.set('limit', String(opts.limit ?? 24))
  return 'reviews?' + params.toString()
}

export function getWorkStatusLabel(review: Pick<Review, 'featured' | 'submitted'>): '已精选' | '待审核' | '云端存档' {
  if (review.featured) return '已精选'
  if (Number(review.submitted) === 1) return '待审核'
  return '云端存档'
}

export function filterPublicRooms(rooms: readonly RoomSummary[], query: string): RoomSummary[] {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return rooms.slice()
  return rooms.filter(room =>
    room.title.toLocaleLowerCase().includes(q)
    || room.id.toLocaleLowerCase().includes(q)
    || (modeLabels[room.mode] ?? '').toLocaleLowerCase().includes(q),
  )
}

export function paginateRooms<T>(
  rooms: readonly T[],
  requestedPage: number,
  pageSize = 6,
): { items: T[]; page: number; totalPages: number; total: number } {
  const safeSize = Math.max(1, Math.trunc(pageSize) || 6)
  const total = rooms.length
  const totalPages = Math.max(1, Math.ceil(total / safeSize))
  const rawPage = Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 0
  const page = Math.min(totalPages - 1, Math.max(0, rawPage))
  const start = page * safeSize
  return {
    items: rooms.slice(start, start + safeSize),
    page,
    totalPages,
    total,
  }
}

export interface RoomVoteVisibility {
  skip: boolean
  reroll: boolean
  end: boolean
  restart: boolean
  skipVoted: boolean
  rerollVoted: boolean
  endVoted: boolean
  restartVoted: boolean
}

export interface VoteBannerState {
  visible: boolean
  kind?: VoteKind
  targetId?: string
  summary: string
  progressText: string
  count: number
  needed: number
  alreadyVoted: boolean
  canVote: boolean
  buttonLabel: '跟投' | '已投票' | '无法参与'
}

export interface PlayerMuteControlState {
  isSelf: boolean
  isMuted: boolean
  showMutedBadge: boolean
  canVoteMute: boolean
  voteKind: 'mute' | 'unmute'
  voteLabel: '投票禁言' | '解除禁言'
  voteAlreadyCast: boolean
  canHostMute: boolean
  hostMuteLabel: '房主禁言' | '房主解禁'
  hostTargetMuted: boolean
}

export interface SelfMuteUiState {
  chatDisabled: boolean
  chatPlaceholder: string
  voiceJoinDisabled: boolean
  voiceMuteDisabled: boolean
  voiceMuteLabel: string
  voiceMutedClass: boolean
  shouldForceVoiceMute: boolean
}

export const voteKindLabels: Record<VoteKind, string> = {
  skip: '投票跳过',
  restart: '投票重开',
  kick: '投票移出',
  mute: '投票禁言',
  unmute: '投票解除禁言',
  reroll: '投票换题',
  end: '投票结束对局',
}

export function getSelfPlayer(
  roomState: Pick<RoomState, 'players'> | null | undefined,
  selfId: string | null | undefined,
): RoomPlayer | undefined {
  if (!roomState || !selfId) return undefined
  return roomState.players.find(player => player.id === selfId)
}

export function isPlayerMuted(player: Pick<RoomPlayer, 'muted'> | null | undefined): boolean {
  return Boolean(player?.muted)
}

export function getRoomVoteButtonVisibility(
  roomState: Pick<RoomState, 'room' | 'phase' | 'artist' | 'players'> & { vote?: RoomState['vote'] },
  selfId: string | null | undefined,
): RoomVoteVisibility {
  if (!selfId) {
    return {
      skip: false,
      reroll: false,
      end: false,
      restart: false,
      skipVoted: false,
      rerollVoted: false,
      endVoted: false,
      restartVoted: false,
    }
  }
  const isGuess = roomState.room.mode === 'guess'
  const isSpectator = Boolean(getSelfPlayer(roomState, selfId)?.spectator)
  const activeVote = roomState.vote
  const hasVoted = Boolean(activeVote?.voters.includes(selfId))
  return {
    skip: isGuess && roomState.phase === 'drawing' && roomState.artist !== selfId && !isSpectator,
    reroll: isGuess && (roomState.phase === 'choosing' || roomState.phase === 'drawing') && !isSpectator,
    end: isGuess && (roomState.phase === 'choosing' || roomState.phase === 'drawing' || roomState.phase === 'reveal') && !isSpectator,
    restart: isGuess && roomState.phase !== 'lobby' && !isSpectator,
    skipVoted: hasVoted && activeVote?.kind === 'skip',
    rerollVoted: hasVoted && activeVote?.kind === 'reroll',
    endVoted: hasVoted && activeVote?.kind === 'end',
    restartVoted: hasVoted && activeVote?.kind === 'restart',
  }
}

export function formatVoteSummary(vote: Pick<RoomVoteState, 'kind' | 'targetName'>): string {
  if (vote.kind === 'kick') return `投票移出 ${vote.targetName || '玩家'}`
  if (vote.kind === 'mute') return `投票禁言 ${vote.targetName || '玩家'}`
  if (vote.kind === 'unmute') return `投票解除禁言 ${vote.targetName || '玩家'}`
  return voteKindLabels[vote.kind]
}

export function getVoteBannerState(
  roomState: Pick<RoomState, 'vote' | 'artist' | 'players'> | null | undefined,
  selfId: string | null | undefined,
): VoteBannerState {
  const vote = roomState?.vote
  if (!roomState || !vote) {
    return {
      visible: false,
      summary: '',
      progressText: '',
      count: 0,
      needed: 0,
      alreadyVoted: false,
      canVote: false,
      buttonLabel: '跟投',
    }
  }
  const count = vote.voters.length
  const needed = vote.needed
  const alreadyVoted = Boolean(selfId && vote.voters.includes(selfId))
  const isSpectator = Boolean(getSelfPlayer(roomState, selfId)?.spectator)
  const excluded = !selfId
    || (vote.kind === 'skip' && roomState.artist === selfId)
    || ((vote.kind === 'kick' || vote.kind === 'mute' || vote.kind === 'unmute') && vote.targetId === selfId)
    || ((vote.kind === 'skip' || vote.kind === 'reroll' || vote.kind === 'end') && isSpectator)
  const canVote = !alreadyVoted && !excluded
  const buttonLabel: VoteBannerState['buttonLabel'] = alreadyVoted ? '已投票' : excluded ? '无法参与' : '跟投'
  return {
    visible: true,
    kind: vote.kind,
    targetId: vote.targetId,
    summary: formatVoteSummary(vote),
    progressText: `${count}/${needed} 票`,
    count,
    needed,
    alreadyVoted,
    canVote,
    buttonLabel,
  }
}

export function getPlayerMuteControlState(
  player: Pick<Player, 'id' | 'muted'>,
  viewerId: string | null | undefined,
  hostId: string,
  activeVote?: Pick<RoomVoteState, 'kind' | 'targetId' | 'voters'> | null,
): PlayerMuteControlState {
  const isMuted = Boolean(player.muted)
  const voteKind: 'mute' | 'unmute' = isMuted ? 'unmute' : 'mute'
  const voteLabel: '投票禁言' | '解除禁言' = isMuted ? '解除禁言' : '投票禁言'
  if (!viewerId) {
    return {
      isSelf: false,
      isMuted,
      showMutedBadge: isMuted,
      canVoteMute: false,
      voteKind,
      voteLabel,
      voteAlreadyCast: false,
      canHostMute: false,
      hostMuteLabel: isMuted ? '房主解禁' : '房主禁言',
      hostTargetMuted: !isMuted,
    }
  }
  const isSelf = player.id === viewerId
  const voteAlreadyCast = Boolean(
    activeVote && activeVote.kind === voteKind && activeVote.targetId === player.id && activeVote.voters.includes(viewerId),
  )
  const canHostMute = viewerId === hostId && !isSelf
  return {
    isSelf,
    isMuted,
    showMutedBadge: isMuted,
    canVoteMute: !isSelf,
    voteKind,
    voteLabel,
    voteAlreadyCast,
    canHostMute,
    hostMuteLabel: isMuted ? '房主解禁' : '房主禁言',
    hostTargetMuted: !isMuted,
  }
}

export function isSelfMuteSystemNotice(sysText: string, userName: string | null | undefined): boolean {
  if (!userName) return false
  return (
    sysText === `${userName} 已被投票禁言。` ||
    sysText === `${userName} 已被投票解除禁言。` ||
    sysText === `房主已禁言 ${userName}。` ||
    sysText === `房主已解除 ${userName} 的禁言。`
  )
}

export function getSelfMuteUiState(opts: {
  online: boolean
  roomJoined: boolean
  selfMuted: boolean
  voiceJoined: boolean
  voiceJoining: boolean
  voiceMuted: boolean
}): SelfMuteUiState {
  const mutedInRoom = opts.roomJoined && opts.selfMuted
  return {
    chatDisabled: !opts.online || mutedInRoom,
    chatPlaceholder: mutedInRoom ? '你已被禁言，暂时无法发言或猜词' : '猜答案或发弹幕',
    voiceJoinDisabled: !opts.online || !opts.roomJoined || opts.voiceJoining || opts.voiceJoined || mutedInRoom,
    voiceMuteDisabled: !opts.online || !opts.roomJoined || !opts.voiceJoined || mutedInRoom,
    voiceMuteLabel: mutedInRoom ? '已被禁言' : opts.voiceMuted ? '开麦' : '静音',
    voiceMutedClass: opts.voiceMuted || mutedInRoom,
    shouldForceVoiceMute: mutedInRoom && opts.voiceJoined && !opts.voiceMuted,
  }
}

function initApp() {
  const canvas = el<HTMLCanvasElement>('drawing')
  const mainViews = ['lobby', 'studio', 'gallery', 'profile', 'reviews', 'leaderboard', 'admin', 'settings'] as const
  const lastRoomKey = 'moew-active-room'
  const roomsPageSize = 6

  let user: User | null = null
  let setupAvailable = false
  let pendingLogin: (() => void) | undefined
  let state: RoomState | null = null
  let view: (typeof mainViews)[number] = 'lobby'
  let settingsReturn: (typeof mainViews)[number] = 'lobby'
  let leaderboardReturn: (typeof mainViews)[number] = 'lobby'
  let studioMode: 'online' | 'practice' | 'solo' | 'replay' = 'online'
  let studioCanDraw = false
  let handMode = false
  let canvasPointerActive = false
  let exercise: { words: string[]; index: number; seconds: number; deadline: number; records: ExerciseRecord[] } | undefined
  let finishedExercise: LocalReview | undefined
  let replayingExercise = false
  let activeMatchRecords: ExerciseRecord[] = []
  let activeMatchRecorded = new Set<number>()

  interface RoomConnection {
    room: string
    password: string
    socket?: WebSocket
    joined: boolean
    retries: number
    timer?: number
  }

  let roomConnection: RoomConnection | null = null
  let lines = new Map<number, ChatLine>()
  let unreadChat = 0
  let chatNotice: ChatLine | undefined
  let chatNoticeTimer = 0
  let publicRooms: RoomSummary[] = []
  let roomsSearchQuery = ''
  let roomsPage = 0
  let navigationTimer = 0
  let wakeLock: WakeLockSentinel | undefined
  let requestingWakeLock = false
  const blocked = new Set<string>()
  let maxLocalReviews = 20

  let gallerySort: 'latest' | 'likes' | 'views' = 'latest'
  let galleryTag = '全部'
  let galleryQuery = ''
  let galleryOffset = 0
  let galleryRequest = 0
  let galleryLoading = false
  const galleryLikeButtons = new Map<number, HTMLButtonElement>()
  let profileWorksRequest = 0
  let authorProfileRequest = 0

  function send(command: Command) {
    const socket = roomConnection?.socket
    if (!roomConnection?.joined || socket?.readyState !== WebSocket.OPEN) return false
    if (socket.bufferedAmount > 131_072) { socket.close(4000, 'buffered connection'); return false }
    socket.send(JSON.stringify(command))
    return true
  }

  const painter = new DrawingCanvas(canvas, send)
  const drawingTools = setupDrawingTools(painter, canvas)
  const studioLayout = setupStudioLayout({
    onBeforeOpenDrawer: () => setChatOpen(false),
    onBeforeOpenLayoutMenu: () => { if (studioLayout.isNarrow()) setChatOpen(false) },
    onFeedback: message => feedback(message),
  })
  studioLayout.updateDrawerBadge({ penColor: input('pen-color').value })
  canvas.addEventListener('penchange', event => {
    const detail = (event as CustomEvent<{ color?: string }>).detail
    if (detail?.color) studioLayout.updateDrawerBadge({ penColor: detail.color })
  })

  canvas.addEventListener('pointerdown', () => { canvasPointerActive = true })
  const clearPointerActive = () => { canvasPointerActive = false }
  canvas.addEventListener('pointerup', clearPointerActive)
  canvas.addEventListener('pointercancel', clearPointerActive)
  canvas.addEventListener('lostpointercapture', clearPointerActive)

  function syncUndoRedo(canDraw = studioCanDraw) {
    const undoDisabled = !canDraw || !painter.canUndo()
    const redoDisabled = !canDraw || !painter.canRedo()
    button('undo').disabled = undoDisabled
    button('redo').disabled = redoDisabled
    button('mobile-undo').disabled = undoDisabled
    button('mobile-redo').disabled = redoDisabled
  }

  function setHandTool(enabled: boolean) {
    handMode = enabled
    painter.setHandMode(enabled)
    const btn = button('hand-tool')
    btn.setAttribute('aria-pressed', String(enabled))
    btn.classList.toggle('is-active', enabled)
  }

  canvas.addEventListener('boardchange', () => {
    renderLocalSidebar()
    syncUndoRedo()
  })

  function applyFavoriteBrush(brush?: string) {
    if (!brush || !Object.hasOwn(brushes, brush)) return
    if (view === 'studio' && studioMode !== 'replay' && canvasPointerActive) return
    drawingTools.selectBrush(brush as BrushKind)
  }

  function makeAvatarBadge(emoji?: string, color?: string, size: 'sm' | 'md' | 'lg' = 'sm'): HTMLSpanElement {
    const badge = document.createElement('span')
    badge.className = `user-avatar-badge ${size}`
    badge.setAttribute('aria-hidden', 'true')
    badge.textContent = emoji?.trim() || '🐱'
    badge.style.background = safeHexColor(color)
    return badge
  }

  function isOnlineRoomJoined(): boolean {
    return studioMode === 'online' && Boolean(roomConnection?.joined)
  }

  function isSelfRoomMuted(): boolean {
    return isOnlineRoomJoined() && isPlayerMuted(getSelfPlayer(state, user?.id))
  }

  function renderVoiceBar(vstate: VoiceClientState) {
    const bar = el('voice-bar')
    bar.hidden = studioMode !== 'online'
    bar.classList.toggle('is-joined', vstate.joined)

    const joinBtn = button('voice-join')
    const muteBtn = button('voice-mute')
    const leaveBtn = button('voice-leave')
    const statusEl = el('voice-status')
    const membersEl = el('voice-members')

    const onlineReady = isOnlineRoomJoined()
    const selfMuted = isSelfRoomMuted()
    const ui = getSelfMuteUiState({
      online: onlineReady,
      roomJoined: onlineReady,
      selfMuted,
      voiceJoined: vstate.joined,
      voiceJoining: vstate.joining,
      voiceMuted: vstate.muted,
    })

    joinBtn.hidden = vstate.joined
    joinBtn.disabled = ui.voiceJoinDisabled
    joinBtn.textContent = vstate.joining ? '连接中…' : '加入语音'
    joinBtn.title = selfMuted ? '你已被禁言，暂时无法加入语音' : ''

    muteBtn.hidden = !vstate.joined
    muteBtn.disabled = ui.voiceMuteDisabled
    muteBtn.textContent = ui.voiceMuteLabel
    muteBtn.setAttribute('aria-pressed', String(vstate.muted || selfMuted))
    muteBtn.classList.toggle('is-muted', ui.voiceMutedClass)

    leaveBtn.hidden = !vstate.joined && !vstate.joining

    statusEl.textContent = vstate.joining
      ? '正在连接麦克风…'
      : vstate.joined
        ? (selfMuted ? '已被禁言（麦克风已静音）' : vstate.muted ? '已静音' : vstate.speaking ? '正在说话' : `语音通话中 · ${vstate.members.length} 人`)
        : selfMuted
          ? '你已被禁言 · 语音已锁定'
          : vstate.members.length
            ? `语音频道 · ${vstate.members.length} 人`
            : '语音未加入'

    const voicePill = el('chat-voice-pill')
    const voiceVisible = studioMode === 'online' && (vstate.joined || vstate.joining || vstate.members.length > 0)
    voicePill.hidden = !voiceVisible
    if (voiceVisible) {
      const icon = vstate.joining ? '…' : vstate.joined ? ((vstate.muted || selfMuted) ? '🔇' : '🎙') : '🔊'
      const count = vstate.members.length || (vstate.joined ? 1 : 0)
      voicePill.textContent = count > 0 ? `${icon} ${count}` : `${icon} 语音`
      voicePill.classList.toggle('is-joined', vstate.joined)
      voicePill.classList.toggle('is-speaking', vstate.joined && vstate.speaking && !vstate.muted && !selfMuted)
    }
    const islandDot = button('chat-toggle').querySelector<HTMLElement>('.island-dot')
    islandDot?.classList.toggle('is-voice-active', studioMode === 'online' && vstate.joined)
    islandDot?.classList.toggle('is-voice-speaking', studioMode === 'online' && vstate.joined && vstate.speaking && !vstate.muted && !selfMuted)

    if (!vstate.members.length) {
      const empty = document.createElement('li')
      empty.className = 'voice-member-empty'
      empty.textContent = '暂无成员在麦'
      membersEl.replaceChildren(empty)
      return
    }

    membersEl.replaceChildren(...vstate.members.map(member => {
      const chip = document.createElement('li')
      chip.className = 'voice-member-chip'
      if (member.speaking && !member.muted) chip.classList.add('is-speaking')
      if (member.muted) chip.classList.add('is-muted')
      const icon = member.muted ? '🔇' : member.speaking ? '🎙' : '🔊'
      chip.textContent = `${icon} ${member.name}${member.id === user?.id ? ' (我)' : ''}`
      return chip
    }))
  }

  const voiceClient = new RoomVoiceClient({
    send: cmd => send(cmd),
    onStateChange: renderVoiceBar,
    onError: error => feedback(error.message),
  })

  function syncSelfMuteState() {
    const vstate = voiceClient.getState()
    const onlineReady = isOnlineRoomJoined()
    const selfMuted = isSelfRoomMuted()
    const ui = getSelfMuteUiState({
      online: studioMode !== 'online' || onlineReady,
      roomJoined: onlineReady,
      selfMuted,
      voiceJoined: vstate.joined,
      voiceJoining: vstate.joining,
      voiceMuted: vstate.muted,
    })
    el('chat-panel').classList.toggle('is-room-muted', studioMode === 'online' && selfMuted)
    const chatInput = input('chat-input')
    chatInput.disabled = ui.chatDisabled
    chatInput.placeholder = ui.chatPlaceholder
    button('chat-send').disabled = ui.chatDisabled
    renderVoiceBar(vstate)
  }

  function renderVoteBanner(next: RoomState | null) {
    const banner = el('vote-banner')
    const vm = getVoteBannerState(studioMode === 'online' ? next : null, user?.id)
    banner.hidden = !vm.visible
    studioLayout.updateDrawerBadge({ hasVote: vm.visible })
    if (!vm.visible) return
    el('vote-banner-text').textContent = vm.summary
    el('vote-banner-progress').textContent = vm.progressText
    const followBtn = button('vote-follow')
    followBtn.textContent = vm.buttonLabel
    followBtn.disabled = !vm.canVote || !roomConnection?.joined
  }

  function syncGalleryLikeState(reviewId: number, liked: boolean, likes: number) {
    const btn = galleryLikeButtons.get(reviewId)
    if (!btn) return
    btn.textContent = `${liked ? '♥' : '♡'} ${likes}`
    btn.classList.toggle('is-liked', liked)
    btn.setAttribute('aria-pressed', String(liked))
  }

  function startRemix(title: string, marks: Mark[], background?: string) {
    if (!marks.length) {
      feedback('该作品暂无可临摹的笔迹')
      return
    }
    setInvite()
    setupStudio('practice', title ? `${title} · 继续创作` : '自由临摹')
    if (background === 'dark' || background === 'white') {
      select('export-background').value = background
    }
    painter.loadBoard(structuredClone(marks))
    syncUndoRedo(true)
    feedback('已载入画板，可继续创作')
  }

  function makeAuthorButton(
    authorId: string | null | undefined,
    authorName: string,
    avatarEmoji?: string,
    avatarColor?: string,
  ): HTMLElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'author-link'
    if (avatarEmoji || avatarColor) {
      btn.append(makeAvatarBadge(avatarEmoji, avatarColor, 'sm'))
    }
    const label = document.createElement('span')
    label.textContent = authorName
    btn.append(label)
    if (authorId) {
      btn.setAttribute('aria-label', `查看画师 ${authorName} 的主页`)
      btn.addEventListener('click', () => {
        void openAuthorProfile(authorId, authorName).catch(showError)
      })
    } else {
      btn.disabled = true
    }
    return btn
  }

  function makeThumbAccessible(thumb: HTMLCanvasElement, titleText: string, onOpen: () => void) {
    thumb.tabIndex = 0
    thumb.setAttribute('role', 'button')
    thumb.setAttribute('aria-label', `播放作品 ${titleText}`)
    thumb.addEventListener('click', onOpen)
    thumb.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onOpen()
      }
    })
  }

  const replay = createReplayController({
    painter,
    getView: () => view,
    getStudioMode: () => studioMode,
    setStudioMode: mode => {
      studioMode = mode
      if (mode === 'replay') {
        setHandTool(false)
        el('vote-banner').hidden = true
        setChatOpen(false)
        el('chat-island').hidden = true
        button('studio-layout-btn').hidden = true
      } else if (view === 'studio') {
        el('chat-island').hidden = false
        button('studio-layout-btn').hidden = false
      }
      studioLayout.setStudioActive(view === 'studio', mode === 'replay')
    },
    setupStudio: (mode, title) => setupStudio(mode, title),
    setInvite,
    showProgress,
    restoreOnlineState: () => { if (state) updateState(state) },
    openSubmitDialog,
    getUser: () => user,
    onRemix: record => startRemix(record.title, record.marks, record.background),
    onAuthorClick: (authorId, authorName) => { void openAuthorProfile(authorId, authorName).catch(showError) },
    onLikeToggle: (reviewId, liked, likes) => syncGalleryLikeState(reviewId, liked, likes),
  })

  const admin = setupAdmin({
    getView: () => view,
    getUser: () => user,
    openReplay: id => replay.openCloud(id, 'admin'),
    reloadHome: () => loadHome(),
  })

  function updateAdminVisibility() {
    button('profile-link').hidden = !user
    button('admin-link').hidden = !(user?.role === 'admin' || setupAvailable)
  }

  function updateUser(account: User | null) {
    user = account
    const userBtn = button('user-link')
    if (!account) {
      userBtn.textContent = '登录'
    } else {
      const nameSpan = document.createElement('span')
      nameSpan.textContent = account.name
      userBtn.replaceChildren(makeAvatarBadge(account.avatarEmoji, account.avatarColor, 'sm'), nameSpan)
    }
    const roleNames = { admin: '管理员', member: '正式成员', guest: '游客' } as const
    el('settings-user-label').textContent = account
      ? `${account.avatarEmoji ? account.avatarEmoji + ' ' : ''}${account.name}（${roleNames[account.role]}）`
      : '未登录（点击右侧登录或注册）'
    el('account-title').textContent = account ? `当前身份 · ${account.name}` : '进入喵朵朵'
    button('settings-logout-btn').hidden = !account
    el('settings-security').hidden = !account || account.role === 'guest'
    updateAdminVisibility()
  }

  function requireUser(action: () => void) {
    if (user) action()
    else { pendingLogin = action; openAccount('guest') }
  }

  function selectAuth(kind: 'guest' | 'login' | 'register') {
    const accountForm = form('account-form')
    accountForm.dataset.kind = kind
    const needed = { name: kind !== 'login', username: kind !== 'guest', password: kind !== 'guest' }
    for (const field of ['name', 'username', 'password'] as const) {
      el(field + '-field').hidden = !needed[field]
      const control = accountForm.elements.namedItem(field) as HTMLInputElement
      control.required = field === 'name' ? kind === 'register' : needed[field]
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
    voiceClient.leave()
    voiceClient.updateMembers([])
    const connection = roomConnection
    roomConnection = null
    if (!connection) return
    clearTimeout(connection.timer)
    if (connection.joined && connection.socket?.readyState === WebSocket.OPEN) {
      connection.socket.send(JSON.stringify({ type: 'leave' }))
    }
    rememberRoom()
    connection.socket?.close()
  }

  function setNavigation(open: boolean) {
    clearTimeout(navigationTimer)
    const header = el('site-header')
    header.classList.toggle('is-open', open)
    header.inert = !open
    button('nav-toggle').classList.toggle('is-hidden', open)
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
    ;(join.elements.namedItem(room ? 'password' : 'room') as HTMLInputElement).focus()
  }

  function isChatOpen() {
    return view === 'studio' && studioMode !== 'replay' && !el('chat-island').hidden && !el('chat-panel').hidden
  }

  function isChatFocused() {
    return isChatOpen() || el('chat-panel').contains(document.activeElement)
  }

  function clearUnreadChat() {
    if (!unreadChat && !chatNotice) return
    unreadChat = 0
    chatNotice = undefined
    clearTimeout(chatNoticeTimer)
    el('island-danmaku').replaceChildren()
    renderMessages()
  }

  function setChatOpen(open: boolean, opts: { focusInput?: boolean; restoreToggleFocus?: boolean } = {}) {
    const canOpen = open && view === 'studio' && studioMode !== 'replay' && !el('chat-island').hidden
    const panel = el('chat-panel')
    const island = el('chat-island')
    const toggle = button('chat-toggle')
    if (canOpen) {
      studioLayout.closeDrawer(false)
      studioLayout.closeLayoutMenu()
      panel.hidden = false
      island.classList.add('is-open')
      toggle.setAttribute('aria-expanded', 'true')
      clearUnreadChat()
      studioLayout.positionChatPanel()
      const chatEl = el('messages')
      chatEl.scrollTop = chatEl.scrollHeight
      if (opts.focusInput) input('chat-input').focus({ preventScroll: true })
    } else {
      panel.hidden = true
      island.classList.remove('is-open')
      toggle.setAttribute('aria-expanded', 'false')
      if (opts.restoreToggleFocus && view === 'studio' && !island.hidden) {
        toggle.focus({ preventScroll: true })
      }
    }
  }

  function pushDanmaku(line: ChatLine) {
    if (view !== 'studio' || studioMode === 'replay' || isChatFocused()) return
    const container = el('island-danmaku')
    const item = document.createElement('li')
    if (line.from) {
      const sender = document.createElement('strong')
      sender.textContent = line.name
      item.append(sender)
    }
    item.append(document.createTextNode(line.text))
    container.prepend(item)
    while (container.children.length > 3) container.lastElementChild?.remove()
    studioLayout.positionChatPanel()
    window.setTimeout(() => item.remove(), 4500)
  }

  function pushIslandNotice(name: string, text: string, from: string | null = null) {
    const id = Date.now() + Math.random()
    const line: ChatLine = { id, from, name, text }
    if (!isChatFocused()) {
      if (from !== user?.id) unreadChat++
      chatNotice = line
      clearTimeout(chatNoticeTimer)
      chatNoticeTimer = window.setTimeout(() => { chatNotice = undefined; renderMessages() }, 3500)
      if (from !== null) pushDanmaku(line)
    }
    lines.set(id, line)
    if (lines.size > 40) lines.delete(lines.keys().next().value!)
    renderMessages()
  }

  function renderLocalSidebar() {
    if (studioMode === 'online' || studioMode === 'replay') return
    el('room-sidebar').hidden = false
    for (const id of ['toggle-host-draw', 'hint', 'flower', 'skip', 'restart', 'vote-reroll', 'vote-end', 'copy-invite']) button(id).hidden = true
    el('vote-banner').hidden = true
    const players = el('players')
    const items: HTMLLIElement[] = []
    const me = document.createElement('li')
    const meWrap = document.createElement('span')
    meWrap.className = 'player-row-main'
    meWrap.append(
      makeAvatarBadge(user?.avatarEmoji, user?.avatarColor, 'sm'),
      document.createTextNode(`${user?.name ?? '访客画师'} · ${studioMode === 'solo' ? '单人练习' : '自由试画'}`),
    )
    me.append(meWrap)
    items.push(me)
    if (studioMode === 'solo' && exercise) {
      el('scoreboard-title').textContent = '练习记分板'
      exercise.words.forEach((_, idx) => {
        const row = document.createElement('li')
        const status = idx < exercise!.index ? '已完成' : idx === exercise!.index ? '作画中' : '待开始'
        row.textContent = `第 ${idx + 1} 题 · ${status}`
        items.push(row)
      })
    } else {
      el('scoreboard-title').textContent = '画室状态'
      const countRow = document.createElement('li')
      countRow.textContent = `当前画布笔画：${painter.snapshot().length} 笔`
      items.push(countRow)
    }
    players.replaceChildren(...items)
  }

  function show(next: (typeof mainViews)[number]) {
    const keepingStudioForSettings = (view === 'studio' && next === 'settings') || (view === 'settings' && next === 'studio')
    if (next !== 'studio' && !keepingStudioForSettings) {
      if (exercise && studioMode === 'solo') {
        painter.finishActiveStroke()
        captureExercise()
        const nonEmpty = exercise.records.filter(record => record.marks.length > 0)
        if (nonEmpty.length) saveExercise(nonEmpty)
      }
      exercise = undefined
      setChatOpen(false)
      setHandTool(false)
      painter.setEnabled(false)
      closeConnection()
      replay.stop()
    }
    setNavigation(false)
    view = next
    document.body.classList.toggle('studio-open', next === 'studio')
    document.body.classList.toggle('studio-online', next === 'studio' && studioMode === 'online')
    for (const name of mainViews) el(name).hidden = name !== next
    studioLayout.setStudioActive(next === 'studio', studioMode === 'replay')
    if (next !== 'studio') {
      const targetHash = serializeHashRoute(next as HashRoute)
      if (location.hash.toLowerCase() !== targetHash) {
        location.hash = targetHash
      }
    }
    window.scrollTo(0, 0)
    void updateWakeLock()
    updateKeepAliveAudio()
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
    const artUrls = import.meta.glob('../../assets/*.jpg', { query: '?url', import: 'default', eager: true }) as Record<string, string>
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
      }, 45_000)
    }
  }

  function renderRoomsPage() {
    const filtered = filterPublicRooms(publicRooms, roomsSearchQuery)
    const paged = paginateRooms(filtered, roomsPage, roomsPageSize)
    roomsPage = paged.page

    const list = el('rooms')
    list.replaceChildren()
    for (const room of paged.items) {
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
    if (!paged.items.length) {
      const empty = document.createElement('li')
      empty.textContent = roomsSearchQuery.trim() ? '没有匹配的在线画室' : '大厅暂无画室'
      list.append(empty)
    }

    el('rooms-pagination').hidden = paged.totalPages <= 1
    el('rooms-page-info').textContent = `${paged.page + 1} / ${paged.totalPages}`
    button('rooms-prev').disabled = paged.page <= 0
    button('rooms-next').disabled = paged.page + 1 >= paged.totalPages
  }

  async function loadRooms() {
    const result = await api<{ rooms: RoomSummary[] }>('rooms')
    publicRooms = result.rooms
    if (dialog('join-dialog').open) renderJoinRooms()
    renderRoomsPage()
  }

  async function loadHome() {
    const result = await api<{ announcement: string; categories: string[]; featured: Review[]; maxLocalReviews: number }>('home')
    maxLocalReviews = result.maxLocalReviews
    el('featured-shelf').hidden = !result.featured.length
    el('featured-cards').replaceChildren(...result.featured.slice(0, 6).map(review => {
      const item = document.createElement('li')
      item.className = 'featured-mini-card'
      const thumb = document.createElement('canvas')
      thumb.className = 'gallery-thumb'
      thumb.width = 320
      thumb.height = 240
      const openFeatured = () => { void replay.openCloud(review.id, 'lobby').catch(showError) }
      makeThumbAccessible(thumb, review.title, openFeatured)
      const btn = makeButton(review.title, openFeatured, '回放 ' + review.title)
      btn.className = 'quiet compact-btn'
      item.append(thumb, btn)
      void api<{ review: Review & { marks: Mark[] } }>('reviews/' + review.id).then(({ review: full }) => {
        const tctx = thumb.getContext('2d', { willReadFrequently: true })
        if (!tctx) return
        renderMarksToCanvas(tctx, full.marks)
      }).catch(() => undefined)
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
    replay.stop()
    studioMode = mode
    setHandTool(false)
    finishedExercise = undefined
    activeMatchRecords = []
    activeMatchRecorded = new Set()
    state = null
    lines = new Map()
    unreadChat = 0
    chatNotice = undefined
    clearTimeout(chatNoticeTimer)
    el('chat-summary').textContent = mode === 'online' ? '等待房主开始游戏' : title
    el('chat-unread').hidden = true
    el('chat-voice-pill').hidden = true
    el('island-danmaku').replaceChildren()
    el('chat-island').hidden = mode === 'replay'
    setChatOpen(false)
    el('board-dock').hidden = mode === 'replay'
    el('replay-grid').hidden = true
    el('replay-grid').replaceChildren()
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
    el('room-sidebar').hidden = mode === 'replay'
    el('studio-grid').classList.toggle('solo', mode === 'replay')
    button('invite').hidden = mode !== 'online'
    button('copy-invite').hidden = mode !== 'online'
    button('leave').textContent = mode === 'replay' ? '返回' : '回大厅'
    button('room-settings').hidden = true
    el('vote-banner').hidden = true
    button('vote-reroll').hidden = true
    button('vote-end').hidden = true
    button('save-review').hidden = mode !== 'practice'
    button('import-board').hidden = mode !== 'practice'
    button('export-board').hidden = mode !== 'practice'
    if (mode !== 'online') {
      button('save-review').disabled = false
      button('phase-start').disabled = false
      button('room-settings').disabled = false
      for (const id of ['hint', 'flower', 'skip', 'restart', 'vote-reroll', 'vote-end', 'vote-follow', 'toggle-host-draw']) {
        button(id).disabled = false
      }
    }
    el('replay-controls').hidden = mode !== 'replay'
    const local = mode === 'practice' || mode === 'solo'
    button('solo-next').hidden = mode !== 'solo'
    button('mobile-solo-next').hidden = mode !== 'solo'
    button('submit-gallery').hidden = !local
    button('export').hidden = mode === 'online' || mode === 'replay'
    painter.setLocal(local)
    painter.resetView()
    painter.accept({ type: 'board', marks: [] })
    painter.setEnabled(local)
    if (mode !== 'replay' && user?.favoriteBrush) {
      applyFavoriteBrush(user.favoriteBrush)
    }
    updateTools(local, local)
    button('studio-layout-btn').hidden = mode === 'replay'
    studioLayout.updateDrawerBadge({ hasVote: false, penColor: input('pen-color').value })
    syncSelfMuteState()
    show('studio')
    renderLocalSidebar()
    el('round-status').textContent = mode === 'practice' ? '在画布上开始作画' : mode === 'replay' ? '正在回放' : '正在加入画室'
    if (mode === 'practice') pushIslandNotice('喵朵朵', '自由试画已就绪，可随时发送弹幕笔记')
    else if (mode !== 'replay') renderMessages()
  }

  function updateTools(canDraw: boolean, canClear: boolean) {
    studioCanDraw = canDraw
    drawingTools.setEnabled(canDraw)
    for (const id of ['pen-color', 'pen-width', 'pick']) {
      el<HTMLButtonElement | HTMLInputElement>(id).disabled = !canDraw
    }
    syncUndoRedo(canDraw)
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
    for (const id of ['hint', 'flower', 'skip', 'restart', 'vote-reroll', 'vote-end', 'vote-follow', 'toggle-host-draw', 'room-settings', 'save-review', 'phase-start']) {
      button(id).disabled = !online
    }
    el('connection').textContent = message
    el('connection').hidden = !message
    syncSelfMuteState()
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
      renderMessages()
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
      if (event.type === 'voice-state') {
        if (state) state.voice = event.members
        voiceClient.updateMembers(event.members)
        if (isSelfRoomMuted() && voiceClient.isJoined() && !voiceClient.isMuted()) {
          voiceClient.setMuted(true)
        }
        syncSelfMuteState()
        return
      }
      if (event.type === 'voice-signal') {
        void voiceClient.handleSignal(event.from, event.signal)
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
        voiceClient.updateMembers(event.state.voice ?? [])
        if (replay.isInMatchReplay() && event.state.phase === 'finished') return
        if (replay.isInMatchReplay()) replay.finishMatchReplay(false)
        updateState(event.state)
      } else if (event.type === 'message') {
        if (connection.joined && !isChatFocused() && (!event.line.from || !blocked.has(event.line.from))) {
          if (event.line.from !== user?.id) unreadChat++
          chatNotice = event.line
          clearTimeout(chatNoticeTimer)
          chatNoticeTimer = window.setTimeout(() => { chatNotice = undefined; renderMessages() }, 3500)
          pushDanmaku(event.line)
        }
        if (connection.joined && event.line.from === null) {
          const sysText = event.line.text
          if (sysText.includes('猜中了')) [523, 659, 784].forEach((note, index) => tone(note, index * .085))
          else if (sysText.startsWith('线索')) [492, 586].forEach((note, index) => tone(note, index * .085))
          if (/投票换题通过|投票通过，本局已提前结束|已被投票禁言|已被投票解除禁言|房主已禁言|房主已解除/.test(sysText)) {
            if (!isSelfMuteSystemNotice(sysText, user?.name)) feedback(sysText)
          }
        }
        lines.set(event.line.id, event.line)
        if (lines.size > 40) lines.delete(lines.keys().next().value!)
        renderMessages()
      } else if (replay.isInMatchReplay() && event.type === 'board') {
        replay.setMatchReplayBoard(event.marks)
      } else {
        painter.accept(event)
      }
    })
    socket.addEventListener('close', event => {
      clearTimeout(joinDeadline)
      if (!current() || rejected) return
      connection.joined = false
      voiceClient.leave()
      voiceClient.updateMembers([])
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
    const subtitle = el('round-status').textContent || el('room-title').textContent || '画室已就绪'
    el('chat-summary').textContent = subtitle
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

  function updateState(next: RoomState) {
    const prevRoomId = state?.room.id
    const prevVote = state?.vote ?? null
    const prevSelfMuted = isPlayerMuted(getSelfPlayer(state, user?.id))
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
    el('scoreboard-title').textContent = '记分板'
    el('room-title').textContent = next.room.title
    el('room-mode').textContent = [
      modeLabels[next.room.mode],
      next.room.id,
      next.room.visibility === 'invite' ? '仅邀请' : '',
      next.room.mode === 'guess' && next.artistOrder === 'host' ? '固定房主出画' : '',
    ].filter(Boolean).join(' · ')
    button('room-settings').hidden = next.host !== user?.id || !['lobby', 'finished'].includes(next.phase)
    button('copy-invite').hidden = false
    painter.setEnabled(next.canDraw)
    updateTools(next.canDraw, next.canDraw && (next.host === user?.id || next.artist === user?.id))
    button('export').hidden = next.room.mode === 'guess' && !['reveal', 'finished'].includes(next.phase)
    button('submit-gallery').hidden = !next.canDraw
    button('save-review').hidden = next.room.mode === 'guess' || !next.canDraw
    button('toggle-host-draw').hidden = next.room.mode === 'guess' || next.host !== user?.id
    button('toggle-host-draw').textContent = next.room.mode === 'host' ? '开放共画' : '仅房主画'
    button('hint').hidden = next.room.mode !== 'guess' || next.hints === 'off' || next.phase !== 'drawing'
    button('flower').hidden = next.phase !== 'drawing' || !next.artist || next.artist === user?.id

    const voteVis = getRoomVoteButtonVisibility(next, user?.id)
    const skipBtn = button('skip')
    skipBtn.hidden = !voteVis.skip
    skipBtn.classList.toggle('is-voted', voteVis.skipVoted)
    skipBtn.setAttribute('aria-pressed', String(voteVis.skipVoted))

    const rerollBtn = button('vote-reroll')
    rerollBtn.hidden = !voteVis.reroll
    rerollBtn.classList.toggle('is-voted', voteVis.rerollVoted)
    rerollBtn.setAttribute('aria-pressed', String(voteVis.rerollVoted))

    const endBtn = button('vote-end')
    endBtn.hidden = !voteVis.end
    endBtn.classList.toggle('is-voted', voteVis.endVoted)
    endBtn.setAttribute('aria-pressed', String(voteVis.endVoted))

    const restartBtn = button('restart')
    restartBtn.hidden = !voteVis.restart
    restartBtn.classList.toggle('is-voted', voteVis.restartVoted)
    restartBtn.setAttribute('aria-pressed', String(voteVis.restartVoted))

    renderVoteBanner(next)
    if (
      next.vote &&
      (!prevVote || prevVote.kind !== next.vote.kind || prevVote.targetId !== next.vote.targetId) &&
      next.vote.initiatorId !== user?.id
    ) {
      feedback(`有人发起了${formatVoteSummary(next.vote)}（${next.vote.voters.length}/${next.vote.needed}）`)
    }

    const nextSelfMuted = isPlayerMuted(getSelfPlayer(next, user?.id))
    if (nextSelfMuted && voiceClient.isJoined() && !voiceClient.isMuted()) {
      voiceClient.setMuted(true)
    }
    syncSelfMuteState()
    if (prevRoomId === next.room.id) {
      if (!prevSelfMuted && nextSelfMuted) {
        feedback('你已被禁言，暂时无法发言或开麦')
      } else if (prevSelfMuted && !nextSelfMuted) {
        feedback('你的禁言已解除')
      }
    } else if (nextSelfMuted) {
      feedback('你已被禁言，暂时无法发言或开麦')
    }

    el('round-status').textContent = next.room.mode !== 'guess' ? (next.canDraw ? '用画笔开始创作' : '正在观看房主作画') :
      next.phase === 'lobby' ? '等待房主开始游戏' :
        next.phase === 'choosing' ? (next.choices ? '从候选题中选一个' : '画师正在选题') :
        next.phase === 'drawing' ? `第 ${next.round}/${next.rounds} 轮 · ${next.prompt ? '题目：' + next.prompt : '从聊天框猜答案'}` :
          next.phase === 'reveal' ? `答案：${next.prompt ?? ''}` : '对局结束'
    renderRoomPhase(next)
    el('chat-summary').textContent = el('round-status').textContent || next.room.title

    const players = el('players')
    players.replaceChildren()
    for (const player of next.players.slice().sort((left, right) => right.score - left.score)) {
      const row = document.createElement('li')
      row.classList.toggle('is-muted-player', Boolean(player.muted))
      const description = document.createElement('span')
      description.className = 'player-row-main'
      const role = [player.id === next.host && '房主', player.id === next.artist && '画师', player.guessed && '已猜中', player.spectator && '旁观', !player.online && '重连中'].filter(Boolean).join(' · ')
      const authorBtn = makeAuthorButton(player.id, player.name, player.avatarEmoji, player.avatarColor)
      description.append(authorBtn)
      if (player.muted) {
        const mutedBadge = document.createElement('span')
        mutedBadge.className = 'player-muted-badge'
        mutedBadge.textContent = '已禁言'
        description.append(mutedBadge)
      }
      if (player.showOnline === false && player.online) {
        const stealth = document.createElement('span')
        stealth.className = 'player-stealth-tag'
        stealth.textContent = '隐身'
        description.append(stealth)
      }
      const suffix = `${role ? `（${role}）` : ''}${next.room.mode === 'guess' ? ` · ${player.score} 分` : ''}`
      if (suffix) description.append(document.createTextNode(suffix))
      row.append(description)
      if (user?.id !== player.id) {
        const muteCtrl = getPlayerMuteControlState(player, user?.id, next.host, next.vote)
        const controls = document.createElement('span')
        controls.className = 'player-row-controls'

        const voteMuteBtn = makeButton(muteCtrl.voteLabel, () => {
          if (!send(player.muted
            ? { type: 'vote', kind: 'unmute', target: player.id }
            : { type: 'vote', kind: 'mute', target: player.id })) {
            feedback('画室连接暂不可用')
          }
        }, `${muteCtrl.voteLabel} ${player.name}`)
        voteMuteBtn.className = muteCtrl.isMuted
          ? 'quiet compact-btn player-mute-vote-btn is-unmute'
          : 'quiet compact-btn player-mute-vote-btn'
        voteMuteBtn.disabled = !muteCtrl.canVoteMute || muteCtrl.voteAlreadyCast || !roomConnection?.joined
        controls.append(voteMuteBtn)

        if (muteCtrl.canHostMute) {
          const hostMuteBtn = makeButton(muteCtrl.hostMuteLabel, () => {
            if (!send({ type: 'host-mute', target: player.id, muted: muteCtrl.hostTargetMuted })) {
              feedback('画室连接暂不可用')
            }
          }, `${muteCtrl.hostMuteLabel} ${player.name}`)
          hostMuteBtn.className = 'quiet compact-btn player-host-mute-btn'
          hostMuteBtn.disabled = !roomConnection?.joined
          controls.append(hostMuteBtn)
        }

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
        if (player.id !== next.host && player.online) {
          actions.append(makeButton('移出投票', () => {
            if (!send({ type: 'vote', kind: 'kick', target: player.id })) feedback('画室连接暂不可用')
          }, `投票移出 ${player.name}`))
        }
        controls.append(actions)
        row.append(controls)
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
      item.className = 'player-row-main'
      item.append(
        makeAvatarBadge(player.avatarEmoji, player.avatarColor, 'sm'),
        document.createTextNode(player.name + (player.id === next.host ? ' · 房主' : '') + (player.online ? '' : ' · 重连中')),
      )
      return item
    }))
    button('phase-start').hidden = !(isHost && (lobbyPhase || results))
    button('phase-start').disabled = online < 2
    button('phase-start').textContent = results ? '再来一局' : '开始对局'
    button('suggest-link').hidden = !reveal || !next.prompt
    button('phase-review').hidden = !results || !activeMatchRecords.length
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

  async function openAuthorProfile(authorId: string, fallbackName = '画师') {
    const reqId = ++authorProfileRequest
    const dlg = dialog('author-dialog')
    const body = el('author-dialog-body')
    el('author-dialog-title').textContent = `${fallbackName} 的主页`
    body.textContent = '正在加载画师资料…'
    if (!dlg.open) dlg.showModal()

    let profile: PublicProfile
    try {
      ;({ profile } = await api<{ profile: PublicProfile }>('profile/' + encodeURIComponent(authorId)))
    } catch (error) {
      if (reqId !== authorProfileRequest) return
      if (dlg.open) dlg.close()
      throw error
    }
    if (reqId !== authorProfileRequest) return

    el('author-dialog-title').textContent = `${profile.name || fallbackName} 的画师主页`
    const header = document.createElement('div')
    header.className = 'author-header'
    const avatar = makeAvatarBadge(profile.avatarEmoji, profile.avatarColor, 'lg')
    const meta = document.createElement('div')
    meta.className = 'author-header-meta'
    const titleRow = document.createElement('div')
    titleRow.className = 'section-head'
    const nameEl = document.createElement('strong')
    nameEl.textContent = profile.name || fallbackName
    const copyLinkBtn = makeButton('复制主页链接', async () => {
      const shareUrl = `${location.origin}${location.pathname}${serializeAuthorHash(profile.id)}`
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl)
        feedback('画师主页链接已复制')
      } else {
        location.hash = serializeAuthorHash(profile.id)
        feedback('已切换到画师主页链接')
      }
    })
    copyLinkBtn.className = 'quiet compact-btn'
    titleRow.append(nameEl, copyLinkBtn)

    const brushText = document.createElement('small')
    brushText.className = 'muted'
    const brushLabel = profile.favoriteBrush && Object.hasOwn(brushes, profile.favoriteBrush)
      ? brushes[profile.favoriteBrush as BrushKind]
      : '圆笔'
    brushText.textContent = `常用笔刷：${brushLabel}`

    const bioEl = document.createElement('p')
    bioEl.className = 'author-bio'
    bioEl.textContent = profile.bio || '暂无个人简介'

    meta.append(titleRow, brushText, bioEl)
    const safeUrl = sanitizeHttpUrl(profile.website)
    if (safeUrl) {
      const link = document.createElement('a')
      link.className = 'author-website'
      link.href = safeUrl
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = safeUrl
      meta.append(link)
    }
    header.append(avatar, meta)

    const stats = document.createElement('div')
    stats.className = 'author-stats'
    for (const [label, value] of [
      ['积分', profile.score],
      ['小红花', profile.flowers],
      ['对局', profile.gamesPlayed],
      ['精选', profile.featuredCount],
    ] as const) {
      const card = document.createElement('div')
      card.className = 'author-stat-card'
      const valEl = document.createElement('strong')
      valEl.textContent = String(value)
      const labelEl = document.createElement('span')
      labelEl.textContent = label
      card.append(valEl, labelEl)
      stats.append(card)
    }

    const worksHeading = document.createElement('h3')
    worksHeading.textContent = `精选画作 (${profile.featuredWorks.length})`
    const worksList = document.createElement('div')
    worksList.className = 'author-works-list'

    const resolveReplayOrigin = (): ReplayReturnTarget =>
      (['reviews', 'admin', 'lobby', 'gallery', 'profile', 'leaderboard'].includes(view)
        ? view
        : 'lobby') as ReplayReturnTarget

    for (const work of profile.featuredWorks) {
      const row = document.createElement('div')
      row.className = 'author-work-row'
      const info = document.createElement('div')
      const wTitle = document.createElement('strong')
      wTitle.textContent = work.title
      const wMeta = document.createElement('small')
      wMeta.className = 'muted'
      wMeta.textContent = ` ♥ ${work.likes ?? 0} · 👁 ${work.views ?? 0}`
      info.append(wTitle, document.createElement('br'), wMeta)

      const acts = document.createElement('div')
      acts.className = 'actions'
      acts.append(
        makeButton('播放', () => {
          dialog('author-dialog').close()
          void replay.openCloud(work.id, resolveReplayOrigin()).catch(showError)
        }),
        makeButton('继续创作', () => {
          dialog('author-dialog').close()
          void api<{ review: ReviewDetail }>('reviews/' + work.id).then(({ review }) => {
            startRemix(review.title, review.marks)
          }).catch(showError)
        }),
      )
      row.append(info, acts)
      worksList.append(row)
    }

    if (!profile.featuredWorks.length) {
      const empty = document.createElement('p')
      empty.className = 'muted'
      empty.textContent = '该画师暂无公开精选作品'
      worksList.append(empty)
    }

    body.replaceChildren(header, stats, worksHeading, worksList)
  }

  for (const tab of document.querySelectorAll<HTMLButtonElement>('[data-auth]')) {
    tab.addEventListener('click', () => selectAuth(tab.dataset.auth as 'guest' | 'login' | 'register'))
  }
  document.querySelectorAll<HTMLButtonElement>('[data-close]').forEach(close => {
    close.addEventListener('click', () => dialog(close.dataset.close!).close())
  })
  dialog('account-dialog').addEventListener('close', () => { pendingLogin = undefined })

  submit('account-form', async fields => {
    const kind = form('account-form').dataset.kind
    const values = Object.fromEntries(fields) as Record<string, string>
    if (kind === 'guest' && !String(values.name ?? '').trim()) {
      values.name = '游客' + Array.from(crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, '0')).join('')
    }
    if (kind !== 'login' && !String(values.name ?? '').trim()) throw new Error('请输入昵称')
    const result = await api<{ user: User }>('auth/' + kind, 'POST', values)
    updateUser(result.user)
    applyFavoriteBrush(result.user.favoriteBrush)
    const next = pendingLogin
    pendingLogin = undefined
    dialog('account-dialog').close()
    form('account-form').reset()
    next?.()
    if (!next && view === 'studio' && studioMode === 'online') lobby()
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

  function syncGalleryFilterButtons() {
    const hasFilter = galleryTag !== '全部' || galleryQuery.trim().length > 0 || gallerySort !== 'latest'
    button('gallery-clear-filters').hidden = !hasFilter
  }

  function renderGalleryCard(item: Review): HTMLElement {
    const card = document.createElement('article')
    card.className = 'gallery-card'
    const thumb = document.createElement('canvas')
    thumb.className = 'gallery-thumb'
    thumb.width = 480
    thumb.height = 360
    const openWork = () => { void replay.openCloud(item.id, 'gallery').catch(showError) }
    makeThumbAccessible(thumb, item.title, openWork)

    const title = document.createElement('h3')
    title.textContent = item.title

    const metaRow = document.createElement('div')
    metaRow.className = 'gallery-meta-row'
    const authorBtn = makeAuthorButton(item.authorId, item.author ?? '画师')
    const metaRight = document.createElement('small')
    metaRight.textContent = `${new Date(item.createdAt).toLocaleDateString('zh-CN')} · 👁 ${item.views ?? 0}`
    metaRow.append(authorBtn, metaRight)

    const tagRow = document.createElement('div')
    tagRow.className = 'gallery-card-tags'
    for (const t of item.tags ?? []) {
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = t
      tagRow.append(chip)
    }

    const likeBtn = makeButton(`${item.liked ? '♥' : '♡'} ${item.likes ?? 0}`, () => {
      void api<{ likes: number; liked: boolean }>(`reviews/${item.id}/like`, 'POST', {}).then(res => {
        likeBtn.textContent = `${res.liked ? '♥' : '♡'} ${res.likes}`
        likeBtn.classList.toggle('is-liked', res.liked)
        likeBtn.setAttribute('aria-pressed', String(res.liked))
      }).catch(showError)
    })
    likeBtn.className = item.liked ? 'quiet compact-btn is-liked' : 'quiet compact-btn'
    likeBtn.setAttribute('aria-pressed', String(Boolean(item.liked)))
    galleryLikeButtons.set(item.id, likeBtn)

    const actions = document.createElement('div')
    actions.className = 'actions'
    actions.append(
      likeBtn,
      makeButton('播放', openWork),
      makeButton('继续创作', () => {
        void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
          startRemix(review.title, review.marks)
        }).catch(showError)
      }, '继续创作 ' + item.title),
      makeButton('下载 PNG', () => {
        void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
          downloadMarksPng(review.marks, review.title || 'moewdoodle', '#ffffff')
        }).catch(showError)
      }),
      makeButton('PDF', () => {
        void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
          exportReviewPdf({ title: review.title, answer: review.answer, marks: review.marks, createdAt: review.createdAt })
        }).catch(showError)
      }),
    )

    card.append(thumb, title, metaRow, ...(item.tags?.length ? [tagRow] : []), actions)
    void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
      const tctx = thumb.getContext('2d', { willReadFrequently: true })
      if (!tctx) return
      renderMarksToCanvas(tctx, review.marks)
    }).catch(() => undefined)
    return card
  }

  async function showGallery(reset = true) {
    if (!reset && galleryLoading) return
    if (view !== 'gallery') show('gallery')
    setInvite()
    syncGalleryFilterButtons()

    const tagsEl = el('gallery-tags')
    tagsEl.replaceChildren(...['全部', ...galleryTags].map(tag => {
      const btn = makeButton(tag, () => {
        galleryTag = tag
        void showGallery(true).catch(showError)
      })
      btn.className = tag === galleryTag ? 'primary compact-btn' : 'quiet compact-btn'
      btn.setAttribute('aria-pressed', String(tag === galleryTag))
      return btn
    }))

    const sortEl = select('gallery-sort')
    sortEl.value = gallerySort

    if (reset) {
      galleryOffset = 0
      galleryLikeButtons.clear()
      el('gallery-list').textContent = '正在加载精选画作…'
      el('gallery-count').textContent = ''
      button('gallery-load-more').hidden = true
    }

    galleryLoading = true
    const generation = ++galleryRequest
    const query = buildGalleryQuery({
      sort: gallerySort,
      tag: galleryTag,
      q: galleryQuery,
      offset: galleryOffset,
      limit: 24,
    })

    try {
      const { reviews, total, hasMore } = await api<{ reviews: Review[]; total: number; hasMore: boolean }>(query)
      if (generation !== galleryRequest || view !== 'gallery') return

      const list = el('gallery-list')
      if (reset) list.replaceChildren()

      if (reset && !reviews.length) {
        const empty = document.createElement('p')
        empty.className = 'muted'
        empty.textContent = galleryQuery.trim()
          ? `未找到包含「${galleryQuery.trim()}」的精选画作`
          : galleryTag === '全部'
            ? '暂无精选画作'
            : `「${galleryTag}」标签下暂无精选画作`
        list.replaceChildren(empty)
        el('gallery-count').textContent = '共 0 幅精选画作'
        button('gallery-load-more').hidden = true
        return
      }

      list.append(...reviews.map(renderGalleryCard))
      galleryOffset += reviews.length
      el('gallery-count').textContent = `已加载 ${galleryOffset} / ${total} 幅精选画作`
      button('gallery-load-more').hidden = !hasMore
    } finally {
      if (generation === galleryRequest) galleryLoading = false
    }
  }

  select('gallery-sort').addEventListener('change', () => {
    gallerySort = select('gallery-sort').value as 'latest' | 'likes' | 'views'
    void showGallery(true).catch(showError)
  })
  {
    let gallerySearchTimer = 0
    let galleryComposing = false
    const searchInput = input('gallery-search')
    const triggerSearch = () => {
      clearTimeout(gallerySearchTimer)
      gallerySearchTimer = window.setTimeout(() => {
        galleryQuery = searchInput.value
        void showGallery(true).catch(showError)
      }, 250)
    }
    searchInput.addEventListener('compositionstart', () => { galleryComposing = true })
    searchInput.addEventListener('compositionend', () => {
      galleryComposing = false
      triggerSearch()
    })
    searchInput.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || galleryComposing) return
      triggerSearch()
    })
    searchInput.addEventListener('search', () => {
      clearTimeout(gallerySearchTimer)
      gallerySearchTimer = 0
      galleryQuery = searchInput.value
      void showGallery(true).catch(showError)
    })
    bind('gallery-clear-filters', () => {
      clearTimeout(gallerySearchTimer)
      gallerySearchTimer = 0
      galleryTag = '全部'
      galleryQuery = ''
      gallerySort = 'latest'
      input('gallery-search').value = ''
      select('gallery-sort').value = 'latest'
      return showGallery(true)
    })
  }
  bind('gallery-load-more', () => showGallery(false))

  async function loadProfileWorks() {
    const req = ++profileWorksRequest
    const list = el('profile-works')
    const countEl = el('profile-works-count')
    list.textContent = '正在加载作品…'
    const { reviews, total } = await api<{ reviews: Review[]; total: number }>('reviews?mine=1&limit=60')
    if (req !== profileWorksRequest || view !== 'profile') return

    countEl.textContent = `共 ${total} 件`
    if (!reviews.length) {
      const empty = document.createElement('li')
      empty.textContent = '还没有保存或投稿的作品'
      list.replaceChildren(empty)
      return
    }

    list.replaceChildren(...reviews.map(item => {
      const row = document.createElement('li')
      const info = document.createElement('div')
      const titleRow = document.createElement('div')
      titleRow.className = 'player-row-main'
      const title = document.createElement('strong')
      title.textContent = item.title
      const badge = document.createElement('span')
      const label = getWorkStatusLabel(item)
      badge.className = `status-badge ${item.featured ? 'is-featured' : Number(item.submitted) === 1 ? 'is-pending' : 'is-saved'}`
      badge.textContent = label
      titleRow.append(title, badge)

      const sub = document.createElement('small')
      sub.textContent = [
        new Date(item.createdAt).toLocaleDateString('zh-CN'),
        item.answer ? `题目：${item.answer}` : '自由绘画',
        `♥ ${item.likes ?? 0} · 👁 ${item.views ?? 0}`,
      ].join(' · ')
      info.append(titleRow, sub)

      const acts = document.createElement('div')
      acts.className = 'actions'
      acts.append(
        makeButton('回放', () => { void replay.openCloud(item.id, 'profile').catch(showError) }),
        makeButton('PNG', () => {
          void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
            downloadMarksPng(review.marks, review.title || 'moewdoodle', '#ffffff')
          }).catch(showError)
        }),
        makeButton('继续创作', () => {
          void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
            startRemix(review.title, review.marks)
          }).catch(showError)
        }),
      )
      if (!item.featured) {
        acts.append(makeButton('撤回', () => {
          if (!window.confirm(`确认删除作品「${item.title}」？删除后不可恢复。`)) return
          void api('reviews/' + item.id, 'DELETE').then(() => {
            feedback('作品已删除')
            return loadProfileWorks()
          }).catch(showError)
        }))
      }
      row.append(info, acts)
      return row
    }))
  }

  async function showProfile() {
    if (!user) {
      requireUser(() => { void showProfile().catch(showError) })
      return
    }
    show('profile')
    setInvite()
    const brushSelect = select('profile-brush')
    if (!brushSelect.options.length) {
      for (const [k, label] of Object.entries(brushes)) {
        const opt = document.createElement('option')
        opt.value = k
        opt.textContent = label
        brushSelect.append(opt)
      }
    }
    const [{ profile }] = await Promise.all([
      api<{ profile: UserProfile }>('profile'),
      loadProfileWorks(),
    ])
    if (view !== 'profile') return
    el('profile-avatar').textContent = profile.avatarEmoji
    el('profile-avatar').style.background = safeHexColor(profile.avatarColor)
    el('profile-display-name').textContent = profile.name
    el('profile-bio-preview').textContent = profile.bio || '暂无个人简介'
    el('profile-score').textContent = String(profile.score)
    el('profile-flowers').textContent = String(profile.flowers)
    el('profile-games').textContent = String(profile.gamesPlayed)
    el('profile-featured').textContent = String(profile.featuredCount)
    input('profile-name').value = profile.name
    input('profile-emoji').value = profile.avatarEmoji
    input('profile-color').value = safeHexColor(profile.avatarColor)
    el<HTMLTextAreaElement>('profile-bio').value = profile.bio
    brushSelect.value = profile.favoriteBrush || 'round'
    input('profile-website').value = profile.website
    input('profile-online').checked = profile.showOnline
  }

  bind('gallery-link', () => showGallery(true))
  bind('home-gallery', () => showGallery(true))
  bind('profile-link', showProfile)
  bind('profile-back', () => { show('lobby'); void loadHome().catch(() => undefined) })
  el('profile-form').addEventListener('submit', event => {
    event.preventDefault()
    void api<{ user?: User; profile: UserProfile }>('profile', 'POST', {
      name: input('profile-name').value.trim(),
      avatarEmoji: input('profile-emoji').value.trim() || '🐱',
      avatarColor: input('profile-color').value,
      bio: el<HTMLTextAreaElement>('profile-bio').value.trim(),
      favoriteBrush: select('profile-brush').value,
      website: input('profile-website').value.trim(),
      showOnline: input('profile-online').checked,
    }).then(res => {
      const { profile } = res
      const mergedUser: User = {
        ...(user ?? { id: profile.id, role: profile.role }),
        ...(res.user ?? {}),
        name: profile.name,
        avatarEmoji: profile.avatarEmoji,
        avatarColor: profile.avatarColor,
        favoriteBrush: profile.favoriteBrush,
        showOnline: profile.showOnline,
      }
      updateUser(mergedUser)
      applyFavoriteBrush(profile.favoriteBrush)
      el('profile-avatar').textContent = profile.avatarEmoji
      el('profile-avatar').style.background = safeHexColor(profile.avatarColor)
      el('profile-display-name').textContent = profile.name
      el('profile-bio-preview').textContent = profile.bio || '暂无个人简介'
      feedback('个人设置已保存')
    }).catch(showError)
  })
  bind('gallery-back', lobby)

  async function showHistory() {
    show('reviews')
    setInvite()
    await replay.loadReviews(true)
  }
  bind('review-link', showHistory)
  bind('home-history', showHistory)

  async function showAdmin() {
    if (user?.role !== 'admin') { feedback('此账号没有管理员权限'); return }
    show('admin')
    setInvite()
    await admin.renderAdmin()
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

  bind('refresh-rooms', loadRooms)
  {
    let roomsComposing = false
    const roomsSearch = input('rooms-search')
    roomsSearch.addEventListener('compositionstart', () => { roomsComposing = true })
    roomsSearch.addEventListener('compositionend', () => {
      roomsComposing = false
      roomsSearchQuery = roomsSearch.value
      roomsPage = 0
      renderRoomsPage()
    })
    roomsSearch.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || roomsComposing) return
      roomsSearchQuery = roomsSearch.value
      roomsPage = 0
      renderRoomsPage()
    })
  }
  bind('rooms-prev', () => {
    roomsPage = Math.max(0, roomsPage - 1)
    renderRoomsPage()
  })
  bind('rooms-next', () => {
    roomsPage += 1
    renderRoomsPage()
  })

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
      title: String(values.title),
      mode: values.mode as RoomConfig['mode'],
      visibility: values.visibility as RoomConfig['visibility'],
      capacity: Number(values.capacity),
      rounds: Number(values.rounds),
      seconds: Number(values.seconds),
      category: String(values.category ?? '全部'),
      chooseWord: Boolean(values.chooseWord),
      artistOrder: values.artistOrder as RoomConfig['artistOrder'],
      hints: values.hints as RoomConfig['hints'],
      wordSource: values.wordSource as RoomConfig['wordSource'],
      privateWords,
      ...(password || values.clearPassword ? { password } : {}),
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
      if (replay.isInMatchReplay()) { replay.finishMatchReplay(true); return }
      if (replayingExercise && finishedExercise) {
        const review = finishedExercise
        replayingExercise = false
        setupStudio('solo', '单人练习')
        finishedExercise = review
        painter.accept({ type: 'board', marks: review.records?.at(-1)?.marks ?? review.marks })
        displayExerciseFinish()
        return
      }
      const target = replay.getReturnTarget()
      if (target === 'gallery') { void showGallery(true).catch(showError); return }
      if (target === 'profile') { void showProfile().catch(showError); return }
      if (target === 'leaderboard') { void showLeaderboard().catch(showError); return }
      show(target)
      if (target === 'admin') void admin.renderAdmin().catch(showError)
      else if (target === 'reviews') void replay.loadReviews(true).catch(showError)
      else void loadRooms().catch(showError)
    } else {
      lobby()
    }
  })

  async function copyInviteLink() {
    if (!roomConnection) return
    const inviteUrl = new URL(location.href)
    inviteUrl.searchParams.set('room', roomConnection.room)
    inviteUrl.hash = ''
    const href = inviteUrl.toString()
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(href)
      feedback('邀请链接已复制')
    } else {
      const link = document.createElement('input')
      link.value = href
      link.readOnly = true
      el('connection').replaceChildren(link)
      el('connection').hidden = false
      link.select()
    }
  }

  bind('invite', copyInviteLink)
  bind('copy-invite', copyInviteLink)

  bind('voice-join', () => {
    requireUser(() => {
      if (!user || !roomConnection?.joined) {
        feedback('请先加入联机画室')
        return
      }
      if (isSelfRoomMuted()) {
        feedback('你已被禁言，暂时无法加入语音')
        return
      }
      void voiceClient.join(user.id).then(() => {
        if (isSelfRoomMuted() && voiceClient.isJoined() && !voiceClient.isMuted()) {
          voiceClient.setMuted(true)
        }
      }).catch(() => undefined)
    })
  })
  bind('voice-mute', () => {
    if (isSelfRoomMuted()) {
      if (voiceClient.isJoined() && !voiceClient.isMuted()) voiceClient.setMuted(true)
      feedback('你已被禁言，暂时无法开麦')
      return
    }
    voiceClient.toggleMuted()
  })
  bind('voice-leave', () => {
    voiceClient.leave()
  })

  bind('phase-start', () => { send({ type: 'start' }) })
  bind('phase-review', () => {
    if (finishedExercise) {
      const review = finishedExercise
      replay.play(review)
      replayingExercise = true
      finishedExercise = review
    } else if (activeMatchRecords.length) {
      const records = activeMatchRecords.slice()
      replay.play({ title: state?.room.title ?? '对局复盘', answer: records[0].answer, marks: records[0].marks, records, createdAt: Date.now() })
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
  bind('skip', () => { if (!send({ type: 'vote', kind: 'skip' })) feedback('画室连接暂不可用') })
  bind('restart', () => { if (!send({ type: 'vote', kind: 'restart' })) feedback('画室连接暂不可用') })
  bind('vote-reroll', () => { if (!send({ type: 'vote', kind: 'reroll' })) feedback('画室连接暂不可用') })
  bind('vote-end', () => { if (!send({ type: 'vote', kind: 'end' })) feedback('画室连接暂不可用') })
  bind('vote-follow', () => {
    const active = state?.vote
    if (!active) return
    const payload: Command = active.targetId
      ? { type: 'vote', kind: active.kind, target: active.targetId }
      : { type: 'vote', kind: active.kind }
    if (!send(payload)) feedback('画室连接暂不可用')
  })
  submit('chat-form', fields => {
    const text = String(fields.get('message')).trim()
    if (!text) return
    if (studioMode !== 'online') {
      pushIslandNotice(user?.name ?? '我', text, user?.id ?? 'local-user')
      form('chat-form').reset()
      return
    }
    if (isSelfRoomMuted()) {
      feedback('你已被禁言，暂时无法发言或猜词')
      return
    }
    if (send({ type: 'chat', text })) form('chat-form').reset()
    else feedback('画室连接暂不可用')
  })
  input('chat-input').addEventListener('focus', clearUnreadChat)

  bind('hand-tool', () => setHandTool(!handMode))
  bind('zoom-out', () => painter.zoomBy(1 / 1.25))
  bind('zoom-in', () => painter.zoomBy(1.25))
  bind('zoom-reset', () => painter.resetView())
  bind('zoom-badge', () => painter.resetView())

  bind('import-board', () => el<HTMLInputElement>('import-board-file').click())
  el<HTMLInputElement>('import-board-file').addEventListener('change', event => {
    const fileInput = event.currentTarget as HTMLInputElement
    const file = fileInput.files?.[0]
    fileInput.value = ''
    if (!file) return
    void import('./local-boards.js').then(async ({ importBoard }) => {
      const marks = await importBoard(file)
      painter.loadBoard(marks)
      syncUndoRedo(true)
      feedback('笔迹已导入')
    }).catch(showError)
  })
  bind('export-board', async () => {
    const marks = painter.snapshot()
    if (!marks.length) {
      feedback('请先画一点内容再导出')
      return
    }
    const { exportBoard } = await import('./local-boards.js')
    exportBoard(marks)
  })

  bind('undo', () => painter.undo())
  bind('redo', () => painter.redo())
  bind('mobile-undo', () => painter.undo())
  bind('mobile-redo', () => painter.redo())
  bind('clear', () => {
    if (studioMode === 'practice') {
      if (painter.snapshot().length) painter.loadBoard([])
    } else {
      painter.clear()
    }
  })
  bind('export', () => painter.exportPng(select('export-background').value === 'dark' ? 'dark' : 'white'))

  let pendingSubmission: { answer: string | null; marks: Mark[]; title?: string; mode: ReviewMode } | undefined
  function openSubmitDialog(payload: { answer: string | null; marks: Mark[]; title?: string; mode?: ReviewMode }) {
    requireUser(() => {
      pendingSubmission = {
        ...payload,
        mode: payload.mode ?? (state ? state.room.mode : 'solo'),
      }
      const f = form('submit-form')
      f.reset()
      ;(f.elements.namedItem('title') as HTMLInputElement).value = payload.title ?? ''
      if (!document.getElementById('submit-tags')) {
        const wrap = document.createElement('div')
        wrap.id = 'submit-tags'
        wrap.className = 'submit-tags'
        wrap.innerHTML = `<span class="muted">作品标签（可选，最多 5 个）</span><div class="submit-tag-list">${galleryTags.map(t => `<label class="tag-check"><input type="checkbox" name="tags" value="${t}"><span>${t}</span></label>`).join('')}</div>`
        f.insertBefore(wrap, f.querySelector('button[type="submit"]'))
      }
      dialog('submit-dialog').showModal()
    })
  }
  bind('submit-gallery', () => {
    const marks = painter.snapshot()
    if (!marks.length) { feedback('请先画一点内容再投稿'); return }
    openSubmitDialog({
      answer: exercise ? exercise.words[exercise.index] : state?.prompt ?? null,
      marks,
      title: exercise ? exercise.words[exercise.index] : undefined,
      mode: studioMode === 'online' && state ? state.room.mode : 'solo',
    })
  })
  submit('submit-form', async fields => {
    if (!pendingSubmission) return
    await api('reviews/submit', 'POST', {
      title: fields.get('title'),
      reason: fields.get('reason'),
      answer: pendingSubmission.answer,
      marks: pendingSubmission.marks,
      tags: fields.getAll('tags').map(String),
      mode: pendingSubmission.mode,
    })
    pendingSubmission = undefined
    dialog('submit-dialog').close()
    feedback('投稿成功，等待管理员设为精选')
  })

  bind('save-review', async () => {
    if (studioMode === 'online') { send({ type: 'save' }); return }
    const { saveLocalReview } = await import('./local-boards.js')
    feedback(saveLocalReview('自由试画', null, painter.snapshot(), maxLocalReviews) ? '本机复盘已保存' : '先画一点再保存')
  })

  function captureExercise() {
    if (!exercise) return
    const answer = exercise.words[exercise.index]
    const marks = painter.snapshot()
    exercise.records.push({ answer, marks, painter: user?.name })
    if (user && marks.length) {
      void api('reviews', 'POST', { title: '单人练习', answer, marks }).catch(showError)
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
    button('mobile-solo-next').hidden = true
    el('round-overlay').hidden = false
    el('phase-heading').textContent = '单人练习完成'
    el('phase-description').textContent = '本次完成 ' + (finishedExercise?.records?.length ?? 0) + ' 题'
    el('phase-answer').hidden = true
    el('phase-players').replaceChildren()
    el('round-choices').hidden = true
    el('round-results').hidden = true
    button('phase-start').hidden = true
    button('suggest-link').hidden = true
    button('export').hidden = false
    button('phase-review').hidden = !finishedExercise?.records?.some(record => record.marks.length)
  }

  function nextExercise() {
    if (!exercise) return
    painter.finishActiveStroke()
    captureExercise()
    exercise.index++
    if (exercise.index >= exercise.words.length) {
      const { records } = exercise
      exercise = undefined
      finishedExercise = { title: '单人练习复盘', answer: records[0].answer, marks: records[0].marks, records, createdAt: Date.now() }
      const nonEmpty = records.filter(record => record.marks.length > 0)
      if (nonEmpty.length) saveExercise(nonEmpty)
      displayExerciseFinish()
      return
    }
    exercise.deadline = Date.now() + exercise.seconds * 1000
    painter.accept({ type: 'board', marks: [] })
    syncUndoRedo(true)
    const statusText = '第 ' + (exercise.index + 1) + '/' + exercise.words.length + ' 题 · ' + exercise.words[exercise.index]
    el('round-status').textContent = statusText
    renderLocalSidebar()
    pushIslandNotice('喵朵朵', statusText)
  }

  bind('solo-link', () => dialog('solo-dialog').showModal())
  bind('solo-next', nextExercise)
  bind('mobile-solo-next', nextExercise)
  submit('solo-form', async fields => {
    const query = new URLSearchParams({ category: String(fields.get('category')), rounds: String(fields.get('rounds')) })
    const { words } = await api<{ words: string[] }>('practice?' + query)
    const seconds = fields.has('untimed') ? 0 : Number(fields.get('seconds'))
    dialog('solo-dialog').close()
    setInvite()
    setupStudio('solo', '单人练习')
    exercise = { words, index: 0, seconds, deadline: Date.now() + seconds * 1000, records: [] }
    const statusText = '第 1/' + words.length + ' 题 · ' + words[0]
    el('round-status').textContent = statusText
    renderLocalSidebar()
    pushIslandNotice('喵朵朵', statusText)
  })

  canvas.addEventListener('zoomchange', event => {
    const zoom = (event as CustomEvent<{ zoom: number }>).detail.zoom
    const pct = Math.round(zoom * 100) + '%'
    const badge = button('zoom-badge')
    badge.hidden = zoom <= 1.01
    badge.textContent = pct
    button('zoom-reset').textContent = pct
    button('zoom-out').disabled = zoom <= 1.001
    button('zoom-in').disabled = zoom >= 3.999
  })
  select('guides').addEventListener('change', () => {
    painter.setGuide(select('guides').value as 'none' | 'thirds' | 'symmetry' | 'perspective')
  })

  async function showLeaderboard() {
    setNavigation(false)
    leaderboardReturn = view === 'leaderboard' ? leaderboardReturn : view
    const container = el('leaderboard-content')
    container.textContent = '正在加载…'
    show('leaderboard')
    const ranking = await api<{ score: LeaderboardEntry[]; flowers: LeaderboardEntry[] }>('leaderboard')
    if (view !== 'leaderboard') return
    container.replaceChildren()
    for (const key of ['score', 'flowers'] as const) {
      const group = document.createElement('section')
      group.className = 'miuix-group'
      const heading = document.createElement('h2')
      heading.className = 'miuix-group-title'
      heading.textContent = key === 'score' ? '积分榜' : '小红花榜'
      const card = document.createElement('div')
      card.className = 'miuix-card'
      ranking[key].forEach((entry, index) => {
        const row = document.createElement('div')
        row.className = 'miuix-row miuix-static-row'
        const left = document.createElement('span')
        left.className = 'player-row-main'
        const rankNum = document.createElement('strong')
        rankNum.textContent = `${index + 1}.`
        const authorBtn = makeAuthorButton(entry.id, entry.name, entry.avatarEmoji, entry.avatarColor)
        left.append(rankNum, authorBtn)
        const val = document.createElement('strong')
        val.textContent = `${entry[key]} ${key === 'score' ? '分' : '朵'}`
        row.append(left, val)
        card.append(row)
      })
      if (!ranking[key].length) {
        const row = document.createElement('div')
        row.className = 'miuix-row miuix-static-row'
        row.textContent = '暂无上榜记录'
        card.append(row)
      }
      group.append(heading, card)
      container.append(group)
    }
  }

  bind('leaderboard-link', showLeaderboard)
  bind('leaderboard-back', () => {
    show(leaderboardReturn === 'leaderboard' ? 'lobby' : leaderboardReturn)
  })

  bind('join-link', () => openJoin())
  bind('nav-toggle', () => setNavigation(button('nav-toggle').getAttribute('aria-expanded') !== 'true'))
  el('site-header').addEventListener('pointerenter', () => clearTimeout(navigationTimer))
  el('site-header').addEventListener('pointerleave', scheduleNavigationClose)
  el('site-header').addEventListener('focusout', scheduleNavigationClose)
  document.addEventListener('pointerdown', event => {
    const target = event.target as Node
    if (!el('site-header').contains(target) && !button('nav-toggle').contains(target)) setNavigation(false)
    if (isChatOpen() && !studioLayout.getChatPinned() && !el('chat-island').contains(target)) {
      const inDialog = target instanceof Element && Boolean(target.closest('dialog'))
      if (!inDialog) {
        if (studioLayout.isNarrow()) {
          setChatOpen(false)
        } else if (studioCanDraw && !studioLayout.hasCustomChatPosition() && target === canvas) {
          setChatOpen(false)
        }
      }
    }
  })
  bind('chat-toggle', () => {
    const opening = !isChatOpen()
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
    setChatOpen(opening, { focusInput: opening && !coarse })
  })
  bind('chat-collapse', () => setChatOpen(false, { restoreToggleFocus: true }))
  bind('chat-pin', () => studioLayout.setChatPinned(!studioLayout.getChatPinned()))
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) {
      if (button('nav-toggle').getAttribute('aria-expanded') === 'true') {
        setNavigation(false)
        button('nav-toggle').focus()
      } else if (studioLayout.isLayoutMenuOpen()) {
        studioLayout.closeLayoutMenu()
        button('studio-layout-btn').focus()
      } else if (studioLayout.isDrawerOpen()) {
        studioLayout.closeDrawer(true)
      } else if (view === 'studio' && isChatOpen()) {
        setChatOpen(false, { restoreToggleFocus: true })
      } else if (view === 'studio' && isChatFocused()) {
        (document.activeElement as HTMLElement | null)?.blur()
        canvas.focus({ preventScroll: true })
      }
      return
    }
    if (
      view === 'studio'
      && studioMode !== 'replay'
      && drawingTools.getShortcutsEnabled()
      && !event.defaultPrevented
      && !event.isComposing
      && !event.repeat
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && !document.querySelector('dialog[open]')
    ) {
      const target = event.target as HTMLElement | null
      if (
        target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || target?.isContentEditable
      ) {
        return
      }
      if (event.key.toLowerCase() === 'h') {
        event.preventDefault()
        setHandTool(!handMode)
      } else if (event.key === '/') {
        event.preventDefault()
        setChatOpen(true, { focusInput: true })
      }
    }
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

  input('settings-shortcuts').checked = drawingTools.getShortcutsEnabled()
  input('settings-shortcuts').addEventListener('change', () => {
    drawingTools.setShortcutsEnabled(input('settings-shortcuts').checked)
  })

  let keepAliveAudio: HTMLAudioElement | undefined
  function updateKeepAliveAudio() {
    const enabled = input('keep-alive-audio').checked && view === 'studio'
    if (!enabled) {
      keepAliveAudio?.pause()
      return
    }
    if (!keepAliveAudio) {
      keepAliveAudio = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA')
      keepAliveAudio.loop = true
      keepAliveAudio.volume = 0.01
    }
    void keepAliveAudio.play().catch(() => undefined)
  }

  input('keep-alive-audio').checked = readPreference('moew-keep-alive-audio') === 'on'
  input('keep-alive-audio').addEventListener('change', () => {
    writePreference('moew-keep-alive-audio', input('keep-alive-audio').checked ? 'on' : 'off')
    updateKeepAliveAudio()
  })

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
    settingsReturn = view === 'settings' ? settingsReturn : view
    const hasAccount = Boolean(user && user.role !== 'guest')
    el('settings-security').hidden = !hasAccount
    form('verify-email-form').hidden = true
    show('settings')
    if (hasAccount) setEmailStatus(await api('user/profile'))
  }

  bind('settings-link', openPreferences)
  bind('studio-preferences', openPreferences)
  bind('settings-login-btn', () => openAccount(user ? 'login' : 'guest'))
  bind('settings-logout-btn', async () => {
    await api('auth/logout', 'POST')
    updateUser(null)
    feedback('已退出登录')
  })
  bind('settings-back', () => {
    show(settingsReturn === 'settings' ? 'lobby' : settingsReturn)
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

  function applyTheme(dark: boolean) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    input('settings-dark').checked = dark
  }
  applyTheme(readPreference('moew-theme') !== 'light')
  input('settings-dark').addEventListener('change', () => {
    const dark = input('settings-dark').checked
    writePreference('moew-theme', dark ? 'dark' : 'light')
    applyTheme(dark)
  })

  function applyDarkPaper(dark: boolean) {
    painter.setDarkPaper(dark)
    input('dark-paper').checked = dark
  }
  applyDarkPaper(readPreference('moew-dark-paper') === 'on')
  input('dark-paper').addEventListener('change', () => {
    const dark = input('dark-paper').checked
    writePreference('moew-dark-paper', dark ? 'on' : 'off')
    applyDarkPaper(dark)
  })

  input('settings-sound').checked = soundEnabled
  input('settings-sound').addEventListener('change', () => {
    setSoundEnabled(input('settings-sound').checked)
  })

  function navigateToRoute(target: HashRoute) {
    switch (target) {
      case 'lobby': lobby(); break
      case 'gallery': void showGallery(true).catch(showError); break
      case 'profile': void showProfile().catch(showError); break
      case 'reviews': void showHistory().catch(showError); break
      case 'leaderboard': void showLeaderboard().catch(showError); break
      case 'settings': void openPreferences().catch(showError); break
      case 'admin':
        if (user?.role === 'admin') void showAdmin().catch(showError)
        else { feedback('需要管理员权限'); lobby() }
        break
    }
  }

  window.addEventListener('hashchange', () => {
    const authorId = parseAuthorHash(location.hash)
    if (authorId) {
      void openAuthorProfile(authorId).catch(showError)
      return
    }
    const target = parseHashRoute(location.hash)
    if (!target || target === view) return
    navigateToRoute(target)
  })

  initAudio()
  window.setInterval(updateClock, 200)
  window.setInterval(() => { if (view === 'lobby' && !document.hidden) void loadRooms().catch(() => undefined) }, 15_000)
  startArt()

  void Promise.all([
    api<{ user: User | null }>('me').then(result => {
      updateUser(result.user)
      applyFavoriteBrush(result.user?.favoriteBrush)
      const invite = new URL(location.href).searchParams.get('room')?.trim().toUpperCase()
      if (/^[A-Z2-9]{6}$/.test(invite ?? '')) {
        const field = form('join-form').elements.namedItem('room') as HTMLInputElement
        field.value = invite!
        if (result.user && rememberedRoom() === invite && view === 'lobby' && !roomConnection) joinRoom(invite!, '')
        else if (view === 'lobby') openJoin(invite!)
        return
      }
      const authorId = parseAuthorHash(location.hash)
      if (authorId) {
        void openAuthorProfile(authorId).catch(showError)
        return
      }
      const initialRoute = parseHashRoute(location.hash)
      if (initialRoute && initialRoute !== 'lobby') {
        navigateToRoute(initialRoute)
      }
    }),
    api<{ available: boolean; initialized: boolean }>('auth/setup-status').then(status => {
      setupAvailable = status.available
      updateAdminVisibility()
    }),
    loadRooms(),
    loadHome(),
  ]).catch(showError)

  submit('setup-form', async fields => {
    const result = await api<{ user: User }>('auth/setup-admin', 'POST', Object.fromEntries(fields))
    setupAvailable = false
    updateUser(result.user)
    form('setup-form').reset()
    dialog('setup-dialog').close()
    feedback('管理员已初始化')
    await showAdmin()
  })
}

if (typeof document !== 'undefined') initApp()
