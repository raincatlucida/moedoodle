export const cleanupScopes = ['unfeatured', 'all', 'logs'] as const
export type CleanupScope = (typeof cleanupScopes)[number]

export interface CleanupCounts {
  reviews: number
  soloReviews: number
  multiplayerReviews: number
  featuredReviews: number
  pendingReviews: number
  reviewLikes: number
  reviewAccess: number
  reviewCategories: number
  logs: number
}

export interface CleanupPreview {
  scope: CleanupScope
  revision: string
  counts: CleanupCounts
}

export const reviewBatchOperations = ['feature', 'unfeature', 'reject', 'delete'] as const
export type ReviewBatchOperation = (typeof reviewBatchOperations)[number]

export interface ReviewBatchRequest {
  operation: ReviewBatchOperation
  ids: number[]
}

export interface ReviewBatchPreview {
  revision: string
  items: {
    id: number
    title: string | null
    status: 'pending' | 'featured' | 'saved' | 'missing'
    affected: boolean
  }[]
  counts: {
    affected: number
    reviewLikes: number
    reviewAccess: number
    reviewCategories: number
  }
}
