import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { draftMarkLimit, draftPointLimit, maxCloudDrafts, type DraftBatch, type DraftDetail, type DraftSummary, type PersonalCategory } from '../shared/drafts.js'
import type { Mark } from '../shared/protocol.js'

export type CategoryFilter = string | 'uncategorized'
type DraftContent = Pick<DraftDetail, 'title' | 'categoryId' | 'paperColor' | 'marks'>
const summaryColumns = 'id, title, categoryId, paperColor, revision, updatedAt, strokeCount'

export class DraftStoreError extends Error {
  constructor(readonly status: 404 | 409, readonly code: string, message: string) { super(message) }
}

function notFound() {
  return new DraftStoreError(404, 'draft_not_found', '草稿不存在或已删除')
}

function conflict() {
  return new DraftStoreError(409, 'draft_conflict', '云端草稿已更新，请选择如何处理当前画板')
}

function summary(row: Record<string, unknown>): DraftSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    categoryId: row.categoryId == null ? null : String(row.categoryId),
    paperColor: String(row.paperColor),
    revision: Number(row.revision),
    updatedAt: Number(row.updatedAt),
    strokeCount: Number(row.strokeCount),
  }
}

export class DraftStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_categories (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE, UNIQUE(owner, name)
      );
      CREATE TABLE IF NOT EXISTS cloud_drafts (
        id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        title TEXT NOT NULL, categoryId TEXT REFERENCES personal_categories(id) ON DELETE SET NULL,
        paperColor TEXT NOT NULL, marks TEXT NOT NULL, strokeCount INTEGER NOT NULL,
        revision INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      );
      CREATE INDEX IF NOT EXISTS cloud_drafts_recent ON cloud_drafts(owner, updatedAt DESC, id DESC);
      CREATE TABLE IF NOT EXISTS deleted_cloud_drafts (
        id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        deletedAt INTEGER NOT NULL, PRIMARY KEY (owner, id)
      );
      CREATE TABLE IF NOT EXISTS personal_review_categories (
        owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        review INTEGER NOT NULL REFERENCES web_reviews(id) ON DELETE CASCADE,
        category TEXT NOT NULL REFERENCES personal_categories(id) ON DELETE CASCADE,
        PRIMARY KEY(owner, review)
      );
      CREATE INDEX IF NOT EXISTS personal_review_categories_review ON personal_review_categories(review);
    `)
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  categories(owner: string): PersonalCategory[] {
    return this.db.prepare('SELECT id, name FROM personal_categories WHERE owner = ? ORDER BY name, id')
      .all(owner).map(row => ({ id: String(row.id), name: String(row.name) }))
  }

  saveCategory(owner: string, name: string, id?: string): PersonalCategory {
    return this.transaction(() => {
      if (id) this.requireCategory(owner, id)
      const duplicate = this.db.prepare('SELECT id FROM personal_categories WHERE owner = ? AND name = ?').get(owner, name)
      if (duplicate && duplicate.id !== id) throw new DraftStoreError(409, 'category_exists', '已有同名分类')
      if (id) {
        this.db.prepare('UPDATE personal_categories SET name = ? WHERE owner = ? AND id = ?').run(name, owner, id)
        return { id, name }
      }
      const newId = randomUUID()
      this.db.prepare('INSERT INTO personal_categories(id, owner, name) VALUES (?, ?, ?)').run(newId, owner, name)
      return { id: newId, name }
    })
  }

  deleteCategory(owner: string, id: string) {
    this.transaction(() => {
      this.requireCategory(owner, id)
      this.db.prepare(`
        UPDATE cloud_drafts SET categoryId = NULL, revision = revision + 1, updatedAt = ?
        WHERE owner = ? AND categoryId = ?
      `).run(Date.now(), owner, id)
      this.db.prepare('DELETE FROM personal_categories WHERE owner = ? AND id = ?').run(owner, id)
    })
  }

  private requireCategory(owner: string, id: string | null) {
    if (id !== null && !this.db.prepare('SELECT 1 FROM personal_categories WHERE owner = ? AND id = ?').get(owner, id)) {
      throw new DraftStoreError(404, 'category_not_found', '个人分类不存在')
    }
  }

  setReviewCategories(owner: string, ids: number[], categoryId: string | null, canCategorize: (id: number) => boolean) {
    this.transaction(() => {
      if (ids.some(id => !canCategorize(id))) throw new DraftStoreError(404, 'review_not_found', '选中的作品不存在或无法访问')
      this.requireCategory(owner, categoryId)
      if (categoryId === null) {
        const remove = this.db.prepare('DELETE FROM personal_review_categories WHERE owner = ? AND review = ?')
        for (const id of ids) remove.run(owner, id)
      } else {
        const assign = this.db.prepare(`
          INSERT INTO personal_review_categories(owner, review, category) VALUES (?, ?, ?)
          ON CONFLICT(owner, review) DO UPDATE SET category = excluded.category
        `)
        for (const id of ids) assign.run(owner, id, categoryId)
      }
    })
  }

  list(owner: string, q?: string, category?: CategoryFilter): DraftSummary[] {
    const conditions = ['owner = ?']
    const params: SQLInputValue[] = [owner]
    if (q) {
      conditions.push("title LIKE ? ESCAPE '\\'")
      params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`)
    }
    if (category === 'uncategorized') conditions.push('categoryId IS NULL')
    else if (category) {
      conditions.push('categoryId = ?')
      params.push(category)
    }
    return this.db.prepare(`
      SELECT ${summaryColumns} FROM cloud_drafts WHERE ${conditions.join(' AND ')}
      ORDER BY updatedAt DESC, id DESC LIMIT ?
    `).all(...params, maxCloudDrafts).map(summary)
  }

  get(owner: string, id: string): DraftDetail {
    const row = this.db.prepare(`SELECT ${summaryColumns}, marks FROM cloud_drafts WHERE owner = ? AND id = ?`).get(owner, id)
    if (!row) throw notFound()
    return { ...summary(row), marks: JSON.parse(String(row.marks)) as Mark[] }
  }

  private getSummary(owner: string, id: string): DraftSummary {
    const row = this.db.prepare(`SELECT ${summaryColumns} FROM cloud_drafts WHERE owner = ? AND id = ?`).get(owner, id)
    if (!row) throw notFound()
    return summary(row)
  }

  create(owner: string, id: string, content: DraftContent): DraftSummary {
    return this.transaction(() => {
      const marks = JSON.stringify(content.marks)
      const row = this.db.prepare(`SELECT ${summaryColumns}, marks FROM cloud_drafts WHERE owner = ? AND id = ?`).get(owner, id)
      if (row) {
        const current = summary(row)
        if (current.revision === 1 && current.title === content.title && current.categoryId === content.categoryId &&
          current.paperColor === content.paperColor && row.marks === marks) return current
        throw conflict()
      }
      // Prevent a delayed initial save from recreating a recently deleted draft.
      const updatedAt = Date.now()
      this.db.prepare('DELETE FROM deleted_cloud_drafts WHERE owner = ? AND deletedAt < ?')
        .run(owner, updatedAt - 7 * 86_400_000)
      if (this.db.prepare('SELECT 1 FROM deleted_cloud_drafts WHERE owner = ? AND id = ?').get(owner, id)) throw notFound()
      this.requireCategory(owner, content.categoryId)
      const count = this.db.prepare('SELECT count(*) AS count FROM cloud_drafts WHERE owner = ?').get(owner)
      if (Number(count?.count) >= maxCloudDrafts) throw new DraftStoreError(409, 'draft_limit', `最多保留 ${maxCloudDrafts} 张云端草稿`)
      const { title, categoryId, paperColor } = content
      const strokeCount = content.marks.length
      this.db.prepare(`
        INSERT INTO cloud_drafts(id, owner, title, categoryId, paperColor, marks, strokeCount, revision, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(id, owner, title, categoryId, paperColor, marks, strokeCount, updatedAt)
      return { id, title, categoryId, paperColor, strokeCount, updatedAt, revision: 1 }
    })
  }

  update(owner: string, id: string, revision: number, changes: Partial<DraftContent>): DraftSummary {
    return this.transaction(() => {
      const current = this.requireRevision(owner, id, revision)
      if (changes.categoryId !== undefined) this.requireCategory(owner, changes.categoryId)
      return this.writeDraft(owner, current, changes)
    })
  }

  append(owner: string, id: string, revision: number, nextMarks: Mark[]): DraftSummary {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${summaryColumns}, marks FROM cloud_drafts WHERE owner = ? AND id = ?`).get(owner, id)
      if (!row) throw notFound()
      const current = summary(row)
      if (current.revision !== revision) throw conflict()
      const savedJson = String(row.marks).trimEnd()
      const savedMarks = JSON.parse(savedJson) as Mark[]
      const ids = new Set(savedMarks.map(mark => mark.id))
      if (ids.size !== savedMarks.length) throw conflict()
      let points = savedMarks.reduce((total, mark) => total + mark.points.length, 0)
      for (const mark of nextMarks) {
        if (ids.has(mark.id)) throw conflict()
        ids.add(mark.id)
        points += mark.points.length
      }
      const strokeCount = savedMarks.length + nextMarks.length
      if (strokeCount > draftMarkLimit || points > draftPointLimit) {
        throw new DraftStoreError(409, 'draft_limit', '这张草稿已达到笔迹上限，请精简笔迹或保存副本')
      }
      // 追加时保留旧笔迹已编码的内容，只序列化新笔迹。
      let marks = savedJson
      if (nextMarks.length) {
        const appendedJson = JSON.stringify(nextMarks)
        marks = savedMarks.length ? savedJson.slice(0, -1) + ',' + appendedJson.slice(1) : appendedJson
      }
      const updatedAt = Date.now()
      this.db.prepare(`
        UPDATE cloud_drafts SET marks = ?, strokeCount = ?, revision = revision + 1, updatedAt = ?
        WHERE owner = ? AND id = ?
      `).run(marks, strokeCount, updatedAt, owner, id)
      return { ...current, strokeCount, revision: revision + 1, updatedAt }
    })
  }

  private requireRevision(owner: string, id: string, revision: number) {
    const current = this.getSummary(owner, id)
    if (current.revision !== revision) throw conflict()
    return current
  }

  private writeDraft(owner: string, current: DraftSummary, changes: Partial<DraftContent>): DraftSummary {
    const { id, revision } = current
    const categoryId = changes.categoryId === undefined ? current.categoryId : changes.categoryId
    const title = changes.title ?? current.title
    const paperColor = changes.paperColor ?? current.paperColor
    const strokeCount = changes.marks?.length ?? current.strokeCount
    const updatedAt = Date.now()
    this.db.prepare(`
      UPDATE cloud_drafts SET title = ?, categoryId = ?, paperColor = ?, marks = coalesce(?, marks),
        strokeCount = ?, revision = revision + 1, updatedAt = ? WHERE owner = ? AND id = ?
    `).run(title, categoryId, paperColor, changes.marks ? JSON.stringify(changes.marks) : null, strokeCount, updatedAt, owner, id)
    return { id, title, categoryId, paperColor, strokeCount, updatedAt, revision: revision + 1 }
  }

  private removeDraft(owner: string, id: string) {
    this.db.prepare('DELETE FROM cloud_drafts WHERE owner = ? AND id = ?').run(owner, id)
    this.db.prepare('INSERT INTO deleted_cloud_drafts(id, owner, deletedAt) VALUES (?, ?, ?)').run(id, owner, Date.now())
  }

  delete(owner: string, id: string, revision: number) {
    this.transaction(() => {
      this.requireRevision(owner, id, revision)
      this.removeDraft(owner, id)
    })
  }

  batch(owner: string, request: DraftBatch) {
    return this.transaction(() => {
      const drafts = request.drafts.map(({ id, revision }) => this.requireRevision(owner, id, revision))
      if (request.action === 'delete') {
        for (const { id } of drafts) this.removeDraft(owner, id)
        return drafts.length
      }
      this.requireCategory(owner, request.categoryId)
      let updated = 0
      for (const draft of drafts) {
        if (draft.categoryId === request.categoryId) continue
        this.writeDraft(owner, draft, { categoryId: request.categoryId })
        updated++
      }
      return updated
    })
  }
}
