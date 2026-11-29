import type { ReviewDetail, ReviewDownloadFormat, ReviewDownloads } from '../shared/protocol.js'
import { api, showError } from './api.js'
import { downloadMarksPng } from './board-render.js'
import type { LocalReview } from './local-boards.js'

export async function downloadReviewPdf(review: LocalReview, background?: string) {
  const { exportReviewPdf } = await import('./pdf-export.js')
  await exportReviewPdf(review, background)
}

export function reportReviewDownload(reviewId: number | undefined, format: ReviewDownloadFormat, onCount?: (counts: ReviewDownloads) => void) {
  if (reviewId === undefined) return
  void api<ReviewDownloads>(`reviews/${reviewId}/download`, 'POST', { format }).then(onCount).catch(showError)
}

export async function downloadCloudReview(id: number, format: ReviewDownloadFormat, onCount?: (counts: ReviewDownloads) => void) {
  const { review } = await api<{ review: ReviewDetail }>('reviews/' + id)
  if (format === 'png') {
    await downloadMarksPng(review.marks, review.title, 'white', () => reportReviewDownload(review.id, 'png', onCount))
  } else {
    const { title, answer, marks, createdAt } = review
    await downloadReviewPdf({ title, answer, marks, createdAt })
    reportReviewDownload(review.id, 'pdf', onCount)
  }
}
