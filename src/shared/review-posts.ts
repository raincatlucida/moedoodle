import type { GalleryPeriod } from './protocol.js'

export const reviewImageLimit = 5 * 1024 * 1024
export const minimumReviewMarks = 5
export const reviewAccountHeader = 'X-Moew-Review-Account'

export function reviewPeriodStart(period: GalleryPeriod, now = Date.now()) {
  if (period === 'all') return undefined
  const offset = 8 * 60 * 60 * 1000
  const date = new Date(now + offset)
  const daysSinceMonday = (date.getUTCDay() + 6) % 7
  const day = period === 'month' ? 1 : date.getUTCDate() - (period === 'week' ? daysSinceMonday : 0)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), day) - offset
}
