import { maxCloudDrafts, maxReviewCategoryBatch, type DraftBatch, type DraftDetail, type DraftSummary, type PersonalCategory } from '../shared/drafts.js'
import { ApiResponseError, bind, button, dialog, el, feedback, form, input, makeButton, select, showError, submit } from './api.js'
import { watchListSearch } from './list-search.js'

type EditableItem = { draft: DraftSummary; review?: never } | { review: { id: number; categoryId: string | null }; draft?: never }
type LibraryView = 'drafts' | 'profile'
type BatchEdit =
  | { view: 'drafts'; action: 'move' | 'delete'; drafts: DraftBatch['drafts'] }
  | { view: 'profile'; action: 'move'; ids: number[] }

interface DraftLibraryOptions {
  accountId: () => string | undefined
  request: <T>(path: string, method: string, body: unknown, signal: AbortSignal) => Promise<T>
  viewingDrafts: () => boolean
  viewingProfile: () => boolean
  openDraft: (draft: DraftDetail) => void
  categoriesChanged: () => void
  reviewChanged: () => void
}

function setupBatchSelection(listId: string, toolbarId: string, limit: number) {
  const list = el(listId)
  const all = input(toolbarId + '-all')
  const action = button(toolbarId + '-move')
  const remove = document.getElementById(toolbarId + '-delete') as HTMLButtonElement | null
  const rows = () => [...list.querySelectorAll<HTMLInputElement>('.library-select-item input')]

  function sync() {
    const visible = rows()
    const count = visible.filter(row => row.checked).length
    el(toolbarId).hidden = !visible.length
    all.checked = count > 0 && count === visible.length
    all.indeterminate = count > 0 && count < visible.length
    el(toolbarId + '-count').textContent = count > limit ? `已选 ${count} 件，每次最多 ${limit} 件` : `已选 ${count} 件`
    action.disabled = count === 0 || count > limit
    if (remove) remove.disabled = action.disabled
  }

  list.addEventListener('change', event => {
    if (event.target instanceof HTMLInputElement && event.target.closest('.library-select-item')) sync()
  })
  all.addEventListener('change', () => {
    for (const row of rows()) row.checked = all.checked
    sync()
  })

  return {
    sync,
    checkedIds: () => rows().filter(row => row.checked).map(row => row.value),
    clear() {
      for (const row of rows()) row.checked = false
      sync()
    },
    checkbox(id: string, title: string, selected = false) {
      const label = document.createElement('label')
      label.className = 'library-select-item'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.value = id
      checkbox.checked = selected
      checkbox.setAttribute('aria-label', `选择「${title}」`)
      label.append(checkbox)
      return label
    },
  }
}

export function setupDraftLibrary(options: DraftLibraryOptions) {
  const { request } = options
  const draftSelection = setupBatchSelection('drafts-list', 'drafts-batch', maxCloudDrafts)
  const reviewSelection = setupBatchSelection('profile-works', 'profile-works-batch', maxReviewCategoryBatch)
  const batchDialog = dialog('library-batch-edit')
  let categories: PersonalCategory[] = []
  let categoriesLoaded = false
  let categoriesRequest: Promise<void> | undefined
  let draftRows: DraftSummary[] = []
  let accountScope = new AbortController()
  let listScope: AbortController | undefined
  let itemEdit: EditableItem | undefined
  let batchEdit: BatchEdit | undefined
  let categoryEditing: PersonalCategory | undefined

  function clearSelection(view: LibraryView) {
    const selection = view === 'drafts' ? draftSelection : reviewSelection
    selection.clear()
    if (batchEdit?.view === view) {
      batchEdit = undefined
      if (batchDialog.open) batchDialog.close()
    }
  }

  function categoryName(id: string | null) {
    return id ? categories.find(category => category.id === id)?.name ?? '分类未加载' : '未分类'
  }

  function fillCategorySelect(field: HTMLSelectElement, filter: boolean, desired = field.value) {
    field.replaceChildren(
      ...(filter ? [new Option('全部分类', '')] : []),
      new Option('未分类', filter ? 'uncategorized' : ''),
      ...categories.map(category => new Option(category.name, category.id)),
    )
    field.value = [...field.options].some(option => option.value === desired) ? desired : ''
  }

  function setCategoryForm(category?: PersonalCategory) {
    categoryEditing = category
    input('personal-category-name').value = category?.name ?? ''
    button('personal-category-submit').textContent = category ? '保存名称' : '新建分类'
    button('personal-category-cancel').hidden = !category
  }

  function renderCategories() {
    fillCategorySelect(select('drafts-category'), true)
    fillCategorySelect(select('profile-works-category'), true)
    fillCategorySelect(select('library-item-category'), false)
    if (!dialog('personal-categories').open) return
    el('personal-categories-status').textContent = categories.length ? `共 ${categories.length} 个分类` : '暂无个人分类'
    button('personal-categories-retry').hidden = true
    el('personal-category-list').replaceChildren(...categories.map(category => {
      const row = document.createElement('li')
      const title = document.createElement('strong')
      title.textContent = category.name
      const actions = document.createElement('div')
      actions.className = 'actions'
      actions.append(makeButton('重命名', () => {
        setCategoryForm(category)
        input('personal-category-name').focus()
      }, `重命名「${category.name}」`), makeButton('删除', () => {
        if (window.confirm(`删除分类「${category.name}」？其中的草稿和作品会移到未分类。`)) {
          void changeCategory(`personal-categories/${category.id}`, 'DELETE').catch(showError)
        }
      }, `删除分类「${category.name}」`))
      row.append(title, actions)
      return row
    }))
  }

  function loadCategories(refresh = false): Promise<void> {
    if (!options.accountId()) return Promise.resolve()
    if (categoriesRequest) return categoriesRequest
    if (!refresh && categoriesLoaded) return Promise.resolve()
    const scope = accountScope
    categoriesRequest = request<{ categories: PersonalCategory[] }>('personal-categories', 'GET', undefined, scope.signal).then(result => {
      if (scope.signal.aborted) return
      categories = result.categories
      categoriesLoaded = true
      renderCategories()
      if (options.viewingDrafts()) renderDrafts()
    }).finally(() => { if (!scope.signal.aborted) categoriesRequest = undefined })
    return categoriesRequest
  }

  async function openCategories() {
    if (!options.accountId()) return
    const modal = dialog('personal-categories')
    if (!modal.open) { setCategoryForm(); modal.showModal() }
    if (categoriesLoaded) renderCategories()
    else el('personal-categories-status').textContent = '正在读取个人分类…'
    button('personal-categories-retry').hidden = true
    try {
      await loadCategories(true)
    } catch {
      if (!modal.open) return
      el('personal-categories-status').textContent = '个人分类加载失败，请重试'
      button('personal-categories-retry').hidden = false
    }
  }

  async function changeCategory(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: { name: string }) {
    const scope = accountScope
    try {
      await loadCategories()
      if (scope.signal.aborted) return
      const result = await request<{ category?: PersonalCategory }>(path, method, body, scope.signal)
      if (scope.signal.aborted) return
      if (method === 'DELETE') categories = categories.filter(category => path !== `personal-categories/${category.id}`)
      else if (result.category) {
        const updated = result.category
        categories = [...categories.filter(category => category.id !== updated.id), updated]
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      }
      setCategoryForm()
      renderCategories()
      options.categoriesChanged()
      if (options.viewingDrafts()) await loadDrafts()
    } catch (error) {
      if (!scope.signal.aborted) el('personal-categories-status').textContent = error instanceof Error ? error.message : '分类更新失败'
    }
  }

  async function openItem(item: EditableItem) {
    if (!options.accountId()) return
    const scope = accountScope
    const modal = dialog('library-item-edit')
    itemEdit = item
    const title = input('library-item-title')
    const category = select('library-item-category')
    const submitter = form('library-item-form').querySelector<HTMLButtonElement>('button[type=submit]')!
    el('library-item-edit-heading').textContent = item.draft ? '编辑草稿' : '移动作品分类'
    el('library-item-title-label').hidden = !item.draft
    title.required = Boolean(item.draft)
    title.value = item.draft?.title ?? ''
    category.disabled = true
    submitter.disabled = true
    const status = el('library-item-status')
    status.textContent = '正在读取个人分类…'
    if (!modal.open) modal.showModal()
    try {
      await loadCategories()
      if (!modal.open || scope.signal.aborted || itemEdit !== item) return
      fillCategorySelect(category, false, (item.draft?.categoryId ?? item.review?.categoryId) ?? '')
      status.textContent = ''
      category.disabled = false
      submitter.disabled = false
      ;(item.draft ? title : category).focus()
    } catch {
      if (!scope.signal.aborted && itemEdit === item) status.textContent = '个人分类加载失败，请关闭后重试'
    }
  }

  async function removeDraft(draft: DraftSummary) {
    if (!window.confirm(`删除草稿「${draft.title}」？此操作无法撤销。`)) return
    const scope = accountScope
    try {
      await request(`drafts/${draft.id}`, 'DELETE', { revision: draft.revision }, scope.signal)
      if (!scope.signal.aborted) await loadDrafts()
    } catch (error) {
      if (!scope.signal.aborted) { showError(error); await loadDrafts() }
    }
  }

  async function resumeDraft(draft: DraftSummary) {
    const scope = accountScope
    const page = listScope
    try {
      const result = await request<{ draft: DraftDetail }>(`drafts/${draft.id}`, 'GET', undefined, scope.signal)
      if (!scope.signal.aborted && page === listScope && options.viewingDrafts()) options.openDraft(result.draft)
    } catch (error) {
      if (!scope.signal.aborted && options.viewingDrafts()) showError(error)
    }
  }

  async function openBatch(view: LibraryView, action: BatchEdit['action']) {
    if (!options.accountId() || batchDialog.open) return
    const checked = (view === 'drafts' ? draftSelection : reviewSelection).checkedIds()
    const ids = view === 'profile' ? checked.map(Number) : []
    const drafts = view === 'drafts'
      ? draftRows.filter(draft => checked.includes(draft.id)).map(({ id, revision }) => ({ id, revision }))
      : []
    const count = view === 'drafts' ? drafts.length : ids.length
    if (!count || count > (view === 'drafts' ? maxCloudDrafts : maxReviewCategoryBatch)) return
    const edit: BatchEdit = view === 'drafts' ? { view, action, drafts } : { view, action: 'move', ids }
    const scope = accountScope
    batchEdit = edit
    const deleting = edit.action === 'delete'
    el('library-batch-heading').textContent = deleting ? '批量删除云草稿' : '批量移动分类'
    el('library-batch-description').textContent = deleting
      ? `删除选中的 ${count} 张云草稿。删除后无法恢复。`
      : `为选中的 ${count} ${view === 'drafts' ? '张草稿' : '件作品'}设置个人分类。`
    const field = select('library-batch-category')
    const confirm = button('library-batch-submit')
    const status = el('library-batch-status')
    el('library-batch-category-label').hidden = deleting
    field.disabled = true
    confirm.textContent = deleting ? '确认删除' : '确认移动'
    confirm.disabled = !deleting
    status.textContent = deleting ? '' : '正在读取个人分类…'
    batchDialog.showModal()
    if (deleting) return
    try {
      await loadCategories(true)
      if (scope.signal.aborted || !batchDialog.open || batchEdit !== edit) return
      fillCategorySelect(field, false, '')
      status.textContent = ''
      field.disabled = false
      confirm.disabled = false
      field.focus()
    } catch {
      if (!scope.signal.aborted && batchEdit === edit) status.textContent = '个人分类加载失败，请关闭后重试'
    }
  }

  bind('drafts-batch-move', () => openBatch('drafts', 'move'))
  bind('drafts-batch-delete', () => openBatch('drafts', 'delete'))
  bind('profile-works-batch-move', () => openBatch('profile', 'move'))

  submit('library-batch-form', async fields => {
    const edit = batchEdit
    if (!edit || !batchDialog.open || !options.accountId()) return
    const scope = accountScope
    const categoryId = String(fields.get('categoryId') ?? '') || null
    const status = el('library-batch-status')
    const stillViewing = edit.view === 'drafts' ? options.viewingDrafts : options.viewingProfile
    const refresh = () => {
      if (!stillViewing()) return
      if (edit.view === 'drafts') return loadDrafts()
      options.reviewChanged()
    }
    status.textContent = '正在保存…'
    try {
      const result = edit.view === 'profile'
        ? await request<{ updated: number }>('reviews/batch-category', 'POST', { ids: edit.ids, categoryId }, scope.signal)
        : await request<{ updated: number }>('drafts/batch', 'POST',
          edit.action === 'delete' ? { action: 'delete', drafts: edit.drafts }
            : { action: 'move', drafts: edit.drafts, categoryId }, scope.signal)
      if (scope.signal.aborted) return
      if (batchEdit === edit) clearSelection(edit.view)
      feedback(edit.action === 'delete' ? `已删除 ${result.updated} 张云草稿`
        : `已整理 ${result.updated} 件`)
      await refresh()
    } catch (error) {
      if (scope.signal.aborted || batchEdit !== edit) return
      if (error instanceof ApiResponseError && (error.status === 409 || error.status === 404)) {
        clearSelection(edit.view)
        if (error.code === 'category_not_found') await loadCategories(true).catch(() => undefined)
        await refresh()
        feedback('所选内容已变化，请重新选择')
      } else {
        status.textContent = error instanceof Error ? error.message : '保存失败，请重试'
      }
    }
  })

  function renderDrafts() {
    const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
    const checked = new Set(draftSelection.checkedIds())
    el('drafts-list').replaceChildren(...draftRows.map(draft => {
      const row = document.createElement('li')
      const info = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = draft.title
      const detail = document.createElement('small')
      detail.textContent = `${categoryName(draft.categoryId)} · ${draft.strokeCount} 笔 · ${formatter.format(draft.updatedAt)}`
      const titleRow = document.createElement('div')
      titleRow.className = 'library-item-title'
      titleRow.append(draftSelection.checkbox(draft.id, draft.title, checked.has(draft.id)), title)
      info.append(titleRow, detail)
      const actions = document.createElement('div')
      actions.className = 'actions'
      actions.append(
        makeButton('继续编辑', () => { void resumeDraft(draft) }, `继续编辑「${draft.title}」`),
        makeButton('名称与分类', () => { void openItem({ draft }) }, `编辑「${draft.title}」的名称与分类`),
        makeButton('删除', () => { void removeDraft(draft) }, `删除草稿「${draft.title}」`),
      )
      row.append(info, actions)
      return row
    }))
    draftSelection.sync()
  }

  async function loadDrafts() {
    if (!options.accountId()) return
    clearSelection('drafts')
    listScope?.abort()
    listScope = new AbortController()
    const scope = listScope
    const status = el('drafts-status')
    const list = el('drafts-list')
    const retry = button('drafts-retry')
    const q = input('drafts-search').value.trim()
    const category = select('drafts-category').value
    const query = new URLSearchParams()
    if (q) query.set('q', q)
    if (category) query.set('categoryId', category)
    const filtered = Boolean(q || category)
    list.setAttribute('aria-busy', 'true')
    status.textContent = '正在读取云草稿…'
    button('drafts-clear').hidden = !filtered
    retry.hidden = true
    draftRows = []
    renderDrafts()
    try {
      const result = await request<{ drafts: DraftSummary[] }>('drafts?' + query, 'GET', undefined, scope.signal)
      if (scope.signal.aborted) return
      draftRows = result.drafts
      renderDrafts()
      status.textContent = draftRows.length ? filtered ? `共 ${draftRows.length} 件匹配的草稿` : `云草稿 ${draftRows.length} / ${maxCloudDrafts}`
        : filtered ? '暂无符合条件的草稿' : '暂无云草稿。开始自由试画后，笔迹会随作画自动同步。'
    } catch {
      if (scope.signal.aborted) return
      status.textContent = '云草稿加载失败，请重试'
      retry.hidden = false
    } finally {
      if (!scope.signal.aborted) list.setAttribute('aria-busy', 'false')
    }
  }

  const cancelSearch = watchListSearch(input('drafts-search'), () => { if (options.viewingDrafts()) void loadDrafts() }, undefined,
    { before: () => clearSelection('drafts') })
  select('drafts-category').addEventListener('change', () => { cancelSearch(); void loadDrafts() })
  bind('drafts-retry', loadDrafts)
  bind('drafts-clear', () => {
    cancelSearch()
    input('drafts-search').value = ''
    select('drafts-category').value = ''
    input('drafts-search').focus({ preventScroll: true })
    return loadDrafts()
  })
  for (const id of ['drafts-categories', 'profile-personal-categories', 'personal-categories-retry']) bind(id, openCategories)
  bind('personal-category-cancel', () => setCategoryForm())
  submit('personal-category-form', fields => {
    const name = String(fields.get('name') ?? '').trim()
    if (!options.accountId()) return
    if (!name) { el('personal-categories-status').textContent = '请输入分类名称'; return }
    return categoryEditing ? changeCategory(`personal-categories/${categoryEditing.id}`, 'PATCH', { name })
      : changeCategory('personal-categories', 'POST', { name })
  })
  submit('library-item-form', async fields => {
    const item = itemEdit
    if (!item || !options.accountId()) return
    const scope = accountScope
    const categoryId = String(fields.get('categoryId') ?? '') || null
    const status = el('library-item-status')
    status.textContent = '正在保存…'
    try {
      if (item.draft) {
        const title = String(fields.get('title') ?? '').trim()
        if (!title) { status.textContent = '请输入草稿标题'; return }
        const changes = {
          ...(title !== item.draft.title ? { title } : {}),
          ...(categoryId !== item.draft.categoryId ? { categoryId } : {}),
        }
        if (!Object.keys(changes).length) { dialog('library-item-edit').close(); return }
        await request(`drafts/${item.draft.id}`, 'PATCH', { revision: item.draft.revision, ...changes }, scope.signal)
      } else {
        if (categoryId === item.review.categoryId) { dialog('library-item-edit').close(); return }
        await request(`reviews/${item.review.id}/category`, 'PATCH', { categoryId }, scope.signal)
      }
      if (scope.signal.aborted || itemEdit !== item) return
      dialog('library-item-edit').close()
      feedback(item.draft ? '草稿已更新' : '作品分类已更新')
      if (item.draft && options.viewingDrafts()) await loadDrafts()
      else if (item.review) options.reviewChanged()
    } catch (error) {
      if (scope.signal.aborted || itemEdit !== item) return
      status.textContent = error instanceof Error ? error.message : '保存失败，请重试'
      if (item.draft && (error as { code?: string })?.code === 'draft_conflict') {
        status.textContent = '草稿已在其他位置更新。请关闭窗口并重新打开当前草稿。'
        if (options.viewingDrafts()) await loadDrafts()
      }
    }
  })

  return {
    loadCategories, loadDrafts, categoryName, clearSelection,
    reviewCheckbox(id: number, title: string) { return reviewSelection.checkbox(String(id), title) },
    refreshReviewSelection: reviewSelection.sync,
    editReview(id: number, categoryId: string | null) { return openItem({ review: { id, categoryId } }) },
    reset() {
      accountScope.abort()
      accountScope = new AbortController()
      listScope?.abort()
      listScope = undefined
      categories = []
      categoriesLoaded = false
      categoriesRequest = undefined
      draftRows = []
      itemEdit = undefined
      categoryEditing = undefined
      clearSelection('drafts')
      clearSelection('profile')
      input('drafts-search').value = ''
      fillCategorySelect(select('drafts-category'), true, '')
      fillCategorySelect(select('profile-works-category'), true, '')
      for (const id of ['library-item-edit', 'personal-categories']) if (dialog(id).open) dialog(id).close()
      el('drafts-list').replaceChildren()
      draftSelection.sync()
    },
  }
}
