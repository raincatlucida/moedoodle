import type { Mark, Review } from '../shared/protocol.js'
import { api, bind, button, el, input, makeButton, select, showError } from './api.js'
import { drawStroke } from './brushes.js'
import type { DrawingCanvas } from './canvas.js'
import type { LocalReview } from './local-boards.js'
import { exportReviewPdf } from './pdf-export.js'

export interface ExerciseRecord {
  answer: string | null
  marks: Mark[]
  painter?: string
}

interface ReplayHost {
  painter: DrawingCanvas
  getView: () => string
  getStudioMode: () => 'online' | 'practice' | 'solo' | 'replay'
  setStudioMode: (mode: 'online' | 'practice' | 'solo' | 'replay') => void
  setupStudio: (mode: 'replay', title: string) => void
  setInvite: (room?: string) => void
  showProgress: (seconds: number, total?: number) => void
  restoreOnlineState: () => void
  openSubmitDialog: (payload: { answer: string | null; marks: Mark[]; title?: string }) => void
}

export function createReplayController(host: ReplayHost) {
  let replayFrame = 0
  let replayMarks: Mark[] = []
  let replayRecords: ExerciseRecord[] = []
  let replayMarkIndex = 0
  let replayPointIndex = 0
  let replayPlaying = false
  let replayNextAt = 0
  let returnTarget: 'reviews' | 'admin' | 'lobby' | 'gallery' = 'reviews'
  let matchReplayBoard: Mark[] | undefined
  let currentReview: LocalReview | undefined

  let reviewCursor: number | undefined
  let reviewRequest = 0
  let reviewLoaded = 0
  let localReviewCount = 0
  let reviewLoading = false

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

  function showRecord(index: number) {
    const record = replayRecords[index]
    if (!record) return
    const title = record.answer ? '答案：' + record.answer : '茶绘复盘'
    el('round-status').textContent = (replayRecords.length > 1 ? '第 ' + (index + 1) + ' 题 · ' : '') +
      title + (record.painter ? ' · ' + record.painter : '')
    select('replay-round').value = String(index)
    for (const [idx, card] of [...el('replay-grid').children].entries()) {
      card.setAttribute('aria-current', String(idx === index))
    }
    replayMarks = record.marks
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
      const tctx = thumb.getContext('2d')
      if (tctx) {
        tctx.fillStyle = '#ffffff'
        tctx.fillRect(0, 0, 240, 180)
        for (const m of record.marks) {
          if (m.points.length && m.pen.brush !== 'fill') drawStroke(tctx, m, 800)
        }
      }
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

  function play(review: LocalReview) {
    currentReview = review
    if (host.getView() === 'studio' && host.getStudioMode() === 'online') {
      matchReplayBoard = host.painter.snapshot()
      host.painter.setEnabled(false)
      host.setStudioMode('replay')
      el('round-overlay').hidden = true
      el('board-dock').hidden = true
      el('replay-controls').hidden = false
      el('room-sidebar').hidden = true
      el('studio-grid').classList.add('solo')
      button('leave').textContent = '返回画室'
      host.showProgress(0)
    } else {
      const current = host.getView()
      returnTarget = current === 'admin' || current === 'lobby' || current === 'gallery' ? current : 'reviews'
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
    renderReplayGrid()
    showRecord(0)
  }

  async function openCloud(id: number) {
    const origin = host.getView()
    const { review } = await api<{ review: Review & { marks: Mark[] } }>('reviews/' + id + '?view=1')
    if (!['reviews', 'admin', 'lobby', 'gallery'].includes(origin) || origin !== host.getView()) return
    play({ title: review.title, answer: review.answer, marks: review.marks, createdAt: review.createdAt })
  }

  function finishMatchReplay(restoreState: boolean) {
    if (!matchReplayBoard) return
    setPlaying(false)
    host.painter.accept({ type: 'board', marks: matchReplayBoard })
    matchReplayBoard = undefined
    host.setStudioMode('online')
    el('replay-controls').hidden = true
    el('board-dock').hidden = false
    el('room-sidebar').hidden = false
    el('studio-grid').classList.remove('solo')
    button('leave').textContent = '回大厅'
    if (restoreState) host.restoreOnlineState()
  }

  async function loadReviews(resetList: boolean) {
    if (!resetList && reviewLoading) return
    reviewLoading = true
    const generation = ++reviewRequest
    const url = new URLSearchParams()
    if (!resetList && reviewCursor) url.set('before', String(reviewCursor))
    const source = select('review-source').value
    if (source === 'featured') url.set('featured', '1')
    const [result, local] = await Promise.all([
      source === 'local' ? Promise.resolve({ reviews: [] as Review[], total: 0 }) : api<{ reviews: Review[]; total: number }>('reviews?' + url),
      resetList && source !== 'featured' ? import('./local-boards.js').then(module => module.localReviews()) : Promise.resolve([] as LocalReview[]),
    ]).finally(() => { if (generation === reviewRequest) reviewLoading = false })
    if (generation !== reviewRequest || host.getView() !== 'reviews') return

    const list = el('review-list')
    if (resetList) {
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
      actions.append(makeButton('播放', () => {
        if (cloud) void openCloud(item.id).catch(showError)
        else play(item)
      }, `播放 ${item.title}`))
      actions.append(makeButton('PDF', () => {
        if (cloud) {
          void api<{ review: Review & { marks: Mark[] } }>('reviews/' + item.id).then(({ review }) => {
            exportReviewPdf({ title: review.title, answer: review.answer, marks: review.marks, createdAt: review.createdAt })
          }).catch(showError)
        } else {
          exportReviewPdf(item)
        }
      }, `导出 ${item.title} 为 PDF`))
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
    if (resetList && !result.reviews.length && !local.length) {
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

  select('replay-round').addEventListener('change', () => showRecord(Number(select('replay-round').value)))
  bind('replay-play', () => {
    if (replayMarkIndex >= replayMarks.length) reset()
    else setPlaying(!replayPlaying)
  })
  bind('replay-reset', reset)
  bind('replay-submit', () => {
    const idx = Number(select('replay-round').value) || 0
    const record = replayRecords[idx]
    if (!record || !record.marks.length) return
    host.openSubmitDialog({
      answer: record.answer,
      marks: record.marks,
      title: record.answer ? `${record.answer}` : currentReview?.title,
    })
  })
  bind('replay-pdf', () => {
    if (currentReview) exportReviewPdf(currentReview)
  })
  input('replay-progress').addEventListener('input', () => {
    setPlaying(false)
    replayMarkIndex = Number(input('replay-progress').value)
    replayPointIndex = 0
    host.painter.accept({ type: 'board', marks: replayMarks.slice(0, replayMarkIndex) })
  })
  bind('review-more', () => loadReviews(false))
  new IntersectionObserver(entries => {
    if (host.getView() === 'reviews' && !button('review-more').hidden && entries.some(entry => entry.isIntersecting)) {
      void loadReviews(false).catch(showError)
    }
  }, { rootMargin: '120px' }).observe(button('review-more'))
  select('review-source').addEventListener('change', () => { void loadReviews(true).catch(showError) })

  return {
    play,
    openCloud,
    loadReviews,
    stop() {
      matchReplayBoard = undefined
      setPlaying(false)
    },
    isInMatchReplay: () => Boolean(matchReplayBoard),
    setMatchReplayBoard(marks: Mark[]) { matchReplayBoard = marks },
    finishMatchReplay,
    getReturnTarget: () => returnTarget,
  }
}
