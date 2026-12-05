/// <reference types="vite/client" />
import { showAccountBanDialog } from './account-ban.js'
import type { setupAdmin } from './admin.js'
import { renderAnnouncement } from './announcement.js'
import { setupAppearance } from './appearance.js'
import { createDanmakuTrack } from './island-danmaku.js'
import { watchListSearch } from './list-search.js'
import { AccountBannedLoginError, ApiResponseError, api, bind, button, dialog, el, feedback, form, input, makeButton, readPreference, select, showError, submit, writePreference } from './api.js'
import { roomTransitionCue, setupAudio } from './audio.js'
import { renderMarksToCanvas } from './board-render.js'
import { DrawingCanvas, makeId } from './canvas.js'
import { createLocalDrawingStats } from './drawing-stats.js'
import { setupDrawingTools } from './drawing-tools.js'
import { setupDraftLibrary } from './draft-library.js'
import { createDraftRecoveryStore, setupDraftRecoveryPanel } from './draft-recovery.js'
import { createDraftSync, type DraftRecovery, type DraftSyncState } from './draft-sync.js'
import type { LocalReview } from './local-boards.js'
import { minigameRoomStatus, privateMinigameStage, setupMinigameUi } from './minigames.js'
import { downloadCloudReview } from './review-downloads.js'
import { postDate, postThumbnail, setupCatPosts } from './cat-posts.js'
import { createReplayController, type ExerciseRecord, type ReplayReturnTarget } from './replay.js'
import { clearSoloRecovery, readSoloRecovery, writeSoloRecovery, type SoloExercise as Exercise, type SoloExerciseRecord } from './solo-recovery.js'
import { setupPublicStats, setupStatsReport } from './stats.js'
import { setupStudioLayout } from './studio-layout.js'
import { setupStudioShortcuts } from './studio-shortcuts.js'
import { setupToolPlugins } from './tool-plugins.js'
import { setupGamePlugins } from './game-plugins.js'
import { setupAiSketch } from './ai-sketch.js'
import { setupPersonalAi } from './personal-ai.js'
import { setupRoomGamePlugins } from './room-game-plugins.js'
import { RoomVoiceClient, type VoiceClientState } from './voice.js'
import { bindVoiceHold } from './voice-hold.js'
import { setupVoiceSettings } from './voice-settings.js'
import { isBoardEvent } from '../shared/board.js'
import { minimumReviewMarks, reviewAccountHeader, reviewImageLimit } from '../shared/review-posts.js'
import { draftOwnerHeader, type DraftDetail, type DraftSummary } from '../shared/drafts.js'
import { bundledGamePlugins, hasMinigameRuntime, isGuessRoomMode, isMinigame, type MinigameMode } from '../shared/minigames.js'
import {
  brushes, galleryTags, modeLabels,
  type BrushKind, type ChatLine, type Command, type DrawingActivity, type FeaturedActivity, type GalleryPeriod, type LeaderboardEntry, type Mark,
  type Player, type PublicProfile, type Review, type ReviewDetail, type ReviewMode, type RoomConfig,
  type RoomEditableConfig, type RoomEvent, type RoomPlayer, type RoomPreset, type RoomState, type RoomSummary,
  type RoomVoteState, type User, type UserProfile, type VoteKind,
} from '../shared/protocol.js'

export const hashRoutes = ['lobby', 'gallery', 'profile', 'drafts', 'reviews', 'leaderboard', 'settings', 'admin'] as const
export type HashRoute = (typeof hashRoutes)[number]

interface AdminSetupStatus {
  initialized: boolean
  available: boolean
  requiresToken: boolean
}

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
  sort: 'latest' | 'likes' | 'views' | 'published' | 'recommended'
  tag: string
  q: string
  offset: number
  period?: GalleryPeriod
  periodBasis?: 'published'
  activityId?: number | null
  limit?: number
}): string {
  const params = new URLSearchParams()
  params.set('featured', '1')
  params.set('sort', opts.sort)
  if (opts.tag && opts.tag !== '全部') params.set('tag', opts.tag)
  if (opts.period && opts.period !== 'all') {
    params.set('period', opts.period)
    if (opts.periodBasis) params.set('periodBasis', opts.periodBasis)
  }
  if (opts.activityId) params.set('activityId', String(opts.activityId))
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

export function filterPublicRooms(
  rooms: readonly RoomSummary[],
  query: string,
  mode: RoomSummary['mode'] | '' = '',
  direct = false,
): RoomSummary[] {
  const q = query.trim().toLocaleLowerCase()
  return rooms.filter(room =>
    (!mode || room.mode === mode)
    && (!direct || (!room.locked && room.count < room.capacity))
    && (!q || room.title.toLocaleLowerCase().includes(q)
      || room.id.toLocaleLowerCase().includes(q)
      || (modeLabels[room.mode] ?? '').toLocaleLowerCase().includes(q)),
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
  wordbank: '投票更换题库',
}
type RoundAction = 'skip' | 'restart' | 'reroll' | 'end'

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

export function formatVoteSummary(vote: Pick<RoomVoteState, 'kind' | 'targetName' | 'wordbank'>): string {
  if (vote.kind === 'kick') return `投票移出 ${vote.targetName || '玩家'}`
  if (vote.kind === 'mute') return `投票禁言 ${vote.targetName || '玩家'}`
  if (vote.kind === 'unmute') return `投票解除禁言 ${vote.targetName || '玩家'}`
  if (vote.kind === 'wordbank' && vote.wordbank) {
    const { category, wordSource, privateWordCount } = vote.wordbank
    const label = wordSource === 'private' ? '仅私有题库' : category
    return `投票更换题库为「${label}」${privateWordCount ? ' · ' + privateWordCount + ' 条私有词' : ''}`
  }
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
  const appearance = setupAppearance()
  const audio = setupAudio()
  const mainViews = ['lobby', 'studio', 'gallery', 'profile', 'drafts', 'reviews', 'leaderboard', 'admin', 'settings'] as const
  const lastRoomKey = 'moew-active-room-v2'
  const roomsPageSize = 6
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/recovery-worker.js').catch(() => undefined)
  }

  let user: User | null = null
  const accountChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('moewdoodle-account') : undefined
  let adminSetup: AdminSetupStatus | undefined
  let pendingLogin: (() => void) | undefined
  let state: RoomState | null = null
  let view: (typeof mainViews)[number] = 'lobby'
  let ensureLobbyArt: (() => void) | undefined
  let settingsReturn: (typeof mainViews)[number] = 'lobby'
  let leaderboardReturn: (typeof mainViews)[number] = 'lobby'
  let studioMode: 'online' | 'practice' | 'solo' | 'replay' = 'online'
  let studioOriginHash = '#lobby'
  let studioActivity: DrawingActivity | undefined
  let draftPracticeTitle: string | undefined
  let draftCloudLocked = false
  let originalPracticePaper: string | undefined
  let draftPaper: string | undefined
  let draftsReturn: 'profile' | 'lobby' = 'lobby'
  let studioCanDraw = false
  let handMode = false
  let canvasPointerActive = false
  let exercise: Exercise | undefined
  let soloSaveTimer = 0
  let soloRecoverySaved = false
  let finishedExercise: LocalReview | undefined
  let replayingExercise = false
  let activeMatchRecords: ExerciseRecord[] = []
  let activeMatchRecorded = new Set<number>()

  interface RoomConnection {
    room: string
    playerId?: string
    password: string
    resuming: boolean
    socket?: WebSocket
    requestingProof?: boolean
    joined: boolean
    retries: number
    lastAudioMessage: number
    timer?: number
  }

  let roomConnection: RoomConnection | null = null
  let lines = new Map<number, ChatLine>()
  let unreadChat = 0
  let islandNoticeTimer = 0
  let chatOpenedForPhase = false
  let publicRooms: RoomSummary[] = []
  let roomsSearchQuery = ''
  let roomsMode: RoomSummary['mode'] | '' = ''
  let roomsDirect = false
  let roomsPage = 0
  let roomsLoaded = false
  let roomsError = false
  let roomsLoading = false
  const roomSearchComposition = new Set<HTMLInputElement>()
  let navigationTimer = 0
  let wakeLock: WakeLockSentinel | undefined
  let requestingWakeLock = false
  const blocked = new Set<string>()
  const danmaku = createDanmakuTrack(el('island-danmaku'), {
    isBlocked: id => blocked.has(id),
    reducedMotion,
    animationSpeed: appearance.animationSpeed,
  })
  let historyRetentionDays: number | undefined

  let galleryTab: 'recommended' | 'latest' | 'filters' = 'recommended'
  let gallerySort: 'latest' | 'likes' | 'views' = 'latest'
  let galleryPeriod: GalleryPeriod = 'all'
  let galleryActivityId: number | null = null
  let galleryTag = '全部'
  let galleryOffset = 0
  let galleryRequest = 0
  let galleryLoading = false
  let gallerySnapshot: string | undefined
  let galleryRetryReset = true
  const galleryLikeButtons = new Map<number, HTMLButtonElement>()
  let profileWorksRequest = 0
  let profileWorksSnapshot: string | undefined
  let profileWorksOffset = 0
  let profileWorksLoading = false
  let profileWorksRetryReset = true
  const playerScrollPositions = new WeakMap<HTMLElement, number>()
  const thumbnailStates = new WeakMap<HTMLCanvasElement, {
    load: () => void
    unload: () => void
  }>()
  const thumbnailObserver = typeof IntersectionObserver === 'undefined' ? undefined
    : new IntersectionObserver(entries => {
      for (const entry of entries) {
        const thumbnail = thumbnailStates.get(entry.target as HTMLCanvasElement)
        if (entry.isIntersecting) thumbnail?.load()
        else thumbnail?.unload()
      }
    }, { rootMargin: '160px' })

  function unloadThumbnails(container: HTMLElement, removing = false) {
    for (const thumb of container.querySelectorAll<HTMLCanvasElement>('canvas.gallery-thumb')) {
      thumbnailStates.get(thumb)?.unload()
      if (removing) {
        thumbnailObserver?.unobserve(thumb)
        thumbnailStates.delete(thumb)
      }
    }
  }
  let authorProfileRequest = 0

  function send(command: Command) {
    const socket = roomConnection?.socket
    if (!roomConnection?.joined || socket?.readyState !== WebSocket.OPEN) return false
    if (socket.bufferedAmount > 131_072) { socket.close(4000, 'buffered connection'); return false }
    socket.send(JSON.stringify(command))
    return true
  }

  const formalAccount = () => user && user.role !== 'guest' ? user.id : undefined
  const drawingStats = createLocalDrawingStats({
    accountId: formalAccount,
    online: () => navigator.onLine,
    identityChanged: () => { void refreshAccountIdentity().catch(() => undefined) },
    uploaded: () => window.dispatchEvent(new Event('drawing-stats-uploaded')),
  })
  window.addEventListener('online', drawingStats.accountChanged)
  window.addEventListener('offline', drawingStats.accountChanged)
  const painter = new DrawingCanvas(canvas, send, () =>
    studioMode === 'practice' || studioMode === 'solo' ? drawingStats.capture(studioMode) : undefined)
  painter.setActive(false)
  const minigames = setupMinigameUi({
    accountId: () => user?.id,
    viewingHistory: () => view === 'reviews',
    viewingStudio: () => view === 'studio' && studioMode === 'online' && !studioLayout.isEditingLayout(),
    openRoom: mode => requireUser(() => { void openRoomForm(undefined, mode).catch(showError) }),
    send,
    finishStroke: () => painter.finishActiveStroke(),
    notice: showIslandNotice,
  })
  async function refreshAccountIdentity() {
    const before = user
    const result = await api<{ user: User | null }>('me')
    if (user === before && (result.user?.id !== user?.id || result.user?.role !== user?.role)) updateUser(result.user)
  }
  async function verifyRecoveryAccount(owner: string) {
    if (navigator.onLine) await refreshAccountIdentity().catch(() => undefined)
    return formalAccount() === owner
  }
  function draftApi<T>(path: string, method: string, body: unknown, signal: AbortSignal) {
    const owner = formalAccount()
    if (!owner) return Promise.reject(new Error('请先登录正式账号'))
    return api<T>(path, method, body, signal, { [draftOwnerHeader]: owner }).catch(error => {
      if (error instanceof ApiResponseError && (error.code === 'draft_identity_changed' || error.status === 401 || error.status === 403)) {
        void refreshAccountIdentity().catch(() => undefined)
      }
      throw error
    })
  }
  accountChanges?.addEventListener('message', () => { void refreshAccountIdentity().catch(() => undefined) })
  const recoveryStore = createDraftRecoveryStore()
  const recoveryPanel = setupDraftRecoveryPanel({
    store: recoveryStore,
    accountId: formalAccount,
    verifyAccount: verifyRecoveryAccount,
    viewing: () => view === 'drafts',
    openDrawing: recovered => startDraftPractice(recovered.title, { recovered }),
    newKey: makeId,
  })
  const draftSync = createDraftSync({
    accountId: () => draftCloudLocked ? undefined : formalAccount(),
    online: () => navigator.onLine !== false,
    content: () => ({ marks: painter.snapshot(), paperColor: painter.getPaperColor() }),
    apply: applyDraftBoard,
    changed: renderDraftSync,
    create: (data, signal) => draftApi<{ draft: DraftSummary }>('drafts', 'POST', data, signal).then(result => result.draft),
    update: (draft, data, signal) => draftApi<{ draft: DraftSummary }>(`drafts/${draft.id}`, 'PATCH', { ...data, revision: draft.revision }, signal).then(result => result.draft),
    append: (draft, marks, signal) => draftApi<{ draft: DraftSummary }>(`drafts/${draft.id}`, 'PATCH', { appendMarks: marks, revision: draft.revision }, signal).then(result => result.draft),
    get: (id, signal) => draftApi<{ draft: DraftDetail }>(`drafts/${id}`, 'GET', undefined, signal).then(result => result.draft),
    recovery: recoveryStore,
    newId: makeId,
  })
  const draftLibrary = setupDraftLibrary({
    accountId: formalAccount,
    request: draftApi,
    viewingDrafts: () => view === 'drafts',
    viewingProfile: () => view === 'profile',
    openDraft: draft => startDraftPractice(draft.title, { draft }),
    categoriesChanged: updateProfileCategories,
    reviewChanged: () => { profileWorksSnapshot = undefined; if (view === 'profile') void loadProfileWorks() },
  })
  const drawingTools = setupDrawingTools(painter, canvas, audio.touchFeedback)
  const toolPlugins = setupToolPlugins({
    context: () => view === 'lobby' ? { scene: 'lobby', canUsePen: false }
      : view === 'studio' && studioMode !== 'replay' ? {
        scene: 'studio',
        canUsePen: studioCanDraw && !canvasPointerActive && (studioMode !== 'online' || roomConnection?.joined === true),
      } : undefined,
    accountId: () => user?.id,
    setPen: ({ color, brush }) => {
      if (color !== undefined) drawingTools.selectColor(color)
      if (brush !== undefined) drawingTools.selectBrush(brush)
    },
  })
  const gamePlugins = setupGamePlugins({
    inLobby: () => view === 'lobby',
    accountId: () => user?.id,
    requireUser,
    refreshIdentity: refreshAccountIdentity,
  })
  const aiSketch = setupAiSketch({
    accountId: () => user?.id,
    requireUser,
    openDrawing: (title, marks) => {
      startDraftPractice(title, { marks })
      draftSync.noteEdit()
    },
  })
  let aiStudioVersion = 0
  function personalAiContext() {
    if (view === 'lobby') return { id: 'lobby' }
    if (view !== 'studio' || !studioCanDraw) return
    if (studioMode === 'online' && state?.aiRoundKey && roomConnection?.joined) {
      const { room, aiRoundKey } = state
      return {
        id: `${room.id}:${aiRoundKey}`,
        prompt: state.aiPrompt,
        room: { roomId: room.id, roundKey: aiRoundKey },
      }
    }
    if (studioMode === 'solo' && exercise?.phase === 'drawing' && exercise.answer) {
      return { id: `solo:${aiStudioVersion}:${exercise.index}:${exercise.deadline}`, prompt: exercise.answer }
    }
    if (studioMode === 'practice') return { id: `practice:${aiStudioVersion}`, prompt: studioActivity?.title }
  }
  const personalAi = setupPersonalAi({
    accountId: () => user?.id,
    context: personalAiContext,
    configure: () => {
      el<HTMLDetailsElement>('personal-plugins-settings').open = true
      el<HTMLDetailsElement>('personal-ai-settings').open = true
      void openPreferences().catch(showError)
      el('personal-ai-settings').querySelector('summary')?.focus()
    },
    applyLocal: (title, marks) => {
      if (view === 'lobby') {
        startDraftPractice(title, { marks })
        draftSync.noteEdit()
      } else {
        painter.appendCompleted(marks)
        showIslandNotice('AI 画作已放入画板')
      }
    },
    applyOnline: previewId => send({ type: 'ai-apply', previewId }),
    applied: () => showIslandNotice('AI 画作已放入画板'),
  })
  bind('lobby-personal-ai', () => { aiSketch.close(); requireUser(() => personalAi.open()) })
  bind('studio-ai-sketch', () => { toolPlugins.close(); requireUser(() => personalAi.open('sketch')) })
  bind('studio-ai-art', () => { toolPlugins.close(); requireUser(() => personalAi.open('art')) })
  bind('plugin-audio-settings', () => select('settings-sound-pack').focus())
  bind('plugin-admin-settings', async () => {
    if (user?.role !== 'admin') return
    await showAdmin()
    document.querySelector<HTMLButtonElement>('[data-admin="plugins"]')?.click()
  })
  const roomGamePlugins = setupRoomGamePlugins({ send, copyInvite: copyInviteLink })
  const studioShortcuts = setupStudioShortcuts(drawingTools, canvas)
  const studioLayout = setupStudioLayout({
    animationSpeed: appearance.animationSpeed,
    onBeforeOpenDrawer: () => {
      studioShortcuts.close()
      setChatOpen(false)
    },
    onBeforeOpenLayout: () => {
      studioShortcuts.close()
      painter.finishActiveStroke()
      setChatOpen(false)
    },
    onImmersionChange: immersive => {
      painter.finishActiveStroke()
      if (immersive) {
        setHandTool(false)
        studioShortcuts.close()
        if (el('round-overlay').hidden && button('room-reconnect').hidden) setChatOpen(false)
      }
      syncIslandSummary()
    },
    onChangeShortcuts: studioShortcuts.setConfig,
    onFeedback: showIslandNotice,
  })
  studioLayout.updateDrawerBadge({ penColor: drawingTools.getPen().color })
  canvas.addEventListener('penchange', () => studioLayout.updateDrawerBadge({ penColor: drawingTools.getPen().color }))

  const drawingPointers = new Set<number>()
  canvas.addEventListener('pointerdown', event => {
    drawingPointers.add(event.pointerId)
    canvasPointerActive = true
    if (draftPracticeTitle) draftSync.pause(true)
  })
  const clearPointerActive = (event: PointerEvent) => {
    drawingPointers.delete(event.pointerId)
    canvasPointerActive = drawingPointers.size > 0
    if (draftPracticeTitle && !canvasPointerActive && !dialog('leave-studio-dialog').open && !pendingStudioExit) draftSync.pause(false)
  }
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

  const localStrokeCount = document.createElement('li')
  function syncLocalStrokeCount() {
    localStrokeCount.textContent = `当前画布笔画：${painter.localMarkCount()} 笔`
  }

  canvas.addEventListener('boardchange', () => {
    if (localStrokeCount.isConnected) syncLocalStrokeCount()
    syncUndoRedo()
    if (draftPracticeTitle && isPracticeOpen()) draftSync.noteEdit()
    if (studioMode === 'solo' && exercise?.phase === 'drawing') {
      clearTimeout(soloSaveTimer)
      soloSaveTimer = window.setTimeout(persistSoloRecovery, 250)
      renderSoloSaveStatus()
    }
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

  let voiceRosterStamp: string | undefined

  function renderVoiceBar(vstate: VoiceClientState) {
    const bar = el('voice-bar')
    const stagePrivate = studioMode === 'online' && privateMinigameStage(state)
    bar.hidden = studioMode !== 'online' || stagePrivate
    bar.classList.toggle('is-joined', vstate.joined)

    const modeBtn = button('voice-mode-button')
    const voiceOptions = el('voice-options') as HTMLDetailsElement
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

    const holdMode = vstate.joined && !vstate.muted && !selfMuted && vstate.mode === 'push-to-talk'
    const modeLabel = selfMuted ? '已被禁言'
      : vstate.joining ? '正在加入语音'
      : !vstate.joined ? '闭麦 · 点击加入语音'
      : vstate.muted ? '闭麦 · 短按切换模式'
      : holdMode ? '对讲 · 长按或按 V 发言，短按切换模式'
      : '持续讲话 · 短按切换模式'
    modeBtn.disabled = stagePrivate || (vstate.joined ? ui.voiceMuteDisabled : ui.voiceJoinDisabled)
    modeBtn.title = modeLabel
    modeBtn.setAttribute('aria-label', modeLabel)
    modeBtn.classList.toggle('is-transmitting', vstate.transmitting && !selfMuted)
    if (holdMode) modeBtn.setAttribute('aria-keyshortcuts', 'V')
    else modeBtn.removeAttribute('aria-keyshortcuts')
    const modeIcon = el('voice-mode-icon')
    const icon = vstate.joining ? '…' : holdMode ? '📻' : !vstate.joined || vstate.muted || selfMuted ? '🔇' : '🎙'
    if (modeIcon.textContent !== icon) modeIcon.textContent = icon
    voiceOptions.hidden = !vstate.joined && !vstate.joining
    if (voiceOptions.hidden) voiceOptions.open = false

    const status = vstate.joining
      ? '正在连接麦克风…'
      : vstate.joined
        ? selfMuted ? '已被禁言（麦克风已静音）'
          : vstate.muted ? '闭麦 · 可收听语音'
            : holdMode ? vstate.transmitting ? '对讲 · 正在传声' : '对讲 · 长按按钮或 V 发言'
              : vstate.speaking ? '持续讲话 · 正在传声' : '持续讲话 · 等待触发'
        : selfMuted
          ? '你已被禁言 · 语音已锁定'
          : vstate.members.length
            ? `语音频道 · ${vstate.members.length} 人`
            : '语音未加入'
    if (statusEl.textContent !== status) statusEl.textContent = status

    const voicePill = el('chat-voice-pill')
    const voiceVisible = studioMode === 'online' && !stagePrivate && (vstate.joined || vstate.joining || vstate.members.length > 0)
    voicePill.hidden = !voiceVisible
    if (voiceVisible) {
      const icon = vstate.joining ? '…' : vstate.joined ? (!vstate.transmitting || selfMuted ? '🔇' : '🎙') : '🔊'
      const count = vstate.members.length || (vstate.joined ? 1 : 0)
      const text = count > 0 ? `${icon} ${count}` : `${icon} 语音`
      if (voicePill.textContent !== text) voicePill.textContent = text
      voicePill.classList.toggle('is-joined', vstate.joined)
      voicePill.classList.toggle('is-speaking', vstate.transmitting && vstate.speaking && !selfMuted)
    }
    const islandDot = button('chat-toggle').querySelector<HTMLElement>('.island-dot')
    islandDot?.classList.toggle('is-voice-active', studioMode === 'online' && vstate.joined)
    islandDot?.classList.toggle('is-voice-speaking', studioMode === 'online' && vstate.transmitting && vstate.speaking && !selfMuted)

    const rosterStamp = JSON.stringify([user?.id, vstate.members])
    if (voiceRosterStamp === rosterStamp) return
    voiceRosterStamp = rosterStamp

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
    onError: error => showIslandNotice(error.message),
  })
  const voiceHold = bindVoiceHold({
    button: button('voice-mode-button'),
    buttonHoldDelay: 250,
    available: () => {
      const voice = voiceClient.getState()
      return view === 'studio' && isOnlineRoomJoined() && !privateMinigameStage(state) && !isSelfRoomMuted()
        && voice.joined && !voice.muted && voice.mode === 'push-to-talk' && !document.querySelector('dialog[open]')
    },
    setHeld: held => voiceClient.setTalkHeld(held),
  })
  const voiceSettings = setupVoiceSettings(value => voiceClient.setThreshold(value))
  function closeMicrophone() {
    voiceHold.release()
    if (voiceClient.isJoined() || voiceClient.getState().joining) voiceClient.setMuted(true)
  }
  window.addEventListener('blur', closeMicrophone)
  window.addEventListener('pagehide', closeMicrophone)
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeMicrophone() })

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
    const stagePrivate = studioMode === 'online' && privateMinigameStage(state)
    el('chat-panel').classList.toggle('is-minigame-private', stagePrivate)
    el('minigame-chat-paused').hidden = !stagePrivate
    form('chat-form').hidden = stagePrivate
    const chatInput = input('chat-input')
    chatInput.disabled = ui.chatDisabled
    chatInput.placeholder = ui.chatPlaceholder
    button('chat-send').disabled = ui.chatDisabled
    renderVoiceBar(vstate)
  }

  function renderVoteBanner(next: RoomState | null) {
    const banner = el('vote-banner')
    const count = el('island-vote-count')
    const vm = getVoteBannerState(studioMode === 'online' ? next : null, user?.id)
    banner.hidden = !vm.visible
    count.hidden = !vm.visible
    studioLayout.updateDrawerBadge({ hasVote: vm.visible })
    if (!vm.visible) return
    const label = `投票 ${vm.count}/${vm.needed}`
    if (count.textContent !== label) count.textContent = label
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

  const catPosts = setupCatPosts({
    authorButton: (id, name) => makeAuthorButton(id, name),
    playback: id => replay.openCloud(id, { countView: false }),
    remix: review => startRemix(review.title, review.marks),
    onLike: syncGalleryLikeState,
  })

  function startRemix(title: string, marks: Mark[], background?: string) {
    if (!marks.length) {
      feedback('该作品暂无可临摹的笔迹')
      return
    }
    startDraftPractice(title ? `${title} · 继续创作` : '自由临摹', { marks, background })
    showIslandNotice('已载入画板，可继续创作')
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
      if (studioMode !== mode) toolPlugins.close()
      studioMode = mode
      syncRoomGamePlugins()
      syncAudioScene()
      button('studio-plugins').hidden = mode === 'replay'
      painter.setViewportFit(mode === 'replay' ? 'contain' : 'cover')
      if (mode === 'replay') {
        setHandTool(false)
        renderVoteBanner(null)
        setChatOpen(false)
        danmaku.clear()
        button('chat-toggle').disabled = true
        el('chat-voice-pill').hidden = true
        el('chat-unread').hidden = true
        el('connection').hidden = true
        clearIslandNotice()
        renderClock(-1)
        button('studio-layout-btn').hidden = true
      } else if (view === 'studio') {
        el('chat-island').hidden = false
        button('chat-toggle').disabled = false
        button('studio-layout-btn').hidden = false
      }
      studioLayout.setStudioActive(view === 'studio', mode === 'replay')
    },
    setupStudio: (mode, title) => setupStudio(mode, title),
    setInvite,
    showProgress,
    setRoundStatus,
    restoreOnlineState: () => { if (state) updateState(state) },
    openSubmitDialog,
    openImagePost: id => catPosts.open(id),
    getUser: () => user,
    getHistoryRetentionDays: () => historyRetentionDays,
    onRemix: record => startRemix(record.title, record.marks, record.background),
    minigameHistory: minigames,
    onAuthorClick: (authorId, authorName) => { void openAuthorProfile(authorId, authorName).catch(showError) },
    onLikeToggle: (reviewId, liked, likes) => syncGalleryLikeState(reviewId, liked, likes),
  })

  let admin: ReturnType<typeof setupAdmin> | undefined
  const publicStats = setupPublicStats(() => view === 'lobby')
  const profileStats = setupStatsReport('profile', () => view === 'profile' ? formalAccount() : undefined, minigames.openReplay)
  window.addEventListener('drawing-stats-uploaded', () => { void profileStats.load() })

  async function renderAdmin() {
    if (!admin) {
      const { setupAdmin } = await import('./admin.js')
      if (view !== 'admin' || user?.role !== 'admin') return
      admin ??= setupAdmin({
        getView: () => view,
        getUser: () => user,
        openReplay: id => catPosts.open(id),
        reloadHome: () => loadHome(),
      })
    }
    await admin.renderAdmin()
  }

  function updateAdminVisibility() {
    button('profile-link').hidden = !user
    const canSetAdmin = user?.role !== 'admin' && adminSetup?.available === true
    const adminLink = button('admin-link')
    adminLink.hidden = !(user?.role === 'admin' || canSetAdmin)
    adminLink.textContent = canSetAdmin ? '设置管理员' : '管理后台'
    button('first-run-admin').hidden = !(canSetAdmin && adminSetup?.requiresToken === false)
  }

  function updateUser(account: User | null) {
    const previousDraftOwner = formalAccount()
    const nextDraftOwner = account?.role === 'guest' ? undefined : account?.id
    const identityChanged = user?.id !== account?.id || user?.role !== account?.role
    if (identityChanged) {
      admin?.reset()
      toolPlugins.close()
      gamePlugins.close()
      aiSketch.close()
      catPosts.close()
      dialog('submit-dialog').close()
      roomGamePlugins.update(undefined)
    }
    if (previousDraftOwner && previousDraftOwner !== nextDraftOwner && draftPracticeTitle) {
      painter.finishActiveStroke()
      draftSync.stop()
      draftCloudLocked = true
    }
    user = account
    button('plugin-admin-settings').hidden = account?.role !== 'admin'
    if (identityChanged) {
      personalAi.refreshIdentity()
      drawingStats.accountChanged()
      draftLibrary.reset()
      recoveryPanel.reset()
      const draftOwner = formalAccount()
      if (!previousDraftOwner && draftOwner && draftPracticeTitle && !draftCloudLocked && isPracticeOpen()) {
        draftSync.start(draftPracticeTitle)
        draftSync.pause(canvasPointerActive)
      }
      gallerySnapshot = undefined
      galleryRequest += 1
      galleryLoading = false
      galleryLikeButtons.clear()
      profileWorksRequest += 1
      profileWorksLoading = false
      profileWorksSnapshot = undefined
      el('profile-works').replaceChildren()
      draftLibrary.refreshReviewSelection()
      replay.invalidateReviews()
      minigames.accountChanged()
      profileStats.reset()
      el('profile-stats').hidden = true
      el('review-list').replaceChildren()
      if (view === 'gallery') void showGallery()
      if (view === 'reviews') void replay.ensureReviews()
      if (view === 'profile' && account) void showProfile().catch(showError)
      if (view === 'drafts') {
        if (draftOwner) void refreshDrafts()
        else show('lobby')
      }
    }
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
      : '未登录'
    el('account-title').textContent = account ? `当前身份 · ${account.name}` : '进入喵朵朵'
    button('settings-logout-btn').hidden = !account
    el('settings-security').hidden = !account || account.role === 'guest'
    updateAdminVisibility()
    if (identityChanged && roomConnection && roomConnection.playerId !== account?.id) lobby()
  }

  function requireUser(action: () => void) {
    if (user) action()
    else { pendingLogin = action; openAccount('guest') }
  }

  function selectAuth(kind: 'guest' | 'login' | 'register') {
    const accountForm = form('account-form')
    accountForm.dataset.kind = kind
    button('forgot-password').hidden = kind !== 'login'
    el('account-reset-status').hidden = true
    const needed = { name: kind !== 'login', username: kind !== 'guest', password: kind !== 'guest' }
    for (const field of ['name', 'username', 'password'] as const) {
      el(field + '-field').hidden = !needed[field]
      const control = accountForm.elements.namedItem(field) as HTMLInputElement
      control.required = field === 'name' ? kind === 'register' : needed[field]
      control.disabled = !needed[field]
      if (field === 'username') {
        control.minLength = kind === 'login' ? 2 : 3
        control.maxLength = kind === 'login' ? 1024 : 30
        if (kind === 'login') control.removeAttribute('pattern')
        else control.pattern = '[A-Za-z0-9_.\\-]{3,30}'
      }
      if (field === 'password') {
        control.minLength = kind === 'login' ? 4 : 8
        control.maxLength = kind === 'login' ? 4096 : 128
        control.autocomplete = kind === 'register' ? 'new-password' : 'current-password'
      }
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

  function rememberRoom(room?: string, playerId?: string) {
    try {
      if (room && playerId) sessionStorage.setItem(lastRoomKey, JSON.stringify({ room, playerId }))
      else sessionStorage.removeItem(lastRoomKey)
    } catch { /* 当前浏览器可能禁用会话存储。 */ }
  }

  function rememberedRoom() {
    try {
      const raw = sessionStorage.getItem(lastRoomKey)
      if (!raw) return
      const record = JSON.parse(raw) as { room?: unknown; playerId?: unknown }
      if (typeof record.room === 'string' && /^[A-Z2-9]{6}$/.test(record.room) && typeof record.playerId === 'string') {
        return { room: record.room, playerId: record.playerId }
      }
    } catch { /* 损坏的会话记录交由手动加入流程处理。 */ }
  }

  function closeConnection() {
    voiceClient.leave()
    voiceClient.updateMembers([])
    const connection = roomConnection
    roomConnection = null
    roomGamePlugins.update(undefined)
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

  function openJoin(room?: string) {
    const join = form('join-form')
    if (room) (join.elements.namedItem('room') as HTMLInputElement).value = room
    const modal = dialog('join-dialog')
    if (!modal.open) modal.showModal()
    renderRoomsPage()
    ;(join.elements.namedItem(room ? 'password' : 'room') as HTMLInputElement).focus()
  }

  function isChatOpen() {
    return view === 'studio' && studioMode !== 'replay' && !el('chat-island').hidden && !el('chat-panel').hidden
  }

  function isChatFocused() {
    return isChatOpen() || el('chat-panel').contains(document.activeElement)
  }

  function clearUnreadChat() {
    if (!unreadChat) return
    unreadChat = 0
    renderUnreadChat()
  }

  function renderUnreadChat() {
    button('chat-toggle').classList.toggle('has-notice', Boolean(unreadChat))
    const badge = el('chat-unread')
    const count = String(Math.min(99, unreadChat))
    if (badge.textContent !== count) badge.textContent = count
    badge.hidden = !unreadChat || studioMode === 'replay'
  }

  function syncIslandSummary() {
    const connection = el('connection')
    const notice = el('island-notice')
    const status = el('round-status')
    const showNotice = !notice.hidden
    status.hidden = !connection.hidden || showNotice
    const primary = (!connection.hidden ? connection : showNotice ? notice : status).textContent ?? ''
    const soloSave = el('solo-save-status')
    const summary = [primary, soloSave.hidden ? '' : soloSave.textContent].filter(Boolean).join(' · ')
    const toggle = button('chat-toggle')
    const full = el('island-full-summary')
    if (toggle.title !== summary) toggle.title = summary
    if (full.textContent !== summary) full.textContent = summary
    if (full.hidden !== !summary) full.hidden = !summary
  }

  function setRoundStatus(text: string) {
    const status = el('round-status')
    if (status.textContent !== text) status.textContent = text
    syncIslandSummary()
  }

  function clearIslandNotice() {
    clearTimeout(islandNoticeTimer)
    el('island-notice').hidden = true
    syncIslandSummary()
  }

  function showIslandNotice(message: string) {
    if (view !== 'studio' || studioMode === 'replay') {
      feedback(message)
      return
    }
    const notice = el('island-notice')
    notice.textContent = message
    notice.hidden = false
    syncIslandSummary()
    clearTimeout(islandNoticeTimer)
    islandNoticeTimer = window.setTimeout(clearIslandNotice, 3500)
  }

  function setChatOpen(open: boolean, opts: { focusInput?: boolean; restoreToggleFocus?: boolean; forPhase?: boolean } = {}) {
    const canOpen = open && view === 'studio' && studioMode !== 'replay' && !el('chat-island').hidden
    const panel = el('chat-panel')
    const island = el('chat-island')
    const toggle = button('chat-toggle')
    const controls = el('minigame-controls')
    if (canOpen) {
      studioLayout.closeDrawer(false)
      studioShortcuts.close()
      chatOpenedForPhase = opts.forPhase === true
      panel.hidden = false
      island.classList.add('is-open')
      if (controls.parentElement !== panel) el('island-full-summary').after(controls)
      toggle.setAttribute('aria-expanded', 'true')
      clearUnreadChat()
      danmaku.clear()
      studioLayout.positionChatPanel()
      renderMessages()
      const chatEl = el('messages')
      chatEl.scrollTop = chatEl.scrollHeight
      if (opts.focusInput) input('chat-input').focus({ preventScroll: true })
    } else {
      if (!panel.hidden) {
        voiceHold.release()
        const voiceOptions = el('voice-options') as HTMLDetailsElement
        voiceOptions.open = false
        el('island-danmaku').before(controls)
        studioLayout.positionChatPanel()
      }
      chatOpenedForPhase = false
      panel.hidden = true
      island.classList.remove('is-open')
      toggle.setAttribute('aria-expanded', 'false')
      if (opts.restoreToggleFocus && view === 'studio' && !island.hidden) {
        toggle.focus({ preventScroll: true })
      }
    }
  }

  function addLocalMessage(name: string, text: string, from: string) {
    const id = Date.now() + Math.random()
    const line: ChatLine = { id, from, name, text }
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
      for (let idx = 0; idx < exercise.rounds; idx++) {
        const row = document.createElement('li')
        const record = exercise.records[idx]
        const status = record ? soloRecordStatus(record)
          : idx === exercise.index ? (exercise.phase === 'drawing' ? '作画中' : '选题中') : '待开始'
        row.textContent = `第 ${idx + 1} 题 · ${status}`
        items.push(row)
      }
    } else {
      el('scoreboard-title').textContent = '画室状态'
      syncLocalStrokeCount()
      items.push(localStrokeCount)
    }
    players.replaceChildren(...items)
  }

  function playerScrollContainers(target: (typeof mainViews)[number]): HTMLElement[] {
    if (target === 'gallery' || target === 'reviews' || target === 'profile' || target === 'drafts') return [el(target)]
    if (target === 'lobby') return [...el('lobby').querySelectorAll<HTMLElement>('.lobby-stage, .lobby-float-col')]
    return []
  }

  function syncAudioScene() {
    audio.setScene(view === 'lobby' || view === 'settings' ? view
      : view === 'studio' && studioMode !== 'replay' ? 'studio' : 'silent')
  }

  function show(next: (typeof mainViews)[number]) {
    const changed = view !== next
    if (changed) {
      if (next !== 'studio') voiceHold.release()
      if (view === 'settings') voiceSettings.stop()
      toolPlugins.close()
      gamePlugins.close()
      aiSketch.close()
      personalAi.close()
      catPosts.close()
      if (view === 'drafts' || view === 'profile') draftLibrary.clearSelection(view)
      for (const area of playerScrollContainers(view)) playerScrollPositions.set(area, area.scrollTop)
      unloadThumbnails(el(view))
    }
    if (view === 'admin' && next !== 'admin') admin?.leave()
    if (view === 'settings' && next !== 'settings') appearance.cancelPreview()
    if (changed && next === 'settings') void appearance.refresh()
    if (view === 'lobby' && next !== 'lobby') publicStats.clear()
    if (view === 'profile' && next !== 'profile') profileStats.clear()
    if (view === 'reviews' && next !== 'reviews') minigames.hideHistory()
    if (view === 'drafts' && next !== 'drafts') recoveryPanel.reset()
    if (next !== 'studio') studioShortcuts.close()
    const keepingStudioForSettings = (view === 'studio' && next === 'settings') || (view === 'settings' && next === 'studio')
    if (next !== 'studio' && !keepingStudioForSettings) {
      endDraftPractice()
      const leave = dialog('leave-studio-dialog')
      if (leave.open) leave.close('')
      if (exercise && studioMode === 'solo') {
        painter.finishActiveStroke()
        captureExercise()
        exercise.choiceRequest?.abort()
      }
      if (exercise) {
        clearTimeout(soloSaveTimer)
        soloSaveTimer = 0
        clearSoloRecovery()
      }
      exercise = undefined
      el('round-reveal').hidden = true
      if (dialog('round-settings-dialog').open) dialog('round-settings-dialog').close()
      setChatOpen(false)
      danmaku.clear()
      clearIslandNotice()
      setHandTool(false)
      painter.setEnabled(false)
      closeConnection()
      replay.stop()
    }
    setNavigation(false)
    view = next
    renderSoloSaveStatus()
    if (next === 'lobby') ensureLobbyArt?.()
    personalAi.setSettingsVisible(next === 'settings')
    syncPersonalAiContext()
    syncRoomGamePlugins()
    syncAudioScene()
    document.body.classList.toggle('studio-open', next === 'studio')
    document.body.classList.toggle('studio-online', next === 'studio' && studioMode === 'online')
    for (const name of mainViews) el(name).hidden = name !== next
    if (changed && next === 'lobby') void publicStats.load()
    painter.setActive(next === 'studio')
    if (!thumbnailObserver) {
      for (const thumb of el(next).querySelectorAll<HTMLCanvasElement>('canvas.gallery-thumb')) thumbnailStates.get(thumb)?.load()
    }
    if (changed) {
      for (const area of playerScrollContainers(next)) {
        area.scrollTo({ top: playerScrollPositions.get(area) ?? 0, behavior: 'instant' })
      }
    }
    studioLayout.setStudioActive(next === 'studio', studioMode === 'replay')
    if (next !== 'studio') {
      const targetHash = serializeHashRoute(next as HashRoute)
      if (location.hash.toLowerCase() !== targetHash) {
        location.hash = targetHash
      }
    }
    window.scrollTo(0, 0)
    if (changed && next !== 'studio') {
      // 等 URL 锚点切换完成，再把键盘焦点放到新页面的标题。
      requestAnimationFrame(() => {
        if (view !== next || document.querySelector('dialog[open]')) return
        const page = el(next)
        const focused = document.activeElement
        if (focused !== page && page.contains(focused)) return
        const heading = page.querySelector('h1')
        if (heading) {
          heading.tabIndex = -1
          heading.focus({ preventScroll: true })
        }
      })
    }
    void updateWakeLock()
    updateKeepAliveAudio()
  }

  function setInvite(room?: string) {
    const address = new URL(location.href)
    if (room) address.searchParams.set('room', room)
    else address.searchParams.delete('room')
    history.replaceState(null, '', address)
  }

  function isPracticeOpen() {
    return studioMode === 'practice' && (view === 'studio' || (view === 'settings' && settingsReturn === 'studio'))
  }

  function endDraftPractice() {
    if (!draftPracticeTitle) return
    painter.finishActiveStroke()
    draftPracticeTitle = undefined
    draftSync.stop()
    draftCloudLocked = false
    drawingPointers.clear()
    canvasPointerActive = false
    if (originalPracticePaper) {
      painter.setPaperColor(originalPracticePaper)
      syncPaperControls()
    }
    originalPracticePaper = undefined
    draftPaper = undefined
  }

  function applyDraftBoard(draft: DraftDetail) {
    painter.accept({ type: 'board', marks: draft.marks })
    painter.setPaperColor(draft.paperColor)
    draftPaper = draft.paperColor
    el('room-title').textContent = draft.title
    syncPaperControls()
    syncLocalStrokeCount()
    syncUndoRedo()
  }

  function startDraftPractice(title: string, { draft, marks, background, recovered }: {
    draft?: DraftDetail; marks?: Mark[]; background?: string; recovered?: DraftRecovery
  } = {}) {
    setInvite()
    setupStudio('practice', title)
    originalPracticePaper = painter.getPaperColor()
    if (draft) applyDraftBoard(draft)
    if (recovered) {
      painter.accept({ type: 'board', marks: recovered.content.marks })
      painter.setPaperColor(recovered.content.paperColor)
      syncPaperControls()
      syncLocalStrokeCount()
      syncUndoRedo()
    }
    if (marks) {
      painter.loadBoard(marks)
      if (background === 'dark' || background === 'white') select('export-background').value = background
      syncUndoRedo(true)
    }
    draftPracticeTitle = title.slice(0, 60)
    draftPaper = painter.getPaperColor()
    draftSync.start(draftPracticeTitle, draft, recovered)
  }

  function warnUnsynced(event: BeforeUnloadEvent) {
    preserveBackgroundDraft()
    event.preventDefault()
    event.returnValue = ''
  }

  function preserveBackgroundDraft() {
    if (!draftPracticeTitle || !isPracticeOpen()) return
    if (canvasPointerActive) {
      // 移动端可能在手指仍接触画布时切到后台，没有后续抬笔事件。
      painter.finishActiveStroke()
      drawingPointers.clear()
      canvasPointerActive = false
      if (!pendingStudioExit && !dialog('leave-studio-dialog').open) draftSync.pause(false)
    }
    draftSync.persistLocal()
  }

  function renderDraftSync(status: DraftSyncState) {
    const labels = {
      idle: '', dirty: '云草稿待同步', syncing: '云草稿同步中…', synced: '已同步到云端',
      offline: '离线 · 等待云端同步', error: '云草稿同步失败', conflict: '云草稿有冲突',
    }
    const phase = status.phase === 'synced' && status.dirty ? 'dirty' : status.phase
    const text = status.missing ? '云端草稿已删除'
      : phase === 'error' && status.message ? `${labels.error} · ${status.message}` : labels[phase]
    const output = el('draft-sync-status')
    if (output.textContent !== text) output.textContent = text
    output.hidden = !text
    output.dataset.phase = phase
    const local = el('draft-local-status')
    const localText = status.local === 'saved' ? '已保存到本机' : status.local === 'error' ? '本机保存失败' : ''
    if (local.textContent !== localText) local.textContent = localText
    local.hidden = !localText
    local.dataset.phase = status.local ?? ''
    const action = button('draft-sync-action')
    action.hidden = status.phase !== 'error' && status.phase !== 'conflict'
    const actionLabel = status.phase === 'conflict' ? '处理冲突' : '重试同步'
    if (action.textContent !== actionLabel) action.textContent = actionLabel
    action.title = status.message ?? ''
    if (status.draft && draftPracticeTitle && el('room-title').textContent !== status.draft.title) el('room-title').textContent = status.draft.title
    if (status.dirty && status.local !== 'saved') window.addEventListener('beforeunload', warnUnsynced)
    else window.removeEventListener('beforeunload', warnUnsynced)
    if (dialog('leave-studio-dialog').open) syncDraftLeave(status)
  }

  function lobby(confirmed = false) {
    if (!confirmed && isPracticeOpen()) {
      requestStudioLeave(() => lobby(true))
      return
    }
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
    const artUrls = import.meta.glob('../../assets/*.webp', { query: '?url', import: 'default', eager: true }) as Record<string, string>
    const assets = Object.entries(artNames).flatMap(([name, credit]) => {
      const url = artUrls['../../assets/' + name + '.webp']
      return url ? [{ url, credit }] : []
    })
    const art = document.querySelector('.hero-art')!
    let index = Math.floor(Math.random() * assets.length)
    let requested = 0
    let started = false
    function swap() {
      started = true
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
        if (previous) window.setTimeout(() => previous.remove(), reducedMotion() ? 0 : 750 / appearance.animationSpeed())
      }).catch(() => undefined)
    }
    if (assets.length) {
      bind('art-credit', swap)
      ensureLobbyArt = () => { if (!started && !document.hidden) swap() }
      if (view === 'lobby' && (!location.hash || parseHashRoute(location.hash) === 'lobby')) ensureLobbyArt()
      document.addEventListener('visibilitychange', () => { if (view === 'lobby') ensureLobbyArt?.() })
      window.setInterval(() => {
        if (view === 'lobby' && !document.hidden && (!started || !reducedMotion())) swap()
      }, 45_000)
    }
  }

  const renderedRoomPages = new WeakMap<HTMLElement, string>()
  function renderRoomResults(list: HTMLElement, rooms: RoomSummary[]) {
    const signature = JSON.stringify(rooms)
    if (renderedRoomPages.get(list) === signature) return
    renderedRoomPages.set(list, signature)
    list.replaceChildren()
    for (const room of rooms) {
      const row = document.createElement('li')
      const caption = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = room.title
      const detail = document.createElement('small')
      const gameStatus = !isMinigame(room.mode) ? ''
        : room.inProgress ? ' · 进行中'
          : room.minigameEnabled === false ? ' · 游戏已停用' : ' · 等待开局'
      detail.textContent = `${modeLabels[room.mode]} · ${room.id} · ${room.count}/${room.capacity}${room.locked ? ' · 密码房' : ''}${gameStatus}`
      caption.append(title, detail)
      row.append(caption, makeButton('加入', () => {
        const join = form('join-form')
        const code = join.elements.namedItem('room') as HTMLInputElement
        const password = join.elements.namedItem('password') as HTMLInputElement
        code.value = room.id
        password.value = ''
        if (room.locked) openJoin(room.id)
        else if (dialog('join-dialog').open) join.requestSubmit()
        else requireUser(() => { void verifyAndJoin(room.id, '') })
      }, `加入 ${room.title}`))
      list.append(row)
    }
  }

  function renderRoomsPage(direction = 0) {
    const filtered = filterPublicRooms(publicRooms, roomsSearchQuery, roomsMode, roomsDirect)
    const paged = paginateRooms(filtered, roomsPage, roomsPageSize)
    roomsPage = paged.page
    const hasFilter = Boolean(roomsSearchQuery.trim() || roomsMode || roomsDirect)
    let status = hasFilter ? '没有匹配的在线画室' : '大厅暂无画室'
    if (roomsError) status = '画室列表加载失败，请重试'
    else if (roomsLoading || !roomsLoaded) status = '正在加载画室…'
    else if (paged.total) status = `共 ${paged.total} 间画室`

    for (const id of ['rooms', 'join-rooms']) {
      const list = el(id)
      const search = input(`${id}-search`)
      if (search.value !== roomsSearchQuery && !roomSearchComposition.has(search)) search.value = roomsSearchQuery
      select(`${id}-mode`).value = roomsMode
      input(`${id}-direct`).checked = roomsDirect
      button(`${id}-clear`).hidden = !hasFilter
      el(`${id}-status`).textContent = status
      el(`${id}-pagination`).hidden = paged.totalPages <= 1
      el(`${id}-page-info`).textContent = `${paged.page + 1} / ${paged.totalPages}`
      button(`${id}-prev`).disabled = paged.page <= 0
      button(`${id}-next`).disabled = paged.page + 1 >= paged.totalPages
      renderRoomResults(list, paged.items)
      if (direction && !reducedMotion()) {
        list.getAnimations().forEach(animation => animation.cancel())
        list.animate([
          { opacity: 0, transform: `translateX(${direction * 8}px)` },
          { opacity: 1, transform: 'translateX(0)' },
        ], { duration: 210 / appearance.animationSpeed(), easing: 'cubic-bezier(.22, .61, .36, 1)' })
      }
    }
    button('refresh-rooms').disabled = roomsLoading
    button('refresh-rooms').textContent = roomsError ? '重试' : '刷新'
    button('join-rooms-retry').hidden = !roomsError
  }

  async function loadRooms() {
    void refreshRoomCatalog()
    if (roomsLoading) return
    roomsLoading = true
    roomsError = false
    renderRoomsPage()
    try {
      const result = await api<{ rooms: RoomSummary[] }>('rooms')
      publicRooms = result.rooms
      roomsLoaded = true
    } catch {
      roomsError = true
    } finally {
      roomsLoading = false
      renderRoomsPage()
    }
  }

  function renderActivityShelf(activities: FeaturedActivity[]) {
    el('activity-shelf').hidden = activities.length === 0
    unloadThumbnails(el('activity-cards'), true)
    el('activity-cards').replaceChildren(...activities.map(activity => {
      const card = document.createElement('li')
      card.className = 'activity-card'
      const heading = document.createElement('h3')
      heading.textContent = activity.title
      const description = document.createElement('p')
      description.className = 'muted activity-description'
      description.textContent = activity.description
      const actions = document.createElement('div')
      actions.className = 'actions'
      if (activity.active) {
        actions.append(makeButton('按主题作画', () => {
          setInvite()
          setupStudio('practice', activity.title)
          studioActivity = activity
          el('room-mode').textContent = '主题活动'
          setRoundStatus(`主题 · ${activity.title}`)
        }, `为「${activity.title}」作画`))
      }
      actions.append(makeButton('查看活动作品', () => {
        galleryTab = 'filters'
        galleryActivityId = activity.id
        galleryTag = '全部'
        galleryPeriod = 'all'
        input('gallery-search').value = ''
        void showGallery(true).catch(showError)
      }, `查看「${activity.title}」作品`))
      card.append(heading)
      if (activity.description) card.append(description)
      card.append(actions)
      if (activity.awards.length) {
        const awardsHeading = document.createElement('h4')
        awardsHeading.textContent = '获奖画作'
        const awards = document.createElement('ul')
        awards.className = 'activity-awards'
        for (const work of activity.awards) {
          const item = document.createElement('li')
          const open = () => { void catPosts.open(work.id) }
          const thumb = work.hasImage ? postThumbnail(work.id, work.title, open) : cloudThumbnail(work.id, work.title, open, 240)
          const name = document.createElement('strong')
          name.textContent = work.award
          item.append(thumb, name, makeButton(work.title, open, `查看「${work.title}」`), makeAuthorButton(work.authorId, work.author ?? '画师'))
          awards.append(item)
        }
        card.append(awardsHeading, awards)
      }
      return card
    }))
  }

  function cloudThumbnail(id: number, title: string, open: () => void, width = 320) {
    const thumb = document.createElement('canvas')
    thumb.className = 'gallery-thumb'
    thumb.width = 0
    thumb.height = 0
    makeThumbAccessible(thumb, title, open)
    let pending: AbortController | undefined
    function load() {
      if (pending || thumb.width) return
      const request = new AbortController()
      pending = request
      void api<{ review: ReviewDetail }>('reviews/' + id, 'GET', undefined, request.signal).then(({ review }) => {
        if (request.signal.aborted) return
        thumb.width = width
        thumb.height = width * 3 / 4
        const ctx = thumb.getContext('2d', { willReadFrequently: true })
        if (ctx) renderMarksToCanvas(ctx, review.marks)
      }).catch(() => undefined).finally(() => {
        if (pending === request) pending = undefined
      })
    }
    thumbnailStates.set(thumb, {
      load,
      unload() {
        pending?.abort()
        pending = undefined
        if (thumb.width) thumb.width = thumb.height = 0
      },
    })
    if (thumbnailObserver) thumbnailObserver.observe(thumb)
    else load()
    return thumb
  }

  async function loadHome() {
    const result = await api<{ announcement: string; categories: string[]; featured: Review[]; activities: FeaturedActivity[]; historyRetentionDays: number }>('home')
    if (result.historyRetentionDays !== historyRetentionDays) {
      historyRetentionDays = result.historyRetentionDays
      if (view === 'reviews') reloadSavedReviews()
    }
    renderActivityShelf(result.activities)
    el('featured-shelf').hidden = !result.featured.length
    unloadThumbnails(el('featured-cards'), true)
    el('featured-cards').replaceChildren(...result.featured.slice(0, 6).map(review => {
      const item = document.createElement('li')
      item.className = 'featured-mini-card'
      const openFeatured = () => { void catPosts.open(review.id) }
      const thumb = review.hasImage ? postThumbnail(review.id, review.title, openFeatured) : cloudThumbnail(review.id, review.title, openFeatured)
      const btn = makeButton(review.title, openFeatured, '查看 ' + review.title)
      btn.className = 'quiet compact-btn'
      item.append(thumb, btn)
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
    toolPlugins.close()
    aiStudioVersion++
    personalAi.close()
    endDraftPractice()
    painter.setEnabled(false)
    closeConnection()
    replay.stop()
    studioMode = mode
    renderSoloSaveStatus()
    if (view !== 'studio') studioOriginHash = location.hash || '#lobby'
    painter.setViewportFit(mode === 'replay' ? 'contain' : 'cover')
    studioActivity = undefined
    setHandTool(false)
    finishedExercise = undefined
    activeMatchRecords = []
    activeMatchRecorded = new Set()
    state = null
    minigames.renderRoom()
    lines = new Map()
    unreadChat = 0
    renderUnreadChat()
    el('chat-voice-pill').hidden = true
    danmaku.clear()
    el('chat-island').hidden = false
    button('chat-toggle').disabled = mode === 'replay'
    setChatOpen(false)
    el('replay-grid').hidden = true
    el('replay-grid').replaceChildren()
    el('messages').replaceChildren()
    el('players').replaceChildren()
    renderClock(-1)
    el('round-overlay').hidden = true
    el('round-choices').hidden = true
    button('suggest-link').hidden = true
    el('round-results').hidden = true
    el('connection').hidden = true
    button('room-reconnect').hidden = true
    clearIslandNotice()
    el('room-title').textContent = title
    el('room-mode').textContent = mode === 'solo' ? '单人练习' : mode === 'practice' ? '自由绘画' : mode === 'replay' ? '画室复盘' : '多人画室'
    el('room-sidebar').hidden = mode === 'replay'
    el('studio-grid').classList.toggle('solo', mode === 'replay')
    button('invite').hidden = mode !== 'online'
    button('copy-invite').hidden = mode !== 'online'
    button('leave').setAttribute('aria-label', mode === 'replay' ? '返回' : '回大厅')
    button('leave').title = button('leave').getAttribute('aria-label')!
    button('room-settings').hidden = mode !== 'solo'
    renderVoteBanner(null)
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
    button('solo-next').hidden = true
    button('mobile-solo-next').hidden = true
    button('submit-gallery').hidden = !local
    button('export').hidden = mode === 'online' || mode === 'replay'
    painter.setLocal(local)
    select('export-background').value = 'paper'
    painter.resetView()
    painter.accept({ type: 'board', marks: [] })
    painter.setEnabled(mode === 'practice')
    if (mode !== 'replay' && user?.favoriteBrush) {
      applyFavoriteBrush(user.favoriteBrush)
    }
    updateTools(mode === 'practice', mode === 'practice')
    button('studio-layout-btn').hidden = mode === 'replay'
    button('studio-plugins').hidden = mode === 'replay'
    studioLayout.updateDrawerBadge({ hasVote: false, penColor: input('pen-color').value })
    syncSelfMuteState()
    show('studio')
    renderLocalSidebar()
    setRoundStatus(mode === 'practice' ? '在画布上开始作画'
      : mode === 'replay' ? '正在回放' : mode === 'solo' ? '准备开始练习' : '正在加入画室')
  }

  function updateTools(canDraw: boolean, canClear: boolean) {
    studioCanDraw = canDraw
    syncPersonalAiContext()
    toolPlugins.updateContext()
    drawingTools.setEnabled(canDraw)
    studioShortcuts.setEnabled(canDraw)
    for (const id of ['pen-color', 'pick']) {
      el<HTMLButtonElement | HTMLInputElement>(id).disabled = !canDraw
    }
    syncUndoRedo(canDraw)
    button('clear').disabled = !canClear
  }

  function syncPersonalAiContext() {
    el('studio-personal-ai').hidden = !(view === 'studio' && personalAiContext())
    personalAi.updateContext()
  }

  function joinRoom(room: string, password: string, resuming = false) {
    setupStudio('online', room)
    setInvite(room)
    const connection: RoomConnection = { room, playerId: user?.id, password, resuming, joined: false, retries: 0, lastAudioMessage: 0 }
    roomConnection = connection
    connect(connection)
  }

  function syncRoomGamePlugins() {
    const room = roomConnection
    const selfId = user?.id
    const current = state?.room.id === room?.room ? state : undefined
    if (!room || !selfId || room.playerId !== selfId || (current && isMinigame(current.room.mode))) {
      roomGamePlugins.update(undefined)
      return
    }
    roomGamePlugins.update({
      roomId: room.room,
      selfId,
      hostId: current?.host,
      members: current?.players ?? [],
      connected: room.joined,
      visible: view === 'studio' && studioMode === 'online',
      canControlGame: user?.role !== 'guest',
      canInvite: current?.phase === 'lobby' || current?.phase === 'finished',
    })
  }

  function connectionStatus(message: string, retryAvailable = false) {
    const online = !message
    syncRoomGamePlugins()
    toolPlugins.updateContext()
    for (const id of ['hint', 'flower', 'skip', 'restart', 'vote-reroll', 'vote-end', 'vote-follow', 'toggle-host-draw', 'room-settings', 'save-review', 'phase-start']) {
      button(id).disabled = !online
    }
    const connection = el('connection')
    connection.textContent = message
    connection.hidden = !message || studioMode === 'replay'
    button('room-reconnect').hidden = !retryAvailable
    syncIslandSummary()
    if (!online && studioMode === 'online') minigames.renderRoom(state ?? undefined, false)
    if (message) danmaku.clear()
    if (retryAvailable && !isChatOpen() && !studioLayout.isEditingLayout()) setChatOpen(true, { forPhase: true })
    syncSelfMuteState()
  }

  function suspendRoom(connection: RoomConnection) {
    connection.joined = false
    voiceClient.leave()
    voiceClient.updateMembers([])
    painter.setEnabled(false)
    updateTools(false, false)
  }

  function retryRoom(connection: RoomConnection) {
    if (navigator.onLine === false) {
      connectionStatus('网络已断开，恢复后自动重连…', true)
      return
    }
    if (connection.retries >= 7) {
      connectionStatus('连接失败', true)
      return
    }
    connectionStatus('连接已中断，正在重连…')
    const retryIn = Math.min(500 * 2 ** connection.retries++, 6000)
    connection.timer = window.setTimeout(() => connect(connection), retryIn)
  }

  async function connect(connection: RoomConnection) {
    if (roomConnection !== connection || connection.requestingProof) return
    if (connection.socket?.readyState === WebSocket.OPEN || connection.socket?.readyState === WebSocket.CONNECTING) return
    clearTimeout(connection.timer)
    connection.timer = undefined
    if (navigator.onLine === false) {
      connectionStatus('网络已断开，恢复后自动重连…', true)
      return
    }
    connection.joined = false
    connectionStatus(connection.retries ? '连接已中断，正在重连…' : '正在连接画室…')
    connection.requestingProof = true
    let proof: string | null = null
    try {
      ;({ proof } = await api<{ proof: string | null }>('ws-proof', 'POST', {}, AbortSignal.timeout(5000)))
    } catch {
      if (roomConnection === connection) retryRoom(connection)
      return
    } finally {
      connection.requestingProof = false
    }
    if (roomConnection !== connection) return
    if (!navigator.onLine) { retryRoom(connection); return }
    let rejected = false
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${scheme}//${location.host}/ws`, proof ?? [])
    connection.socket = socket
    const current = () => roomConnection === connection && connection.socket === socket
    const joinDeadline = window.setTimeout(() => {
      if (current() && !connection.joined) socket.close(4000, 'join timeout')
    }, 9000)
    socket.addEventListener('open', () => {
      if (!current()) return
      lines.clear()
      renderMessages()
      socket.send(JSON.stringify({
        type: 'join', room: connection.room, password: connection.password,
        resume: connection.resuming ? connection.playerId : undefined,
      }))
    })
    socket.addEventListener('message', message => {
      if (!current()) return
      const event = JSON.parse(String(message.data)) as RoomEvent
      if (event.type === 'guess-feedback') {
        showIslandNotice(event.feedback === 'close'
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
        if (event.scope === 'room-game-plugin' && roomGamePlugins.reject(event.message)) return
        if (event.scope === 'ai' && personalAi.reject(event.message)) return
        if (dialog('round-settings-dialog').open) el('round-settings-status').textContent = event.message
        else showIslandNotice(event.message)
        return
      }
      if (event.type === 'ai-applied') {
        personalAi.accept(event.previewId)
        return
      }
      if (event.type === 'room-game-plugin') {
        syncRoomGamePlugins()
        roomGamePlugins.accept(event.game)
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
        if (isSelfRoomMuted() && (voiceClient.isJoined() || voiceClient.getState().joining) && !voiceClient.isMuted()) {
          voiceClient.setMuted(true)
        }
        syncSelfMuteState()
        return
      }
      if (event.type === 'voice-signal') {
        if (!privateMinigameStage(state)) void voiceClient.handleSignal(event.from, event.signal)
        return
      }
      if (event.type === 'state') {
        const liveUpdate = connection.joined
        if (!connection.joined) {
          connection.joined = true
          clearTimeout(joinDeadline)
          connection.resuming = true
          connection.password = ''
          rememberRoom(connection.room, connection.playerId)
        }
        connection.retries = 0
        connectionStatus('')
        voiceClient.updateMembers(event.state.voice ?? [])
        if (replay.isInMatchReplay() && event.state.phase === 'finished') return
        if (replay.isInMatchReplay()) replay.finishMatchReplay(false)
        updateState(event.state, liveUpdate)
      } else if (event.type === 'message') {
        const { line } = event
        if (connection.joined && studioMode === 'online' && line.from === null && line.cue && line.id > connection.lastAudioMessage) {
          audio.play(line.cue)
        }
        connection.lastAudioMessage = Math.max(connection.lastAudioMessage, line.id)
        if (connection.joined && view === 'studio' && studioMode === 'online' && !privateMinigameStage(state) &&
          !lines.has(line.id) && line.from && !blocked.has(line.from) && !isChatFocused()) {
          if (line.from !== user?.id) unreadChat++
          danmaku.push(line)
        }
        if (connection.joined && studioMode === 'online' && line.from === null) {
          const sysText = line.text
          if (!isSelfMuteSystemNotice(sysText, user?.name)) showIslandNotice(sysText)
        }
        lines.set(line.id, line)
        if (lines.size > 40) lines.delete(lines.keys().next().value!)
        renderMessages()
      } else if (replay.isInMatchReplay() && event.type === 'board') {
        replay.setMatchReplayBoard(event.marks)
      } else if (isBoardEvent(event)) {
        painter.accept(event)
      }
    })
    socket.addEventListener('close', event => {
      clearTimeout(joinDeadline)
      if (!current() || rejected) return
      suspendRoom(connection)
      if (event.code === 4001 || event.code === 4003) {
        lobby()
        feedback(event.code === 4001 ? '此身份已在另一页面接管画室' : '当前画室连接已结束')
        return
      }
      retryRoom(connection)
    })
  }

  bind('room-reconnect', () => {
    const connection = roomConnection
    if (!connection || connection.joined) return
    connection.retries = 0
    connect(connection)
  })
  window.addEventListener('online', () => {
    const connection = roomConnection
    if (!connection || connection.joined) return
    connection.retries = 0
    connect(connection)
  })
  window.addEventListener('offline', () => {
    const connection = roomConnection
    if (!connection) return
    clearTimeout(connection.timer)
    const socket = connection.socket
    connection.socket = undefined
    socket?.close()
    suspendRoom(connection)
    connectionStatus('网络已断开，恢复后自动重连…', true)
  })

  function renderMessages() {
    renderUnreadChat()
    if (!isChatOpen()) return
    const chat = el('messages')
    const following = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 35
    const previousScroll = chat.scrollTop
    const visible = [...lines.values()].filter(line => !line.from || !blocked.has(line.from))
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

  function updateState(next: RoomState, liveUpdate = false) {
    const prevRoomId = state?.room.id
    const miniMode = isMinigame(next.room.mode)
    const stagePrivate = privateMinigameStage(next)
    const phaseChanged = prevRoomId !== next.room.id || state?.phase !== next.phase ||
      state?.round !== next.round || state?.host !== next.host || state?.minigame?.stepId !== next.minigame?.stepId
    if (phaseChanged) clearIslandNotice()
    const prevSelfMuted = isPlayerMuted(getSelfPlayer(state, user?.id))
    const cue = liveUpdate ? roomTransitionCue(state, next) : undefined
    if (cue) audio.play(cue)
    if (next.round === 1 && (next.phase === 'choosing' || next.phase === 'drawing') &&
      (state?.phase === 'finished' || (state?.phase === 'reveal' && state.round >= 1))) {
      activeMatchRecords = []
      activeMatchRecorded = new Set()
    }
    if (!miniMode && next.phase === 'reveal' && !activeMatchRecorded.has(next.round)) {
      activeMatchRecorded.add(next.round)
      const marks = painter.snapshot()
      if (marks.length) activeMatchRecords.push({
        answer: next.prompt, marks, painter: next.players.find(player => player.id === next.artist)?.name,
      })
    }
    if (next.room.mode === 'guess' && next.phase === 'finished' && state?.phase !== 'finished' && activeMatchRecords.length) {
      const records = activeMatchRecords.slice()
      void import('./local-boards.js').then(module => {
        if (module.saveLocalReviewSession(next.room.title, records, historyRetentionDays)) reloadSavedReviews()
      }).catch(showError)
    }
    state = next
    syncRoomGamePlugins()
    if (stagePrivate) {
      if (voiceClient.isJoined() || voiceClient.getState().joining) voiceClient.leave()
      danmaku.clear()
    }
    el('scoreboard-title').textContent = '记分板'
    el('room-title').textContent = next.room.title
    el('room-mode').textContent = [
      modeLabels[next.room.mode],
      next.room.id,
      next.room.visibility === 'invite' ? '仅邀请' : '',
      next.room.mode === 'guess' && next.artistOrder === 'host' ? '固定房主出画' : '',
    ].filter(Boolean).join(' · ')
    button('room-settings').hidden = false
    button('copy-invite').hidden = false
    painter.setViewportFit(next.minigame?.task === 'guess' ? 'contain' : 'cover')
    painter.setEnabled(next.canDraw)
    const canClearBoard = isMinigame(next.room.mode) ? bundledGamePlugins[next.room.mode].canClearBoard
      : next.host === user?.id || next.artist === user?.id
    updateTools(next.canDraw, next.canDraw && canClearBoard)
    button('export').hidden = (miniMode && next.minigame?.phase !== 'finished') ||
      (next.room.mode === 'guess' && !['reveal', 'finished'].includes(next.phase))
    button('submit-gallery').hidden = miniMode || !next.canDraw
    button('save-review').hidden = miniMode || next.room.mode === 'guess' || !next.canDraw
    button('toggle-host-draw').hidden = miniMode || next.room.mode === 'guess' || next.host !== user?.id
    button('toggle-host-draw').textContent = next.room.mode === 'host' ? '开放共画' : '仅房主画'
    button('hint').hidden = !isGuessRoomMode(next.room.mode) || next.hints === 'off' || next.phase !== 'drawing'
    button('flower').hidden = miniMode || next.phase !== 'drawing' || !next.artist || next.artist === user?.id

    const voteVis = roomRoundActions(next)
    const skipBtn = button('skip')
    skipBtn.textContent = roundActionLabel(next, 'skip')
    skipBtn.hidden = !voteVis.skip
    skipBtn.classList.toggle('is-voted', voteVis.skipVoted)
    skipBtn.setAttribute('aria-pressed', String(voteVis.skipVoted))

    const rerollBtn = button('vote-reroll')
    rerollBtn.textContent = roundActionLabel(next, 'reroll')
    rerollBtn.hidden = !voteVis.reroll
    rerollBtn.classList.toggle('is-voted', voteVis.rerollVoted)
    rerollBtn.setAttribute('aria-pressed', String(voteVis.rerollVoted))

    const endBtn = button('vote-end')
    endBtn.textContent = roundActionLabel(next, 'end')
    endBtn.hidden = !voteVis.end
    endBtn.classList.toggle('is-voted', voteVis.endVoted)
    endBtn.setAttribute('aria-pressed', String(voteVis.endVoted))

    const restartBtn = button('restart')
    restartBtn.textContent = roundActionLabel(next, 'restart')
    restartBtn.hidden = !voteVis.restart
    restartBtn.classList.toggle('is-voted', voteVis.restartVoted)
    restartBtn.setAttribute('aria-pressed', String(voteVis.restartVoted))

    renderVoteBanner(next)

    const nextSelfMuted = isPlayerMuted(getSelfPlayer(next, user?.id))
    if (nextSelfMuted && (voiceClient.isJoined() || voiceClient.getState().joining) && !voiceClient.isMuted()) {
      voiceClient.setMuted(true)
    }
    syncSelfMuteState()
    if (prevRoomId === next.room.id) {
      if (!prevSelfMuted && nextSelfMuted) {
        showIslandNotice('你已被禁言，暂时无法发言或开麦')
      } else if (prevSelfMuted && !nextSelfMuted) {
        showIslandNotice('你的禁言已解除')
      }
    } else if (nextSelfMuted) {
      showIslandNotice('你已被禁言，暂时无法发言或开麦')
    }

    setRoundStatus(minigameRoomStatus(next, user?.id) ?? (next.room.mode !== 'guess' ? (next.canDraw ? '用画笔开始创作' : '正在观看房主作画') :
      next.phase === 'lobby' ? '等待房主开始游戏' :
        next.phase === 'choosing' ? (next.choices ? '从候选题中选一个' : '画师正在选题') :
        next.phase === 'drawing' ? `第 ${next.round}/${next.rounds} 轮 · ${next.prompt ? '题目：' + next.prompt : '从聊天框猜答案'}` :
          next.phase === 'reveal' ? `答案：${next.prompt ?? ''}` : '对局结束'))
    renderRoomPhase(next)
    minigames.renderRoom(next, isOnlineRoomJoined())
    if (miniMode) studioLayout.positionChatPanel()
    if (dialog('round-settings-dialog').open) renderRoundSettingsPlayers()
    if (!miniMode && next.phase === 'reveal' && next.prompt && next.deadline && next.deadline > Date.now()) {
      const correctPlayers = next.reveal?.correctPlayers ?? next.players.filter(player => player.guessed)
      showRoundReveal('第 ' + next.round + '/' + next.rounds + ' 轮', next.reveal?.answer ?? next.prompt,
        correctPlayers.length ? '答对玩家：' + correctPlayers.map(player => player.name).join('、') : '本轮无人答对')
    } else {
      el('round-reveal').hidden = true
    }
    if (phaseChanged) {
      if (next.phase === 'drawing' && chatOpenedForPhase && !studioLayout.getChatPinned()) {
        setChatOpen(false)
      } else if (hasMinigameRuntime(next.room.mode, 'guess') && next.minigame?.phase === 'finished' && !studioLayout.isEditingLayout()) {
        setChatOpen(true, { forPhase: true })
      } else if (next.room.mode === 'guess' && !isChatOpen() && !studioLayout.isEditingLayout() &&
        ((next.phase === 'lobby' && next.host === user?.id) ||
          (next.phase === 'choosing' && next.choices?.length) ||
          next.phase === 'reveal' || next.phase === 'finished')) {
        setChatOpen(true, { forPhase: true })
      }
    }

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
      const suffix = `${role ? `（${role}）` : ''}${isGuessRoomMode(next.room.mode) ? ` · ${player.score} 分` : ''}`
      if (suffix) description.append(document.createTextNode(suffix))
      row.append(description)
      if (user?.id !== player.id) {
        const controls = document.createElement('span')
        controls.className = 'player-row-controls'

        const block = makeButton(blocked.has(player.id) ? '取消屏蔽' : '屏蔽', () => {
          if (!blocked.delete(player.id)) {
            blocked.add(player.id)
            danmaku.removeAuthor(player.id)
          }
          renderMessages()
          updateState(next)
        }, `切换屏蔽 ${player.name}`)
        const actions = document.createElement('details')
        actions.className = 'player-actions'
        const summary = document.createElement('summary')
        summary.textContent = '⋯'
        summary.setAttribute('aria-label', player.name + '的操作')
        actions.append(summary, block)
        actions.append(makeButton('对局设置', openRoundSettings, '对局设置'))
        controls.append(actions)
        row.append(controls)
      }
      players.append(row)
    }
    updateClock(liveUpdate)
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
    el('phase-heading').textContent = lobbyPhase ? '等待大厅' : choosing ? '选词' : reveal ? '本轮结束' : '最终排名'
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
      send({ type: 'choose', index, choiceSetId: next.choiceSetId })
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
  let lastClockTotal = -1
  let lastCountdown = ''

  function renderClock(seconds: number, total = 0) {
    if (seconds === lastClock && total === lastClockTotal) return
    lastClock = seconds
    lastClockTotal = total
    const clock = el('clock')
    if (clock.hidden !== (seconds < 0)) clock.hidden = seconds < 0
    const text = seconds < 0 ? '' : `${seconds} 秒`
    if (clock.textContent !== text) clock.textContent = text
    clock.classList.toggle('urgent', seconds >= 0 && seconds <= 10)
    showProgress(Math.max(0, seconds), total)
  }

  function playCountdown(stage: string, seconds: number, audible: boolean) {
    if (seconds <= 0 || seconds > 5) return
    const key = `${stage}:${seconds}`
    if (lastCountdown === key) return
    lastCountdown = key
    if (audible) audio.play('countdown')
  }

  function updateClock(audible = true) {
    if (view !== 'studio' || studioMode === 'replay') return
    if (studioMode === 'solo' && exercise) {
      if (exercise.phase === 'finished') { renderClock(-1); return }
      if (!exercise.deadline) { renderClock(-1); return }
      const seconds = Math.max(0, Math.ceil((exercise.deadline - Date.now()) / 1000))
      if (exercise.phase === 'drawing') playCountdown(`solo:${exercise.deadline}`, seconds, audible)
      renderClock(seconds, exercise.phase === 'drawing' ? exercise.roundSeconds : 5)
      if (seconds === 0) {
        if (exercise.phase === 'choosing') void loadExerciseChoices(exercise)
        else if (exercise.phase === 'drawing') nextExercise()
        else advanceExercise()
      }
      return
    }
    if (!state?.deadline) { renderClock(-1); return }
    const seconds = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000))
    const canPlay = audible && Boolean(roomConnection?.joined)
    if (state.minigame) {
      const { mode, phase, stepId } = state.minigame
      const active = phase === 'drawing' || phase === 'guessing'
      if (active) playCountdown(`${state.room.id}:${stepId}:${state.deadline}`, seconds, canPlay)
      const rules = bundledGamePlugins[mode]
      const duration = phase === 'drawing' ? rules.drawingSeconds : phase === 'guessing' && 'guessSeconds' in rules ? rules.guessSeconds : 0
      renderClock(seconds, duration)
      return
    }
    if (state.phase === 'reveal' && seconds === 0) el('round-reveal').hidden = true
    if (state.phase === 'drawing') playCountdown(`${state.room.id}:${state.round}:${state.deadline}`, seconds, canPlay)
    renderClock(seconds, state.phase === 'drawing' ? state.drawSeconds ?? 75 : 0)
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
        makeButton(work.hasImage ? '查看' : '播放', () => {
          dialog('author-dialog').close()
          if (work.hasImage) void catPosts.open(work.id)
          else void replay.openCloud(work.id, resolveReplayOrigin()).catch(showError)
        }),
      )
      if (!work.hasImage) acts.append(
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
  const resetFields = el<HTMLFieldSetElement>('password-reset-fields')
  const resetEmail = form('password-reset-form').elements.namedItem('email') as HTMLInputElement
  function resetPasswordStep() {
    resetFields.disabled = resetFields.hidden = true
    resetEmail.readOnly = false
    button('password-reset-send').hidden = false
    button('password-reset-save').hidden = true
    button('password-reset-restart').hidden = true
    el('password-reset-status').textContent = ''
  }
  bind('forgot-password', () => {
    form('password-reset-form').reset()
    resetPasswordStep()
    dialog('password-reset-dialog').showModal()
  })
  bind('password-reset-restart', () => {
    const email = resetEmail.value
    form('password-reset-form').reset()
    resetEmail.value = email
    resetPasswordStep()
    resetEmail.focus()
  })
  submit('password-reset-form', async fields => {
    const values = Object.fromEntries(fields)
    const status = el('password-reset-status')
    try {
      if (resetFields.disabled) {
        await api('auth/request-password-reset', 'POST', { email: values.email })
        status.textContent = '如果邮箱已验证，验证码会寄到那里。'
        resetFields.disabled = resetFields.hidden = false
        resetEmail.readOnly = true
        button('password-reset-send').hidden = true
        button('password-reset-save').hidden = false
        button('password-reset-restart').hidden = false
        resetFields.querySelector('input')?.focus()
        return
      }
      await api('auth/reset-password', 'POST', values)
      form('password-reset-form').reset()
      dialog('password-reset-dialog').close()
      ;(form('account-form').elements.namedItem('password') as HTMLInputElement).value = ''
      const loginStatus = el('account-reset-status')
      loginStatus.textContent = '密码已重置，请用新密码登录。'
      loginStatus.hidden = false
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '操作失败，请重试'
    }
  })

  submit('account-form', async fields => {
    const kind = form('account-form').dataset.kind
    const values = Object.fromEntries(fields) as Record<string, string>
    if (kind === 'guest' && !String(values.name ?? '').trim()) {
      values.name = '游客' + Array.from(crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, '0')).join('')
    }
    if (kind !== 'login' && !String(values.name ?? '').trim()) throw new Error('请输入昵称')
    let result: { user: User }
    try {
      result = await api<{ user: User }>('auth/' + kind, 'POST', values)
    } catch (error) {
      if (!(error instanceof AccountBannedLoginError)) throw error
      const password = form('account-form').elements.namedItem('password') as HTMLInputElement
      password.value = ''
      showAccountBanDialog(error.ban)
      return
    }
    updateUser(result.user)
    accountChanges?.postMessage(null)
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
    accountChanges?.postMessage(null)
    dialog('account-dialog').close()
    lobby()
  })
  bind('lobby-link', lobby)
  el('home-link').addEventListener('click', event => { event.preventDefault(); lobby() })

  function syncGalleryFilterButtons() {
    const hasFilter = galleryTag !== '全部' || input('gallery-search').value.trim() || gallerySort !== 'latest' || galleryPeriod !== 'all' || galleryActivityId !== null
    button('gallery-clear-filters').hidden = !hasFilter
  }

  function galleryListQuery(offset = 0) {
    const filtering = galleryTab === 'filters'
    return buildGalleryQuery({
      sort: galleryTab === 'recommended' ? 'recommended' : filtering && gallerySort !== 'latest' ? gallerySort : 'published',
      tag: filtering ? galleryTag : '全部',
      q: filtering ? input('gallery-search').value : '',
      offset,
      period: filtering ? galleryPeriod : 'all',
      periodBasis: 'published',
      activityId: filtering ? galleryActivityId : null,
      limit: 24,
    })
  }

  async function openGallery(restore = false) {
    if (view !== 'gallery') show('gallery')
    setInvite()
    if (!restore || gallerySnapshot !== galleryListQuery()) await showGallery()
  }

  function renderGalleryCard(item: Review): HTMLElement {
    const card = document.createElement('article')
    card.className = 'gallery-card'
    const openWork = () => { void catPosts.open(item.id) }
    const thumb = item.hasImage ? postThumbnail(item.id, item.title, openWork) : cloudThumbnail(item.id, item.title, openWork, 480)

    const title = document.createElement('h3')
    const titleButton = makeButton(item.title, openWork)
    titleButton.className = 'quiet'
    title.append(titleButton)

    const metaRow = document.createElement('div')
    metaRow.className = 'gallery-meta-row'
    const authorBtn = makeAuthorButton(item.authorId, item.author ?? '画师')
    const metaRight = document.createElement('small')
    metaRight.textContent = `${postDate(item.publishedAt ?? item.createdAt)} · ${item.views ?? 0} 次浏览`
    metaRow.append(authorBtn, metaRight)

    const tagRow = document.createElement('div')
    tagRow.className = 'gallery-card-tags'
    for (const t of item.tags ?? []) {
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = t
      tagRow.append(chip)
    }
    if (item.activityId && item.activityTitle) {
      const activity = makeButton(item.activityTitle, () => {
        galleryTab = 'filters'
        galleryActivityId = item.activityId ?? null
        void showGallery(true).catch(showError)
      }, `筛选「${item.activityTitle}」活动作品`)
      activity.className = 'quiet compact-btn'
      tagRow.append(activity)
    }
    if (item.activityAward) {
      const award = document.createElement('span')
      award.className = 'tag-chip activity-award'
      award.textContent = item.activityAward
      tagRow.append(award)
    }

    const likeBtn = makeButton(`${item.liked ? '♥' : '♡'} ${item.likes ?? 0}`, () => {
      likeBtn.disabled = true
      void api<{ likes: number; liked: boolean }>(`reviews/${item.id}/like`, 'POST', {}).then(res => {
        syncGalleryLikeState(item.id, res.liked, res.likes)
      }).catch(showError).finally(() => { likeBtn.disabled = false })
    }, `为「${item.title}」点赞`)
    likeBtn.className = item.liked ? 'quiet compact-btn is-liked' : 'quiet compact-btn'
    likeBtn.setAttribute('aria-pressed', String(Boolean(item.liked)))
    galleryLikeButtons.set(item.id, likeBtn)

    const actions = document.createElement('div')
    actions.className = 'actions'
    actions.append(likeBtn)

    card.append(thumb, title, metaRow)
    if (item.body) {
      const excerpt = document.createElement('p')
      excerpt.className = 'cat-post-card-excerpt'
      excerpt.textContent = item.body.slice(0, 240)
      card.append(excerpt)
    }
    if (tagRow.childElementCount) card.append(tagRow)
    card.append(actions)
    return card
  }

  async function showGallery(reset = true) {
    const snapshot = galleryListQuery()
    if (!reset && gallerySnapshot !== snapshot) reset = true
    if (!reset && galleryLoading) return
    if (view !== 'gallery') show('gallery')
    setInvite()
    el('gallery-filters').hidden = galleryTab !== 'filters'
    for (const tab of el('gallery').querySelectorAll<HTMLButtonElement>('[data-cat-post-tab]')) {
      tab.setAttribute('aria-pressed', String(tab.dataset.catPostTab === galleryTab))
    }
    syncGalleryFilterButtons()

    for (const tag of el('gallery-tags').querySelectorAll('button')) {
      const selected = tag.textContent === galleryTag
      tag.className = selected ? 'primary compact-btn' : 'quiet compact-btn'
      tag.setAttribute('aria-pressed', String(selected))
    }

    const sortEl = select('gallery-sort')
    sortEl.value = gallerySort
    select('gallery-period').value = galleryPeriod
    const activityEl = select('gallery-activity')
    activityEl.value = String(galleryActivityId ?? '')

    const list = el('gallery-list')
    const count = el('gallery-count')
    const more = button('gallery-load-more')
    const retry = button('gallery-retry')
    if (reset) {
      gallerySnapshot = undefined
      galleryOffset = 0
      galleryLikeButtons.clear()
      unloadThumbnails(list, true)
      list.replaceChildren()
      more.hidden = true
    }
    list.setAttribute('aria-busy', 'true')
    count.textContent = reset ? '正在加载精选画作…' : '正在加载更多画作…'
    retry.hidden = true
    more.disabled = true
    galleryLoading = true
    const generation = ++galleryRequest

    try {
      const [{ reviews, total, hasMore }, catalog] = await Promise.all([
        api<{ reviews: Review[]; total: number; hasMore: boolean }>(galleryListQuery(galleryOffset)),
        reset ? api<{ activities: DrawingActivity[] }>('activities') : Promise.resolve(undefined),
      ])
      if (generation !== galleryRequest) return
      if (catalog) {
        activityEl.replaceChildren(
          new Option('全部活动', ''),
          ...catalog.activities.map(activity => new Option(activity.title, String(activity.id))),
        )
        if (galleryActivityId !== null && !catalog.activities.some(activity => activity.id === galleryActivityId)) {
          galleryActivityId = null
          activityEl.value = ''
          if (view === 'gallery') return await showGallery()
          return
        }
        activityEl.value = String(galleryActivityId ?? '')
      }

      list.append(...reviews.filter(review => !galleryLikeButtons.has(review.id)).map(renderGalleryCard))
      galleryOffset += reviews.length
      gallerySnapshot = snapshot
      count.textContent = galleryOffset
        ? `已加载 ${list.childElementCount} / ${total} 幅画作`
        : button('gallery-clear-filters').hidden ? '暂无精选画作' : '暂无符合当前筛选条件的画作'
      more.hidden = !hasMore
    } catch {
      if (generation !== galleryRequest) return
      galleryRetryReset = reset
      count.textContent = reset ? '精选画作加载失败，请重试' : '更多画作加载失败，请重试'
      more.hidden = true
      retry.hidden = false
    } finally {
      if (generation === galleryRequest) {
        galleryLoading = false
        more.disabled = false
        list.setAttribute('aria-busy', 'false')
      }
    }
  }

  for (const tab of el('gallery').querySelectorAll<HTMLButtonElement>('[data-cat-post-tab]')) {
    tab.addEventListener('click', () => {
      const next = tab.dataset.catPostTab
      if ((next !== 'recommended' && next !== 'latest' && next !== 'filters') || next === galleryTab) return
      cancelGallerySearch()
      galleryTab = next
      void showGallery()
    })
  }

  el('gallery-tags').append(...['全部', ...galleryTags].map(tag => makeButton(tag, () => {
    cancelGallerySearch()
    galleryTag = tag
    void showGallery()
  })))
  select('gallery-sort').addEventListener('change', () => {
    cancelGallerySearch()
    gallerySort = select('gallery-sort').value as 'latest' | 'likes' | 'views'
    void showGallery(true).catch(showError)
  })
  select('gallery-period').addEventListener('change', () => {
    cancelGallerySearch()
    galleryPeriod = select('gallery-period').value as GalleryPeriod
    void showGallery(true).catch(showError)
  })
  select('gallery-activity').addEventListener('change', () => {
    cancelGallerySearch()
    galleryActivityId = Number(select('gallery-activity').value) || null
    void showGallery(true).catch(showError)
  })
  const cancelGallerySearch = watchListSearch(input('gallery-search'), () => {
    if (view === 'gallery') void showGallery()
  })
  bind('gallery-clear-filters', () => {
    cancelGallerySearch()
    galleryTag = '全部'
    gallerySort = 'latest'
    galleryPeriod = 'all'
    galleryActivityId = null
    input('gallery-search').value = ''
    input('gallery-search').focus({ preventScroll: true })
    return showGallery()
  })
  bind('gallery-load-more', () => showGallery(false))
  bind('gallery-retry', () => showGallery(galleryRetryReset))

  function renderProfileWork(item: Review) {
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
    if (formalAccount()) titleRow.append(draftLibrary.reviewCheckbox(item.id, item.title))
    titleRow.append(title, badge)

    const sub = document.createElement('small')
    sub.textContent = [
      new Date(item.createdAt).toLocaleDateString('zh-CN'),
      item.answer ? `题目：${item.answer}` : '自由绘画',
      `♥ ${item.likes ?? 0} · 👁 ${item.views ?? 0}`,
      ...(item.favorite ? ['已收藏'] : []),
      ...(formalAccount() && item.categoryId !== undefined ? [draftLibrary.categoryName(item.categoryId)] : []),
    ].join(' · ')
    info.append(titleRow, sub)

    const acts = document.createElement('div')
    acts.className = 'actions'
    if (item.hasImage) acts.append(makeButton('查看', () => { void catPosts.open(item.id) }))
    else acts.append(
      makeButton('回放', () => { void replay.openCloud(item.id, 'profile').catch(showError) }),
      makeButton('PNG', () => {
        void downloadCloudReview(item.id, 'png').catch(showError)
      }),
      makeButton('继续创作', () => {
        void api<{ review: ReviewDetail }>('reviews/' + item.id).then(({ review }) => {
          startRemix(review.title, review.marks)
        }).catch(showError)
      }),
    )
    if (formalAccount() && item.categoryId !== undefined) {
      acts.append(makeButton('移动分类', () => { void draftLibrary.editReview(item.id, item.categoryId ?? null) }, `移动「${item.title}」的分类`))
    }
    if (!item.featured && !item.favorite) {
      acts.append(makeButton('撤回', () => {
        if (!window.confirm(`确认删除作品「${item.title}」？删除后不可恢复。`)) return
        void api('reviews/' + item.id, 'DELETE').then(() => {
          feedback('作品已删除')
          replay.invalidateReviews()
          return loadProfileWorks()
        }).catch(showError)
      }))
    }
    row.append(info, acts)
    return row
  }

  function profileWorksQuery(offset = 0) {
    const query = new URLSearchParams('mine=1')
    const status = select('profile-works-status').value
    const category = formalAccount() ? select('profile-works-category').value : ''
    const q = input('profile-works-search').value.trim()
    query.set('status', status)
    query.set('limit', '24')
    query.set('offset', String(offset))
    if (category) query.set('categoryId', category)
    if (q) {
      query.set('q', q)
      query.set('searchFields', 'title-answer')
    }
    return 'reviews?' + query
  }

  async function loadProfileWorks(reset = true) {
    if (!user) return
    const snapshot = profileWorksQuery()
    if (!reset && profileWorksSnapshot !== snapshot) reset = true
    if (!reset && profileWorksLoading) return
    const list = el('profile-works')
    const count = el('profile-works-count')
    const more = button('profile-works-more')
    const retry = button('profile-works-retry')
    const hasFilter = Boolean(input('profile-works-search').value.trim() || select('profile-works-status').value !== 'all'
      || (formalAccount() && select('profile-works-category').value))
    button('profile-works-clear').hidden = !hasFilter
    if (reset) {
      profileWorksSnapshot = undefined
      profileWorksOffset = 0
      draftLibrary.clearSelection('profile')
      list.replaceChildren()
      draftLibrary.refreshReviewSelection()
      more.hidden = true
    }
    list.setAttribute('aria-busy', 'true')
    count.textContent = reset ? '正在加载作品…' : '正在加载更多作品…'
    retry.hidden = true
    more.disabled = true
    profileWorksLoading = true
    const generation = ++profileWorksRequest
    try {
      const { reviews, total, hasMore } = await api<{ reviews: Review[]; total: number; hasMore: boolean }>(profileWorksQuery(profileWorksOffset))
      if (generation !== profileWorksRequest) return
      list.append(...reviews.map(renderProfileWork))
      draftLibrary.refreshReviewSelection()
      profileWorksOffset += reviews.length
      profileWorksSnapshot = snapshot
      count.textContent = profileWorksOffset
        ? `已加载 ${profileWorksOffset} / ${total} 件作品`
        : hasFilter ? '暂无符合当前筛选条件的作品' : '还没有保存或投稿的作品'
      more.hidden = !hasMore
    } catch {
      if (generation !== profileWorksRequest) return
      profileWorksRetryReset = reset
      count.textContent = reset ? '作品加载失败，请重试' : '更多作品加载失败，请重试'
      more.hidden = true
      retry.hidden = false
    } finally {
      if (generation === profileWorksRequest) {
        profileWorksLoading = false
        more.disabled = false
        list.setAttribute('aria-busy', 'false')
      }
    }
  }

  function ensureProfileWorks() {
    if (profileWorksSnapshot !== profileWorksQuery()) return loadProfileWorks()
  }

  const cancelProfileSearch = watchListSearch(input('profile-works-search'), () => {
    if (view === 'profile') void loadProfileWorks()
  }, undefined, { before: () => draftLibrary.clearSelection('profile') })
  select('profile-works-status').addEventListener('change', () => {
    cancelProfileSearch()
    void loadProfileWorks()
  })
  select('profile-works-category').addEventListener('change', () => {
    cancelProfileSearch()
    void loadProfileWorks()
  })
  bind('profile-works-clear', () => {
    cancelProfileSearch()
    input('profile-works-search').value = ''
    select('profile-works-status').value = 'all'
    select('profile-works-category').value = ''
    input('profile-works-search').focus({ preventScroll: true })
    return loadProfileWorks()
  })
  bind('profile-works-more', () => loadProfileWorks(false))
  bind('profile-works-retry', () => loadProfileWorks(profileWorksRetryReset))

  function reloadSavedReviews() {
    replay.invalidateReviews()
    profileWorksSnapshot = undefined
    if (view === 'profile') void loadProfileWorks()
    if (view === 'reviews') void replay.ensureReviews()
  }

  function updateProfileCategories() {
    profileWorksSnapshot = undefined
    if (view === 'profile') void loadProfileWorks()
  }

  async function showProfile(restore = false) {
    if (!user) {
      requireUser(() => { void showProfile().catch(showError) })
      return
    }
    const accountId = user.id
    show('profile')
    setInvite()
    const hasCloudLibrary = Boolean(formalAccount())
    el('profile-stats').hidden = !hasCloudLibrary
    if (hasCloudLibrary) void profileStats.load()
    select('profile-works-category').hidden = !hasCloudLibrary
    el('profile-library-actions').hidden = !hasCloudLibrary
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
      draftLibrary.loadCategories(!restore).catch(() => undefined).then(() => restore ? ensureProfileWorks() : loadProfileWorks()),
    ])
    if (view !== 'profile' || user?.id !== accountId) return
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

  bind('home-gallery', openGallery)
  bind('profile-link', showProfile)
  bind('profile-back', () => { show('lobby'); void loadHome().catch(() => undefined) })

  async function refreshDrafts() {
    const local = view === 'drafts' ? recoveryPanel.load() : undefined
    await draftLibrary.loadCategories(true).catch(() => undefined)
    if (view === 'drafts') await draftLibrary.loadDrafts()
    await local
  }

  async function showDrafts() {
    if (!formalAccount()) {
      pendingLogin = () => {
        if (formalAccount()) void showDrafts().catch(showError)
        else feedback('请使用正式账号访问云草稿')
      }
      openAccount('login')
      return
    }
    if (view !== 'drafts' && view !== 'studio') draftsReturn = view === 'profile' ? 'profile' : 'lobby'
    show('drafts')
    setInvite()
    await refreshDrafts()
  }

  bind('home-drafts', showDrafts)
  bind('profile-drafts', showDrafts)
  bind('drafts-back', () => draftsReturn === 'profile' ? showProfile() : lobby())
  bind('drafts-new', () => startDraftPractice('自由试画'))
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
    await replay.loadReviews()
  }
  bind('home-history', showHistory)
  bind('reviews-back', () => lobby())

  async function showAdmin() {
    if (user?.role !== 'admin') { feedback('此账号没有管理员权限'); return }
    show('admin')
    setInvite()
    await renderAdmin()
  }

  async function refreshAdminSetup() {
    const status = await api<AdminSetupStatus>('auth/setup-status')
    adminSetup = status
    updateAdminVisibility()
    return status
  }

  function openAdminSetup(status: AdminSetupStatus) {
    const token = form('setup-form').elements.namedItem('token') as HTMLInputElement
    const requiresToken = status.requiresToken !== false
    token.disabled = !requiresToken
    token.required = requiresToken
    el('setup-token-field').hidden = !requiresToken
    el('setup-error').hidden = true
    const setup = dialog('setup-dialog')
    if (!setup.open) setup.showModal()
  }

  function openAdminLogin() {
    pendingLogin = () => { void showAdmin().catch(showError) }
    openAccount('login')
    el('account-title').textContent = '管理员登录'
  }

  async function openAdminEntry() {
    if (user?.role === 'admin') { await showAdmin(); return }
    const startView = view
    const setup = await refreshAdminSetup()
    if (view !== startView || document.querySelector('dialog[open]')) return
    setNavigation(false)
    if (setup.available) { openAdminSetup(setup); return }
    if (setup.initialized) { openAdminLogin(); return }
    feedback('此访问地址的管理员设置需要部署配置')
  }

  bind('admin-link', openAdminEntry)
  bind('admin-back', () => lobby())
  bind('first-run-admin', openAdminEntry)

  bind('refresh-rooms', loadRooms)
  bind('join-rooms-retry', loadRooms)
  for (const id of ['rooms', 'join-rooms']) {
    const search = input(`${id}-search`)
    const mode = select(`${id}-mode`)
    const direct = input(`${id}-direct`)
    mode.append(...Object.entries(modeLabels).map(([value, label]) => new Option(label, value)))
    search.addEventListener('compositionstart', () => { roomSearchComposition.add(search) })
    search.addEventListener('compositionend', () => { roomSearchComposition.delete(search) })

    function changeFilters() {
      roomsSearchQuery = search.value
      roomsMode = mode.value as typeof roomsMode
      roomsDirect = direct.checked
      roomsPage = 0
      renderRoomsPage()
    }
    watchListSearch(search, changeFilters, 0)
    mode.addEventListener('change', changeFilters)
    direct.addEventListener('change', changeFilters)
    bind(`${id}-clear`, () => {
      search.value = ''
      mode.value = ''
      direct.checked = false
      search.focus({ preventScroll: true })
      changeFilters()
    })
    bind(`${id}-prev`, () => {
      roomsPage -= 1
      renderRoomsPage(-1)
    })
    bind(`${id}-next`, () => {
      roomsPage += 1
      renderRoomsPage(1)
    })
  }

  let editingRoom: string | undefined
  let editingRoomMode: RoomConfig['mode'] | undefined
  let roomPresets: RoomPreset[] = []

  function roomField(name: string) {
    return form('create-form').elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  }

  function updateRoomFields() {
    const mode = roomField('mode').value
    const miniMode = isMinigame(mode)
    const classic = mode === 'guess'
    const guess = isGuessRoomMode(mode)
    const source = roomField('wordSource').value
    const capacity = roomField('capacity') as HTMLInputElement
    const game = miniMode ? bundledGamePlugins[mode] : undefined
    const minimum = game?.minPlayers ?? 2
    const maximum = game?.maxPlayers ?? 8
    const fixedCapacity = minimum === maximum
    capacity.min = String(minimum)
    capacity.max = String(maximum)
    capacity.disabled = fixedCapacity
    if (fixedCapacity || Number(capacity.value) < minimum) capacity.value = String(minimum)
    else if (Number(capacity.value) > maximum) capacity.value = String(maximum)
    el('room-capacity-note').textContent = fixedCapacity ? `固定 ${minimum} 人` : `${minimum}–${maximum} 人`
    el('room-mode-note').hidden = !miniMode
    const unavailable = !minigames.allowsNewRoom(mode)
    el('room-mode-note').textContent = unavailable ? '该小游戏已停用。' : game?.description ?? ''
    button('room-submit').disabled = unavailable && mode !== editingRoomMode
    el('room-rule-heading').textContent = guess ? '猜画规则' : '题库'
    el<HTMLFieldSetElement>('guess-fields').hidden = !guess && !miniMode
    el('room-artist-option').hidden = !classic
    el('room-hint-option').hidden = !guess
    el('room-rounds-option').hidden = !guess
    el('room-seconds-option').hidden = !classic
    el('room-word-source-option').hidden = !guess
    el('private-word-field').hidden = !guess || source === 'default'
    roomField('category').disabled = guess && source === 'private'
    roomField('privateWords').disabled = !guess || source === 'default'
  }

  function parsePrivateWords(text: string) {
    return text.split(/\r?\n/).map(line => {
      const [word, ...aliases] = line.split('|').map(text => text.trim())
      return { word, aliases: aliases.filter(Boolean) }
    }).filter(entry => entry.word)
  }

  function readRoomConfig(fields: FormData): RoomConfig & { password?: string } {
    const values = Object.fromEntries(fields)
    const mode = values.mode as RoomConfig['mode']
    const guess = isGuessRoomMode(mode)
    const game = isMinigame(mode) ? bundledGamePlugins[mode] : undefined
    const privateWords = guess ? parsePrivateWords(String(values.privateWords ?? '')) : []
    const password = String(values.password ?? '')
    return {
      title: String(values.title),
      mode,
      visibility: values.visibility as RoomConfig['visibility'],
      capacity: game && game.minPlayers === game.maxPlayers ? game.minPlayers : Number(values.capacity),
      rounds: isMinigame(mode) && !guess ? 1 : Number(values.rounds),
      seconds: game?.drawingSeconds ?? Number(values.seconds),
      category: String(values.category ?? '全部'),
      chooseWord: true,
      artistOrder: isMinigame(mode) ? 'rotate' : values.artistOrder as RoomConfig['artistOrder'],
      hints: values.hints as RoomConfig['hints'],
      wordSource: !isMinigame(mode) || guess ? values.wordSource as RoomConfig['wordSource'] : 'default',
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

  function updateRoomModeAvailability() {
    for (const option of select('room-mode-select').options) {
      const available = minigames.allowsNewRoom(option.value)
      const disabled = !available && option.value !== editingRoomMode
      if (option.disabled !== disabled) option.disabled = disabled
      const label = modeLabels[option.value as RoomConfig['mode']]
      const text = available ? label : `${label} · 已停用`
      if (option.text !== text) option.text = text
    }
  }

  async function refreshRoomCatalog() {
    await minigames.refreshCatalog()
    if (dialog('create-dialog').open) {
      updateRoomModeAvailability()
      updateRoomFields()
    }
  }

  function refreshVisibleRoomCatalog() {
    if (!document.hidden && (view === 'lobby' || dialog('create-dialog').open)) void refreshRoomCatalog()
  }
  window.setInterval(refreshVisibleRoomCatalog, 30_000)
  document.addEventListener('visibilitychange', refreshVisibleRoomCatalog)

  async function openRoomForm(room?: string, selectedMode?: MinigameMode) {
    const [config] = await Promise.all([
      room ? api<{ config: RoomEditableConfig }>('rooms/' + room + '/config').then(result => result.config) : undefined,
      minigames.refreshCatalog(),
    ])
    if (selectedMode && !minigames.allowsNewRoom(selectedMode)) throw new Error('该游戏已停用')
    editingRoom = room
    editingRoomMode = config?.mode
    updateRoomModeAvailability()
    form('create-form').reset()
    el<HTMLDetailsElement>('room-advanced').open = Boolean(room)
    el('room-form-heading').textContent = room ? '画室设置' : '创建画室'
    button('room-submit').textContent = room ? '保存设置' : '开画'
    el('clear-room-password').hidden = !config?.hasPassword
    const canUsePresets = Boolean(user && user.role !== 'guest')
    el('room-presets').hidden = !canUsePresets
    if (config) fillRoomConfig(config)
    else {
      if (selectedMode) roomField('mode').value = selectedMode
      roomField('title').value = selectedMode ? `${user?.name ?? '我'}的${modeLabels[selectedMode]}` : (user?.name ?? '我的') + '的画室'
      updateRoomFields()
    }
    dialog('create-dialog').showModal()
    await Promise.all([loadHome(), canUsePresets ? loadPresets() : Promise.resolve()])
  }

  bind('create-link', () => requireUser(() => { void openRoomForm().catch(showError) }))
  function sendRoomSetting(payload: Command) {
    el('round-settings-status').textContent = send(payload) ? '' : '画室连接暂不可用'
  }

  function canModerateRoom(room: RoomState) {
    return room.canModerate ?? Boolean(user && (room.host === user.id || user.role === 'admin'))
  }

  function roomRoundActions(room: RoomState): RoomVoteVisibility {
    const existing = getRoomVoteButtonVisibility(room, user?.id)
    if (isMinigame(room.room.mode)) {
      return { ...existing, end: Boolean(canModerateRoom(room) && room.minigame && room.minigame.phase !== 'finished') }
    }
    if (!canModerateRoom(room) || room.room.mode !== 'guess') return existing
    const { phase } = room
    return {
      skip: phase === 'drawing', reroll: phase === 'choosing' || phase === 'drawing',
      end: phase === 'choosing' || phase === 'drawing' || phase === 'reveal',
      restart: phase !== 'lobby', skipVoted: false, rerollVoted: false, endVoted: false, restartVoted: false,
    }
  }

  function roundActionLabel(room: RoomState, action: RoundAction) {
    const label = voteKindLabels[action]
    return canModerateRoom(room) ? label.slice('投票'.length) : label
  }

  function sendRoundAction(action: RoundAction, inSettings = false) {
    if (!state) return
    const payload: Command = canModerateRoom(state) ? { type: 'host-round-action', action } : { type: 'vote', kind: action }
    if (inSettings) sendRoomSetting(payload)
    else if (!send(payload)) showIslandNotice('画室连接暂不可用')
  }

  function renderRoundSettingsPlayers() {
    const area = el('round-settings-players')
    if (!state || !user) { area.replaceChildren(); return }
    const next = state
    const canModerate = canModerateRoom(next)
    const shownPlayers = next.players.filter(player => player.id !== user?.id && !player.moderationProtected)
    const list = document.createElement('ul')
    list.className = 'room-list'
    const vote = next.vote
    for (const player of shownPlayers) {
      const row = document.createElement('li')
      const name = document.createElement('strong')
      name.textContent = player.name
      const actions = document.createElement('div')
      actions.className = 'actions'
      const muteKind = player.muted ? 'unmute' : 'mute'
      const muteLabel = player.muted ? '解除禁言' : '禁言'
      const mute = makeButton(canModerate ? muteLabel : '投票' + muteLabel, () => sendRoomSetting(canModerate
        ? { type: 'host-mute', target: player.id, muted: !player.muted }
        : { type: 'vote', kind: muteKind, target: player.id }), muteLabel + ' ' + player.name)
      mute.className = canModerate ? 'quiet compact-btn player-host-mute-btn' : 'quiet compact-btn player-mute-vote-btn'
      mute.disabled = !roomConnection?.joined || (!canModerate && (!player.online ||
        (vote?.kind === muteKind && vote.targetId === player.id && vote.voters.includes(user.id))))
      const kick = makeButton(canModerate ? '移出画室' : '投票移出', () => {
        if (canModerate && !window.confirm(`将「${player.name}」移出画室？`)) return
        sendRoomSetting(canModerate ? { type: 'host-kick', target: player.id }
          : { type: 'vote', kind: 'kick', target: player.id })
      }, '移出 ' + player.name)
      kick.className = 'quiet compact-btn'
      kick.hidden = !canModerate && player.id === next.host
      kick.disabled = !roomConnection?.joined || (!canModerate && (!player.online ||
        (vote?.kind === 'kick' && vote.targetId === player.id && vote.voters.includes(user.id))))
      actions.append(mute, kick)
      row.append(name, actions)
      list.append(row)
    }
    area.replaceChildren(list)
    form('round-wordbank-form').hidden = !next.wordbank
    button('round-wordbank-submit').disabled = !roomConnection?.joined
  }

  function syncRoundWordSource() {
    const source = select('round-word-source').value
    el('round-private-words-label').hidden = el('round-word-source-label').hidden || source === 'default'
    select('round-category').disabled = !el('round-word-source-label').hidden && source === 'private'
  }

  function openRoundSettings() {
    const next = state
    const solo = studioMode === 'solo' && Boolean(exercise)
    if (!solo && !next) return
    const dlg = dialog('round-settings-dialog')
    if (dlg.open) return
    const canModerate = next ? canModerateRoom(next) : false
    const actions = el('round-settings-actions')
    actions.replaceChildren()
    el('round-settings-players').replaceChildren()
    el('round-settings-status').textContent = ''
    form('round-wordbank-form').reset()
    const category = select('round-category')
    category.replaceChildren(...Array.from(select('solo-categories').options, option => new Option(option.text, option.value)))
    const currentCategory = solo ? exercise?.category : next?.wordbank?.category
    if (currentCategory && ![...category.options].some(option => option.value === currentCategory)) {
      category.add(new Option(currentCategory, currentCategory))
    }
    category.value = currentCategory ?? '全部'
    const wordSource = select('round-word-source')
    wordSource.value = next?.wordbank?.wordSource ?? 'default'
    el('round-word-source-label').hidden = solo
    el('round-seconds-label').hidden = !solo
    const seconds = select('round-seconds')
    seconds.querySelector('[data-current-seconds]')?.remove()
    if (solo && exercise) {
      const value = String(exercise.seconds)
      if (![...seconds.options].some(option => option.value === value)) {
        const option = new Option(value + ' 秒', value)
        option.dataset.currentSeconds = ''
        seconds.add(option)
      }
      seconds.value = value
    }
    button('round-wordbank-submit').textContent = solo || canModerate ? '保存设置' : '发起题库投票'
    button('round-wordbank-submit').disabled = false
    form('round-wordbank-form').hidden = !solo && !next?.wordbank
    if (next) {
      renderRoundSettingsPlayers()
      const visibility = roomRoundActions(next)
      for (const kind of ['skip', 'reroll', 'end', 'restart'] as const) {
        if (!visibility[kind]) continue
        const control = makeButton(roundActionLabel(next, kind), () => sendRoundAction(kind, true))
        control.disabled = visibility[`${kind}Voted`] || !roomConnection?.joined
        actions.append(control)
      }
      if (canModerate && ['lobby', 'finished'].includes(next.phase)) {
        actions.append(makeButton('完整画室设置', () => {
          dlg.close()
          void openRoomForm(next.room.id).catch(showError)
        }))
      }
    }
    syncRoundWordSource()
    dlg.showModal()
    if (next && canModerate && next.wordbank?.wordSource !== 'default' && next.wordbank?.privateWordCount) {
      const field = el<HTMLTextAreaElement>('round-private-words')
      const source = wordSource.value
      void api<{ config: RoomEditableConfig }>('rooms/' + next.room.id + '/config').then(({ config }) => {
        if (dlg.open && state?.room.id === next.room.id && wordSource.value === source && !field.value) {
          field.value = config.privateWords.map(entry => [entry.word, ...entry.aliases].join(' | ')).join('\n')
        }
      }).catch(error => {
        if (dlg.open && state?.room.id === next.room.id) {
          el('round-settings-status').textContent = error instanceof Error ? error.message : '私有词库读取失败'
        }
      })
    }
  }

  bind('room-settings', openRoundSettings)
  select('round-word-source').addEventListener('change', syncRoundWordSource)
  submit('round-wordbank-form', fields => {
    const category = String(fields.get('category') ?? '全部')
    if (studioMode === 'solo' && exercise) {
      const previousCategory = exercise.category
      exercise.category = category
      exercise.seconds = Number(fields.get('seconds'))
      dialog('round-settings-dialog').close()
      if (exercise.phase === 'choosing' && category !== previousCategory) void loadExerciseChoices(exercise)
      else showIslandNotice('新设置从下一题生效')
      persistSoloRecovery()
      return
    }
    const wordSource = select('round-word-source').value as RoomConfig['wordSource']
    const privateWords = parsePrivateWords(String(fields.get('privateWords') ?? ''))
    sendRoomSetting({ type: 'wordbank', category, wordSource, privateWords: wordSource === 'default' ? [] : privateWords })
  })
  for (const [value, title] of Object.entries(modeLabels)) select('room-mode-select').add(new Option(title, value))
  roomField('mode').addEventListener('change', updateRoomFields)
  roomField('wordSource').addEventListener('change', updateRoomFields)
  select('preset-select').addEventListener('change', updatePresetSelection)
  bind('preset-apply', () => {
    const preset = roomPresets.find(entry => String(entry.id) === select('preset-select').value)
    if (!preset) return
    if ([...select('room-mode-select').options].some(option => option.value === preset.config.mode && option.disabled)) {
      throw new Error('预设中的游戏已停用')
    }
    fillRoomConfig(preset.config)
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
      showIslandNotice('画室设置已保存')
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

  bind('practice-link', () => startDraftPractice('自由试画'))
  const leaveDialog = dialog('leave-studio-dialog')
  const conflictDialog = dialog('draft-conflict')
  let pendingStudioExit: (() => void) | undefined
  let leavingWithDraft = false
  let leavingWithLocalReview = false
  let resolvingDraft = false

  function syncDraftLeave(status = draftSync.state()) {
    const keep = button('leave-keep-draft')
    const keepLocal = button('leave-keep-local')
    const exportLocal = button('leave-export-local')
    const output = el('leave-draft-status')
    const hasDraft = isPracticeOpen() && Boolean(formalAccount() && (status.draft || status.dirty))
    keep.hidden = !hasDraft
    const saving = leavingWithDraft || leavingWithLocalReview
    button('leave-stay').disabled = saving
    keep.disabled = saving || (status.phase === 'offline' && status.dirty)
    keepLocal.hidden = !hasDraft || status.local !== 'saved'
    keepLocal.disabled = saving
    exportLocal.hidden = !hasDraft || status.local !== 'error' || !painter.localMarkCount()
    button('leave-discard').disabled = saving || status.phase === 'syncing'
    button('leave-save').disabled = saving || !painter.localMarkCount()
    const text = hasDraft && status.local === 'error' ? '本机保存失败。可以导出画板，或继续等待云端同步。'
      : hasDraft && status.phase === 'syncing' ? '正在确认已提交的更改。离开不会撤销已经同步的版本。'
      : hasDraft && status.phase === 'offline' && status.dirty
      ? status.local === 'saved' ? '可先离开，稍后从草稿页恢复。' : '当前离线。可以保存为本机复盘，或继续编辑。'
      : hasDraft && status.phase === 'error' ? status.message ?? '同步未完成，请重试或保存本机复盘。'
        : hasDraft && status.phase === 'conflict' ? '请先选择使用云端版本或保留为副本。' : ''
    output.textContent = text
    output.hidden = !text
  }

  function openDraftConflict() {
    const status = draftSync.state()
    if (status.phase !== 'conflict') return
    painter.finishActiveStroke()
    el('draft-conflict-message').textContent = status.missing
      ? '云端草稿已删除。当前画布还在，可以另存为新草稿。'
      : '这份草稿已在其他位置更新。使用云端版本会替换当前画布，另存会保留当前画布。'
    button('draft-conflict-cloud').hidden = Boolean(status.missing)
    if (!conflictDialog.open) conflictDialog.showModal()
  }

  async function resolveDraftConflict(useCloud: boolean) {
    if (resolvingDraft) return
    resolvingDraft = true
    for (const id of ['draft-conflict-cloud', 'draft-conflict-copy', 'draft-conflict-cancel']) button(id).disabled = true
    el('draft-conflict-message').textContent = useCloud ? '正在读取云端版本…' : '正在保存副本…'
    try {
      if (await draftSync.resolve(useCloud)) {
        conflictDialog.close()
        showIslandNotice(useCloud ? '已载入云端版本' : '已另存为云草稿')
        if (leaveDialog.open && pendingStudioExit && !draftSync.state().dirty) leaveDialog.close('leave')
      } else {
        const status = draftSync.state()
        el('draft-conflict-message').textContent = !navigator.onLine
          ? status.local === 'saved' ? '当前离线。笔迹已保存到本机。' : '当前离线。笔迹仍保留在当前页面。'
          : status.message ?? '操作失败，请重试。'
        button('draft-conflict-cloud').hidden = Boolean(status.missing)
      }
    } finally {
      resolvingDraft = false
      for (const id of ['draft-conflict-cloud', 'draft-conflict-copy', 'draft-conflict-cancel']) button(id).disabled = false
    }
  }
  bind('draft-conflict-cloud', () => resolveDraftConflict(true))
  bind('draft-conflict-copy', () => resolveDraftConflict(false))
  bind('draft-conflict-cancel', () => conflictDialog.close())
  conflictDialog.addEventListener('cancel', event => { if (resolvingDraft) event.preventDefault() })
  bind('draft-sync-action', async () => {
    if (canvasPointerActive) return
    if (draftSync.state().phase === 'conflict') openDraftConflict()
    else if (!await draftSync.flush() && draftSync.state().phase === 'conflict') openDraftConflict()
  })
  window.addEventListener('online', draftSync.networkChanged)
  window.addEventListener('offline', draftSync.networkChanged)

  function requestStudioLeave(exit: () => void) {
    if (pendingStudioExit) return
    const practice = studioMode === 'practice'
    pendingStudioExit = exit
    draftSync.pause(true)
    painter.finishActiveStroke()
    draftSync.persistLocal()
    leaveDialog.returnValue = ''
    button('leave-discard').textContent = practice
      ? draftSync.state().dirty ? '放弃未同步更改并离开' : '不保存并离开' : '确认离开'
    button('leave-save').hidden = !practice
    button('leave-save').textContent = '保存本机复盘并离开'
    el('leave-studio-description').textContent = practice ? '可将当前笔迹保存为本机复盘。'
      : studioMode === 'online' ? '离开后将退出当前画室。' : '离开后会结束当前练习。'
    if (practice && draftPracticeTitle && !draftCloudLocked && formalAccount()) {
      el('leave-studio-description').textContent = '可以保留草稿或保存本机复盘。云端已有的草稿会保留。'
    }
    syncDraftLeave()
    leaveDialog.showModal()
  }

  leaveDialog.addEventListener('close', () => {
    const exit = pendingStudioExit
    pendingStudioExit = undefined
    if (leaveDialog.returnValue === 'leave' && (view === 'studio' || isPracticeOpen())) exit?.()
    else draftSync.pause(canvasPointerActive)
  })
  leaveDialog.addEventListener('cancel', event => { if (leavingWithDraft || leavingWithLocalReview) event.preventDefault() })
  bind('leave-keep-local', () => {
    if (pendingStudioExit && draftSync.state().local === 'saved') leaveDialog.close('leave')
  })
  bind('leave-export-local', () => painter.exportPng('paper'))
  bind('leave-discard', async () => {
    if (!pendingStudioExit || leavingWithDraft || leavingWithLocalReview || draftSync.state().phase === 'syncing') return
    const exit = pendingStudioExit
    leavingWithDraft = true
    syncDraftLeave()
    try {
      if (!await draftSync.discard()) throw new Error('无法移除本机草稿，请重试或保留本机草稿离开')
      if (leaveDialog.open && pendingStudioExit === exit) leaveDialog.close('leave')
    } finally {
      leavingWithDraft = false
      if (leaveDialog.open) syncDraftLeave()
    }
  })
  bind('leave-keep-draft', async () => {
    if (!pendingStudioExit || leavingWithDraft) return
    if (draftSync.state().phase === 'conflict') { openDraftConflict(); return }
    const exit = pendingStudioExit
    leavingWithDraft = true
    syncDraftLeave()
    try {
      if (await draftSync.flush()) {
        if (leaveDialog.open && pendingStudioExit === exit) leaveDialog.close('leave')
      } else if (leaveDialog.open && pendingStudioExit === exit && draftSync.state().phase === 'conflict') {
        openDraftConflict()
      }
    } finally {
      leavingWithDraft = false
      if (leaveDialog.open) syncDraftLeave()
    }
  })
  bind('leave-save', async () => {
    if (leavingWithLocalReview || leavingWithDraft) return
    const exit = pendingStudioExit
    leavingWithLocalReview = true
    syncDraftLeave()
    try {
      const { saveLocalReview } = await import('./local-boards.js')
      if (pendingStudioExit !== exit || !leaveDialog.open || !isPracticeOpen()) return
      if (!saveLocalReview(el('room-title').textContent || '自由试画', null, painter.snapshot(), historyRetentionDays)) {
        throw new Error(`至少完成 ${minimumReviewMarks} 笔才能保存复盘`)
      }
      reloadSavedReviews()
      leaveDialog.close('leave')
    } finally {
      leavingWithLocalReview = false
      if (leaveDialog.open) syncDraftLeave()
    }
  })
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
      if (target === 'gallery') { void openGallery(true).catch(showError); return }
      if (target === 'profile') { void showProfile(true).catch(showError); return }
      if (target === 'leaderboard') { void showLeaderboard().catch(showError); return }
      show(target)
      if (target === 'admin') void renderAdmin().catch(showError)
      else if (target === 'reviews') void replay.ensureReviews()?.catch(showError)
      else void loadRooms().catch(showError)
    } else {
      requestStudioLeave(() => {
        if (isPracticeOpen() && parseHashRoute(studioOriginHash) === 'drafts' && formalAccount()) void showDrafts().catch(showError)
        else lobby(true)
      })
    }
  })

  async function copyInviteLink(fallback?: HTMLInputElement): Promise<boolean> {
    const room = roomConnection
    if (!room) return false
    const inviteUrl = new URL(location.href)
    inviteUrl.searchParams.set('room', room.room)
    inviteUrl.hash = ''
    const href = inviteUrl.toString()
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(href)
        if (!fallback) showIslandNotice('邀请链接已复制')
        return true
      } catch (error) {
        if (!fallback) throw error
      }
    }
    if (roomConnection !== room || (fallback && !fallback.closest('dialog')?.open)) return false
    const link = fallback ?? document.createElement('input')
    link.value = href
    link.readOnly = true
    link.hidden = false
    if (!fallback) {
      el('connection').replaceChildren(link)
      el('connection').hidden = false
    }
    link.select()
    return false
  }

  bind('invite', async () => { await copyInviteLink() })
  bind('copy-invite', async () => { await copyInviteLink() })

  button('voice-mode-button').addEventListener('click', event => {
    if (voiceHold.consumeHoldClick(event)) return
    requireUser(() => {
      if (!user || !roomConnection?.joined) {
        showIslandNotice('请先加入联机画室')
        return
      }
      if (isSelfRoomMuted()) {
        showIslandNotice('你已被禁言，暂时无法加入语音')
        return
      }
      if (privateMinigameStage(state)) return
      const voice = voiceClient.getState()
      if (!voice.joined) {
        void voiceClient.join(user.id).catch(() => undefined)
        return
      }
      voiceHold.release()
      if (voice.muted && voiceClient.canUseContinuous()) {
        voiceClient.setMode('continuous')
        voiceClient.setMuted(false)
      } else if (voice.muted || voice.mode === 'continuous') {
        voiceClient.setMode('push-to-talk')
        voiceClient.setMuted(false)
        if (voice.muted) showIslandNotice('自动触发不可用 · 对讲模式需长按才会传声')
      } else {
        voiceClient.setMuted(true)
      }
    })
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
    showIslandNotice('建议已提交')
  })

  bind('toggle-host-draw', () => { send({ type: 'toggle-host-draw' }) })
  bind('hint', () => { send({ type: 'hint' }) })
  bind('flower', () => { send({ type: 'flower' }) })
  bind('skip', () => sendRoundAction('skip'))
  bind('restart', () => sendRoundAction('restart'))
  bind('vote-reroll', () => sendRoundAction('reroll'))
  bind('vote-end', () => sendRoundAction('end'))
  bind('vote-follow', () => {
    const active = state?.vote
    if (!active) return
    const payload: Command = active.targetId
      ? { type: 'vote', kind: active.kind, target: active.targetId }
      : { type: 'vote', kind: active.kind }
    if (!send(payload)) showIslandNotice('画室连接暂不可用')
  })
  submit('chat-form', fields => {
    const text = String(fields.get('message')).trim()
    if (!text) return
    if (studioMode !== 'online') {
      addLocalMessage(user?.name ?? '我', text, user?.id ?? 'local-user')
      form('chat-form').reset()
      return
    }
    if (privateMinigameStage(state)) return
    if (isSelfRoomMuted()) {
      showIslandNotice('你已被禁言，暂时无法发言或猜词')
      return
    }
    if (send({ type: 'chat', text })) form('chat-form').reset()
    else showIslandNotice('画室连接暂不可用')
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
      showIslandNotice('笔迹已导入')
    }).catch(showError)
  })
  bind('export-board', async () => {
    const marks = painter.snapshot()
    if (!marks.length) {
      showIslandNotice('请先画一点内容再导出')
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
  bind('export', () => {
    const background = select('export-background').value
    return painter.exportPng(background === 'white' || background === 'dark' ? background : 'paper')
  })

  type Submission = { answer: string | null; marks: Mark[]; title?: string; mode?: ReviewMode; activity?: DrawingActivity; allowImage?: boolean }
  let pendingSubmission: Submission | undefined
  let submissionPreviewUrl: string | undefined
  const submissionSource = el<HTMLFieldSetElement>('submit-source')
  const submissionImage = input('submit-image')
  const imagePreview = el<HTMLImageElement>('submit-image-preview')

  function clearSubmissionImagePreview() {
    if (submissionPreviewUrl) URL.revokeObjectURL(submissionPreviewUrl)
    submissionPreviewUrl = undefined
    imagePreview.removeAttribute('src')
    imagePreview.hidden = true
  }

  function updateSubmissionSource() {
    const upload = !submissionSource.disabled && input('submit-source-image').checked
    el('submit-image-field').hidden = !upload
    el('submit-board-preview').hidden = upload || !pendingSubmission?.marks.length
    submissionImage.disabled = !upload
    submissionImage.required = upload
    imagePreview.hidden = !upload || !submissionPreviewUrl
  }

  submissionSource.addEventListener('change', updateSubmissionSource)
  submissionImage.addEventListener('change', () => {
    clearSubmissionImagePreview()
    const file = submissionImage.files?.[0]
    const invalid = file && (!file.size || file.size >= reviewImageLimit)
    submissionImage.setCustomValidity(invalid ? '图片必须小于 5 MiB' : '')
    if (invalid) submissionImage.reportValidity()
    else if (file) {
      submissionPreviewUrl = URL.createObjectURL(file)
      imagePreview.src = submissionPreviewUrl
    }
    updateSubmissionSource()
  })
  dialog('submit-dialog').addEventListener('close', () => {
    if (dialog('submit-dialog').open) return
    pendingSubmission = undefined
    clearSubmissionImagePreview()
    form('submit-form').reset()
  })

  function openSubmitDialog(payload: Submission) {
    const marks = payload.marks.filter(mark => mark.complete)
    const canSubmitDrawing = marks.length >= minimumReviewMarks
    if (!canSubmitDrawing && !payload.allowImage) {
      showIslandNotice(`画板至少有 ${minimumReviewMarks} 笔才能投稿`)
      return
    }
    requireUser(() => {
      pendingSubmission = {
        ...payload,
        marks,
        mode: payload.mode ?? (state ? state.room.mode : 'solo'),
      }
      const f = form('submit-form')
      f.reset()
      clearSubmissionImagePreview()
      submissionImage.setCustomValidity('')
      el('submit-feedback').textContent = ''
      submissionSource.hidden = submissionSource.disabled = !payload.allowImage
      input('submit-source-board').disabled = !canSubmitDrawing
      if (!canSubmitDrawing && payload.allowImage) input('submit-source-image').checked = true
      const preview = el<HTMLCanvasElement>('submit-board-preview')
      preview.width = 480
      preview.height = 360
      const ctx = preview.getContext('2d')
      if (ctx && canSubmitDrawing) renderMarksToCanvas(ctx, marks)
      updateSubmissionSource()
      el('submit-activity-field').hidden = !payload.activity
      input('submit-activity-enabled').disabled = !payload.activity
      el('submit-activity-title').textContent = payload.activity ? `参加「${payload.activity.title}」主题活动` : ''
      ;(f.elements.namedItem('title') as HTMLInputElement).value = payload.title ?? ''
      if (!document.getElementById('submit-tags')) {
        const wrap = document.createElement('div')
        wrap.id = 'submit-tags'
        wrap.className = 'submit-tags'
        wrap.innerHTML = `<span class="muted">作品标签（可选，最多 5 个）</span><div class="submit-tag-list">${galleryTags.map(t => `<label class="tag-check"><input type="checkbox" name="tags" value="${t}"><span>${t}</span></label>`).join('')}</div>`
        f.insertBefore(wrap, f.querySelector('button[type="submit"]'))
      }
      if (!dialog('submit-dialog').open) dialog('submit-dialog').showModal()
    })
  }
  bind('submit-gallery', () => {
    const marks = painter.snapshot()
    const allowImage = studioMode === 'practice'
    openSubmitDialog({
      answer: studioActivity?.title ?? (exercise?.answer ?? state?.prompt ?? null),
      marks,
      title: exercise?.answer ?? undefined,
      mode: studioMode === 'online' && state ? state.room.mode : 'solo',
      activity: studioActivity,
      allowImage,
    })
  })
  submit('submit-form', async fields => {
    const submission = pendingSubmission
    const owner = user?.id
    if (!submission || !owner) return
    const status = el('submit-feedback')
    const tags = fields.getAll('tags').map(String)
    if (tags.length > 5) { status.textContent = '最多选择 5 个标签'; return }
    status.textContent = '正在提交审核…'
    try {
      const metadata = {
        title: fields.get('title'), reason: fields.get('reason'), body: fields.get('body'),
        answer: submission.answer, tags,
        activityId: fields.has('activity') ? submission.activity?.id : undefined,
      }
      const headers = { [reviewAccountHeader]: owner }
      if (submission.allowImage && fields.get('source') === 'image') {
        const file = fields.get('image')
        if (!(file instanceof File) || !file.size || file.size >= reviewImageLimit) throw new Error('请选择小于 5 MiB 的图片')
        const image = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
          reader.onerror = () => reject(new Error('无法读取图片，请重新选择'))
          reader.readAsDataURL(file)
        })
        if (user?.id !== owner || pendingSubmission !== submission || !dialog('submit-dialog').open) return
        await api('reviews/submit-image', 'POST', { ...metadata, image }, undefined, headers)
      } else {
        if (submission.marks.length < minimumReviewMarks) throw new Error(`画板至少有 ${minimumReviewMarks} 笔才能投稿`)
        await api('reviews/submit', 'POST', { ...metadata, marks: submission.marks, mode: submission.mode }, undefined, headers)
      }
      if (pendingSubmission !== submission || user?.id !== owner) return
      pendingSubmission = undefined
      reloadSavedReviews()
      dialog('submit-dialog').close()
      showIslandNotice('投稿成功，审核通过后将在猫窝公开')
    } catch (error) {
      if (pendingSubmission === submission) status.textContent = error instanceof Error ? error.message : '投稿失败，请重试'
    }
  })

  bind('save-review', async () => {
    if (studioMode === 'online') { send({ type: 'save' }); return }
    const { saveLocalReview } = await import('./local-boards.js')
    const saved = saveLocalReview('自由试画', null, painter.snapshot(), historyRetentionDays)
    if (saved) reloadSavedReviews()
    showIslandNotice(saved ? '本机复盘已保存' : `至少完成 ${minimumReviewMarks} 笔才能保存复盘`)
  })

  function soloRecordStatus(record: SoloExerciseRecord) {
    if (record.marks.length < minimumReviewMarks) return `未存入历史，至少需 ${minimumReviewMarks} 笔`
    const local = { pending: '本机保存中', saved: '已存本机', failed: '本机未保存', unavailable: '本机未保存' }[record.localSave]
    const cloud = {
      pending: '云端保存中', saved: '已存云端', failed: '云端未保存',
      unavailable: '未使用云端', unconfirmed: '云端保存未确认',
    }[record.cloudSave]
    return `${local} · ${cloud}`
  }

  function renderSoloSaveStatus() {
    const status = el('solo-save-status')
    const active = view === 'studio' && studioMode === 'solo' ? exercise : undefined
    status.hidden = !active
    if (!active) {
      if (status.textContent) {
        status.textContent = ''
        syncIslandSummary()
      }
      return
    }
    const latest = active.records.at(-1)
    const text = (active.phase === 'reveal' || active.phase === 'finished') && latest ? soloRecordStatus(latest)
      : soloSaveTimer ? '正在保存本机练习进度'
        : soloRecoverySaved ? '本机练习进度已保存' : '本机练习进度未保存'
    if (status.textContent !== text) {
      status.textContent = text
      syncIslandSummary()
    }
  }

  function persistSoloRecovery() {
    clearTimeout(soloSaveTimer)
    soloSaveTimer = 0
    if (!exercise || studioMode !== 'solo' || (view !== 'studio' && view !== 'settings')) return
    const { deadline, choiceRequest: _choiceRequest, ...saved } = exercise
    soloRecoverySaved = writeSoloRecovery({
      ...saved,
      remainingMs: deadline ? Math.max(1, deadline - Date.now()) : 0,
      marks: exercise.phase === 'drawing' ? painter.snapshot() : [],
    })
    renderSoloSaveStatus()
  }

  function refreshExerciseSave(active: Exercise) {
    if (exercise !== active || studioMode !== 'solo') return
    persistSoloRecovery()
    if (view === 'studio') renderLocalSidebar()
    if (active.phase === 'reveal') {
      const latest = active.records.at(-1)
      if (latest) el('round-reveal-detail').textContent = `完成笔画 ${latest.marks.length} 笔 · ${soloRecordStatus(latest)}`
    }
  }

  async function saveSoloHistory(active: Exercise) {
    if (!active.records.some(record => record.localSave === 'pending')) return
    try {
      const { saveLocalReviewSession } = await import('./local-boards.js')
      const eligible = active.records.filter(record => record.marks.length >= minimumReviewMarks)
      const records = eligible.map(({ answer, marks, painter }) => ({ answer, marks, painter }))
      const saved = saveLocalReviewSession('单人练习 · ' + records.length + ' 题', records, historyRetentionDays, 'solo:' + active.id)
      for (const record of eligible) if (record.localSave === 'pending') record.localSave = saved ? 'saved' : 'failed'
      if (saved) reloadSavedReviews()
    } catch {
      for (const record of active.records) if (record.localSave === 'pending') record.localSave = 'failed'
    }
    refreshExerciseSave(active)
  }

  function captureExercise() {
    const active = exercise
    if (!active || active.phase !== 'drawing' || !active.answer) return
    const { answer } = active
    const marks = painter.snapshot()
    const eligible = marks.length >= minimumReviewMarks
    const cloudOwner = eligible && user?.id && (!active.owner || active.owner === user.id) ? user.id : undefined
    const record: SoloExerciseRecord = {
      answer, marks, painter: user?.name, localSave: eligible ? 'pending' : 'unavailable',
      cloudSave: cloudOwner ? 'pending' : 'unavailable',
    }
    active.records.push(record)
    if (eligible) void saveSoloHistory(active)
    if (!cloudOwner) return
    void api<{ review: Review | null }>('reviews', 'POST', { title: '单人练习', answer, marks, automatic: true },
      AbortSignal.timeout(8000), { [reviewAccountHeader]: cloudOwner }).then(({ review }) => {
      record.cloudSave = review ? 'saved' : 'failed'
      if (review) reloadSavedReviews()
    }).catch(error => {
      record.cloudSave = error instanceof ApiResponseError ? 'failed' : 'unconfirmed'
    }).finally(() => refreshExerciseSave(active))
  }

  function displayExerciseFinish() {
    painter.setEnabled(false)
    updateTools(false, false)
    setRoundStatus('练习完成')
    renderClock(-1)
    button('solo-next').hidden = true
    button('mobile-solo-next').hidden = true
    button('room-settings').hidden = true
    el('round-overlay').hidden = false
    el('phase-heading').textContent = '练习结果'
    el('phase-description').textContent = '本次完成 ' + (finishedExercise?.records?.length ?? 0) + ' 题'
    el('phase-players').replaceChildren()
    el('round-choices').hidden = true
    el('round-results').hidden = true
    button('phase-start').hidden = true
    button('suggest-link').hidden = true
    button('export').hidden = false
    button('phase-review').hidden = !finishedExercise?.records?.some(record => record.marks.length)
    if (!isChatOpen() && !studioLayout.isEditingLayout()) setChatOpen(true, { forPhase: true })
  }

  function showRoundReveal(round: string, answer: string, detail: string) {
    el('round-reveal-label').textContent = round + ' · 答案'
    el('round-reveal-answer').textContent = answer
    el('round-reveal-detail').textContent = detail
    el('round-reveal').hidden = false
  }

  function chooseExerciseWord(active: Exercise, word: string) {
    if (exercise !== active || active.phase !== 'choosing' || active.choiceRequest || !active.choices.includes(word)) return
    active.phase = 'drawing'
    audio.play('round-start')
    active.answer = word
    active.roundSeconds = active.seconds
    active.deadline = active.roundSeconds ? Date.now() + active.roundSeconds * 1000 : 0
    renderExerciseDrawing(active)
    persistSoloRecovery()
  }

  function renderExerciseDrawing(active: Exercise, audible = true) {
    el('round-overlay').hidden = true
    el('round-choices').hidden = true
    el('round-choices').replaceChildren()
    renderClock(-1)
    button('solo-next').hidden = false
    button('mobile-solo-next').hidden = false
    painter.setEnabled(true)
    updateTools(true, true)
    setRoundStatus(`第 ${active.index + 1}/${active.rounds} 题 · ${active.answer}`)
    if (chatOpenedForPhase && !studioLayout.getChatPinned()) setChatOpen(false)
    renderLocalSidebar()
    updateClock(audible)
  }

  function renderExerciseChoices(active: Exercise, loading: boolean) {
    setRoundStatus(`第 ${active.index + 1}/${active.rounds} 题 · 请选择题目`)
    el('round-overlay').hidden = false
    el('phase-heading').textContent = '选题'
    el('phase-description').textContent = loading ? '正在准备候选题…' : '选择一题，5 秒后自动更换候选'
    el('phase-players').replaceChildren()
    button('phase-start').hidden = true
    button('phase-review').hidden = true
    const choices = el('round-choices')
    choices.hidden = false
    choices.replaceChildren(...(loading ? [] : active.choices.map(word => makeButton(word, () => chooseExerciseWord(active, word)))))
    if (!isChatOpen() && !studioLayout.isEditingLayout()) setChatOpen(true, { forPhase: true })
    renderClock(-1)
    renderLocalSidebar()
  }

  async function loadExerciseChoices(active: Exercise) {
    if (exercise !== active || active.phase !== 'choosing') return
    active.choiceRequest?.abort()
    const request = new AbortController()
    active.choiceRequest = request
    active.deadline = 0
    renderExerciseChoices(active, true)
    persistSoloRecovery()
    const choices = el('round-choices')
    const query = new URLSearchParams({ category: active.category, rounds: '4', choices: '1' })
    for (const word of active.choices) query.append('exclude', word)
    try {
      const { words } = await api<{ words: string[] }>('practice?' + query, 'GET', undefined, request.signal)
      if (request.signal.aborted || exercise !== active) return
      if (!words.length) throw new Error('该分类暂无可用题目')
      active.choices = words
      active.deadline = Date.now() + 5000
      renderExerciseChoices(active, false)
      persistSoloRecovery()
    } catch (error) {
      if (request.signal.aborted || exercise !== active) return
      el('phase-description').textContent = error instanceof Error ? error.message : '候选题加载失败'
      choices.replaceChildren(makeButton('重试', () => { void loadExerciseChoices(active) }))
    } finally {
      if (active.choiceRequest === request) active.choiceRequest = undefined
    }
  }

  function nextExercise() {
    if (!exercise || exercise.phase !== 'drawing' || !exercise.answer) return
    painter.finishActiveStroke()
    captureExercise()
    exercise.phase = 'reveal'
    audio.play('reveal')
    exercise.deadline = Date.now() + 5000
    renderExerciseReveal(exercise)
    persistSoloRecovery()
  }

  function renderExerciseReveal(active: Exercise, audible = true) {
    painter.setEnabled(false)
    updateTools(false, false)
    button('solo-next').hidden = true
    button('mobile-solo-next').hidden = true
    setRoundStatus('答案：' + active.answer)
    const latest = active.records.at(-1)
    showRoundReveal(`第 ${active.index + 1}/${active.rounds} 题`, active.answer ?? '',
      latest ? `完成笔画 ${latest.marks.length} 笔 · ${soloRecordStatus(latest)}` : '')
    renderLocalSidebar()
    updateClock(audible)
  }

  function advanceExercise() {
    const active = exercise
    if (!active || active.phase !== 'reveal') return
    el('round-reveal').hidden = true
    active.index++
    if (active.index >= active.rounds) {
      finishExercise(active)
      persistSoloRecovery()
      return
    }
    active.phase = 'choosing'
    active.answer = null
    painter.accept({ type: 'board', marks: [] })
    syncUndoRedo(true)
    void loadExerciseChoices(active)
  }

  function finishExercise(active: Exercise) {
    active.phase = 'finished'
    active.deadline = 0
    const { records, startedAt } = active
    const [first] = records
    finishedExercise = { title: '单人练习复盘', answer: first.answer, marks: first.marks, records, createdAt: startedAt }
    renderLocalSidebar()
    displayExerciseFinish()
  }

  function tryRestoreSolo(owner?: string | null) {
    if (view !== 'lobby') return false
    const saved = readSoloRecovery()
    if (!saved || (owner !== undefined && owner !== saved.owner)) return false
    setupStudio('solo', '单人练习')
    const { remainingMs, marks, ...previous } = saved
    const active = {
      ...previous,
      deadline: remainingMs ? Date.now() + remainingMs : 0,
    }
    exercise = active
    for (const record of active.records) if (record.cloudSave === 'pending') record.cloudSave = 'unconfirmed'
    if (active.phase === 'drawing') {
      painter.accept({ type: 'board', marks })
      renderExerciseDrawing(active, false)
    } else if (active.phase === 'reveal') {
      painter.accept({ type: 'board', marks: active.records.at(-1)?.marks ?? [] })
      renderExerciseReveal(active, false)
    } else if (active.phase === 'finished') {
      painter.accept({ type: 'board', marks: active.records.at(-1)?.marks ?? [] })
      finishExercise(active)
    } else if (active.choices.length && active.deadline) {
      renderExerciseChoices(active, false)
      updateClock(false)
    } else void loadExerciseChoices(active)
    persistSoloRecovery()
    void saveSoloHistory(active)
    return true
  }

  function tryRestoreSoloOffline() {
    const url = new URL(location.href)
    const route = parseHashRoute(url.hash)
    if (url.searchParams.has('room') || parseAuthorHash(url.hash) || (route && route !== 'lobby' && route !== 'settings')) return false
    if (!tryRestoreSolo()) return false
    if (route === 'settings') navigateToRoute('settings')
    return true
  }

  function flushSoloRecovery() {
    if (studioMode === 'solo' && exercise?.phase === 'drawing') painter.finishActiveStroke()
    persistSoloRecovery()
  }
  window.addEventListener('pagehide', flushSoloRecovery)
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushSoloRecovery() })

  bind('solo-link', () => dialog('solo-dialog').showModal())
  bind('solo-next', nextExercise)
  bind('mobile-solo-next', nextExercise)
  submit('solo-form', fields => {
    const seconds = fields.has('untimed') ? 0 : Number(fields.get('seconds'))
    dialog('solo-dialog').close()
    setInvite()
    setupStudio('solo', '单人练习')
    exercise = {
      id: crypto.randomUUID(), owner: user?.id ?? null, startedAt: Date.now(),
      category: String(fields.get('category')), rounds: Number(fields.get('rounds')), index: 0,
      seconds, roundSeconds: 0, phase: 'choosing', deadline: 0, choices: [], answer: null, records: [],
    }
    return loadExerciseChoices(exercise)
  })

  let displayedZoom = 100
  canvas.addEventListener('zoomchange', event => {
    const zoom = Math.round((event as CustomEvent<{ zoom: number }>).detail.zoom * 100)
    if (zoom === displayedZoom) return
    displayedZoom = zoom
    el('studio-grid').classList.toggle('is-zoomed', zoom > 100)
    const pct = zoom + '%'
    const badge = button('zoom-badge')
    const reset = button('zoom-reset')
    badge.hidden = zoom <= 100
    badge.textContent = pct
    reset.textContent = pct
    button('zoom-out').disabled = zoom <= 100
    button('zoom-in').disabled = zoom >= 400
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
    if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
      if (document.querySelector('dialog[open]')) return
      if (button('nav-toggle').getAttribute('aria-expanded') === 'true') {
        setNavigation(false)
        button('nav-toggle').focus()
      } else if (view === 'studio' && studioLayout.exitImmersion()) {
        event.preventDefault()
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
      && !studioLayout.isEditingLayout()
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
        audio.touchFeedback()
      } else if (event.key === '/') {
        event.preventDefault()
        setChatOpen(true, { focusInput: true })
        audio.touchFeedback()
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) preserveBackgroundDraft()
    else updateClock(false)
    void updateWakeLock()
  })
  window.addEventListener('pagehide', preserveBackgroundDraft)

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
    if (hasAccount) {
      const profile = await api<{ email: string | null; verified: boolean; username: string | null }>('user/profile')
      form('email-form').reset()
      setEmailStatus(profile)
      form('username-form').reset()
      ;(form('username-form').elements.namedItem('username') as HTMLInputElement).value = profile.username ?? ''
    }
  }

  bind('settings-link', openPreferences)
  bind('studio-preferences', openPreferences)
  bind('settings-login-btn', () => openAccount(user ? 'login' : 'guest'))
  bind('settings-logout-btn', async () => {
    await api('auth/logout', 'POST')
    updateUser(null)
    accountChanges?.postMessage(null)
    feedback('已退出登录')
  })
  bind('settings-back', () => {
    show(settingsReturn === 'settings' ? 'lobby' : settingsReturn)
  })
  submit('email-form', async fields => {
    const profile = await api<{ email: string | null; verified: boolean }>('user/bind-email', 'POST', Object.fromEntries(fields))
    form('email-form').reset()
    setEmailStatus(profile)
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
    accountChanges?.postMessage(null)
    form('password-form').reset()
    feedback('密码已更换，旧登录会话已失效')
  })
  submit('username-form', async fields => {
    const { username } = await api<{ username: string }>('user/change-username', 'POST', Object.fromEntries(fields))
    form('username-form').reset()
    ;(form('username-form').elements.namedItem('username') as HTMLInputElement).value = username
    feedback('登录用户名已更新')
  })

  const paperControl = input('board-paper-color')
  const savedPaper = readPreference('moew-board-paper-color')
  if (savedPaper && /^#[a-f\d]{6}$/i.test(savedPaper)) painter.setPaperColor(savedPaper)
  else painter.setDarkPaper(readPreference('moew-dark-paper') === 'on')

  function syncPaperControls() {
    const color = painter.getPaperColor()
    paperControl.value = color
    input('dark-paper').checked = document.documentElement.dataset.paper === 'dark'
  }
  syncPaperControls()
  paperControl.addEventListener('input', () => {
    painter.setPaperColor(paperControl.value)
    syncPaperControls()
  })
  function savePaperChange() {
    const color = painter.getPaperColor()
    if (draftPracticeTitle && isPracticeOpen()) {
      if (color !== draftPaper) {
        draftPaper = color
        draftSync.noteEdit()
      }
    } else writePreference('moew-board-paper-color', color)
  }
  paperControl.addEventListener('change', () => {
    painter.setPaperColor(paperControl.value)
    syncPaperControls()
    savePaperChange()
  })
  input('dark-paper').addEventListener('change', () => {
    painter.setDarkPaper(input('dark-paper').checked)
    savePaperChange()
    syncPaperControls()
  })

  function navigateToRoute(target: HashRoute, confirmed = false) {
    if (!confirmed && target !== 'settings' && isPracticeOpen()) {
      const anchor = view === 'settings' ? '#settings' : studioOriginHash
      history.replaceState(null, '', anchor)
      requestStudioLeave(() => navigateToRoute(target, true))
      return
    }
    switch (target) {
      case 'lobby': lobby(confirmed); break
      case 'gallery': void openGallery().catch(showError); break
      case 'profile': void showProfile().catch(showError); break
      case 'drafts': void showDrafts().catch(showError); break
      case 'reviews': void showHistory().catch(showError); break
      case 'leaderboard': void showLeaderboard().catch(showError); break
      case 'settings': void openPreferences().catch(showError); break
      case 'admin':
        if (user?.role !== 'admin') lobby()
        void openAdminEntry().catch(showError)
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

  window.setInterval(updateClock, 200)
  window.setInterval(() => { if (view === 'lobby' && !document.hidden) void loadRooms().catch(() => undefined) }, 15_000)
  startArt()

  async function restoreInitialAccount() {
    const before = user
    const result = await api<{ user: User | null }>('me', 'GET', undefined, AbortSignal.timeout(6000))
    if (user !== before && user?.id !== result.user?.id) return false
    updateUser(result.user)
    applyFavoriteBrush(result.user?.favoriteBrush)
    const invite = new URL(location.href).searchParams.get('room')?.trim().toUpperCase()
    if (/^[A-Z2-9]{6}$/.test(invite ?? '')) {
      const field = form('join-form').elements.namedItem('room') as HTMLInputElement
      field.value = invite!
      const remembered = rememberedRoom()
      if (view === 'lobby' && !roomConnection) {
        if (remembered && remembered.room === invite && remembered.playerId === result.user?.id) joinRoom(invite!, '', true)
        else {
          if (remembered) rememberRoom()
          openJoin(invite!)
        }
      }
      return false
    }
    const authorId = parseAuthorHash(location.hash)
    if (authorId) {
      void openAuthorProfile(authorId).catch(showError)
      return false
    }
    const initialRoute = parseHashRoute(location.hash)
    if ((!initialRoute || initialRoute === 'lobby' || initialRoute === 'settings') && tryRestoreSolo(result.user?.id ?? null)) {
      if (initialRoute === 'settings') navigateToRoute('settings')
      return false
    }
    if (initialRoute && initialRoute !== 'lobby') {
      navigateToRoute(initialRoute)
      return false
    }
    return true
  }

  function recoverRoomWhenOnline(room: string) {
    const status = el('lobby-resume-status')
    status.hidden = false
    let timer: number | undefined
    let running = false
    function finish() {
      clearTimeout(timer)
      window.removeEventListener('online', retry)
      status.hidden = true
    }
    function retry() {
      if (running) return
      clearTimeout(timer)
      if (view !== 'lobby' || roomConnection || new URL(location.href).searchParams.get('room') !== room) {
        finish()
        return
      }
      if (navigator.onLine === false) return
      running = true
      void restoreInitialAccount().then(finish, () => {
        timer = window.setTimeout(retry, 2500)
      }).finally(() => { running = false })
    }
    window.addEventListener('online', retry)
    retry()
  }

  const initialAccount = restoreInitialAccount().catch(error => {
    const remembered = rememberedRoom()
    const invite = new URL(location.href).searchParams.get('room')
    if (remembered && remembered.room === invite) {
      recoverRoomWhenOnline(remembered.room)
      return false
    }
    window.addEventListener('online', () => {
      if (!user) void restoreInitialAccount().catch(showError)
    }, { once: true })
    if (tryRestoreSoloOffline()) return false
    throw error
  })
  void Promise.all([initialAccount, refreshAdminSetup()]).then(([plainLobby, status]) => {
    if (plainLobby && status.available && status.requiresToken === false && user?.role !== 'admin'
      && view === 'lobby' && !roomConnection && !document.querySelector('dialog[open]')) {
      openAdminSetup(status)
    }
  }).catch(showError)
  void Promise.all([loadRooms(), loadHome()]).catch(showError)
  void publicStats.load()

  dialog('setup-dialog').addEventListener('close', () => form('setup-form').reset())
  submit('setup-form', async fields => {
    const setupDialog = dialog('setup-dialog')
    const errorOutput = el('setup-error')
    errorOutput.hidden = true
    let result: { user: User }
    try {
      result = await api<{ user: User }>('auth/setup-admin', 'POST', Object.fromEntries(fields))
    } catch (error) {
      const current = await refreshAdminSetup().catch(() => undefined)
      if (!setupDialog.open) return
      if (current?.initialized) {
        form('setup-form').reset()
        setupDialog.close()
        openAdminLogin()
        feedback('管理员已创建，请登录')
      } else {
        errorOutput.textContent = error instanceof Error ? error.message : '创建管理员失败，请重试'
        errorOutput.hidden = false
      }
      return
    }
    adminSetup = { initialized: true, available: false, requiresToken: false }
    updateUser(result.user)
    accountChanges?.postMessage(null)
    form('setup-form').reset()
    if (setupDialog.open) {
      setupDialog.close()
      await showAdmin()
      feedback('管理员账号已创建')
    }
  })
}

if (typeof document !== 'undefined') initApp()
