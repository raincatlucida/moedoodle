import { Router, type Request, type RequestHandler } from 'express'
import { z } from 'zod'
import { draftMarkLimit, draftOwnerHeader, draftPointLimit, maxCloudDrafts, maxReviewCategoryBatch } from '../shared/drafts.js'
import type { User } from '../shared/protocol.js'
import { completedMark } from '../shared/validation.js'
import type { Store } from './store.js'

const idSchema = z.uuid().transform(id => id.toLowerCase())
const categoryId = idSchema.nullable()
export const categoryFilter = z.union([z.literal('uncategorized'), idSchema]).optional()
const revision = z.number().int().positive()
const draftSelection = z.array(z.object({ id: idSchema, revision })).min(1).max(maxCloudDrafts)
  .refine(items => new Set(items.map(item => item.id)).size === items.length)
const draftBatch = z.discriminatedUnion('action', [
  z.object({ action: z.literal('move'), drafts: draftSelection, categoryId }),
  z.object({ action: z.literal('delete'), drafts: draftSelection }),
])
const reviewBatch = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(maxReviewCategoryBatch)
    .refine(ids => new Set(ids).size === ids.length),
  categoryId,
})
const draftMarks = z.array(completedMark).max(draftMarkLimit).refine(items =>
  items.reduce((total, item) => total + item.points.length, 0) <= draftPointLimit &&
  new Set(items.map(item => item.id)).size === items.length)
const draftContent = z.object({
  title: z.string().trim().min(1).max(60),
  categoryId,
  paperColor: z.string().regex(/^#[a-f0-9]{6}$/i).transform(color => color.toLowerCase()),
  marks: draftMarks,
})
const newDraft = draftContent.extend({ id: idSchema })
const draftEdit = draftContent.partial().extend({ revision }).refine(({ revision: _, ...changes }) => Object.keys(changes).length > 0)
const draftAppend = z.strictObject({ revision, appendMarks: draftMarks.refine(marks => marks.length > 0) })
const categoryInput = z.object({
  name: z.string().trim().min(1).max(24).transform(name => name.normalize()).refine(name => name !== '未分类'),
})

export function createDraftRoutes(store: Store, authenticate: (request: Request) => User | undefined) {
  const router = Router()
  const formalAccount: RequestHandler = (request, response, next) => {
    const account = authenticate(request)
    if (!account || account.role === 'guest') {
      response.status(account ? 403 : 401).json({ error: '请先登录正式账号' })
      return
    }
    const expectedOwner = request.get(draftOwnerHeader)
    if (expectedOwner !== undefined && expectedOwner !== account.id) {
      response.status(409).json({ error: '登录账号已变化，请重新打开草稿', code: 'draft_identity_changed' })
      return
    }
    response.locals.owner = account.id
    next()
  }
  router.use(['/drafts', '/personal-categories'], formalAccount)

  router.get('/drafts', (request, response) => {
    const q = z.string().trim().max(60).optional().parse(request.query.q)
    const category = categoryFilter.parse(request.query.categoryId)
    response.json({ drafts: store.drafts.list(response.locals.owner, q, category) })
  })
  router.get('/drafts/:id', (request, response) => {
    response.json({ draft: store.drafts.get(response.locals.owner, idSchema.parse(request.params.id)) })
  })
  router.post('/drafts', (request, response) => {
    const { id, marks, ...content } = newDraft.parse(request.body)
    const owner = response.locals.owner as string
    const draft = store.drafts.create(owner, id, { ...content, marks: marks.map(mark => ({ ...mark, owner })) })
    response.status(201).json({ draft })
  })
  router.post('/drafts/batch', (request, response) => {
    const batch = draftBatch.parse(request.body)
    response.json({ updated: store.drafts.batch(response.locals.owner, batch) })
  })
  router.patch('/drafts/:id', (request, response) => {
    const owner = response.locals.owner as string
    const id = idSchema.parse(request.params.id)
    if (request.body && Object.hasOwn(request.body, 'appendMarks')) {
      const { revision, appendMarks } = draftAppend.parse(request.body)
      const draft = store.drafts.append(owner, id, revision, appendMarks.map(mark => ({ ...mark, owner })))
      response.json({ draft })
      return
    }
    const { revision, marks, ...changes } = draftEdit.parse(request.body)
    const draft = store.drafts.update(owner, id, revision, {
      ...changes, ...(marks === undefined ? {} : { marks: marks.map(mark => ({ ...mark, owner })) }),
    })
    response.json({ draft })
  })
  router.delete('/drafts/:id', (request, response) => {
    store.drafts.delete(response.locals.owner, idSchema.parse(request.params.id), revision.parse(request.body?.revision))
    response.json({ ok: true })
  })
  router.get('/personal-categories', (_, response) => {
    response.json({ categories: store.drafts.categories(response.locals.owner) })
  })
  router.post('/personal-categories', (request, response) => {
    const { name } = categoryInput.parse(request.body)
    response.status(201).json({ category: store.drafts.saveCategory(response.locals.owner, name) })
  })
  router.patch('/personal-categories/:id', (request, response) => {
    const { name } = categoryInput.parse(request.body)
    response.json({ category: store.drafts.saveCategory(response.locals.owner, name, idSchema.parse(request.params.id)) })
  })
  router.delete('/personal-categories/:id', (request, response) => {
    store.drafts.deleteCategory(response.locals.owner, idSchema.parse(request.params.id))
    response.json({ ok: true })
  })
  router.patch('/reviews/:id/category', formalAccount, (request, response) => {
    const id = z.coerce.number().int().positive().parse(request.params.id)
    const selected = categoryId.parse(request.body?.categoryId)
    store.categorizeReviews(response.locals.owner, [id], selected)
    response.json({ categoryId: selected })
  })
  router.post('/reviews/batch-category', formalAccount, (request, response) => {
    const { ids, categoryId: selected } = reviewBatch.parse(request.body)
    store.categorizeReviews(response.locals.owner, ids, selected)
    response.json({ categoryId: selected, updated: ids.length })
  })
  return router
}
