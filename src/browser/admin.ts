import type { CleanupCounts, CleanupPreview, CleanupScope, ReviewBatchOperation, ReviewBatchPreview, ReviewBatchRequest } from '../shared/admin-data.js'
import { modeLabels, type AdminAuditEntry, type DrawingActivity, type GalleryPeriod, type MatchLogEntry, type Review, type ReviewMode, type Role, type RoomSummary, type User } from '../shared/protocol.js'
import { api, ApiResponseError, bind, button, dialog, el, feedback, form, input, makeButton, select, showError, submit } from './api.js'
import { watchListSearch } from './list-search.js'
import { renderAdminPluginCenter } from './admin-plugin-center.js'
import { setupAdminUpdate } from './admin-update.js'
import { setupStatsReport } from './stats.js'

export interface AdminUser {
  id: string
  name: string
  username?: string | null
  role: string
  banned: number
  banExpiresAt?: number | null
  banReason?: string | null
  hasCredentials?: number
  createdAt?: number | null
  lastLoginAt?: number | null
  gamesPlayed?: number
  email?: string | null
  verified?: number
  score?: number
  flowers?: number
}

const accountRoles = { admin: '管理员', member: '会员', guest: '游客' } satisfies Record<Role, string>
type BanTarget = { type: 'ban'; id: string } | { type: 'user-batch-ban'; ids: string[] }

interface AdminOverview {
  words: { id: number; category: string; word: string; aliases: string[] }[]
}

interface AdminRoomsOverview {
  rooms: RoomSummary[]
  totalUsers: number
  activeRooms: number
  onlinePlayers: number
  uptimeSeconds: number
  totalWords: number
  totalMatches: number
  totalReviews: number
}

const reviewModeLabels: Record<ReviewMode, string> = { solo: '单人', multiplayer: '多人', ...modeLabels }
const periodChoices = [
  ['all', '全部时间'], ['today', '今日'], ['week', '本周'], ['month', '本月'],
] satisfies [GalleryPeriod, string][]

interface AdminUsersFilter {
  q: string
  role: 'all' | Role
  ban: 'all' | 'active' | 'normal'
  sort: 'registered' | 'login'
}

const defaultUsersFilter: AdminUsersFilter = { q: '', role: 'all', ban: 'all', sort: 'registered' }
const adminUsersPageSize = 25

interface AdminLogFilters {
  q: string
  period: GalleryPeriod
  offset: number
  action?: string
}

const defaultLogFilters: AdminLogFilters = { q: '', period: 'all', offset: 0 }

interface MemberAudit {
  id: string
  name: string
  filters: AdminLogFilters
}

const cleanupLabels: Record<CleanupScope, string> = {
  unfeatured: '清理非精选复盘', all: '清空全部复盘', logs: '清空对局日志',
}

const cleanupReviewCounts: [keyof CleanupCounts, string][] = [
  ['reviews', '复盘总数'], ['soloReviews', '单人复盘'], ['multiplayerReviews', '多人复盘'],
  ['pendingReviews', '待审核投稿'], ['featuredReviews', '已精选'], ['reviewLikes', '点赞记录'], ['reviewAccess', '复盘访问记录'],
  ['reviewCategories', '个人分类引用'],
]

interface WordSuggestion {
  id: number
  answer: string
  alias: string
  hint: string
  createdAt: number
}

interface AdminHost {
  getView: () => string
  getUser: () => User | null
  openReplay: (id: number) => Promise<void>
  reloadHome: () => Promise<void>
}

export function buildAdminUsersQuery(filters: AdminUsersFilter, offset: number): string {
  const params = new URLSearchParams({
    role: filters.role, ban: filters.ban, sort: filters.sort, limit: String(adminUsersPageSize), offset: String(offset),
  })
  if (filters.q.trim()) params.set('q', filters.q.trim())
  return 'admin/users?' + params.toString()
}

export function buildAdminReviewsQuery(opts: {
  status: 'all' | 'pending' | 'featured'
  q?: string
  activityId?: number | null
  mode?: ReviewMode | 'all'
  period?: GalleryPeriod
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  params.set('status', opts.status)
  if (opts.mode && opts.mode !== 'all') params.set('mode', opts.mode)
  if (opts.period && opts.period !== 'all') params.set('period', opts.period)
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  if (opts.activityId) params.set('activityId', String(opts.activityId))
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  return 'admin/reviews?' + params.toString()
}

export function buildAdminAuditQuery(opts: {
  q?: string
  action?: string
  memberId?: string
  period?: GalleryPeriod
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  if (opts.action && opts.action !== 'all') params.set('action', opts.action)
  if (opts.memberId) params.set('memberId', opts.memberId)
  if (opts.period && opts.period !== 'all') params.set('period', opts.period)
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  return 'admin/audit?' + params.toString()
}

export function buildAdminMatchesQuery(opts: {
  q?: string
  period?: GalleryPeriod
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  if (opts.period && opts.period !== 'all') params.set('period', opts.period)
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  return 'admin/matches?' + params.toString()
}

const adminActionLabels: Record<string, string> = {
  announcement: '更新公告',
  broadcast: '全服广播',
  'audio-plugin-install': '安装音频插件',
  'audio-plugin-enable': '启用音频插件',
  'audio-plugin-disable': '停用音频插件',
  'audio-plugin-remove': '移除音频插件',
  'audio-default-track': '设置推荐曲目',
  'tool-plugin-install': '安装工具插件',
  'tool-plugin-enable': '启用工具插件',
  'tool-plugin-disable': '停用工具插件',
  'tool-plugin-remove': '移除工具插件',
  feature: '切换精选状态',
  'review-batch-feature': '批量切换精选',
  'review-batch-unfeature': '批量取消精选',
  'review-reject': '驳回投稿',
  'review-remove': '删除作品',
  'review-batch-remove': '批量删除作品',
  'activity-create': '创建主题活动',
  'activity-update': '更新主题活动',
  'activity-award': '更新活动奖项',
  ban: '封禁 / 解封账号',
  'user-batch-ban': '批量封禁 / 解封',
  'account-role': '变更账号角色',
  'account-remove': '注销账号',
  'word-add': '新增词条',
  'word-update': '编辑词条',
  'word-remove': '删除词条',
  'word-batch-remove': '批量删除词条',
  'word-batch-add': '批量导入词条',
  'word-category-rename': '重命名题库分类',
  'word-category-merge': '合并题库分类',
  'room-close': '关闭画室',
  'data-backup': '下载 SQLite 备份',
  'cleanup-reviews': '清理数据记录',
  'service-settings': '修改服务配置',
  'plugin-release-source': '关联 GitHub 插件来源',
  'ai-providers-update': '修改兼容 AI 服务地址',
  'ai-shared-update': '修改共享 AI 服务',
  'audio-netease-settings': '修改网易云音乐设置',
  'suggestion-remove': '忽略词条建议',
  'email-verify': '修改邮箱验证状态',
}

export function formatAdminActionLabel(action: string): string {
  return adminActionLabels[action] ?? action
}

export function getAdminReviewBadge(review: Pick<Review, 'featured' | 'submitted'>): '已精选' | '待审核' | '未投稿' {
  if (review.featured) return '已精选'
  if (Number(review.submitted) === 1) return '待审核'
  return '未投稿'
}

export function sanitizeCsvCell(value: unknown): string {
  const str = String(value ?? '')
  return /^[\t\r=+\-@]/.test(str) ? `'${str}` : str
}

export function serializeCsvRows(rows: readonly (readonly string[])[]): string {
  return '\uFEFF' + rows.map(row => row.map(v => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`).join(',')).join('\n')
}

export function clampPageOffset(offset: number, total: number, limit: number): number {
  const safeLimit = Math.max(1, Math.trunc(limit) || 1)
  if (!Number.isFinite(total) || total <= 0) return 0
  const safeOffset = Math.max(0, Math.trunc(offset) || 0)
  if (safeOffset < total) return safeOffset
  return Math.max(0, (Math.ceil(total / safeLimit) - 1) * safeLimit)
}

export function serializeJsonRows(rows: readonly unknown[]): string {
  return JSON.stringify(rows, null, 2)
}

function formatTime(ms?: number | null) {
  if (!ms) return '—'
  return new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

function filterSelect(id: string, label: string, choices: readonly (readonly [string, string])[], value: string) {
  const field = document.createElement('select')
  field.id = id
  field.setAttribute('aria-label', label)
  field.append(...choices.map(([key, name]) => new Option(name, key)))
  field.value = value
  return field
}

function cardCell(label: string) {
  const cell = document.createElement('td')
  cell.setAttribute('role', 'cell')
  cell.dataset.label = label
  return cell
}

function setCountTiles(list: HTMLElement, items: Iterable<readonly [string, number]>) {
  list.replaceChildren(...Array.from(items, ([name, count]) => {
    const tile = document.createElement('div')
    const label = document.createElement('dt')
    const value = document.createElement('dd')
    label.textContent = name
    value.textContent = String(count)
    tile.append(label, value)
    return tile
  }))
}

function listStatus() {
  const state = document.createElement('div')
  state.className = 'admin-list-status'
  state.setAttribute('role', 'status')
  state.hidden = true
  return state
}

function setListStatus(status: HTMLElement, message: string, retry?: () => void, retryLabel = '重试') {
  status.textContent = message
  status.hidden = !message
  if (retry) status.append(makeButton(retryLabel, retry))
}

function buildPager(move: (direction: -1 | 1) => void) {
  const pager = document.createElement('div')
  pager.className = 'admin-pagination'
  pager.hidden = true
  const previous = makeButton('上一页', () => move(-1))
  const next = makeButton('下一页', () => move(1))
  const info = document.createElement('span')
  info.className = 'rooms-page-info'
  info.setAttribute('aria-live', 'polite')
  pager.append(previous, info, next)
  return {
    pager,
    update(offset: number, total: number, limit: number) {
      const pages = Math.max(1, Math.ceil(total / limit))
      const page = Math.floor(offset / limit) + 1
      pager.hidden = pages <= 1
      info.textContent = `${page} / ${pages}`
      previous.disabled = page <= 1
      next.disabled = page >= pages
    },
  }
}

function createAdminList(
  signal: AbortSignal, status: HTMLElement, table: HTMLElement, pager: HTMLElement, clearPage: () => void,
) {
  let request: AbortController | undefined
  signal.addEventListener('abort', () => request?.abort(), { once: true })
  function loading() {
    request?.abort()
    clearPage()
    table.hidden = true
    pager.hidden = true
    setListStatus(status, '正在加载…')
  }
  return {
    loading,
    async get<T>(query: string, retry: () => void) {
      if (signal.aborted) return
      loading()
      const controller = new AbortController()
      request = controller
      try {
        const result = await api<T>(query, 'GET', undefined, controller.signal)
        if (!controller.signal.aborted) return result
      } catch (error) {
        if (!controller.signal.aborted) {
          setListStatus(status, error instanceof Error ? error.message : '加载失败，请重试', retry)
        }
      }
    },
    show(hasRows: boolean, empty: string) {
      table.hidden = !hasRows
      setListStatus(status, hasRows ? '' : empty)
    },
  }
}

const reviewBatchLabels: Record<ReviewBatchOperation, string> = {
  feature: '批量同意精选', unfeature: '批量取消精选', reject: '批量驳回投稿', delete: '批量删除作品',
}

function createReviewBatchDialog(signal: AbortSignal, onApplied: () => Promise<unknown>) {
  const modal = document.createElement('dialog')
  modal.id = 'admin-review-batch-dialog'
  const title = document.createElement('h2')
  title.id = 'admin-review-batch-title'
  modal.setAttribute('aria-labelledby', title.id)
  const status = document.createElement('p')
  status.className = 'admin-dialog-status'
  status.setAttribute('role', 'status')
  const counts = document.createElement('dl')
  counts.className = 'data-counts'
  const list = document.createElement('ul')
  list.className = 'admin-review-batch-items'
  list.setAttribute('aria-label', '所选作品')
  const actions = document.createElement('div')
  actions.className = 'actions'
  const cancel = makeButton('取消', close)
  cancel.autofocus = true
  const retry = makeButton('重新预览', () => { void loadPreview() })
  const confirm = makeButton('确认执行', () => { void apply() })
  confirm.className = 'primary'
  actions.append(cancel, retry, confirm)
  const content = document.createElement('div')
  content.className = 'dialog-form'
  content.append(status, counts, list, actions)
  modal.append(title, content)
  document.body.append(modal)

  let session: { batch: ReviewBatchRequest; controller: AbortController } | undefined
  let preview: ReviewBatchPreview | undefined
  function close() {
    session?.controller.abort()
    session = undefined
    if (modal.open) modal.close()
  }
  signal.addEventListener('abort', () => { close(); modal.remove() }, { once: true })
  modal.addEventListener('close', () => { if (!modal.open) close() })
  modal.addEventListener('cancel', event => { if (cancel.disabled) event.preventDefault() })

  async function loadPreview() {
    if (!session) return
    const { batch, controller } = session
    preview = undefined
    confirm.disabled = true
    retry.hidden = true
    counts.hidden = true
    list.hidden = true
    status.textContent = '正在读取所选作品…'
    try {
      const data = await api<ReviewBatchPreview>('admin/reviews/batch-preview', 'POST', batch,
        AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
      if (controller.signal.aborted) return
      preview = data
      const numbers: [string, number][] = [['实际影响', data.counts.affected], ['跳过', data.items.length - data.counts.affected]]
      if (batch.operation === 'delete') {
        numbers.push(['点赞', data.counts.reviewLikes], ['访问授权', data.counts.reviewAccess], ['个人分类关联', data.counts.reviewCategories])
      }
      setCountTiles(counts, numbers)
      counts.hidden = false
      const names = { pending: '待审核', featured: '已精选', saved: '未投稿', missing: '已不存在' }
      list.replaceChildren(...data.items.map(item => {
        const row = document.createElement('li')
        const name = document.createElement('strong')
        name.textContent = item.title ?? `作品 #${item.id}`
        const detail = document.createElement('small')
        detail.textContent = `${names[item.status]} · ${item.affected ? '将处理' : '跳过'}`
        row.append(name, detail)
        return row
      }))
      list.hidden = false
      confirm.disabled = !data.counts.affected
      status.textContent = !data.counts.affected ? '没有适合此操作的作品。'
        : batch.operation === 'delete' ? '删除后无法撤销。' : ''
    } catch (error) {
      if (controller.signal.aborted) return
      status.textContent = error instanceof ApiResponseError ? error.message : '读取预览失败，请重试。'
      retry.hidden = false
    }
  }

  async function apply() {
    if (!session || !preview || confirm.disabled) return
    const { batch, controller } = session
    const revision = preview.revision
    confirm.disabled = true
    cancel.disabled = true
    status.textContent = '正在执行…'
    let affected: number
    try {
      const result = await api<{ affected: number }>('admin/reviews/batch', 'POST', { ...batch, revision, confirmed: true },
        AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
      affected = result.affected
    } catch (error) {
      if (controller.signal.aborted) return
      preview = undefined
      counts.hidden = true
      list.hidden = true
      status.textContent = error instanceof ApiResponseError && error.status === 409
        ? error.message : '无法确认操作结果，请重新预览。'
      retry.hidden = false
      retry.focus()
      return
    } finally {
      cancel.disabled = false
    }
    if (controller.signal.aborted) return
    close()
    feedback(`已处理 ${affected} 件作品`)
    void onApplied().catch(showError)
  }

  return {
    open(operation: ReviewBatchOperation, ids: number[]) {
      if (signal.aborted || modal.open || !ids.length) return
      session = { batch: { operation, ids }, controller: new AbortController() }
      title.textContent = reviewBatchLabels[operation]
      confirm.textContent = operation === 'delete' ? '确认删除' : '确认执行'
      confirm.dataset.destructive = String(operation === 'delete')
      void loadPreview()
      modal.showModal()
    },
    close,
  }
}

export function setupAdmin(host: AdminHost) {
  let adminTab = 'rooms'
  const updates = setupAdminUpdate(() => {
    const account = host.getUser()
    return host.getView() === 'admin' && account?.role === 'admin' ? account.id : undefined
  })
  const activityStats = setupStatsReport('admin', () => {
    const account = host.getUser()
    return host.getView() === 'admin' && adminTab === 'stats' && account?.role === 'admin' ? account.id : undefined
  })
  let managedWords: AdminOverview['words'] = []
  let selectedWordCategory: string | null = null
  let userFilters = { ...defaultUsersFilter }
  let userOffset = 0
  let roomSearch = ''
  let roomMode: RoomSummary['mode'] | 'all' = 'all'
  let roomVisibility: RoomSummary['visibility'] | 'all' = 'all'
  let reviewStatusFilter: 'all' | 'pending' | 'featured' = 'all'
  let reviewActivityId: number | null = null
  let reviewMode: ReviewMode | 'all' = 'all'
  let reviewPeriod: GalleryPeriod = 'all'
  let reviewSearch = ''
  let reviewOffset = 0
  const auditFilters = { ...defaultLogFilters, action: 'all' }
  const matchesFilters = { ...defaultLogFilters }
  let memberAudit: MemberAudit | undefined
  let tabController: AbortController | undefined
  let cleanupController: AbortController | undefined
  let cleanupPreview: CleanupPreview | undefined
  let categorySource: string | undefined
  let editingWord: number | undefined
  let editingSuggestion: number | undefined
  let banTarget: BanTarget | undefined

  function resetWordEditor() {
    editingSuggestion = undefined
    editingWord = undefined
    form('word-form').reset()
    button('cancel-word-edit').hidden = true
  }

  function editWord(word: AdminOverview['words'][number]) {
    editingSuggestion = undefined
    editingWord = word.id
    button('cancel-word-edit').hidden = false
    const wordForm = form('word-form')
    for (const [key, value] of Object.entries({ word: word.word, category: word.category, aliases: (word.aliases ?? []).join(', ') })) {
      ;(wordForm.elements.namedItem(key) as HTMLInputElement).value = value
    }
    ;(wordForm.elements.namedItem('word') as HTMLInputElement).focus()
  }

  function openMemberDetail(account: AdminUser) {
    const roleLabel = accountRoles[account.role as Role] ?? account.role
    const name = document.createElement('strong')
    name.textContent = account.name
    const role = document.createElement('span')
    role.className = 'admin-badge'
    role.textContent = roleLabel
    const status = document.createElement('span')
    status.className = 'admin-badge'
    status.dataset.status = account.banned ? 'banned' : 'active'
    status.textContent = account.banned ? '已封禁' : '正常'
    el('member-detail-summary').replaceChildren(name, role, status)

    const entries: [string, string][] = [
      ['用户 ID', account.id],
      ['用户名', account.username ?? '—'],
      ['累计积分', String(account.score ?? 0)],
      ['小红花', String(account.flowers ?? 0)],
      ['对局次数', String(account.gamesPlayed ?? 0)],
      ['绑定邮箱', account.email ? `${account.email}（${account.verified ? '已验证' : '待验证'}）` : '未绑定'],
      ['注册时间', formatTime(account.createdAt)],
      ['上次登录', formatTime(account.lastLoginAt)],
    ]
    if (account.banned) entries.push(
      ['封禁原因', account.banReason || '未填写'],
      ['解封时间', account.banExpiresAt ? formatTime(account.banExpiresAt) : '永久封禁'],
    )
    const body = el('member-detail-body')
    body.replaceChildren(...entries.flatMap(([k, v]) => {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = v
      return [dt, dd]
    }))
    const details = dialog('member-detail-dialog')
    const auditLink = makeButton('查看相关审计', () => {
      details.close()
      switchAdminTab('audit', { id: account.id, name: account.name, filters: { ...defaultLogFilters, action: 'all' } })
    })
    el('member-detail-actions').replaceChildren(auditLink)
    details.showModal()
  }

  function syncBanDuration() {
    const custom = select('admin-ban-duration').value === 'custom'
    el('admin-ban-minutes-field').hidden = !custom
    input('admin-ban-minutes').disabled = !custom
    input('admin-ban-minutes').required = custom
  }

  function openBanEditor(target: BanTarget, caption: string, account?: AdminUser) {
    banTarget = target
    el('admin-ban-heading').textContent = caption
    form('admin-ban-form').reset()
    el<HTMLTextAreaElement>('admin-ban-reason').value = account?.banReason ?? ''
    if (account?.banned) {
      select('admin-ban-duration').value = account.banExpiresAt ? 'custom' : 'permanent'
      if (account.banExpiresAt) {
        input('admin-ban-minutes').value = String(Math.max(1, Math.ceil((account.banExpiresAt - Date.now()) / 60_000)))
      }
    }
    syncBanDuration()
    dialog('admin-ban-dialog').showModal()
  }

  function downloadTextFile(filename: string, content: string, mime: string) {
    const blob = new Blob([content], { type: mime })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function downloadCsv(filename: string, rows: string[][]) {
    downloadTextFile(filename, serializeCsvRows(rows), 'text/csv;charset=utf-8')
  }

  function syncCategoryMode() {
    const merging = select('word-category-mode').value === 'merge'
    el('word-category-new-field').hidden = merging
    input('word-category-new').disabled = merging
    el('word-category-target-field').hidden = !merging
    select('word-category-target').disabled = !merging
  }

  function openCategoryEditor(source: string, count: number) {
    categorySource = source
    form('word-category-form').reset()
    const choices = [...new Set(managedWords.map(word => word.category))]
      .filter(category => category !== source && category !== '全部').sort((a, b) => a.localeCompare(b, 'zh-CN'))
    select('word-category-target').replaceChildren(...choices.map(category => new Option(category, category)))
    const merge = select('word-category-mode').querySelector<HTMLOptionElement>('option[value="merge"]')
    if (merge) merge.disabled = choices.length === 0
    el('word-category-source').textContent = `「${source}」含 ${count} 条词目`
    el('word-category-status').textContent = ''
    syncCategoryMode()
    dialog('word-category-dialog').showModal()
  }

  function renderManagedWords() {
    const area = document.getElementById('managed-words')
    if (!area) return
    const query = input('word-filter').value.trim().toLocaleLowerCase()
    if (!query && !selectedWordCategory) {
      const byCategory = new Map<string, AdminOverview['words']>()
      for (const word of managedWords) {
        const list = byCategory.get(word.category) ?? []
        list.push(word)
        byCategory.set(word.category, list)
      }
      const toolbar = document.createElement('div')
      toolbar.className = 'admin-toolbar'
      const templateBtn = makeButton('下载示例 CSV（空表头）', () => {
        downloadCsv('词库示例.csv', [['分类', '题目', '同义词']])
      })
      const csvInput = document.createElement('input')
      csvInput.type = 'file'
      csvInput.accept = '.csv,text/csv'
      csvInput.hidden = true
      csvInput.addEventListener('change', () => {
        const file = csvInput.files?.[0]
        csvInput.value = ''
        if (!file) return
        void file.text().then(text => {
          const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
          const entries = rows.flatMap((line, idx) => {
            const cols = line.match(/("([^"]|"")*"|[^,]*)/g)?.filter((_, i) => i % 2 === 0).map(c =>
              c.trim().replace(/^"|"$/g, '').replace(/""/g, '"'),
            ) ?? []
            const [category = '', word = '', aliasesStr = ''] = cols
            if (idx === 0 && category === '分类' && word === '题目') return []
            if (!category || !word) return []
            const aliases = aliasesStr ? aliasesStr.split(/[|,，]/).map(s => s.trim()).filter(Boolean) : []
            return [{ category, word, aliases }]
          })
          if (!entries.length) { feedback('CSV 中未解析到有效词条'); return }
          return manage({ type: 'word-batch-add', entries })
        }).catch(showError)
      })
      const csvUploadBtn = makeButton('上传 CSV 导入', () => csvInput.click())
      const batchImportToggle = makeButton('文本批量导入', () => { batchBox.hidden = !batchBox.hidden })
      toolbar.append(document.createTextNode(`共 ${byCategory.size} 个分类文件 · ${managedWords.length} 条词库`), templateBtn, csvUploadBtn, csvInput, batchImportToggle)

      const batchBox = document.createElement('div')
      batchBox.className = 'admin-batch-box'
      batchBox.hidden = true
      const batchTip = document.createElement('small')
      batchTip.textContent = '每行一条，格式：分类 | 题目 | 同义词1,同义词2'
      const batchText = document.createElement('textarea')
      batchText.rows = 5
      batchText.placeholder = '动物 | 小猫 | 猫咪,喵星人'
      const batchSubmit = makeButton('确认导入', () => {
        const entries = batchText.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
          const [category = '', word = '', aliasesStr = ''] = line.split('|').map(s => s.trim())
          const aliases = aliasesStr ? aliasesStr.split(/[,，]/).map(s => s.trim()).filter(Boolean) : []
          return { category, word, aliases }
        }).filter(entry => entry.category && entry.word)
        if (!entries.length) { feedback('未解析到有效词条'); return }
        void manage({ type: 'word-batch-add', entries }).catch(showError)
      })
      batchSubmit.className = 'primary'
      batchBox.append(batchTip, batchText, batchSubmit)

      const fileList = document.createElement('ul')
      fileList.className = 'room-list'
      for (const [cat, items] of [...byCategory.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))) {
        const li = document.createElement('li')
        const info = document.createElement('div')
        const title = document.createElement('strong')
        title.textContent = `默认_${cat}.csv`
        const sub = document.createElement('small')
        sub.textContent = `${items.length} 条词目 · 点击打开可预览、编辑与批量管理`
        info.append(title, sub)
        const acts = document.createElement('div')
        acts.className = 'actions'
        acts.append(
          makeButton('打开编辑', () => { selectedWordCategory = cat; renderManagedWords() }),
          makeButton('下载 CSV', () => {
            downloadCsv(`默认_${cat}.csv`, [['分类', '题目', '同义词'], ...items.map(w => [w.category, w.word, (w.aliases ?? []).join('|')])])
          }),
        )
        if (cat !== '全部') acts.append(makeButton('重命名或合并', () => openCategoryEditor(cat, items.length), `重命名或合并「${cat}」`))
        li.append(info, acts)
        fileList.append(li)
      }
      const heading = document.createElement('h2')
      heading.textContent = '全站词库文件（按分类分层）'
      area.replaceChildren(heading, toolbar, batchBox, fileList)
      return
    }

    const words = managedWords.filter(word => {
      if (selectedWordCategory && word.category !== selectedWordCategory) return false
      if (!query) return true
      return [word.category, word.word, ...(word.aliases ?? [])].some(value => value.toLocaleLowerCase().includes(query))
    })

    const selectedIds = new Set<number>()
    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const leftGroup = document.createElement('div')
    leftGroup.className = 'admin-toolbar-group'
    const rightGroup = document.createElement('div')
    rightGroup.className = 'admin-toolbar-group'

    if (selectedWordCategory) {
      leftGroup.append(makeButton('‹ 返回文件列表', () => { selectedWordCategory = null; renderManagedWords() }))
      const category = selectedWordCategory
      if (category !== '全部') {
        leftGroup.append(makeButton('重命名或合并', () => openCategoryEditor(category, managedWords.filter(word => word.category === category).length)))
      }
    }
    const countBadge = document.createElement('span')
    countBadge.textContent = `${selectedWordCategory ? `默认_${selectedWordCategory}.csv · ` : ''}共 ${words.length} 条`
    const batchDeleteBtn = makeButton('批量删除所选', () => {
      if (!selectedIds.size) return
      if (!window.confirm(`确认删除选中的 ${selectedIds.size} 条题目？`)) return
      void manage({ type: 'word-batch-remove', ids: [...selectedIds] }).catch(showError)
    })
    batchDeleteBtn.disabled = true

    const batchImportToggle = makeButton('批量导入', () => {
      batchBox.hidden = !batchBox.hidden
    })
    const exportCsvBtn = makeButton('导出表格 (CSV)', () => {
      downloadCsv(selectedWordCategory ? `默认_${selectedWordCategory}.csv` : 'moewdoodle-words.csv', [
        ['分类', '题目', '同义词'],
        ...words.map(w => [w.category, w.word, (w.aliases ?? []).join('|')]),
      ])
    })

    leftGroup.append(countBadge)
    rightGroup.append(batchDeleteBtn, batchImportToggle, exportCsvBtn)
    toolbar.append(leftGroup, rightGroup)

    const batchBox = document.createElement('div')
    batchBox.className = 'admin-batch-box'
    batchBox.hidden = true
    const batchTip = document.createElement('small')
    batchTip.textContent = '每行一条，格式：分类 | 题目 | 同义词1,同义词2（同义词可省略）'
    const batchText = document.createElement('textarea')
    batchText.rows = 5
    batchText.placeholder = '动物 | 小猫 | 猫咪,喵星人\n食物 | 汉堡 | 汉堡包'
    const batchSubmit = makeButton('确认导入', () => {
      const entries = batchText.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const [category = '', word = '', aliasesStr = ''] = line.split('|').map(s => s.trim())
        const aliases = aliasesStr ? aliasesStr.split(/[,，]/).map(s => s.trim()).filter(Boolean) : []
        return { category, word, aliases }
      }).filter(entry => entry.category && entry.word)
      if (!entries.length) { feedback('未解析到有效词条'); return }
      void manage({ type: 'word-batch-add', entries }).catch(showError)
    })
    batchSubmit.className = 'primary'
    batchBox.append(batchTip, batchText, batchSubmit)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table admin-card-table admin-words-table'
    table.setAttribute('role', 'table')
    const thead = document.createElement('thead')
    thead.setAttribute('role', 'rowgroup')
    const headRow = document.createElement('tr')
    headRow.setAttribute('role', 'row')
    const checkAll = document.createElement('input')
    checkAll.type = 'checkbox'
    const selection = document.createElement('label')
    selection.className = 'admin-page-selection'
    selection.append(checkAll, '全选匹配题目')
    checkAll.disabled = !words.length
    leftGroup.append(selection)

    const syncSelection = () => {
      batchDeleteBtn.disabled = !selectedIds.size
      batchDeleteBtn.textContent = selectedIds.size ? `批量删除 (${selectedIds.size})` : '批量删除所选'
      checkAll.checked = rowChecks.length > 0 && selectedIds.size === rowChecks.length
      checkAll.indeterminate = selectedIds.size > 0 && selectedIds.size < rowChecks.length
    }

    const rowChecks: HTMLInputElement[] = []
    checkAll.addEventListener('change', () => {
      selectedIds.clear()
      for (const cb of rowChecks) {
        cb.checked = checkAll.checked
        if (cb.checked) selectedIds.add(Number(cb.value))
      }
      syncSelection()
    })

    for (const col of ['选择', '分类', '题目', '同义词（均算答对）', '操作']) {
      const th = document.createElement('th')
      th.setAttribute('role', 'columnheader')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    tbody.setAttribute('role', 'rowgroup')
    for (const word of words) {
      const tr = document.createElement('tr')
      tr.setAttribute('role', 'row')
      const tdCheck = cardCell('选择')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.value = String(word.id)
      cb.setAttribute('aria-label', '选择 ' + word.word)
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(word.id)
        else selectedIds.delete(word.id)
        syncSelection()
      })
      rowChecks.push(cb)
      tdCheck.append(cb)

      const tdCat = cardCell('分类')
      tdCat.textContent = word.category
      const tdWord = cardCell('题目')
      tdWord.textContent = word.word
      const tdAliases = cardCell('同义词')
      tdAliases.textContent = (word.aliases ?? []).join('、') || '—'
      const tdAct = cardCell('操作')
      const actWrap = document.createElement('div')
      actWrap.className = 'admin-table-actions'
      actWrap.append(
        makeButton('编辑', () => editWord(word)),
        makeButton('删除', () => { void manage({ type: 'word-remove', id: word.id }).catch(showError) }),
      )
      tdAct.append(actWrap)
      tr.append(tdCheck, tdCat, tdWord, tdAliases, tdAct)
      tbody.append(tr)
    }
    table.append(thead, tbody)
    tableWrap.append(table)

    const heading = document.createElement('h2')
    heading.textContent = '全站默认题库（批量表格管理）'
    const empty = listStatus()
    setListStatus(empty, '没有匹配的题目')
    area.replaceChildren(heading, toolbar, batchBox, words.length ? tableWrap : empty)
  }

  function renderUsersTable(container: HTMLElement, signal: AbortSignal) {
    const heading = document.createElement('h2')
    heading.textContent = '成员列表'
    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const searchInput = document.createElement('input')
    searchInput.id = 'admin-users-search'
    searchInput.type = 'search'
    searchInput.maxLength = 254
    searchInput.placeholder = '昵称、用户名、邮箱或 ID'
    searchInput.setAttribute('aria-label', '筛选成员')
    searchInput.value = userFilters.q
    const roleSelect = filterSelect('admin-users-role', '按身份筛选', [['all', '全部身份'], ...Object.entries(accountRoles)], userFilters.role)
    const banSelect = filterSelect('admin-users-ban', '按封禁状态筛选', [
      ['all', '全部封禁状态'], ['active', '封禁中'], ['normal', '正常'],
    ], userFilters.ban)
    const sortSelect = filterSelect('admin-users-sort', '成员排序', [
      ['registered', '最近注册'], ['login', '最近登录'],
    ], userFilters.sort)

    const selectedUserIds = new Set<string>()
    const batchBanBtn = makeButton('批量封禁', () => {
      if (!selectedUserIds.size) return
      openBanEditor({ type: 'user-batch-ban', ids: [...selectedUserIds] }, `封禁 ${selectedUserIds.size} 位成员`)
    })
    const batchUnbanBtn = makeButton('批量解封', () => {
      if (!selectedUserIds.size) return
      void manage({ type: 'user-batch-ban', ids: [...selectedUserIds], enabled: false }).catch(showError)
    })
    const countSpan = document.createElement('span')
    countSpan.className = 'admin-badge'
    const clearBtn = makeButton('清除筛选', () => {
      cancelSearch()
      userFilters = { ...defaultUsersFilter }
      searchInput.value = userFilters.q
      roleSelect.value = userFilters.role
      banSelect.value = userFilters.ban
      sortSelect.value = userFilters.sort
      applyFilters()
    })
    clearBtn.className = 'quiet compact-btn'
    toolbar.append(searchInput, roleSelect, banSelect, sortSelect, clearBtn, countSpan)

    const actions = document.createElement('div')
    actions.className = 'admin-toolbar'
    const checkAllUsers = document.createElement('input')
    checkAllUsers.type = 'checkbox'
    const selection = document.createElement('label')
    selection.className = 'admin-page-selection'
    selection.append(checkAllUsers, '全选本页')
    actions.append(selection, batchBanBtn, batchUnbanBtn)
    let userChecks: HTMLInputElement[] = []
    function syncUserSel() {
      const count = selectedUserIds.size
      checkAllUsers.disabled = !userChecks.length
      checkAllUsers.checked = count > 0 && count === userChecks.length
      checkAllUsers.indeterminate = count > 0 && count < userChecks.length
      batchBanBtn.disabled = !count
      batchUnbanBtn.disabled = !count
      batchBanBtn.textContent = count ? `批量封禁 (${count})` : '批量封禁'
      batchUnbanBtn.textContent = count ? `批量解封 (${count})` : '批量解封'
    }
    checkAllUsers.addEventListener('change', () => {
      selectedUserIds.clear()
      for (const cb of userChecks) {
        cb.checked = checkAllUsers.checked
        if (cb.checked) selectedUserIds.add(cb.value)
      }
      syncUserSel()
    })

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.setAttribute('role', 'table')
    table.className = 'admin-table admin-card-table admin-users-table'
    const thead = document.createElement('thead')
    thead.setAttribute('role', 'rowgroup')
    const headRow = document.createElement('tr')
    headRow.setAttribute('role', 'row')
    for (const col of ['选择', '昵称', '用户名', '身份', '积分 / 花', '对局数', '注册时间', '上次登录', '状态', '操作']) {
      const th = document.createElement('th')
      th.setAttribute('role', 'columnheader')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)
    const tbody = document.createElement('tbody')
    tbody.setAttribute('role', 'rowgroup')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pageLimit = adminUsersPageSize
    const { pager, update } = buildPager(direction => {
      userOffset += direction * pageLimit
      void load()
    })
    const status = listStatus()
    const list = createAdminList(signal, status, tableWrap, pager, () => {
      selectedUserIds.clear()
      userChecks = []
      tbody.replaceChildren()
      countSpan.textContent = ''
      syncUserSel()
    })
    container.replaceChildren(heading, toolbar, actions, status, tableWrap, pager)

    const currentUser = host.getUser()
    async function load() {
      clearBtn.hidden = !userFilters.q.trim() && userFilters.role === 'all' && userFilters.ban === 'all' && userFilters.sort === 'registered'
      const data = await list.get<{ users: AdminUser[]; total: number }>(buildAdminUsersQuery(userFilters, userOffset), () => { void load() })
      if (!data || signal.aborted) return
      const offset = clampPageOffset(userOffset, data.total, pageLimit)
      if (offset !== userOffset && data.total > 0) {
        userOffset = offset
        await load()
        return
      }
      userOffset = offset

      const rows: HTMLTableRowElement[] = []
      for (const account of data.users) {
        const tr = document.createElement('tr')
        tr.setAttribute('role', 'row')
        const tdUCheck = cardCell('选择')
        if (account.role !== 'admin') {
          const cb = document.createElement('input')
          cb.type = 'checkbox'
          cb.value = account.id
          cb.setAttribute('aria-label', '选择 ' + account.name)
          cb.addEventListener('change', () => {
            if (cb.checked) selectedUserIds.add(account.id)
            else selectedUserIds.delete(account.id)
            syncUserSel()
          })
          userChecks.push(cb)
          tdUCheck.append(cb)
        }
        const tdName = cardCell('昵称')
        tdName.textContent = account.name
        const tdUser = cardCell('用户名')
        tdUser.textContent = account.username ?? '—'
        const tdRole = cardCell('身份')
        if (account.id !== currentUser?.id && Boolean(account.hasCredentials ?? account.username) && !account.banned) {
          const role = document.createElement('select')
          role.setAttribute('aria-label', `设置 ${account.name} 的角色`)
          for (const [value, label] of Object.entries(accountRoles)) role.add(new Option(label, value))
          role.value = account.role
          role.addEventListener('change', () => {
            const next = role.value as Role
            if (next === account.role) return
            if (!window.confirm(`将 ${account.name} 的角色设为${accountRoles[next]}？成员需要重新登录。`)) {
              role.value = account.role
              return
            }
            role.disabled = true
            void manage({ type: 'account-role', id: account.id, role: next }).catch(error => {
              role.value = account.role
              showError(error)
            }).finally(() => { role.disabled = false })
          })
          tdRole.append(role)
        } else {
          tdRole.textContent = accountRoles[account.role as Role] ?? account.role
        }
        const tdScore = cardCell('积分 / 花')
        tdScore.className = 'admin-card-detail'
        tdScore.textContent = `${account.score ?? 0} / ${account.flowers ?? 0}`
        const tdGames = cardCell('对局数')
        tdGames.className = 'admin-card-detail'
        tdGames.textContent = String(account.gamesPlayed ?? 0)
        const tdCreated = cardCell('注册时间')
        tdCreated.className = 'admin-card-detail'
        tdCreated.textContent = formatTime(account.createdAt)
        const tdLogin = cardCell('上次登录')
        tdLogin.className = 'admin-card-detail'
        tdLogin.textContent = formatTime(account.lastLoginAt)
        const tdStatus = cardCell('状态')
        tdStatus.textContent = account.banned
          ? account.banExpiresAt ? `封禁至 ${formatTime(account.banExpiresAt)}` : '永久封禁'
          : '正常'

        const tdAct = cardCell('操作')
        const actWrap = document.createElement('div')
        actWrap.className = 'admin-table-actions'
        actWrap.append(makeButton('详情', () => openMemberDetail(account)))
        if (account.role !== 'admin') {
          actWrap.append(makeButton(account.banned ? '修改封禁' : '封禁', () => {
            openBanEditor({ type: 'ban', id: account.id }, `封禁 ${account.name}`, account)
          }))
          if (account.banned) actWrap.append(makeButton('解封', () => {
            void manage({ type: 'ban', id: account.id, enabled: false }).catch(showError)
          }))
          actWrap.append(makeButton('注销', () => {
            if (window.confirm(`永久注销 ${account.name}？`)) void manage({ type: 'account-remove', id: account.id }).catch(showError)
          }))
        }
        tdAct.append(actWrap)
        tr.append(tdUCheck, tdName, tdUser, tdRole, tdScore, tdGames, tdCreated, tdLogin, tdStatus, tdAct)
        rows.push(tr)
      }
      tbody.replaceChildren(...rows)
      countSpan.textContent = `匹配 ${data.total} 位成员`
      syncUserSel()
      list.show(rows.length > 0, '暂无匹配成员')
      update(userOffset, data.total, pageLimit)
    }

    function applyFilters() {
      cancelSearch()
      userOffset = 0
      void load()
    }
    const cancelSearch = watchListSearch(searchInput, () => { void load() }, 220, {
      signal,
      before: () => {
        userFilters.q = searchInput.value
        userOffset = 0
        clearBtn.hidden = !userFilters.q.trim() && userFilters.role === 'all' && userFilters.ban === 'all' && userFilters.sort === 'registered'
        list.loading()
      },
    })
    roleSelect.addEventListener('change', () => {
      userFilters.role = roleSelect.value as AdminUsersFilter['role']
      applyFilters()
    })
    banSelect.addEventListener('change', () => {
      userFilters.ban = banSelect.value as AdminUsersFilter['ban']
      applyFilters()
    })
    sortSelect.addEventListener('change', () => {
      userFilters.sort = sortSelect.value as AdminUsersFilter['sort']
      applyFilters()
    })
    refreshUsersActive = load
    void load()
  }

  let refreshUsersActive: (() => Promise<void>) | null = null
  let refreshReviewsActive: (() => Promise<void>) | null = null
  let editingActivityId: number | undefined
  let awardingReviewId: number | undefined

  function editActivity(activity?: DrawingActivity) {
    editingActivityId = activity?.id
    const fields = form('activity-form').elements
    ;(fields.namedItem('title') as HTMLInputElement).value = activity?.title ?? ''
    ;(fields.namedItem('description') as HTMLTextAreaElement).value = activity?.description ?? ''
    ;(fields.namedItem('active') as HTMLInputElement).checked = activity?.active ?? true
    el('activity-dialog-heading').textContent = activity ? '编辑主题活动' : '新建主题活动'
    dialog('activity-dialog').showModal()
  }

  function editActivityAward(review: Review) {
    awardingReviewId = review.id
    const award = form('activity-award-form').elements.namedItem('award') as HTMLInputElement
    award.value = review.activityAward ?? ''
    el('activity-award-heading').textContent = `「${review.title}」的奖项`
    dialog('activity-award-dialog').showModal()
  }

  function renderActivitiesTab(area: HTMLElement, activities: DrawingActivity[]) {
    const header = document.createElement('div')
    header.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = '主题绘画活动'
    header.append(heading, makeButton('新建活动', () => editActivity()))

    const list = document.createElement('ul')
    list.className = 'room-list'
    for (const activity of activities) {
      const row = document.createElement('li')
      const info = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = activity.title
      const status = document.createElement('small')
      status.textContent = activity.active ? '开放投稿' : '已结束'
      info.append(title, status)
      if (activity.description) {
        const detail = document.createElement('small')
        detail.className = 'activity-description'
        detail.textContent = activity.description
        info.append(detail)
      }
      const actions = document.createElement('div')
      actions.className = 'admin-table-actions'
      actions.append(
        makeButton('查看待审核', () => {
          adminTab = 'reviews'
          reviewStatusFilter = 'pending'
          reviewActivityId = activity.id
          reviewMode = 'all'
          reviewPeriod = 'all'
          reviewSearch = ''
          reviewOffset = 0
          void renderAdmin()
        }, `查看「${activity.title}」的待审核投稿`),
        makeButton('编辑', () => editActivity(activity), `编辑「${activity.title}」`),
      )
      row.append(info, actions)
      list.append(row)
    }
    const empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = '暂无主题活动'
    area.replaceChildren(header, activities.length ? list : empty)
  }

  async function manage(action: Record<string, unknown>) {
    await api('admin/action', 'POST', action)
    feedback('操作已保存')
    const refreshHome = ['feature', 'review-batch-feature', 'review-reject', 'review-remove', 'review-batch-remove'].includes(String(action.type))
      ? host.reloadHome()
      : undefined
    if (host.getView() === 'admin') {
      const refreshTab = (refreshReviewsActive ?? refreshUsersActive ?? renderAdmin)()
      await Promise.all([refreshTab, refreshHome])
    } else {
      await refreshHome
    }
  }

  function renderReviewsTab(area: HTMLElement, activities: DrawingActivity[], signal: AbortSignal) {
    const selectedIds = new Set<number>()
    const batchDialog = createReviewBatchDialog(signal, () => Promise.all([loadReviewsTab(), host.reloadHome()]))
    const headingRow = document.createElement('div')
    headingRow.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = '历史与精选（批量表格管理）'
    const pendingBadge = document.createElement('span')
    pendingBadge.id = 'admin-review-badge'
    pendingBadge.className = 'admin-badge'
    pendingBadge.hidden = true
    headingRow.append(heading, pendingBadge)

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const filterGroup = document.createElement('div')
    filterGroup.className = 'admin-toolbar-group'

    const statusSelect = document.createElement('select')
    statusSelect.id = 'admin-review-filter'
    statusSelect.setAttribute('aria-label', '按审核状态筛选')
    for (const [val, label] of [['all', '全部投稿与精选'], ['pending', '待审核'], ['featured', '已精选']]) {
      statusSelect.add(new Option(label, val))
    }
    statusSelect.value = reviewStatusFilter

    const activitySelect = document.createElement('select')
    activitySelect.id = 'admin-review-activity'
    activitySelect.setAttribute('aria-label', '按绘画活动筛选')
    activitySelect.append(new Option('全部活动', ''), ...activities.map(activity => new Option(activity.title, String(activity.id))))
    activitySelect.value = String(reviewActivityId ?? '')

    const searchInput = document.createElement('input')
    searchInput.id = 'admin-review-search'
    searchInput.type = 'search'
    searchInput.maxLength = 60
    searchInput.placeholder = '搜索标题、题目、画师或投稿理由…'
    searchInput.setAttribute('aria-label', '搜索投稿与精选')
    searchInput.value = reviewSearch

    const modeSelect = filterSelect('admin-review-mode', '按对局模式筛选', [
      ['all', '全部模式'], ...Object.entries(reviewModeLabels),
    ], reviewMode)
    const periodSelect = filterSelect('admin-review-period', '按投稿时间筛选', periodChoices, reviewPeriod)
    periodSelect.title = '按北京时间筛选，本周从周一开始'
    const clearFilterBtn = makeButton('清除筛选', () => {
      reviewStatusFilter = 'all'
      reviewActivityId = null
      reviewMode = 'all'
      reviewPeriod = 'all'
      reviewSearch = ''
      statusSelect.value = 'all'
      activitySelect.value = ''
      modeSelect.value = 'all'
      periodSelect.value = 'all'
      searchInput.value = ''
      applyFilters()
    })
    clearFilterBtn.className = 'quiet compact-btn'
    const hasReviewFilters = () => reviewStatusFilter !== 'all' || reviewActivityId !== null ||
      reviewMode !== 'all' || reviewPeriod !== 'all' || Boolean(reviewSearch.trim())

    const countBadge = document.createElement('span')
    countBadge.className = 'muted'
    filterGroup.append(searchInput, statusSelect, activitySelect, modeSelect, periodSelect, clearFilterBtn, countBadge)

    const actionGroup = document.createElement('div')
    actionGroup.className = 'admin-toolbar-group'

    const batchButtons = (['feature', 'unfeature', 'reject', 'delete'] as const).map(operation => {
      const label = reviewBatchLabels[operation]
      const action = makeButton(label, () => batchDialog.open(operation, [...selectedIds]))
      action.disabled = true
      return { action, label }
    })

    let rowChecks: HTMLInputElement[] = []
    const checkAll = document.createElement('input')
    checkAll.type = 'checkbox'
    const selection = document.createElement('label')
    selection.className = 'admin-page-selection'
    selection.append(checkAll, '全选本页')

    const syncSel = () => {
      const count = selectedIds.size
      checkAll.disabled = !rowChecks.length
      checkAll.checked = count > 0 && count === rowChecks.length
      checkAll.indeterminate = count > 0 && count < rowChecks.length
      selectPendingBtn.disabled = !rowChecks.some(cb => cb.dataset.pending === '1')
      for (const { action, label } of batchButtons) {
        action.disabled = !count
        action.textContent = count ? `${label} (${count})` : label
      }
    }

    const selectPendingBtn = makeButton('全选待审核', () => {
      selectedIds.clear()
      for (const cb of rowChecks) {
        const isPending = cb.dataset.pending === '1'
        cb.checked = isPending
        if (isPending) selectedIds.add(Number(cb.value))
      }
      syncSel()
    })

    actionGroup.append(selection, selectPendingBtn, ...batchButtons.map(({ action }) => action))
    toolbar.append(filterGroup, actionGroup)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.setAttribute('role', 'table')
    table.className = 'admin-table admin-card-table admin-reviews-table'
    const thead = document.createElement('thead')
    thead.setAttribute('role', 'rowgroup')
    const headRow = document.createElement('tr')
    headRow.setAttribute('role', 'row')
    checkAll.addEventListener('change', () => {
      selectedIds.clear()
      for (const cb of rowChecks) {
        cb.checked = checkAll.checked
        if (cb.checked) selectedIds.add(Number(cb.value))
      }
      syncSel()
    })
    for (const col of ['选择', '标题', '答案', '模式', '画家', '活动', '时间', '操作']) {
      const th = document.createElement('th')
      th.setAttribute('role', 'columnheader')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    tbody.setAttribute('role', 'rowgroup')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pageLimit = 100
    const { pager, update } = buildPager(direction => {
      reviewOffset += direction * pageLimit
      void loadReviewsTab()
    })
    const status = listStatus()
    const list = createAdminList(signal, status, tableWrap, pager, () => {
      batchDialog.close()
      selectedIds.clear()
      rowChecks = []
      tbody.replaceChildren()
      countBadge.textContent = ''
      pendingBadge.hidden = true
      syncSel()
    })
    area.replaceChildren(headingRow, toolbar, status, tableWrap, pager)

    async function loadReviewsTab() {
      clearFilterBtn.hidden = !hasReviewFilters()
      const data = await list.get<{
        reviews: (Review & { author?: string | null; roomCode?: string | null })[]
        pendingCount: number
        featuredCount: number
        total: number
      }>(buildAdminReviewsQuery({
        status: reviewStatusFilter,
        q: reviewSearch,
        activityId: reviewActivityId,
        mode: reviewMode,
        period: reviewPeriod,
        limit: pageLimit,
        offset: reviewOffset,
      }), () => { void loadReviewsTab() })
      if (!data || signal.aborted) return
      const offset = clampPageOffset(reviewOffset, data.total, pageLimit)
      if (offset !== reviewOffset && data.total > 0) {
        reviewOffset = offset
        await loadReviewsTab()
        return
      }
      reviewOffset = offset

      pendingBadge.hidden = false
      pendingBadge.textContent = `待审核 ${data.pendingCount} · 已精选 ${data.featuredCount}`
      countBadge.textContent = `匹配 ${data.total} 条`
      const rows: HTMLTableRowElement[] = []

      for (const review of data.reviews) {
        const tr = document.createElement('tr')
        tr.setAttribute('role', 'row')
        const tdCheck = cardCell('选择')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = String(review.id)
        cb.setAttribute('aria-label', '选择 ' + review.title)
        const submitted = Number(review.submitted) === 1
        cb.dataset.pending = !review.featured && submitted ? '1' : '0'
        cb.addEventListener('change', () => {
          if (cb.checked) selectedIds.add(review.id)
          else selectedIds.delete(review.id)
          syncSel()
        })
        rowChecks.push(cb)
        tdCheck.append(cb)

        const tdTitle = cardCell('标题')
        const reason = review.submissionReason ? String(review.submissionReason) : ''
        const badgeText = getAdminReviewBadge(review)
        const titleSpan = document.createElement('span')
        titleSpan.textContent = review.title + ' '
        const badge = document.createElement('span')
        badge.className = `status-badge ${review.featured ? 'is-featured' : submitted ? 'is-pending' : 'is-saved'}`
        badge.textContent = badgeText
        tdTitle.append(titleSpan, badge)
        if (reason) tdTitle.title = '投稿原因：' + reason

        const tdAns = cardCell('答案')
        tdAns.textContent = (review.answer ?? '共画') + (reason ? `（原因：${reason}）` : '')
        const tdMode = cardCell('模式')
        tdMode.textContent = reviewModeLabels[review.mode ?? 'multiplayer'] ?? '多人'
        const tdAuthor = cardCell('画家')
        tdAuthor.textContent = review.author ?? '—'
        const tdActivity = cardCell('活动')
        tdActivity.textContent = review.activityTitle ?? '—'
        if (review.activityAward) {
          const badge = document.createElement('small')
          badge.className = 'tag-chip activity-award'
          badge.textContent = review.activityAward
          tdActivity.append(document.createElement('br'), badge)
        }
        const tdTime = cardCell('时间')
        tdTime.textContent = formatTime(review.createdAt)
        const tdAct = cardCell('操作')
        const actWrap = document.createElement('div')
        actWrap.className = 'admin-table-actions'
        actWrap.append(
          makeButton('预览', () => { void host.openReplay(review.id).catch(showError) }),
          makeButton(review.featured ? '取消精选' : '设为精选', () => {
            void manage({ type: 'feature', id: review.id, enabled: !review.featured }).catch(showError)
          }),
        )
        if (submitted || !review.featured) {
          actWrap.append(makeButton('驳回投稿', () => {
            void manage({ type: 'review-reject', id: review.id }).catch(showError)
          }))
        }
        if (review.activityId && review.featured) {
          actWrap.append(makeButton(review.activityAward ? '编辑奖项' : '添加奖项', () => editActivityAward(review)))
        }
        actWrap.append(
          makeButton('删除', () => {
            if (window.confirm('删除这条云端复盘？')) void manage({ type: 'review-remove', id: review.id }).catch(showError)
          }),
        )
        tdAct.append(actWrap)
        tr.append(tdCheck, tdTitle, tdAns, tdMode, tdAuthor, tdActivity, tdTime, tdAct)
        rows.push(tr)
      }

      tbody.replaceChildren(...rows)
      syncSel()
      list.show(rows.length > 0, '暂无匹配的投稿或精选记录')
      update(reviewOffset, data.total, pageLimit)
    }

    function applyFilters() {
      cancelSearch()
      reviewOffset = 0
      void loadReviewsTab()
    }
    const cancelSearch = watchListSearch(searchInput, () => { void loadReviewsTab() }, 220, {
      signal,
      before: () => {
        reviewSearch = searchInput.value
        reviewOffset = 0
        clearFilterBtn.hidden = !hasReviewFilters()
        list.loading()
      },
    })
    statusSelect.addEventListener('change', () => {
      reviewStatusFilter = statusSelect.value as 'all' | 'pending' | 'featured'
      applyFilters()
    })
    activitySelect.addEventListener('change', () => {
      reviewActivityId = Number(activitySelect.value) || null
      applyFilters()
    })
    modeSelect.addEventListener('change', () => {
      reviewMode = modeSelect.value as ReviewMode | 'all'
      applyFilters()
    })
    periodSelect.addEventListener('change', () => {
      reviewPeriod = periodSelect.value as GalleryPeriod
      applyFilters()
    })
    refreshReviewsActive = loadReviewsTab
    void loadReviewsTab()
  }

  function renderLogTab<Row>(area: HTMLElement, signal: AbortSignal, options: {
    tab: 'audit' | 'matches'
    title: string
    searchLabel: string
    placeholder: string
    periodLabel: string
    columns: string[]
    empty: string
    countText: (total: number) => string
    cells: (row: Row) => string[]
    buildQuery: (filters: AdminLogFilters & { limit: number }) => string
    recordKey: 'entries' | 'matches'
    state: AdminLogFilters
    actionSelect?: HTMLSelectElement
    context?: HTMLElement
    csv?: { columns: string[]; cells: (row: Row) => string[] }
  }) {
    const { state, actionSelect } = options
    const baseName = 'moewdoodle-' + options.tab
    let loaded: Row[] = []
    const headingRow = document.createElement('div')
    headingRow.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = options.title
    const countBadge = document.createElement('span')
    countBadge.id = `admin-${options.tab}-count`
    countBadge.className = 'admin-badge'
    countBadge.hidden = true
    headingRow.append(heading, countBadge)

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const leftGroup = document.createElement('div')
    leftGroup.className = 'admin-toolbar-group'
    const searchInput = document.createElement('input')
    searchInput.id = `admin-${options.tab}-search`
    searchInput.type = 'search'
    searchInput.maxLength = 60
    searchInput.placeholder = options.placeholder
    searchInput.setAttribute('aria-label', options.searchLabel)
    searchInput.value = state.q
    const periodSelect = filterSelect(`admin-${options.tab}-period`, options.periodLabel, periodChoices, state.period)
    periodSelect.title = '按北京时间筛选，本周从周一开始'
    const clearBtn = makeButton('清除筛选', () => {
      state.q = ''
      state.period = 'all'
      searchInput.value = ''
      periodSelect.value = 'all'
      if (actionSelect) actionSelect.value = 'all'
      applyFilters()
    })
    clearBtn.className = 'quiet compact-btn'
    const syncClear = () => {
      clearBtn.hidden = !state.q.trim() && state.period === 'all' && (!actionSelect || actionSelect.value === 'all')
    }
    leftGroup.append(searchInput)
    if (actionSelect) leftGroup.append(actionSelect)
    leftGroup.append(periodSelect, clearBtn)

    const rightGroup = document.createElement('div')
    rightGroup.className = 'admin-toolbar-group'
    const exportCsvBtn = makeButton('导出 CSV', () => {
      const { columns, cells } = options.csv ?? options
      downloadCsv(baseName + '.csv', [columns, ...loaded.map(cells)])
    })
    const exportJsonBtn = makeButton('导出 JSON', () => {
      downloadTextFile(baseName + '.json', serializeJsonRows(loaded), 'application/json;charset=utf-8')
    })
    rightGroup.append(exportCsvBtn, exportJsonBtn)
    toolbar.append(leftGroup, rightGroup)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table admin-card-table admin-log-table'
    table.setAttribute('role', 'table')
    const thead = document.createElement('thead')
    thead.setAttribute('role', 'rowgroup')
    const headings = document.createElement('tr')
    headings.setAttribute('role', 'row')
    for (const column of options.columns) {
      const th = document.createElement('th')
      th.setAttribute('role', 'columnheader')
      th.textContent = column
      headings.append(th)
    }
    thead.append(headings)
    const tbody = document.createElement('tbody')
    tbody.setAttribute('role', 'rowgroup')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pageLimit = 50
    const { pager, update } = buildPager(direction => {
      state.offset += direction * pageLimit
      void load()
    })
    const status = listStatus()
    const list = createAdminList(signal, status, tableWrap, pager, () => {
      loaded = []
      tbody.replaceChildren()
      countBadge.hidden = true
      exportCsvBtn.disabled = true
      exportJsonBtn.disabled = true
    })
    area.replaceChildren(headingRow, toolbar, status, tableWrap, pager)
    if (options.context) headingRow.after(options.context)

    async function load() {
      syncClear()
      const query = options.buildQuery({ ...state, limit: pageLimit })
      const data = await list.get<{ entries?: Row[]; matches?: Row[]; total: number }>(query, () => { void load() })
      if (!data || signal.aborted) return
      const offset = clampPageOffset(state.offset, data.total, pageLimit)
      if (offset !== state.offset && data.total > 0) {
        state.offset = offset
        await load()
        return
      }
      state.offset = offset

      loaded = data[options.recordKey] ?? []
      countBadge.textContent = options.countText(data.total)
      countBadge.hidden = false
      exportCsvBtn.disabled = !loaded.length
      exportJsonBtn.disabled = !loaded.length
      tbody.replaceChildren(...loaded.map(row => {
        const tr = document.createElement('tr')
        tr.setAttribute('role', 'row')
        options.cells(row).forEach((text, index) => {
          const td = cardCell(options.columns[index])
          td.textContent = text
          tr.append(td)
        })
        return tr
      }))
      list.show(loaded.length > 0, options.empty)
      update(state.offset, data.total, pageLimit)
    }

    function applyFilters() {
      cancelSearch()
      state.offset = 0
      state.action = actionSelect?.value
      void load()
    }
    const cancelSearch = watchListSearch(searchInput, () => { void load() }, 220, {
      signal,
      before: () => {
        state.q = searchInput.value
        state.offset = 0
        syncClear()
        list.loading()
      },
    })
    actionSelect?.addEventListener('change', applyFilters)
    periodSelect.addEventListener('change', () => {
      state.period = periodSelect.value as GalleryPeriod
      applyFilters()
    })
    void load()
  }

  function renderAuditTab(area: HTMLElement, signal: AbortSignal) {
    const member = memberAudit
    const state = member?.filters ?? auditFilters
    let context: HTMLDivElement | undefined
    if (member) {
      context = document.createElement('div')
      context.className = 'admin-member-audit'
      const caption = document.createElement('span')
      caption.textContent = `与「${member.name}」相关的操作`
      context.append(caption, makeButton('返回用户管理', () => switchAdminTab('users')))
    }
    const actionSelect = filterSelect('admin-audit-action', '按操作筛选', [
      ['all', '全部操作'], ...Object.entries(adminActionLabels),
    ], state.action ?? 'all')
    renderLogTab<AdminAuditEntry>(area, signal, {
      tab: 'audit',
      title: '管理员操作审计',
      searchLabel: '搜索操作审计',
      placeholder: '搜索操作人、动作或目标…',
      periodLabel: '按操作时间筛选',
      columns: ['时间', '操作人', '动作', '目标'],
      empty: '暂无操作审计记录',
      countText: total => `共 ${total} 条`,
      cells: entry => [
        formatTime(entry.createdAt), entry.actorName ? `${entry.actorName} (${entry.actor})` : entry.actor,
        `${formatAdminActionLabel(entry.action)} (${entry.action})`, entry.target ?? '—',
      ],
      buildQuery: filters => buildAdminAuditQuery({ ...filters, memberId: member?.id }),
      recordKey: 'entries',
      state,
      actionSelect,
      context,
      csv: {
        columns: ['时间', '操作人', '操作人 ID', '动作', '目标'],
        cells: entry => [
          formatTime(entry.createdAt), entry.actorName ?? entry.actor, entry.actor,
          formatAdminActionLabel(entry.action), entry.target ?? '',
        ],
      },
    })
  }

  function renderMatchesTab(area: HTMLElement, signal: AbortSignal) {
    renderLogTab<MatchLogEntry>(area, signal, {
      tab: 'matches',
      title: '历史对局记录',
      searchLabel: '搜索对局记录',
      placeholder: '搜索画室名称、房间号或获胜者…',
      periodLabel: '按对局时间筛选',
      columns: ['时间', '画室名称', '房间号', '人数', '完成轮数', '获胜者'],
      empty: '暂无对局记录',
      countText: total => `共 ${total} 场`,
      cells: match => [
        formatTime(match.createdAt), match.title, match.roomCode ?? '—', String(match.players),
        String(match.completedRounds), match.winner ?? '—',
      ],
      buildQuery: buildAdminMatchesQuery,
      recordKey: 'matches',
      state: matchesFilters,
      csv: {
        columns: ['时间', '画室名称', '房间号', '人数', '完成轮数', '获胜者'],
        cells: match => [
          formatTime(match.createdAt), match.title, match.roomCode ?? '', String(match.players),
          String(match.completedRounds), match.winner ?? '',
        ],
      },
    })
  }

  function renderRoomsTab(area: HTMLElement, overview: AdminRoomsOverview, signal: AbortSignal) {
    const metricList = document.createElement('dl')
    metricList.className = 'data-counts'
    for (const [name, value] of [
      ['注册与游客账号', overview.totalUsers], ['活跃画室', overview.activeRooms],
      ['当前在线', overview.onlinePlayers], ['题库词条', overview.totalWords],
      ['对局记录', overview.totalMatches], ['云端复盘', overview.totalReviews],
      ['运行时间', Math.floor(overview.uptimeSeconds / 60) + ' 分钟'],
    ]) {
      const tile = document.createElement('div')
      const term = document.createElement('dt')
      const amount = document.createElement('dd')
      term.textContent = String(name)
      amount.textContent = String(value)
      tile.append(term, amount)
      metricList.append(tile)
    }

    const heading = document.createElement('h2')
    heading.textContent = '在线画室'
    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const search = document.createElement('input')
    search.id = 'admin-rooms-search'
    search.type = 'search'
    search.placeholder = '画室名称或房间号'
    search.setAttribute('aria-label', '筛选在线画室')
    search.value = roomSearch
    const mode = filterSelect('admin-rooms-mode', '按画室模式筛选', [
      ['all', '全部模式'], ...Object.entries(modeLabels),
    ], roomMode)
    const visibility = filterSelect('admin-rooms-visibility', '按可见性筛选', [
      ['all', '全部可见性'], ['public', '公开大厅'], ['invite', '仅邀请'],
    ], roomVisibility)
    const clear = makeButton('清除筛选', () => {
      roomSearch = search.value = ''
      roomMode = 'all'
      mode.value = roomMode
      roomVisibility = 'all'
      visibility.value = roomVisibility
      update()
    })
    clear.className = 'quiet compact-btn'
    const count = document.createElement('span')
    count.className = 'admin-badge'
    toolbar.append(search, mode, visibility, clear, count)
    const list = document.createElement('ul')
    list.className = 'room-list'
    const status = listStatus()
    area.replaceChildren(metricList, heading, toolbar, status, list)

    function update() {
      const q = roomSearch.trim().toLocaleLowerCase()
      const rows = overview.rooms.filter(room =>
        (roomMode === 'all' || room.mode === roomMode) &&
        (roomVisibility === 'all' || room.visibility === roomVisibility) &&
        (!q || room.title.toLocaleLowerCase().includes(q) || room.id.toLocaleLowerCase().includes(q)),
      )
      clear.hidden = !q && roomMode === 'all' && roomVisibility === 'all'
      count.textContent = `匹配 ${rows.length} 间`
      list.hidden = rows.length === 0
      setListStatus(status, rows.length ? '' : '暂无匹配画室')
      list.replaceChildren(...rows.map(room => {
        const item = document.createElement('li')
        const info = document.createElement('div')
        const title = document.createElement('strong')
        const details = document.createElement('small')
        title.textContent = room.title
        details.textContent = [room.id, modeLabels[room.mode], `${room.count}/${room.capacity}`, room.visibility === 'invite' ? '仅邀请' : '公开'].join(' · ')
        info.append(title, details)
        const close = makeButton('关闭画室', () => {
          if (!window.confirm(`关闭「${room.title}」？当前玩家将退出画室。`)) return
          close.disabled = true
          void manage({ type: 'room-close', id: room.id }).catch(showError).finally(() => { close.disabled = false })
        }, `关闭画室「${room.title}」`)
        item.append(info, close)
        return item
      }))
    }
    watchListSearch(search, () => {
      roomSearch = search.value
      update()
    }, 0, { signal })
    mode.addEventListener('change', () => {
      roomMode = mode.value as typeof roomMode
      update()
    })
    visibility.addEventListener('change', () => {
      roomVisibility = visibility.value as typeof roomVisibility
      update()
    })
    update()
  }

  function renderWordSuggestions(area: HTMLElement, signal: AbortSignal) {
    const group = document.createElement('section')
    const heading = document.createElement('h2')
    heading.textContent = '待处理的词条建议'
    const status = listStatus()
    const list = document.createElement('ul')
    list.className = 'room-list'
    const more = makeButton('加载更多建议', () => { void load() })
    more.id = 'admin-suggestions-more'
    more.hidden = true
    group.append(heading, status, list, more)
    area.append(group)

    let before: number | undefined
    function updateStatus() {
      setListStatus(status, list.childElementCount ? '' : '暂无待处理的词条建议')
    }

    function editSuggestion(suggestion: WordSuggestion, original?: AdminOverview['words'][number]) {
      if (original) {
        const aliases = [...new Set([...original.aliases, suggestion.alias].filter(Boolean))]
        editWord({ ...original, aliases })
      } else {
        resetWordEditor()
        ;(form('word-form').elements.namedItem('word') as HTMLInputElement).value = suggestion.answer
        ;(form('word-form').elements.namedItem('aliases') as HTMLInputElement).value = suggestion.alias
        ;(form('word-form').elements.namedItem('category') as HTMLInputElement).focus()
        button('cancel-word-edit').hidden = false
      }
      editingSuggestion = suggestion.id
    }

    async function load() {
      if (more.disabled || signal.aborted) return
      more.disabled = true
      setListStatus(status, before === undefined ? '正在加载建议…' : '正在加载更多建议…')
      try {
        const query = 'admin/suggestions' + (before === undefined ? '' : '?before=' + before)
        const { suggestions } = await api<{ suggestions: WordSuggestion[] }>(query, 'GET', undefined, signal)
        if (signal.aborted) return
        list.append(...suggestions.map(suggestion => {
          const item = document.createElement('li')
          const info = document.createElement('div')
          const title = document.createElement('strong')
          const caption = document.createElement('small')
          title.textContent = suggestion.answer
          caption.textContent = [suggestion.alias && '别名：' + suggestion.alias, suggestion.hint && '提示：' + suggestion.hint]
            .filter(Boolean).join(' · ')
          info.append(title)
          if (caption.textContent) info.append(caption)
          const original = managedWords.find(word => word.word === suggestion.answer)
          const actions = document.createElement('div')
          actions.className = 'admin-table-actions'
          if (!original || suggestion.alias) {
            actions.append(makeButton(original ? '编辑并采用别名' : '编辑并采用词条', () => editSuggestion(suggestion, original)))
          }
          const ignore = makeButton('忽略建议', () => {
            ignore.disabled = true
            void api('admin/suggestions/' + suggestion.id, 'DELETE').then(() => {
              if (signal.aborted) return
              item.remove()
              if (editingSuggestion === suggestion.id) resetWordEditor()
              if (!more.disabled && status.querySelector('button') === null) updateStatus()
            }).catch(showError).finally(() => { ignore.disabled = false })
          })
          actions.append(ignore)
          item.append(info, actions)
          return item
        }))
        before = suggestions.at(-1)?.id ?? before
        more.hidden = suggestions.length < 50
        updateStatus()
      } catch (error) {
        if (signal.aborted) return
        more.hidden = true
        setListStatus(status, error instanceof Error ? error.message : '加载建议失败，请重试', () => { void load() })
      } finally {
        more.disabled = false
      }
    }
    void load()
  }

  function clearTab() {
    activityStats.clear()
    tabController?.abort()
    tabController = undefined
    refreshReviewsActive = null
    refreshUsersActive = null
    cleanupController?.abort()
    cleanupController = undefined
    cleanupPreview = undefined
    for (const id of ['cleanup-dialog', 'word-category-dialog']) {
      if (dialog(id).open) dialog(id).close()
    }
  }

  function leave() {
    updates.leave()
    clearTab()
  }

  function reset() {
    leave()
    activityStats.reset()
    adminTab = 'rooms'
    userFilters = { ...defaultUsersFilter }
    userOffset = 0
    roomSearch = ''
    roomMode = 'all'
    roomVisibility = 'all'
    reviewStatusFilter = 'all'
    reviewActivityId = null
    reviewMode = 'all'
    reviewPeriod = 'all'
    reviewSearch = ''
    reviewOffset = 0
    Object.assign(auditFilters, defaultLogFilters, { action: 'all' })
    Object.assign(matchesFilters, defaultLogFilters)
    memberAudit = undefined
    managedWords = []
    selectedWordCategory = null
    input('word-filter').value = ''
    resetWordEditor()
    for (const id of [
      'admin-lists', 'member-detail-summary', 'member-detail-body', 'member-detail-actions',
      'data-preview-content', 'data-stats', 'data-counts', 'cleanup-counts', 'cleanup-status',
      'word-category-source', 'word-category-status',
    ]) el(id).replaceChildren()
    for (const id of ['member-detail-dialog', 'admin-ban-dialog', 'data-preview-dialog', 'activity-dialog', 'activity-award-dialog']) {
      if (dialog(id).open) dialog(id).close()
    }
    banTarget = undefined
    categorySource = undefined
    editingActivityId = undefined
    awardingReviewId = undefined
  }

  async function renderAdmin() {
    clearTab()
    const operator = host.getUser()
    if (host.getView() !== 'admin' || operator?.role !== 'admin') {
      updates.leave()
      return
    }
    updates.enter(operator.id)
    tabController = new AbortController()
    const signal = tabController.signal
    const get = <T>(path: string) => api<T>(path, 'GET', undefined, signal)
    const tab = adminTab
    for (const tabButton of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
      tabButton.setAttribute('aria-pressed', String(tabButton.dataset.admin === tab))
    }
    form('service-form').hidden = tab !== 'settings'
    form('notice-form').hidden = !['rooms', 'settings'].includes(tab)
    form('broadcast-form').hidden = tab !== 'rooms'
    form('word-form').hidden = tab !== 'words'
    el('word-filter-label').hidden = tab !== 'words'
    el('admin-data').hidden = tab !== 'data'
    el('admin-stats').hidden = tab !== 'stats'
    el('admin-plugin-center').hidden = tab !== 'plugins'
    const area = el('admin-lists')

    if (tab === 'plugins') {
      area.replaceChildren()
      await renderAdminPluginCenter(signal, operator.id)
      return
    }
    if (tab === 'users') { renderUsersTable(area, signal); return }
    if (tab === 'audit') { renderAuditTab(area, signal); return }
    if (tab === 'matches') { renderMatchesTab(area, signal); return }
    if (tab === 'stats') {
      area.replaceChildren()
      await activityStats.load()
      return
    }

    const status = listStatus()
    area.replaceChildren(status)
    setListStatus(status, '正在加载…')

    function setAnnouncement(value: string) {
      const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
      if (document.activeElement !== notice) notice.value = value
    }

    try {
      if (tab === 'data') {
        el('data-stats').replaceChildren()
        el('data-counts').replaceChildren()
        const data = await get<{ bytes: number; counts: Record<string, number> }>('admin/data')
        if (signal.aborted) return
        el('data-stats').textContent = 'SQLite 占用 ' + Math.round(data.bytes / 1024) + ' KB'
        const names: Record<string, string> = {
          accounts: '账号', web_sessions: '登录会话', web_reviews: '云端复盘', drawing_activities: '主题活动', custom_words: '题库词条',
          word_suggestions: '词条建议', match_logs: '对局日志', room_presets: '画室预设', admin_audit: '管理记录',
          solo_reviews: '单人复盘', multi_reviews: '多人复盘', featured_reviews: '首页精选', cloud_drafts: '云端草稿',
          minigame_replays: '小游戏回放', game_plugins: '游戏插件', game_plugin_stats: '游戏插件成绩', game_plugin_runs: '游戏插件对局',
          bundled_game_plugin_settings: '内置游戏设置',
        }
        setCountTiles(el('data-counts'), Object.entries(data.counts).map(([key, count]) => [names[key] ?? key, count]))
        status.remove()
      } else if (tab === 'settings') {
        const [settings, home] = await Promise.all([get<Record<string, boolean | number>>('admin/settings'), get<{ announcement: string }>('home')])
        if (signal.aborted) return
        for (const [key, value] of Object.entries(settings)) {
          const field = form('service-form').elements.namedItem(key)
          if (!(field instanceof HTMLInputElement)) continue
          if (typeof value === 'boolean') field.checked = value
          else field.value = String(value)
        }
        setAnnouncement(home.announcement)
        status.remove()
      } else if (tab === 'reviews' || tab === 'activities') {
        const { activities } = await get<{ activities: DrawingActivity[] }>('admin/activities')
        if (signal.aborted) return
        if (tab === 'reviews') renderReviewsTab(area, activities, signal)
        else renderActivitiesTab(area, activities)
      } else if (tab === 'rooms') {
        const [overview, home] = await Promise.all([get<AdminRoomsOverview>('admin/overview'), get<{ announcement: string }>('home')])
        if (signal.aborted) return
        setAnnouncement(home.announcement)
        renderRoomsTab(area, overview, signal)
      } else if (tab === 'words') {
        const data = await get<AdminOverview>('admin')
        if (signal.aborted) return
        const words = document.createElement('div')
        words.id = 'managed-words'
        area.replaceChildren(words)
        managedWords = data.words
        renderManagedWords()
        renderWordSuggestions(area, signal)
      }
    } catch (error) {
      if (!signal.aborted) {
        setListStatus(status, error instanceof Error ? error.message : '加载失败，请重试', () => { void renderAdmin() })
      }
    }
  }

  function switchAdminTab(tab: string, member?: MemberAudit) {
    memberAudit = member
    adminTab = tab
    el('admin').scrollTop = 0
    void renderAdmin().catch(showError)
    document.querySelector<HTMLButtonElement>('[data-admin][aria-pressed="true"]')?.focus({ preventScroll: true })
  }

  for (const control of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
    control.addEventListener('click', () => switchAdminTab(control.dataset.admin!))
  }

  async function loadCleanupPreview(scope: CleanupScope) {
    cleanupController?.abort()
    cleanupController = new AbortController()
    const signal = cleanupController.signal
    cleanupPreview = undefined
    const counts = el('cleanup-counts')
    const status = el('cleanup-status')
    const confirm = button('cleanup-confirm')
    counts.hidden = true
    confirm.disabled = true
    setListStatus(status, '正在计算清理范围…')
    try {
      const preview = await api<CleanupPreview>('admin/data/cleanup-preview?scope=' + scope, 'GET', undefined, signal)
      if (signal.aborted || !dialog('cleanup-dialog').open) return
      cleanupPreview = preview
      const rows: [keyof CleanupCounts, string][] = scope === 'logs' ? [['logs', '对局日志']] : cleanupReviewCounts
      setCountTiles(counts, rows.map(([key, label]) => [label, preview.counts[key]]))
      counts.hidden = false
      const empty = rows.every(([key]) => preview.counts[key] === 0)
      confirm.disabled = empty
      setListStatus(status, empty ? '这个范围内没有记录可清理' : '')
    } catch (error) {
      if (!signal.aborted && dialog('cleanup-dialog').open) {
        setListStatus(status, error instanceof Error ? error.message : '无法预览清理范围', () => { void loadCleanupPreview(scope) }, '重新预览')
      }
    }
  }

  function openCleanup(scope: CleanupScope) {
    el('cleanup-heading').textContent = cleanupLabels[scope]
    el('cleanup-note').textContent = scope === 'logs'
      ? '将删除现有对局日志，清理后无法恢复。'
      : scope === 'unfeatured' ? '将删除所有非精选复盘，包括尚未审核的投稿。清理后无法恢复。'
        : '将删除所有云端复盘，包括待审核投稿与已精选作品。清理后无法恢复。'
    dialog('cleanup-dialog').showModal()
    void loadCleanupPreview(scope)
  }

  async function applyCleanup() {
    const preview = cleanupPreview
    if (!preview || button('cleanup-confirm').disabled) return
    const controller = cleanupController
    const accountId = host.getUser()?.id
    const { scope, revision } = preview
    const status = el('cleanup-status')
    cleanupPreview = undefined
    button('cleanup-confirm').disabled = true
    setListStatus(status, '正在清理…')
    let result: { deleted: number }
    try {
      result = await api('admin/data/cleanup', 'POST', { scope, revision, confirmed: true })
    } catch (error) {
      if (cleanupController === controller && dialog('cleanup-dialog').open) {
        el('cleanup-counts').hidden = true
        setListStatus(status, error instanceof Error ? error.message : '无法完成清理', () => { void loadCleanupPreview(scope) }, '重新预览')
      }
      return
    }
    if (host.getUser()?.id !== accountId) return
    const stillShowingPreview = cleanupController === controller && dialog('cleanup-dialog').open
    if (stillShowingPreview) dialog('cleanup-dialog').close()
    feedback(`已清理 ${result.deleted} 条${scope === 'logs' ? '对局日志' : '复盘'}`)
    const refresh = host.getView() === 'admin' && adminTab === 'data' && (!dialog('cleanup-dialog').open || stillShowingPreview)
    await Promise.all([refresh ? renderAdmin() : undefined, scope === 'logs' ? undefined : host.reloadHome()])
  }

  bind('preview-data', async () => {
    const signal = tabController?.signal
    try {
      const data = await api('admin/data/export', 'GET', undefined, signal)
      if (signal?.aborted) return
      el('data-preview-content').textContent = JSON.stringify(data, null, 2)
      dialog('data-preview-dialog').showModal()
    } catch (error) {
      if (!signal?.aborted) throw error
    }
  })
  bind('cleanup-unfeatured', () => openCleanup('unfeatured'))
  bind('cleanup-logs', () => openCleanup('logs'))
  bind('cleanup-all', () => openCleanup('all'))
  form('cleanup-form').addEventListener('submit', event => {
    event.preventDefault()
    void applyCleanup().catch(showError)
  })
  dialog('cleanup-dialog').addEventListener('close', () => {
    if (dialog('cleanup-dialog').open) return
    cleanupController?.abort()
    cleanupController = undefined
    cleanupPreview = undefined
  })
  select('admin-ban-duration').addEventListener('change', syncBanDuration)
  dialog('admin-ban-dialog').addEventListener('close', () => {
    if (!dialog('admin-ban-dialog').open) banTarget = undefined
  })
  submit('admin-ban-form', async fields => {
    const target = banTarget
    if (!target) return
    const duration = fields.get('duration')
    const durationMinutes = duration === 'permanent' ? null : Number(duration === 'custom' ? fields.get('minutes') : duration)
    await api('admin/action', 'POST', { ...target, enabled: true, durationMinutes, reason: fields.get('reason') })
    if (banTarget === target) dialog('admin-ban-dialog').close()
    feedback('封禁已保存')
    if (host.getView() === 'admin') await (refreshUsersActive ?? renderAdmin)()
  })
  submit('activity-form', async fields => {
    const id = editingActivityId
    await api(id === undefined ? 'admin/activities' : `admin/activities/${id}`, id === undefined ? 'POST' : 'PUT', {
      title: fields.get('title'),
      description: fields.get('description'),
      active: fields.has('active'),
    })
    dialog('activity-dialog').close()
    feedback('活动已保存')
    await Promise.all([host.reloadHome(), adminTab === 'activities' ? renderAdmin() : undefined])
  })
  submit('activity-award-form', async fields => {
    if (awardingReviewId === undefined) return
    const award = String(fields.get('award') ?? '').trim()
    await api(`admin/reviews/${awardingReviewId}/award`, 'PUT', { award: award || null })
    dialog('activity-award-dialog').close()
    feedback('奖项已保存')
    await Promise.all([host.reloadHome(), adminTab === 'reviews' ? refreshReviewsActive?.() : undefined])
  })
  submit('service-form', async fields => {
    await api('admin/settings', 'POST', {
      maxRooms: Number(fields.get('maxRooms')),
      historyRetentionDays: Number(fields.get('historyRetentionDays')),
      guestCleanupEnabled: fields.has('guestCleanupEnabled'),
      guestRetentionDays: Number(fields.get('guestRetentionDays')),
      showRooms: fields.has('showRooms'),
      showFeatured: fields.has('showFeatured'),
    })
    feedback('服务配置已保存')
    await host.reloadHome()
  })
  submit('notice-form', fields => manage({ type: 'announcement', value: fields.get('value') }))
  submit('broadcast-form', async fields => { await manage({ type: 'broadcast', value: fields.get('value') }); form('broadcast-form').reset() })
  watchListSearch(input('word-filter'), renderManagedWords, 0)
  select('word-category-mode').addEventListener('change', syncCategoryMode)
  dialog('word-category-dialog').addEventListener('close', () => {
    if (!dialog('word-category-dialog').open) categorySource = undefined
  })
  submit('word-category-form', async fields => {
    const source = categorySource
    if (!source) return
    const mode = fields.get('mode') === 'merge' ? 'merge' : 'rename'
    const target = String(fields.get(mode === 'merge' ? 'target' : 'name') ?? '').trim()
    const status = el('word-category-status')
    if (!target || target === source || target === '全部') {
      status.textContent = '请选择与原分类不同的有效名称。'
      return
    }
    if (mode === 'rename' && managedWords.some(word => word.category === target)) {
      status.textContent = '该分类已存在，可以选择合并到现有分类。'
      return
    }
    const accountId = host.getUser()?.id
    status.textContent = '正在保存分类…'
    let result: { words: number; presets: number; rooms: number }
    try {
      result = await api('admin/words/category', 'POST', { source, target, mode })
    } catch (error) {
      if (dialog('word-category-dialog').open && categorySource === source) {
        status.textContent = error instanceof Error ? error.message : '无法保存分类'
      }
      return
    }
    if (host.getUser()?.id !== accountId) return
    if (selectedWordCategory === source) selectedWordCategory = target
    if (dialog('word-category-dialog').open && categorySource === source) dialog('word-category-dialog').close()
    feedback(`已更新 ${result.words} 条词目、${result.presets} 个预设、${result.rooms} 间画室`)
    await Promise.all([
      host.getView() === 'admin' && adminTab === 'words' && !dialog('word-category-dialog').open ? renderAdmin() : undefined,
      host.reloadHome(),
    ])
  })
  bind('cancel-word-edit', resetWordEditor)
  submit('word-form', async fields => {
    const aliases = String(fields.get('aliases') ?? '').split(/[,，]/).map(alias => alias.trim()).filter(Boolean)
    const suggestion = editingSuggestion
    await manage({
      type: editingWord ? 'word-update' : 'word-add',
      id: editingWord,
      word: fields.get('word'),
      category: fields.get('category'),
      aliases,
    })
    resetWordEditor()
    if (suggestion) {
      await api('admin/suggestions/' + suggestion, 'DELETE')
      if (host.getView() === 'admin' && adminTab === 'words') await renderAdmin()
    }
  })

  return { renderAdmin, leave, reset }
}
