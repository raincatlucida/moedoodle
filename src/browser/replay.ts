import { modeLabels, type GalleryPeriod, type Mark, type Review, type ReviewDetail, type User } from '../shared/protocol.js'
import { minimumReviewMarks, reviewAccountHeader, reviewPeriodStart } from '../shared/review-posts.js'
import { api, bind, button, el, feedback, input, makeButton, select, showError } from './api.js'
import { downloadMarksPng, renderMarksToCanvas } from './board-render.js'
import type { DrawingCanvas } from './canvas.js'
import { watchListSearch } from './list-search.js'
import type { LocalReview } from './local-boards.js'
import { downloadCloudReview, downloadReviewPdf, reportReviewDownload } from './review-downloads.js'

export interface ExerciseRecord {
  answer: string | null
  marks: Mark[]
  painter?: string
}

export interface ReplayReview extends LocalReview {
  reviewId?: number
  author?: string | null
  authorId?: string | null
  likes?: number
  views?: number
  tags?: string[]
  liked?: boolean
  featured?: number
  submitted?: number
  background?: string
  submittable?: boolean
}

export type ReplayReturnTarget = 'reviews' | 'admin' | 'lobby' | 'gallery' | 'profile' | 'leaderboard'

const allowedReturnTargets = new Set<ReplayReturnTarget>([
  'reviews', 'admin', 'lobby', 'gallery', 'profile', 'leaderboard',
])

function matchesLocalReview(item: LocalReview, query: string) {
  const q = query.toLocaleLowerCase()
  const answers = Array.isArray(item.records) ? item.records.map(record => record?.answer) : []
  return !q || [item.title, item.answer, ...answers]
    .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(q))
}

function compareReviewTime(left: LocalReview | Review, right: LocalReview | Review) {
  return Number(Boolean(right.favorite)) - Number(Boolean(left.favorite))
    || right.createdAt - left.createdAt || String(right.id).localeCompare(String(left.id))
}

export interface ReplayHost {
  painter: DrawingCanvas
  getView: () => string
  getStudioMode: () => 'online' | 'practice' | 'solo' | 'replay'
  setStudioMode: (mode: 'online' | 'practice' | 'solo' | 'replay') => void
  setupStudio: (mode: 'replay', title: string) => void
  setInvite: (room?: string) => void
  showProgress: (seconds: number, total?: number) => void
  setRoundStatus: (text: string) => void
  restoreOnlineState: () => void
  openSubmitDialog: (payload: { answer: string | null; marks: Mark[]; title?: string }) => void
  openImagePost?: (id: number) => Promise<void>
  getUser?: () => User | null
  getHistoryRetentionDays?: () => number | undefined
  onRemix?: (record: { title: string; marks: Mark[]; background?: string }) => void
  onAuthorClick?: (authorId: string, authorName: string) => void
  onLikeToggle?: (reviewId: number, liked: boolean, likes: number) => void
  minigameHistory?: { loadHistory: () => Promise<void>; hideHistory: () => void; resetHistory: () => void }
}

export function createReplayController(host: ReplayHost) {
  let replayFrame = 0
  let replayMarks: Mark[] = []
  let replayRecords: ExerciseRecord[] = []
  let replayMarkIndex = 0
  let replayPointIndex = 0
  let replayPlaying = false
  let replayNextAt = 0
  let returnTarget: ReplayReturnTarget = 'reviews'
  let matchReplayBoard: Mark[] | undefined
  let currentReview: ReplayReview | undefined
  let canSubmit = false

  let reviewOffset = 0
  let reviewHasMore = false
  let reviewRequest = 0
  let reviewLoading = false
  let reviewSnapshot: string | undefined
  let reviewRetryReset = true
  let localReviewRows: LocalReview[] = []
  const cloudReviewRows = new Map<number, Review>()
  const favoriteButtons = new Map<string, HTMLButtonElement>()
  const changingFavorite = new Set<string>()
  let likePending = false

  function setPlaying(playing: boolean) {
    replayPlaying = playing
    cancelAnimationFrame(replayFrame)
    button('replay-play').textContent = playing ? '暂停' : '播放'
    if (playing) {
      replayNextAt = 0
      replayFrame = requestAnimationFrame(step)
    }
  }

  function reset() {
    host.painter.accept({ type: 'board', marks: [] })
    replayMarkIndex = 0
    replayPointIndex = 0
    input('replay-progress').value = '0'
    setPlaying(true)
  }

  function syncReplayMeta(review: ReplayReview) {
    canSubmit = Boolean(review.submittable ?? (!review.featured && !review.submitted && review.reviewId === undefined))
    const submitBtn = document.getElementById('replay-submit') as HTMLButtonElement | null
    if (submitBtn) {
      submitBtn.hidden = !canSubmit
      submitBtn.disabled = !canSubmit
    }

    const remixBtn = document.getElementById('replay-remix') as HTMLButtonElement | null
    if (remixBtn) remixBtn.hidden = !host.onRemix

    const likeBtn = document.getElementById('replay-like') as HTMLButtonElement | null
    if (likeBtn) {
      if (typeof review.reviewId !== 'number') {
        likeBtn.hidden = true
      } else {
        const liked = Boolean(review.liked)
        const likes = review.likes ?? 0
        likeBtn.hidden = false
        likeBtn.textContent = `${liked ? '♥' : '♡'} ${likes}`
        likeBtn.classList.toggle('is-liked', liked)
        likeBtn.setAttribute('aria-pressed', String(liked))
      }
    }

    const authorBtn = document.getElementById('replay-author') as HTMLButtonElement | null
    if (authorBtn) {
      if (!review.author) {
        authorBtn.hidden = true
      } else {
        authorBtn.hidden = false
        authorBtn.textContent = review.author
        authorBtn.disabled = !review.authorId
      }
    }

    const tagsEl = document.getElementById('replay-tags')
    if (tagsEl) {
      if (!review.tags?.length) {
        tagsEl.hidden = true
        tagsEl.replaceChildren()
      } else {
        tagsEl.hidden = false
        tagsEl.replaceChildren(...review.tags.map(tag => {
          const chip = document.createElement('span')
          chip.className = 'tag-chip'
          chip.textContent = '#' + tag
          return chip
        }))
      }
    }
  }

  function showRecord(index: number) {
    const record = replayRecords[index]
    if (!record) return
    const title = record.answer ? '答案：' + record.answer : '茶绘复盘'
    host.setRoundStatus((replayRecords.length > 1 ? '第 ' + (index + 1) + ' 题 · ' : '') +
      title + (record.painter ? ' · ' + record.painter : ''))
    select('replay-round').value = String(index)
    for (const [idx, card] of [...el('replay-grid').children].entries()) {
      card.setAttribute('aria-current', String(idx === index))
    }
    replayMarks = record.marks
    const submitButton = document.getElementById('replay-submit') as HTMLButtonElement | null
    if (submitButton) {
      const eligible = replayMarks.filter(mark => mark.complete).length >= minimumReviewMarks
      submitButton.disabled = !canSubmit || !eligible
      submitButton.title = eligible ? '' : `画板至少有 ${minimumReviewMarks} 笔才能投稿`
    }
    input('replay-progress').max = String(replayMarks.length)
    reset()
  }

  function renderReplayGrid() {
    const grid = el('replay-grid')
    grid.hidden = replayRecords.length < 2
    if (grid.hidden) { grid.replaceChildren(); return }
    grid.replaceChildren(...replayRecords.map((record, index) => {
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'replay-round-card'
      const thumb = document.createElement('canvas')
      thumb.width = 240
      thumb.height = 180
      const tctx = thumb.getContext('2d', { willReadFrequently: true })
      if (tctx) renderMarksToCanvas(tctx, record.marks)
      const label = document.createElement('strong')
      label.textContent = `第 ${index + 1} 题 · ${record.answer ?? '共画'}`
      card.append(thumb, label)
      card.addEventListener('click', () => showRecord(index))
      return card
    }))
  }

  function step(now: number) {
    if (!replayPlaying || host.getView() !== 'studio' || host.getStudioMode() !== 'replay') return
    const speed = Number(select('replay-speed').value)
    const interval = 27 / speed
    if (!replayNextAt || now - replayNextAt > 250) replayNextAt = now
    for (let steps = 0; steps < 8 && now >= replayNextAt; steps++) {
      const mark = replayMarks[replayMarkIndex]
      if (!mark) { setPlaying(false); return }
      if (!replayPointIndex) {
        host.painter.accept({ type: 'mark', mark: { ...mark, points: mark.points.slice(0, 1), complete: false } })
        replayPointIndex = 1
      } else {
        const end = Math.min(mark.points.length, replayPointIndex + 4)
        const added = mark.points.slice(replayPointIndex, end)
        if (added.length) host.painter.accept({ type: 'points', id: mark.id, points: added })
        replayPointIndex = end
      }
      if (replayPointIndex >= mark.points.length) {
        host.painter.accept({ type: 'end', id: mark.id })
        replayMarkIndex++
        input('replay-progress').value = String(replayMarkIndex)
        replayPointIndex = 0
      }
      replayNextAt += interval
    }
    replayFrame = requestAnimationFrame(step)
  }

  function play(review: ReplayReview) {
    currentReview = review
    if (host.getView() === 'studio' && host.getStudioMode() === 'online') {
      matchReplayBoard = host.painter.snapshot()
      host.painter.setEnabled(false)
      host.setStudioMode('replay')
      el('round-overlay').hidden = true
      el('replay-controls').hidden = false
      el('room-sidebar').hidden = true
      el('studio-grid').classList.add('solo')
      button('leave').setAttribute('aria-label', '返回画室')
      button('leave').title = '返回画室'
      host.showProgress(0)
    } else {
      const current = host.getView() as ReplayReturnTarget
      returnTarget = allowedReturnTargets.has(current) ? current : 'reviews'
      host.setupStudio('replay', review.title)
      host.setInvite()
    }
    replayRecords = review.records?.length ? review.records : [review]
    if (review.createdAt) {
      el('room-mode').textContent = '画室复盘 · ' + new Date(review.createdAt).toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      })
    }
    el('replay-round-field').hidden = replayRecords.length < 2
    select('replay-round').replaceChildren(...replayRecords.map((record, index) =>
      new Option('第 ' + (index + 1) + ' 题' + (record.answer ? ' · ' + record.answer : ''), String(index))))
    syncReplayMeta(review)
    renderReplayGrid()
    showRecord(0)
  }

  async function openCloud(
    id: number,
    originOrOptions?: ReplayReturnTarget | { origin?: ReplayReturnTarget; submittable?: boolean; countView?: boolean },
  ) {
    const explicitOrigin = typeof originOrOptions === 'string' ? originOrOptions : originOrOptions?.origin
    const options = typeof originOrOptions === 'object' ? originOrOptions : undefined
    const origin = explicitOrigin ?? (host.getView() as ReplayReturnTarget)
    const { review } = await api<{ review: ReviewDetail }>('reviews/' + id + (options?.countView === false ? '' : '?view=1'))
    if (!allowedReturnTargets.has(origin) || (!explicitOrigin && origin !== host.getView())) return
    if (review.hasImage && host.openImagePost) { await host.openImagePost(id); return }
    const viewer = host.getUser?.() ?? null
    const nonSubmittableView = origin === 'gallery' || origin === 'lobby' || origin === 'admin' || origin === 'leaderboard'
    const isOwner = Boolean(
      viewer && (review.authorId ? review.authorId === viewer.id : review.author === viewer.name),
    )
    const defaultSubmittable =
      !nonSubmittableView && !review.featured && !review.submitted && (host.getUser ? isOwner : false)
    const submittable = options?.submittable ?? defaultSubmittable
    play({
      reviewId: review.id,
      title: review.title,
      answer: review.answer,
      marks: review.marks,
      createdAt: review.createdAt,
      author: review.author,
      authorId: review.authorId,
      likes: review.likes,
      views: review.views,
      tags: review.tags,
      liked: review.liked,
      featured: review.featured,
      submitted: review.submitted,
      submittable,
    })
    if (explicitOrigin) returnTarget = explicitOrigin
  }

  function finishMatchReplay(restoreState: boolean) {
    if (!matchReplayBoard) return
    setPlaying(false)
    host.painter.accept({ type: 'board', marks: matchReplayBoard })
    matchReplayBoard = undefined
    el('replay-controls').hidden = true
    el('room-sidebar').hidden = false
    el('studio-grid').classList.remove('solo')
    host.setStudioMode('online')
    button('leave').setAttribute('aria-label', '回大厅')
    button('leave').title = '回大厅'
    if (restoreState) host.restoreOnlineState()
  }

  function renderReviewRows() {
    favoriteButtons.clear()
    const items = [...localReviewRows, ...cloudReviewRows.values()].sort(compareReviewTime)
    el('review-list').replaceChildren(...items.map(item => {
      const row = document.createElement('li')
      const label = document.createElement('div')
      const title = document.createElement('strong')
      const detail = document.createElement('small')
      title.textContent = item.title
      const cloud = 'featured' in item
      const mode = cloud ? item.mode : undefined
      const fallback = cloud && item.hasImage ? '图片作品' : mode === 'solo' ? '单人绘画'
        : mode && mode !== 'multiplayer' ? modeLabels[mode] : cloud ? '联机复盘' : '自由试画'
      const description = !cloud && item.records?.length ? item.records.length + ' 题' : item.answer ?? fallback
      const date = item.createdAt > 0 ? new Date(item.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '日期未知'
      detail.textContent = `${date} · ${description} · ${cloud ? (item.featured ? '精选' : '云端') : '本机'}`
      label.append(title, detail)
      const actions = document.createElement('div')
      actions.className = 'actions'
      if (cloud && item.hasImage) {
        actions.append(makeButton('查看', () => { void host.openImagePost?.(item.id).catch(showError) }, `查看 ${item.title}`))
      } else {
        actions.append(makeButton('播放', () => {
          if (cloud) void openCloud(item.id).catch(showError)
          else play(item)
        }, `播放 ${item.title}`))
        actions.append(makeButton('PDF', () => {
          if (cloud) {
            void downloadCloudReview(item.id, 'pdf').catch(showError)
          } else {
            void downloadReviewPdf(item, host.painter.getPaperColor()).catch(showError)
          }
        }, `导出 ${item.title} 为 PDF`))
      }
      const localId = !cloud ? item.id : undefined
      if (localId || cloud && select('review-source').value !== 'featured') {
        const favoriteKey = cloud ? `cloud:${item.id}` : `local:${localId}`
        const text = item.favorite ? '取消收藏' : '收藏并置顶'
        const favorite = makeButton(text, () => {
          const owner = host.getUser?.()?.id
          if (changingFavorite.has(favoriteKey) || cloud && !owner) return
          const focused = document.activeElement === favorite
          const next = !item.favorite
          changingFavorite.add(favoriteKey)
          favorite.disabled = true
          void (async () => {
            if (cloud && owner) {
              await api(`reviews/${item.id}/favorite`, 'PATCH', { favorite: next }, undefined, { [reviewAccountHeader]: owner })
              if (host.getUser?.()?.id !== owner) return
            } else if (localId) {
              const { setLocalReviewFavorite } = await import('./local-boards.js')
              setLocalReviewFavorite(localId, next)
            }
            if (host.getView() === 'reviews') await loadReviews()
            else invalidateReviews()
          })().catch(showError).finally(() => {
            changingFavorite.delete(favoriteKey)
            const control = favoriteButtons.get(favoriteKey)
            if (control) control.disabled = false
            if (focused && host.getView() === 'reviews') (control ?? input('review-search')).focus({ preventScroll: true })
          })
        }, `${text} · ${item.title}`)
        favorite.setAttribute('aria-pressed', String(Boolean(item.favorite)))
        favorite.disabled = changingFavorite.has(favoriteKey)
        favorite.title = '收藏的记录会置顶并保留'
        favoriteButtons.set(favoriteKey, favorite)
        actions.append(favorite)
      }
      if (localId && !item.favorite) actions.append(makeButton('删除', () => {
        if (!window.confirm('删除这一条本机复盘？')) return
        void import('./local-boards.js').then(async module => {
          module.deleteLocalReview(localId)
          await loadReviews()
        }).catch(showError)
      }, `删除 ${item.title}`))
      row.append(label, actions)
      return row
    }))
  }

  const periodFilter = select('review-period')
  const favoriteFilter = input('review-favorites')

  function reviewListKey() {
    return JSON.stringify([select('review-source').value, input('review-search').value.trim(), periodFilter.value, favoriteFilter.checked])
  }

  function invalidateReviews() {
    reviewSnapshot = undefined
    reviewRequest += 1
    reviewOffset = 0
    reviewHasMore = false
    reviewLoading = false
  }

  function ensureReviews() {
    if (reviewSnapshot !== reviewListKey()) return loadReviews()
  }

  async function loadReviews(resetList = true) {
    const key = reviewListKey()
    const source = select('review-source').value
    const query = input('review-search').value.trim()
    const period = (periodFilter.value || 'all') as GalleryPeriod
    const favoriteOnly = source !== 'featured' && favoriteFilter.checked
    const list = el('review-list')
    const count = el('review-count')
    const more = button('review-more')
    const retry = button('review-retry')
    const showMinigames = source === 'minigames' && Boolean(host.minigameHistory)
    el('review-favorites-field').hidden = source === 'featured'
    list.hidden = showMinigames
    count.hidden = showMinigames
    if (showMinigames) {
      invalidateReviews()
      retry.hidden = true
      more.hidden = true
      button('review-clear').hidden = false
      await host.minigameHistory?.loadHistory()
      return
    }
    host.minigameHistory?.hideHistory()
    if (!resetList && reviewSnapshot !== key) resetList = true
    if (!resetList && (reviewLoading || !reviewHasMore)) return
    if (resetList) {
      invalidateReviews()
      localReviewRows = []
      cloudReviewRows.clear()
      list.replaceChildren()
      more.hidden = true
    }
    const filtered = Boolean(query) || period !== 'all' || favoriteOnly
    button('review-clear').hidden = !filtered && source === 'all'
    list.setAttribute('aria-busy', 'true')
    count.textContent = resetList ? '正在加载历史记录…' : '正在加载更多历史记录…'
    retry.hidden = true
    more.disabled = true
    reviewLoading = true
    const generation = ++reviewRequest

    try {
      if (resetList && (source === 'all' || source === 'local')) {
        const { localReviews } = await import('./local-boards.js')
        if (generation !== reviewRequest) return
        const createdSince = reviewPeriodStart(period) ?? -Infinity
        localReviewRows = localReviews(host.getHistoryRetentionDays?.()).filter(item =>
          item.createdAt >= createdSince && (!favoriteOnly || item.favorite) && matchesLocalReview(item, query))
        renderReviewRows()
      }
      const url = new URLSearchParams()
      if (reviewOffset) url.set('offset', String(reviewOffset))
      if (source === 'featured') url.set('featured', '1')
      else {
        url.set('history', '1')
        url.set('favorite', favoriteOnly ? 'only' : 'all')
      }
      if (period !== 'all') url.set('period', period)
      if (query) {
        url.set('q', query)
        url.set('searchFields', 'title-answer')
      }
      const result = source === 'local' || (source !== 'featured' && !host.getUser?.()) ? { reviews: [], total: 0, hasMore: false }
        : await api<{ reviews: Review[]; total: number; hasMore: boolean }>('reviews?' + url)
      if (generation !== reviewRequest) return
      for (const item of result.reviews) cloudReviewRows.set(item.id, item)
      reviewOffset += result.reviews.length
      reviewHasMore = result.hasMore && result.reviews.length > 0
      reviewSnapshot = key
      renderReviewRows()
      const loaded = localReviewRows.length + cloudReviewRows.size
      count.textContent = loaded
        ? `已加载 ${loaded} / ${localReviewRows.length + result.total}`
        : source === 'cloud' && !host.getUser?.() ? '登录后可查看云端记录'
          : filtered ? '暂无符合当前筛选条件的历史记录' : '暂无可用复盘'
      more.hidden = !reviewHasMore
    } catch {
      if (generation !== reviewRequest) return
      reviewRetryReset = resetList
      count.textContent = '云端历史记录加载失败，请重试'
      more.hidden = true
      retry.hidden = false
    } finally {
      if (generation === reviewRequest) {
        reviewLoading = false
        more.disabled = false
        list.setAttribute('aria-busy', 'false')
      }
    }
  }

  select('replay-round').addEventListener('change', () => showRecord(Number(select('replay-round').value)))
  bind('replay-play', () => {
    if (replayMarkIndex >= replayMarks.length) reset()
    else setPlaying(!replayPlaying)
  })
  bind('replay-reset', reset)
  bind('replay-submit', () => {
    if (!canSubmit) return
    const idx = Number(select('replay-round').value) || 0
    const record = replayRecords[idx]
    if (!record || record.marks.filter(mark => mark.complete).length < minimumReviewMarks) return
    host.openSubmitDialog({
      answer: record.answer,
      marks: record.marks,
      title: record.answer ? `${record.answer}` : currentReview?.title,
    })
  })
  function replayPaper() {
    const selected = document.getElementById('export-background') as HTMLSelectElement | null
    if (selected?.value === 'white' || selected?.value === 'dark') return selected.value
    if (selected?.value === 'paper') return host.painter.getPaperColor()
    return currentReview?.background ?? host.painter.getPaperColor()
  }

  bind('replay-pdf', async () => {
    const review = currentReview
    if (!review) return
    await downloadReviewPdf(review, replayPaper())
    reportReviewDownload(review.reviewId, 'pdf')
  })
  document.getElementById('replay-png')?.addEventListener('click', () => {
    const idx = Number(select('replay-round').value) || 0
    const record = replayRecords[idx]
    if (!record) return
    const base = currentReview?.title || record.answer || 'moewdoodle'
    const name = replayRecords.length > 1 ? `${base}-第${idx + 1}题` : base
    const reviewId = currentReview?.reviewId
    void downloadMarksPng(record.marks, name, replayPaper(), () => reportReviewDownload(reviewId, 'png')).catch(showError)
  })
  document.getElementById('replay-remix')?.addEventListener('click', () => {
    const idx = Number(select('replay-round').value) || 0
    const record = replayRecords[idx]
    if (!record || !host.onRemix) return
    setPlaying(false)
    matchReplayBoard = undefined
    const title = record.answer
      ? `${currentReview?.title ?? ''} · ${record.answer}`.replace(/^ · /, '')
      : (currentReview?.title ?? '临摹作品')
    host.onRemix({
      title,
      marks: structuredClone(record.marks),
      ...(currentReview?.background ? { background: currentReview.background } : {}),
    })
  })
  const likeEl = document.getElementById('replay-like') as HTMLButtonElement | null
  likeEl?.addEventListener('click', () => {
    const reviewId = currentReview?.reviewId
    if (typeof reviewId !== 'number' || likePending) return
    likePending = true
    likeEl.disabled = true
    void (async () => {
      const response = await fetch(`/api/reviews/${reviewId}/like`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const contentType = response.headers.get('content-type') ?? ''
      const payload = contentType.includes('application/json')
        ? await response.json() as { likes?: number; liked?: boolean; error?: string }
        : null
      if (response.status === 401) {
        feedback(payload?.error || '请先登录后再点赞')
        return
      }
      if (!response.ok || typeof payload?.likes !== 'number' || typeof payload?.liked !== 'boolean') {
        throw new Error(typeof payload?.error === 'string' ? payload.error : '点赞失败，请重试')
      }
      if (currentReview?.reviewId === reviewId) {
        currentReview.liked = payload.liked
        currentReview.likes = payload.likes
        likeEl.textContent = `${payload.liked ? '♥' : '♡'} ${payload.likes}`
        likeEl.classList.toggle('is-liked', payload.liked)
        likeEl.setAttribute('aria-pressed', String(payload.liked))
      }
      host.onLikeToggle?.(reviewId, payload.liked, payload.likes)
    })().catch(showError).finally(() => {
      likePending = false
      likeEl.disabled = false
    })
  })
  document.getElementById('replay-author')?.addEventListener('click', () => {
    if (!currentReview?.authorId || !host.onAuthorClick) return
    host.onAuthorClick(currentReview.authorId, currentReview.author ?? '画师')
  })
  input('replay-progress').addEventListener('input', () => {
    setPlaying(false)
    replayMarkIndex = Number(input('replay-progress').value)
    replayPointIndex = 0
    host.painter.accept({ type: 'board', marks: replayMarks.slice(0, replayMarkIndex) })
  })

  function stepBy(delta: -1 | 1) {
    setPlaying(false)
    replayMarkIndex = Math.max(0, Math.min(replayMarks.length, replayMarkIndex + delta))
    replayPointIndex = 0
    input('replay-progress').value = String(replayMarkIndex)
    host.painter.accept({ type: 'board', marks: replayMarks.slice(0, replayMarkIndex) })
  }

  document.addEventListener?.('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if (host.getView() !== 'studio' || host.getStudioMode() !== 'replay') return
    const active = (document.activeElement ?? event.target) as HTMLElement | null
    const tag = active?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || active?.isContentEditable) return
    if (event.code === 'Space' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (replayMarkIndex >= replayMarks.length && !replayPlaying) reset()
      else setPlaying(!replayPlaying)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      stepBy(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      event.stopPropagation()
      stepBy(1)
    }
  }, true)
  bind('review-more', () => loadReviews(false))
  new IntersectionObserver(entries => {
    if (host.getView() === 'reviews' && !button('review-more').hidden && entries.some(entry => entry.isIntersecting)) {
      void loadReviews(false).catch(showError)
    }
  }, { rootMargin: '120px' }).observe(button('review-more'))
  bind('review-retry', () => loadReviews(reviewRetryReset))
  const cancelReviewSearch = watchListSearch(input('review-search'), () => {
    if (host.getView() === 'reviews') void loadReviews()
  })
  select('review-source').addEventListener('change', () => {
    cancelReviewSearch()
    void loadReviews()
  })
  for (const filter of [periodFilter, favoriteFilter]) filter.addEventListener('change', () => {
    cancelReviewSearch()
    void loadReviews()
  })
  bind('review-clear', () => {
    cancelReviewSearch()
    input('review-search').value = ''
    select('review-source').value = 'all'
    periodFilter.value = 'all'
    favoriteFilter.checked = false
    host.minigameHistory?.resetHistory()
    input('review-search').focus({ preventScroll: true })
    return loadReviews()
  })

  return {
    play,
    openCloud,
    loadReviews,
    ensureReviews,
    invalidateReviews,
    stop() {
      matchReplayBoard = undefined
      canSubmit = false
      setPlaying(false)
    },
    isInMatchReplay: () => Boolean(matchReplayBoard),
    setMatchReplayBoard(marks: Mark[]) { matchReplayBoard = marks },
    finishMatchReplay,
    getReturnTarget: () => returnTarget,
  }
}

export type ReplayController = ReturnType<typeof createReplayController>
