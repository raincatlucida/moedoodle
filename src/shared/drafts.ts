import type { Mark } from './protocol.js'

export const draftOwnerHeader = 'X-Moew-Draft-Owner'

export interface PersonalCategory {
  id: string
  name: string
}

export interface DraftSummary {
  id: string
  title: string
  categoryId: string | null
  paperColor: string
  revision: number
  updatedAt: number
  strokeCount: number
}

export interface DraftDetail extends DraftSummary {
  marks: Mark[]
}

export const maxCloudDrafts = 20
export const draftMarkLimit = 600
export const draftPointLimit = 16_000
export const maxReviewCategoryBatch = 500

export type DraftBatch = { drafts: Pick<DraftSummary, 'id' | 'revision'>[] } & (
  { action: 'move'; categoryId: string | null } | { action: 'delete' }
)
