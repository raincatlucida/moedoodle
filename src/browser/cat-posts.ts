import type { ReviewDetail, ReviewDownloads } from '../shared/protocol.js'
import { api, dialog, el, makeButton, showError } from './api.js'
import { renderMarksToCanvas } from './board-render.js'
import { downloadCloudReview } from './review-downloads.js'

function imageUrl(id: number, thumbnail = false) {
  return `/api/reviews/${id}/image${thumbnail ? '?size=thumbnail' : ''}`
}

export function postThumbnail(id: number, title: string, open: () => void) {
  const button = makeButton('', open, `查看「${title}」`)
  button.className = 'cat-post-hero-button'
  const image = document.createElement('img')
  image.src = imageUrl(id, true)
  image.alt = ''
  image.loading = 'lazy'
  image.decoding = 'async'
  button.append(image)
  return button
}

export function postDate(timestamp: number) {
  return new Date(timestamp).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })
}

export function setupCatPosts(options: {
  authorButton: (id: string | null | undefined, name: string) => HTMLElement
  playback: (id: number) => Promise<void>
  remix: (review: ReviewDetail) => void
  onLike: (id: number, liked: boolean, likes: number) => void
}) {
  const modal = dialog('cat-post-dialog')
  const title = el('cat-post-title')
  const content = el('cat-post-content')
  let pending: AbortController | undefined

  modal.addEventListener('close', () => {
    if (modal.open) return
    pending?.abort()
    pending = undefined
    content.replaceChildren()
  })

  async function open(id: number) {
    pending?.abort()
    const request = new AbortController()
    pending = request
    title.textContent = '作品详情'
    content.textContent = '正在加载作品…'
    content.setAttribute('aria-busy', 'true')
    if (!modal.open) modal.showModal()
    try {
      const { review } = await api<{ review: ReviewDetail }>(`reviews/${id}?view=1`, 'GET', undefined, request.signal)
      if (request.signal.aborted || !modal.open) return
      render(review)
    } catch (error) {
      if (request.signal.aborted) return
      const feedback = document.createElement('p')
      feedback.setAttribute('role', 'status')
      feedback.textContent = error instanceof Error ? error.message : '作品加载失败'
      content.replaceChildren(feedback, makeButton('重试', () => { void open(id) }))
    } finally {
      if (pending === request) {
        pending = undefined
        content.setAttribute('aria-busy', 'false')
      }
    }
  }

  function render(review: ReviewDetail) {
    title.textContent = review.title
    const meta = document.createElement('div')
    meta.className = 'cat-post-meta'
    const date = document.createElement('time')
    const timestamp = review.publishedAt ?? review.createdAt
    date.dateTime = new Date(timestamp).toISOString()
    date.textContent = postDate(timestamp)
    meta.append(options.authorButton(review.authorId, review.author ?? '画师'), date, ` · ${review.views} 次浏览`)

    const hero = review.hasImage ? document.createElement('img') : document.createElement('canvas')
    hero.className = 'cat-post-main-image'
    if (hero instanceof HTMLImageElement) {
      hero.src = imageUrl(review.id)
      hero.alt = review.title
    } else {
      hero.width = 960
      hero.height = 720
      hero.setAttribute('role', 'img')
      hero.setAttribute('aria-label', review.title)
      const ctx = hero.getContext('2d')
      if (ctx) renderMarksToCanvas(ctx, review.marks)
    }

    const tags = document.createElement('div')
    tags.className = 'gallery-card-tags'
    for (const text of [...review.tags, review.activityTitle, review.activityAward]) {
      if (!text) continue
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = text
      tags.append(chip)
    }

    const body = document.createElement('p')
    body.className = 'cat-post-body'
    body.textContent = review.body ?? ''
    body.hidden = !review.body

    const actions = document.createElement('div')
    actions.className = 'actions'
    const like = makeButton('', () => {
      like.disabled = true
      void api<{ liked: boolean; likes: number }>(`reviews/${review.id}/like`, 'POST', {}).then(({ liked, likes }) => {
        setLike(liked, likes)
        options.onLike(review.id, liked, likes)
      }).catch(showError).finally(() => { like.disabled = false })
    })
    function setLike(liked: boolean, likes: number) {
      like.textContent = `点赞 ${likes}`
      like.setAttribute('aria-pressed', String(liked))
      like.classList.toggle('is-liked', liked)
    }
    setLike(review.liked, review.likes)
    actions.append(like)
    if (!review.hasImage) {
      const downloads = document.createElement('small')
      function updateDownloads(counts: ReviewDownloads) {
        downloads.textContent = `PNG 下载 ${counts.pngDownloads} · PDF 下载 ${counts.pdfDownloads}`
      }
      updateDownloads({ pngDownloads: review.pngDownloads ?? 0, pdfDownloads: review.pdfDownloads ?? 0 })
      meta.append(downloads)
      actions.append(
        makeButton('复盘', () => { modal.close(); void options.playback(review.id).catch(showError) }),
        makeButton('继续创作', () => { modal.close(); options.remix(review) }),
        makeButton('下载 PNG', () => { void downloadCloudReview(review.id, 'png', updateDownloads).catch(showError) }),
        makeButton('PDF', () => { void downloadCloudReview(review.id, 'pdf', updateDownloads).catch(showError) }),
      )
    }
    content.replaceChildren(meta, hero, tags, body, actions)
  }

  return { open, close: () => modal.close() }
}
