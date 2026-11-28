import type { AdminAuditEntry, MatchLogEntry, Review, RoomSummary, User } from '../shared/protocol.js'
import { api, bind, button, dialog, el, feedback, form, input, makeButton, showError, submit } from './api.js'

export interface AdminUser {
  id: string
  name: string
  username?: string | null
  role: string
  banned: number
  createdAt?: number | null
  lastLoginAt?: number | null
  gamesPlayed?: number
  email?: string | null
  verified?: number
  score?: number
  flowers?: number
}

interface AdminOverview {
  rooms: RoomSummary[]
  users: AdminUser[]
  words: { id: number; category: string; word: string; aliases: string[] }[]
  reviews: (Review & { author?: string | null; roomCode?: string | null })[]
}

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

export function filterAdminUsers(users: readonly AdminUser[], query: string, roleFilter: string): AdminUser[] {
  const q = query.trim().toLocaleLowerCase()
  return users.filter(u => {
    if (roleFilter === 'banned' && !u.banned) return false
    if (['admin', 'member', 'guest'].includes(roleFilter) && u.role !== roleFilter) return false
    if (!q) return true
    return [u.name, u.username ?? '', u.email ?? '', u.id].some(v => v.toLocaleLowerCase().includes(q))
  })
}

export function buildAdminReviewsQuery(opts: {
  status: 'all' | 'pending' | 'featured'
  q?: string
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  params.set('status', opts.status)
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  return 'admin/reviews?' + params.toString()
}

export function buildAdminAuditQuery(opts: {
  q?: string
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  return 'admin/audit?' + params.toString()
}

export function buildAdminMatchesQuery(opts: {
  q?: string
  limit?: number
  offset?: number
}): string {
  const params = new URLSearchParams()
  if (typeof opts.limit === 'number') params.set('limit', String(opts.limit))
  if (typeof opts.offset === 'number') params.set('offset', String(opts.offset))
  const q = opts.q?.trim()
  if (q) params.set('q', q)
  return 'admin/matches?' + params.toString()
}

const adminActionLabels: Record<string, string> = {
  announcement: '更新公告',
  broadcast: '全服广播',
  feature: '切换精选状态',
  'review-batch-feature': '批量切换精选',
  'review-reject': '驳回投稿',
  'review-remove': '删除作品',
  'review-batch-remove': '批量删除作品',
  ban: '封禁 / 解封账号',
  'user-batch-ban': '批量封禁 / 解封',
  'account-role': '变更账号角色',
  'account-remove': '注销账号',
  'word-add': '新增词条',
  'word-update': '编辑词条',
  'word-remove': '删除词条',
  'word-batch-remove': '批量删除词条',
  'word-batch-add': '批量导入词条',
  'room-close': '关闭画室',
  'cleanup-reviews': '清理数据记录',
  'service-settings': '修改服务配置',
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

export function setupAdmin(host: AdminHost) {
  let adminTab = 'rooms'
  let managedWords: AdminOverview['words'] = []
  let selectedWordCategory: string | null = null
  let managedUsers: AdminUser[] = []
  let userSearch = ''
  let userRoleFilter = 'all'
  let reviewStatusFilter: 'all' | 'pending' | 'featured' = 'all'
  let reviewSearch = ''
  let reviewOffset = 0
  let auditSearch = ''
  let auditOffset = 0
  let matchesSearch = ''
  let matchesOffset = 0
  let tabRequestSeq = 0
  let editingWord: number | undefined
  let editingSuggestion: number | undefined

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
    const roleLabel = ({ admin: '管理员', guest: '游客', member: '正式成员' }[account.role] ?? account.role)
    const entries: [string, string][] = [
      ['用户 ID', account.id],
      ['昵称', account.name],
      ['用户名', account.username ?? '—'],
      ['身份角色', roleLabel],
      ['账号状态', account.banned ? '已封禁' : '正常'],
      ['累计积分', String(account.score ?? 0)],
      ['小红花', String(account.flowers ?? 0)],
      ['对局次数', String(account.gamesPlayed ?? 0)],
      ['绑定邮箱', account.email ? `${account.email}（${account.verified ? '已验证' : '待验证'}）` : '未绑定'],
      ['注册时间', formatTime(account.createdAt)],
      ['上次登录', formatTime(account.lastLoginAt)],
    ]
    const body = el('member-detail-body')
    body.replaceChildren(...entries.flatMap(([k, v]) => {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = v
      return [dt, dd]
    }))
    dialog('member-detail-dialog').showModal()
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
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    const checkAll = document.createElement('input')
    checkAll.type = 'checkbox'
    checkAll.setAttribute('aria-label', '全选题目')

    const syncSelection = () => {
      batchDeleteBtn.disabled = !selectedIds.size
      batchDeleteBtn.textContent = selectedIds.size ? `批量删除 (${selectedIds.size})` : '批量删除所选'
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

    const thCheck = document.createElement('th')
    thCheck.append(checkAll)
    headRow.append(thCheck)
    for (const col of ['分类', '题目', '同义词（均算答对）', '操作']) {
      const th = document.createElement('th')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    for (const word of words) {
      const tr = document.createElement('tr')
      const tdCheck = document.createElement('td')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.value = String(word.id)
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(word.id)
        else selectedIds.delete(word.id)
        checkAll.checked = rowChecks.length > 0 && selectedIds.size === rowChecks.length
        syncSelection()
      })
      rowChecks.push(cb)
      tdCheck.append(cb)

      const tdCat = document.createElement('td')
      tdCat.textContent = word.category
      const tdWord = document.createElement('td')
      tdWord.textContent = word.word
      const tdAliases = document.createElement('td')
      tdAliases.textContent = (word.aliases ?? []).join('、') || '—'
      const tdAct = document.createElement('td')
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
    if (!words.length) {
      const tr = document.createElement('tr')
      const td = document.createElement('td')
      td.colSpan = 5
      td.textContent = '没有匹配的题目'
      tr.append(td)
      tbody.append(tr)
    }
    table.append(thead, tbody)
    tableWrap.append(table)

    const heading = document.createElement('h2')
    heading.textContent = '全站默认题库（批量表格管理）'
    area.replaceChildren(heading, toolbar, batchBox, tableWrap)
  }

  function renderUsersTable(container: HTMLElement) {
    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const searchInput = document.createElement('input')
    searchInput.id = 'admin-users-search'
    searchInput.type = 'search'
    searchInput.placeholder = '筛选昵称、用户名、邮箱或 ID'
    searchInput.setAttribute('aria-label', '筛选成员')
    searchInput.value = userSearch

    const roleSelect = document.createElement('select')
    roleSelect.id = 'admin-users-role'
    for (const [val, label] of [['all', '全部身份'], ['admin', '管理员'], ['member', '正式成员'], ['guest', '游客'], ['banned', '已封禁']]) {
      roleSelect.add(new Option(label, val))
    }
    roleSelect.value = userRoleFilter

    const selectedUserIds = new Set<string>()
    const batchBanBtn = makeButton('批量封禁', () => {
      if (!selectedUserIds.size) return
      void manage({ type: 'user-batch-ban', ids: [...selectedUserIds], enabled: true }).catch(showError)
    })
    const batchUnbanBtn = makeButton('批量解封', () => {
      if (!selectedUserIds.size) return
      void manage({ type: 'user-batch-ban', ids: [...selectedUserIds], enabled: false }).catch(showError)
    })
    batchBanBtn.disabled = true
    batchUnbanBtn.disabled = true

    const countSpan = document.createElement('span')
    countSpan.className = 'admin-badge'
    const clearBtn = makeButton('清除筛选', () => {
      userSearch = ''
      userRoleFilter = 'all'
      searchInput.value = ''
      roleSelect.value = 'all'
      updateRows()
    })
    clearBtn.className = 'quiet compact-btn'
    toolbar.append(searchInput, roleSelect, clearBtn, countSpan, batchBanBtn, batchUnbanBtn)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    const checkAllUsers = document.createElement('input')
    checkAllUsers.type = 'checkbox'
    checkAllUsers.setAttribute('aria-label', '全选成员')
    let userChecks: HTMLInputElement[] = []
    const syncUserSel = () => {
      const count = selectedUserIds.size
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
    const thUCheck = document.createElement('th')
    thUCheck.append(checkAllUsers)
    headRow.append(thUCheck)
    for (const col of ['昵称', '用户名', '身份', '积分 / 花', '对局数', '注册时间', '上次登录', '状态', '操作']) {
      const th = document.createElement('th')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    const currentUser = host.getUser()

    const updateRows = () => {
      const filtered = filterAdminUsers(managedUsers, userSearch, userRoleFilter)
      const visibleIds = new Set(filtered.filter(u => u.role !== 'admin').map(u => u.id))
      for (const id of [...selectedUserIds]) {
        if (!visibleIds.has(id)) selectedUserIds.delete(id)
      }
      userChecks = []
      const rows: HTMLTableRowElement[] = []
      for (const account of filtered) {
        const tr = document.createElement('tr')
        const tdUCheck = document.createElement('td')
        if (account.role !== 'admin') {
          const cb = document.createElement('input')
          cb.type = 'checkbox'
          cb.value = account.id
          cb.checked = selectedUserIds.has(account.id)
          cb.addEventListener('change', () => {
            if (cb.checked) selectedUserIds.add(account.id)
            else selectedUserIds.delete(account.id)
            checkAllUsers.checked = userChecks.length > 0 && selectedUserIds.size === userChecks.length
            syncUserSel()
          })
          userChecks.push(cb)
          tdUCheck.append(cb)
        }
        const tdName = document.createElement('td')
        tdName.textContent = account.name
        const tdUser = document.createElement('td')
        tdUser.textContent = account.username ?? '—'
        const tdRole = document.createElement('td')
        tdRole.textContent = ({ admin: '管理员', guest: '游客', member: '成员' }[account.role] ?? account.role)
        const tdScore = document.createElement('td')
        tdScore.textContent = `${account.score ?? 0} / ${account.flowers ?? 0}`
        const tdGames = document.createElement('td')
        tdGames.textContent = String(account.gamesPlayed ?? 0)
        const tdCreated = document.createElement('td')
        tdCreated.textContent = formatTime(account.createdAt)
        const tdLogin = document.createElement('td')
        tdLogin.textContent = formatTime(account.lastLoginAt)
        const tdStatus = document.createElement('td')
        tdStatus.textContent = account.banned ? '已封禁' : '正常'

        const tdAct = document.createElement('td')
        const actWrap = document.createElement('div')
        actWrap.className = 'admin-table-actions'
        actWrap.append(makeButton('详情', () => openMemberDetail(account)))
        if (account.role !== 'admin') {
          actWrap.append(makeButton(account.banned ? '解封' : '封禁', () => {
            void manage({ type: 'ban', id: account.id, enabled: !account.banned }).catch(showError)
          }))
          actWrap.append(makeButton('注销', () => {
            if (window.confirm(`永久注销 ${account.name}？`)) void manage({ type: 'account-remove', id: account.id }).catch(showError)
          }))
        }
        if (account.id !== currentUser?.id && account.role !== 'guest' && !account.banned) {
          actWrap.append(makeButton(account.role === 'admin' ? '降为成员' : '设为管理', () => {
            if (window.confirm('确认修改管理权限？')) {
              void manage({ type: 'account-role', id: account.id, role: account.role === 'admin' ? 'member' : 'admin' }).catch(showError)
            }
          }))
        }
        tdAct.append(actWrap)
        tr.append(tdUCheck, tdName, tdUser, tdRole, tdScore, tdGames, tdCreated, tdLogin, tdStatus, tdAct)
        rows.push(tr)
      }
      if (!filtered.length) {
        const tr = document.createElement('tr')
        const td = document.createElement('td')
        td.colSpan = 10
        td.textContent = '暂无匹配成员'
        tr.append(td)
        rows.push(tr)
      }
      tbody.replaceChildren(...rows)
      countSpan.textContent = `显示 ${filtered.length} / ${managedUsers.length} 位成员`
      clearBtn.hidden = !userSearch.trim() && userRoleFilter === 'all'
      checkAllUsers.checked = userChecks.length > 0 && selectedUserIds.size === userChecks.length
      syncUserSel()
    }

    let searchComposing = false
    searchInput.addEventListener('compositionstart', () => { searchComposing = true })
    searchInput.addEventListener('compositionend', () => {
      searchComposing = false
      userSearch = searchInput.value
      updateRows()
    })
    searchInput.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || searchComposing) return
      userSearch = searchInput.value
      updateRows()
    })
    roleSelect.addEventListener('change', () => {
      userRoleFilter = roleSelect.value
      updateRows()
    })

    table.append(thead, tbody)
    tableWrap.append(table)
    const heading = document.createElement('h2')
    heading.textContent = '成员列表'
    container.replaceChildren(heading, toolbar, tableWrap)
    updateRows()
  }

  let refreshReviewsActive: (() => Promise<void>) | null = null

  async function manage(action: Record<string, unknown>) {
    await api('admin/action', 'POST', action)
    feedback('操作已保存')
    if (host.getView() === 'admin') {
      if (adminTab === 'reviews' && refreshReviewsActive) await refreshReviewsActive()
      else await renderAdmin()
    }
  }

  function renderReviewsTab(area: HTMLElement) {
    const selectedIds = new Set<number>()
    const headingRow = document.createElement('div')
    headingRow.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = '历史与精选（批量表格管理）'
    const pendingBadge = document.createElement('span')
    pendingBadge.id = 'admin-review-badge'
    pendingBadge.className = 'admin-badge'
    pendingBadge.textContent = '待审核 0'
    headingRow.append(heading, pendingBadge)

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const filterGroup = document.createElement('div')
    filterGroup.className = 'admin-toolbar-group'

    const filterSelect = document.createElement('select')
    filterSelect.id = 'admin-review-filter'
    filterSelect.setAttribute('aria-label', '按审核状态筛选')
    for (const [val, label] of [['all', '全部投稿与精选'], ['pending', '待审核'], ['featured', '已精选']]) {
      filterSelect.add(new Option(label, val))
    }
    filterSelect.value = reviewStatusFilter

    const searchInput = document.createElement('input')
    searchInput.id = 'admin-review-search'
    searchInput.type = 'search'
    searchInput.placeholder = '搜索标题、题目、画师或投稿理由…'
    searchInput.setAttribute('aria-label', '搜索投稿与精选')
    searchInput.value = reviewSearch

    let reviewSearchTimer = 0
    let reviewComposing = false

    const clearFilterBtn = makeButton('清除筛选', () => {
      clearTimeout(reviewSearchTimer)
      reviewSearchTimer = 0
      reviewStatusFilter = 'all'
      reviewSearch = ''
      reviewOffset = 0
      filterSelect.value = 'all'
      searchInput.value = ''
      void loadReviewsTab().catch(showError)
    })
    clearFilterBtn.className = 'quiet compact-btn'
    clearFilterBtn.hidden = reviewStatusFilter === 'all' && !reviewSearch.trim()

    const countBadge = document.createElement('span')
    countBadge.className = 'muted'

    filterGroup.append(filterSelect, searchInput, clearFilterBtn, countBadge)

    const actionGroup = document.createElement('div')
    actionGroup.className = 'admin-toolbar-group'

    const batchFeatureBtn = makeButton('批量同意精选', () => {
      if (!selectedIds.size) return
      void manage({ type: 'review-batch-feature', ids: [...selectedIds], enabled: true }).catch(showError)
    })
    const batchUnfeatureBtn = makeButton('批量取消精选', () => {
      if (!selectedIds.size) return
      void manage({ type: 'review-batch-feature', ids: [...selectedIds], enabled: false }).catch(showError)
    })
    const batchRejectBtn = makeButton('批量驳回投稿', () => {
      if (!selectedIds.size) return
      void manage({ type: 'review-reject', ids: [...selectedIds] }).catch(showError)
    })
    const batchDeleteBtn = makeButton('批量删除所选', () => {
      if (!selectedIds.size) return
      if (!window.confirm(`确认删除选中的 ${selectedIds.size} 条投稿/精选？`)) return
      void manage({ type: 'review-batch-remove', ids: [...selectedIds] }).catch(showError)
    })
    batchFeatureBtn.disabled = true
    batchUnfeatureBtn.disabled = true
    batchRejectBtn.disabled = true
    batchDeleteBtn.disabled = true

    let rowChecks: HTMLInputElement[] = []
    const checkAll = document.createElement('input')
    checkAll.type = 'checkbox'
    checkAll.setAttribute('aria-label', '全选当前页作品')

    const syncSel = () => {
      const count = selectedIds.size
      batchFeatureBtn.disabled = !count
      batchUnfeatureBtn.disabled = !count
      batchRejectBtn.disabled = !count
      batchDeleteBtn.disabled = !count
      batchFeatureBtn.textContent = count ? `批量同意精选 (${count})` : '批量同意精选'
      batchUnfeatureBtn.textContent = count ? `批量取消精选 (${count})` : '批量取消精选'
      batchRejectBtn.textContent = count ? `批量驳回投稿 (${count})` : '批量驳回投稿'
      batchDeleteBtn.textContent = count ? `批量删除 (${count})` : '批量删除所选'
    }

    const selectPendingBtn = makeButton('全选待审核', () => {
      selectedIds.clear()
      for (const cb of rowChecks) {
        const isPending = cb.dataset.pending === '1'
        cb.checked = isPending
        if (isPending) selectedIds.add(Number(cb.value))
      }
      checkAll.checked = rowChecks.length > 0 && selectedIds.size === rowChecks.length
      syncSel()
    })

    actionGroup.append(selectPendingBtn, batchFeatureBtn, batchUnfeatureBtn, batchRejectBtn, batchDeleteBtn)
    toolbar.append(filterGroup, actionGroup)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    checkAll.addEventListener('change', () => {
      selectedIds.clear()
      for (const cb of rowChecks) {
        cb.checked = checkAll.checked
        if (cb.checked) selectedIds.add(Number(cb.value))
      }
      syncSel()
    })
    const thCheck = document.createElement('th')
    thCheck.append(checkAll)
    headRow.append(thCheck)
    for (const col of ['标题', '答案', '模式', '画家', '时间', '操作']) {
      const th = document.createElement('th')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pager = document.createElement('div')
    pager.className = 'admin-pagination'
    pager.hidden = true
    const pageLimit = 100
    const prevBtn = makeButton('上一页', () => {
      reviewOffset = Math.max(0, reviewOffset - pageLimit)
      void loadReviewsTab().catch(showError)
    })
    const pageInfo = document.createElement('span')
    pageInfo.className = 'rooms-page-info'
    const nextBtn = makeButton('下一页', () => {
      reviewOffset += pageLimit
      void loadReviewsTab().catch(showError)
    })
    pager.append(prevBtn, pageInfo, nextBtn)

    area.replaceChildren(headingRow, toolbar, tableWrap, pager)

    const modeName = (mode?: string) =>
      mode === 'solo' ? '单人' : mode === 'together' ? '茶绘共画' : mode === 'host' ? '房主画' : '多人'

    const loadReviewsTab = async (clamped = false) => {
      const seq = ++tabRequestSeq
      clearFilterBtn.hidden = reviewStatusFilter === 'all' && !reviewSearch.trim()
      const data = await api<{
        reviews: (Review & { author?: string | null; roomCode?: string | null })[]
        pendingCount: number
        featuredCount: number
        total: number
      }>(buildAdminReviewsQuery({
        status: reviewStatusFilter,
        q: reviewSearch,
        limit: pageLimit,
        offset: reviewOffset,
      }))
      if (seq !== tabRequestSeq || host.getView() !== 'admin' || adminTab !== 'reviews') return
      if (!clamped && data.total > 0 && reviewOffset >= data.total) {
        reviewOffset = clampPageOffset(reviewOffset, data.total, pageLimit)
        await loadReviewsTab(true)
        return
      }
      if (data.total === 0) reviewOffset = 0

      pendingBadge.textContent = `待审核 ${data.pendingCount} · 已精选 ${data.featuredCount}`
      countBadge.textContent = `匹配 ${data.total} 条`

      selectedIds.clear()
      rowChecks = []
      const rows: HTMLTableRowElement[] = []

      for (const review of data.reviews) {
        const tr = document.createElement('tr')
        const tdCheck = document.createElement('td')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = String(review.id)
        const submitted = Number(review.submitted) === 1
        cb.dataset.pending = !review.featured && submitted ? '1' : '0'
        cb.addEventListener('change', () => {
          if (cb.checked) selectedIds.add(review.id)
          else selectedIds.delete(review.id)
          checkAll.checked = rowChecks.length > 0 && selectedIds.size === rowChecks.length
          syncSel()
        })
        rowChecks.push(cb)
        tdCheck.append(cb)

        const tdTitle = document.createElement('td')
        const reason = review.submissionReason ? String(review.submissionReason) : ''
        const badgeText = getAdminReviewBadge(review)
        const titleSpan = document.createElement('span')
        titleSpan.textContent = review.title + ' '
        const badge = document.createElement('span')
        badge.className = `status-badge ${review.featured ? 'is-featured' : submitted ? 'is-pending' : 'is-saved'}`
        badge.textContent = badgeText
        tdTitle.append(titleSpan, badge)
        if (reason) tdTitle.title = '投稿原因：' + reason

        const tdAns = document.createElement('td')
        tdAns.textContent = (review.answer ?? '共画') + (reason ? `（原因：${reason}）` : '')
        const tdMode = document.createElement('td')
        tdMode.textContent = modeName(review.mode)
        const tdAuthor = document.createElement('td')
        tdAuthor.textContent = review.author ?? '—'
        const tdTime = document.createElement('td')
        tdTime.textContent = formatTime(review.createdAt)
        const tdAct = document.createElement('td')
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
        actWrap.append(
          makeButton('删除', () => {
            if (window.confirm('删除这条云端复盘？')) void manage({ type: 'review-remove', id: review.id }).catch(showError)
          }),
        )
        tdAct.append(actWrap)
        tr.append(tdCheck, tdTitle, tdAns, tdMode, tdAuthor, tdTime, tdAct)
        rows.push(tr)
      }

      if (!rows.length) {
        const tr = document.createElement('tr')
        const td = document.createElement('td')
        td.colSpan = 7
        td.textContent = '暂无匹配的投稿或精选记录'
        tr.append(td)
        rows.push(tr)
      }

      tbody.replaceChildren(...rows)
      checkAll.checked = false
      syncSel()

      const totalPages = Math.max(1, Math.ceil(data.total / pageLimit))
      const currentPage = Math.min(totalPages - 1, Math.floor(reviewOffset / pageLimit))
      pager.hidden = totalPages <= 1
      pageInfo.textContent = `${currentPage + 1} / ${totalPages}`
      prevBtn.disabled = currentPage <= 0
      nextBtn.disabled = currentPage + 1 >= totalPages
    }

    refreshReviewsActive = loadReviewsTab

    filterSelect.addEventListener('change', () => {
      reviewStatusFilter = filterSelect.value as 'all' | 'pending' | 'featured'
      reviewOffset = 0
      void loadReviewsTab().catch(showError)
    })
    const scheduleReviewSearch = () => {
      clearTimeout(reviewSearchTimer)
      reviewSearchTimer = window.setTimeout(() => {
        reviewSearch = searchInput.value
        reviewOffset = 0
        void loadReviewsTab().catch(showError)
      }, 220)
    }
    searchInput.addEventListener('compositionstart', () => { reviewComposing = true })
    searchInput.addEventListener('compositionend', () => {
      reviewComposing = false
      scheduleReviewSearch()
    })
    searchInput.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || reviewComposing) return
      scheduleReviewSearch()
    })

    void loadReviewsTab().catch(showError)
  }

  function renderAuditTab(area: HTMLElement) {
    let loadedEntries: AdminAuditEntry[] = []
    const pageLimit = 50
    const headingRow = document.createElement('div')
    headingRow.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = '管理员操作审计'
    const countBadge = document.createElement('span')
    countBadge.id = 'admin-audit-count'
    countBadge.className = 'admin-badge'
    countBadge.textContent = '共 0 条'
    headingRow.append(heading, countBadge)

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const leftGroup = document.createElement('div')
    leftGroup.className = 'admin-toolbar-group'
    const searchInput = document.createElement('input')
    searchInput.id = 'admin-audit-search'
    searchInput.type = 'search'
    searchInput.placeholder = '搜索操作人、动作或目标…'
    searchInput.setAttribute('aria-label', '搜索操作审计')
    searchInput.value = auditSearch
    let auditTimer = 0
    let auditComposing = false
    const clearBtn = makeButton('清除筛选', () => {
      clearTimeout(auditTimer)
      auditTimer = 0
      auditSearch = ''
      auditOffset = 0
      searchInput.value = ''
      void loadAuditTab().catch(showError)
    })
    clearBtn.className = 'quiet compact-btn'
    clearBtn.hidden = !auditSearch.trim()
    leftGroup.append(searchInput, clearBtn)

    const rightGroup = document.createElement('div')
    rightGroup.className = 'admin-toolbar-group'
    const exportCsvBtn = makeButton('导出 CSV', () => {
      downloadCsv('moewdoodle-audit.csv', [
        ['时间', '操作人', '操作人 ID', '动作', '目标'],
        ...loadedEntries.map(entry => [
          formatTime(entry.createdAt),
          entry.actorName ?? entry.actor,
          entry.actor,
          formatAdminActionLabel(entry.action),
          entry.target ?? '',
        ]),
      ])
    })
    const exportJsonBtn = makeButton('导出 JSON', () => {
      downloadTextFile('moewdoodle-audit.json', serializeJsonRows(loadedEntries), 'application/json;charset=utf-8')
    })
    rightGroup.append(exportCsvBtn, exportJsonBtn)
    toolbar.append(leftGroup, rightGroup)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    for (const col of ['时间', '操作人', '动作', '目标']) {
      const th = document.createElement('th')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)
    const tbody = document.createElement('tbody')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pager = document.createElement('div')
    pager.className = 'admin-pagination'
    pager.hidden = true
    const prevBtn = makeButton('上一页', () => {
      auditOffset = Math.max(0, auditOffset - pageLimit)
      void loadAuditTab().catch(showError)
    })
    const pageInfo = document.createElement('span')
    pageInfo.className = 'rooms-page-info'
    const nextBtn = makeButton('下一页', () => {
      auditOffset += pageLimit
      void loadAuditTab().catch(showError)
    })
    pager.append(prevBtn, pageInfo, nextBtn)

    area.replaceChildren(headingRow, toolbar, tableWrap, pager)

    const loadAuditTab = async (clamped = false) => {
      const seq = ++tabRequestSeq
      clearBtn.hidden = !auditSearch.trim()
      const data = await api<{ entries: AdminAuditEntry[]; total: number }>(
        buildAdminAuditQuery({ q: auditSearch, limit: pageLimit, offset: auditOffset }),
      )
      if (seq !== tabRequestSeq || host.getView() !== 'admin' || adminTab !== 'audit') return
      if (!clamped && data.total > 0 && auditOffset >= data.total) {
        auditOffset = clampPageOffset(auditOffset, data.total, pageLimit)
        await loadAuditTab(true)
        return
      }
      if (data.total === 0) auditOffset = 0

      loadedEntries = data.entries
      countBadge.textContent = `共 ${data.total} 条`
      exportCsvBtn.disabled = loadedEntries.length === 0
      exportJsonBtn.disabled = loadedEntries.length === 0

      const rows: HTMLTableRowElement[] = []
      for (const entry of data.entries) {
        const tr = document.createElement('tr')
        const tdTime = document.createElement('td')
        tdTime.textContent = formatTime(entry.createdAt)
        const tdActor = document.createElement('td')
        tdActor.textContent = entry.actorName ? `${entry.actorName} (${entry.actor})` : entry.actor
        const tdAction = document.createElement('td')
        tdAction.textContent = `${formatAdminActionLabel(entry.action)} (${entry.action})`
        const tdTarget = document.createElement('td')
        tdTarget.textContent = entry.target ?? '—'
        tr.append(tdTime, tdActor, tdAction, tdTarget)
        rows.push(tr)
      }
      if (!rows.length) {
        const tr = document.createElement('tr')
        const td = document.createElement('td')
        td.colSpan = 4
        td.textContent = '暂无操作审计记录'
        tr.append(td)
        rows.push(tr)
      }
      tbody.replaceChildren(...rows)

      const totalPages = Math.max(1, Math.ceil(data.total / pageLimit))
      const currentPage = Math.min(totalPages - 1, Math.floor(auditOffset / pageLimit))
      pager.hidden = totalPages <= 1
      pageInfo.textContent = `${currentPage + 1} / ${totalPages}`
      prevBtn.disabled = currentPage <= 0
      nextBtn.disabled = currentPage + 1 >= totalPages
    }

    const scheduleAuditSearch = () => {
      clearTimeout(auditTimer)
      auditTimer = window.setTimeout(() => {
        auditSearch = searchInput.value
        auditOffset = 0
        void loadAuditTab().catch(showError)
      }, 220)
    }
    searchInput.addEventListener('compositionstart', () => { auditComposing = true })
    searchInput.addEventListener('compositionend', () => {
      auditComposing = false
      scheduleAuditSearch()
    })
    searchInput.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || auditComposing) return
      scheduleAuditSearch()
    })

    void loadAuditTab().catch(showError)
  }

  function renderMatchesTab(area: HTMLElement) {
    let loadedMatches: MatchLogEntry[] = []
    const pageLimit = 50
    const headingRow = document.createElement('div')
    headingRow.className = 'section-head'
    const heading = document.createElement('h2')
    heading.textContent = '历史对局记录'
    const countBadge = document.createElement('span')
    countBadge.id = 'admin-matches-count'
    countBadge.className = 'admin-badge'
    countBadge.textContent = '共 0 场'
    headingRow.append(heading, countBadge)

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const leftGroup = document.createElement('div')
    leftGroup.className = 'admin-toolbar-group'
    const searchInput = document.createElement('input')
    searchInput.id = 'admin-matches-search'
    searchInput.type = 'search'
    searchInput.placeholder = '搜索画室名称、房间号或获胜者…'
    searchInput.setAttribute('aria-label', '搜索对局记录')
    searchInput.value = matchesSearch
    let matchesTimer = 0
    let matchesComposing = false
    const clearBtn = makeButton('清除筛选', () => {
      clearTimeout(matchesTimer)
      matchesTimer = 0
      matchesSearch = ''
      matchesOffset = 0
      searchInput.value = ''
      void loadMatchesTab().catch(showError)
    })
    clearBtn.className = 'quiet compact-btn'
    clearBtn.hidden = !matchesSearch.trim()
    leftGroup.append(searchInput, clearBtn)

    const rightGroup = document.createElement('div')
    rightGroup.className = 'admin-toolbar-group'
    const exportCsvBtn = makeButton('导出 CSV', () => {
      downloadCsv('moewdoodle-matches.csv', [
        ['时间', '画室名称', '房间号', '人数', '完成轮数', '获胜者'],
        ...loadedMatches.map(match => [
          formatTime(match.createdAt),
          match.title,
          match.roomCode ?? '',
          String(match.players),
          String(match.completedRounds),
          match.winner ?? '',
        ]),
      ])
    })
    const exportJsonBtn = makeButton('导出 JSON', () => {
      downloadTextFile('moewdoodle-matches.json', serializeJsonRows(loadedMatches), 'application/json;charset=utf-8')
    })
    rightGroup.append(exportCsvBtn, exportJsonBtn)
    toolbar.append(leftGroup, rightGroup)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    for (const col of ['时间', '画室名称', '房间号', '人数', '完成轮数', '获胜者']) {
      const th = document.createElement('th')
      th.textContent = col
      headRow.append(th)
    }
    thead.append(headRow)
    const tbody = document.createElement('tbody')
    table.append(thead, tbody)
    tableWrap.append(table)

    const pager = document.createElement('div')
    pager.className = 'admin-pagination'
    pager.hidden = true
    const prevBtn = makeButton('上一页', () => {
      matchesOffset = Math.max(0, matchesOffset - pageLimit)
      void loadMatchesTab().catch(showError)
    })
    const pageInfo = document.createElement('span')
    pageInfo.className = 'rooms-page-info'
    const nextBtn = makeButton('下一页', () => {
      matchesOffset += pageLimit
      void loadMatchesTab().catch(showError)
    })
    pager.append(prevBtn, pageInfo, nextBtn)

    area.replaceChildren(headingRow, toolbar, tableWrap, pager)

    const loadMatchesTab = async (clamped = false) => {
      const seq = ++tabRequestSeq
      clearBtn.hidden = !matchesSearch.trim()
      const data = await api<{ matches: MatchLogEntry[]; total: number }>(
        buildAdminMatchesQuery({ q: matchesSearch, limit: pageLimit, offset: matchesOffset }),
      )
      if (seq !== tabRequestSeq || host.getView() !== 'admin' || adminTab !== 'matches') return
      if (!clamped && data.total > 0 && matchesOffset >= data.total) {
        matchesOffset = clampPageOffset(matchesOffset, data.total, pageLimit)
        await loadMatchesTab(true)
        return
      }
      if (data.total === 0) matchesOffset = 0

      loadedMatches = data.matches
      countBadge.textContent = `共 ${data.total} 场`
      exportCsvBtn.disabled = loadedMatches.length === 0
      exportJsonBtn.disabled = loadedMatches.length === 0

      const rows: HTMLTableRowElement[] = []
      for (const match of data.matches) {
        const tr = document.createElement('tr')
        const tdTime = document.createElement('td')
        tdTime.textContent = formatTime(match.createdAt)
        const tdTitle = document.createElement('td')
        tdTitle.textContent = match.title
        const tdRoom = document.createElement('td')
        tdRoom.textContent = match.roomCode ?? '—'
        const tdPlayers = document.createElement('td')
        tdPlayers.textContent = String(match.players)
        const tdRounds = document.createElement('td')
        tdRounds.textContent = String(match.completedRounds)
        const tdWinner = document.createElement('td')
        tdWinner.textContent = match.winner ?? '—'
        tr.append(tdTime, tdTitle, tdRoom, tdPlayers, tdRounds, tdWinner)
        rows.push(tr)
      }
      if (!rows.length) {
        const tr = document.createElement('tr')
        const td = document.createElement('td')
        td.colSpan = 6
        td.textContent = '暂无对局记录'
        tr.append(td)
        rows.push(tr)
      }
      tbody.replaceChildren(...rows)

      const totalPages = Math.max(1, Math.ceil(data.total / pageLimit))
      const currentPage = Math.min(totalPages - 1, Math.floor(matchesOffset / pageLimit))
      pager.hidden = totalPages <= 1
      pageInfo.textContent = `${currentPage + 1} / ${totalPages}`
      prevBtn.disabled = currentPage <= 0
      nextBtn.disabled = currentPage + 1 >= totalPages
    }

    const scheduleMatchesSearch = () => {
      clearTimeout(matchesTimer)
      matchesTimer = window.setTimeout(() => {
        matchesSearch = searchInput.value
        matchesOffset = 0
        void loadMatchesTab().catch(showError)
      }, 220)
    }
    searchInput.addEventListener('compositionstart', () => { matchesComposing = true })
    searchInput.addEventListener('compositionend', () => {
      matchesComposing = false
      scheduleMatchesSearch()
    })
    searchInput.addEventListener('input', event => {
      if ((event as InputEvent).isComposing || matchesComposing) return
      scheduleMatchesSearch()
    })

    void loadMatchesTab().catch(showError)
  }

  async function renderAdmin() {
    const tab = adminTab
    const seq = ++tabRequestSeq
    refreshReviewsActive = null
    for (const tabButton of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
      tabButton.setAttribute('aria-pressed', String(tabButton.dataset.admin === tab))
    }
    form('service-form').hidden = tab !== 'settings'
    form('notice-form').hidden = !['rooms', 'settings'].includes(tab)
    form('broadcast-form').hidden = tab !== 'rooms'
    form('word-form').hidden = tab !== 'words'
    el('word-filter-label').hidden = tab !== 'words'
    el('admin-data').hidden = tab !== 'data'
    const area = el('admin-lists')
    area.replaceChildren()

    if (tab === 'data') {
      const data = await api<{ bytes: number; counts: Record<string, number> }>('admin/data')
      if (seq !== tabRequestSeq || adminTab !== tab || host.getView() !== 'admin') return
      el('data-stats').textContent = 'SQLite 占用 ' + Math.round(data.bytes / 1024) + ' KB'
      const names: Record<string, string> = {
        accounts: '账号', web_sessions: '登录会话', web_reviews: '云端复盘', custom_words: '题库词条',
        word_suggestions: '词条建议', match_logs: '对局日志', room_presets: '画室预设', admin_audit: '管理记录',
        solo_reviews: '单人复盘', multi_reviews: '多人复盘', featured_reviews: '首页精选',
      }
      el('data-counts').replaceChildren(...Object.entries(data.counts).map(([key, count]) => {
        const tile = document.createElement('div')
        const label = document.createElement('dt')
        const value = document.createElement('dd')
        label.textContent = names[key] ?? key
        value.textContent = String(count)
        tile.append(label, value)
        return tile
      }))
      return
    }

    if (tab === 'settings') {
      const [settings, home] = await Promise.all([
        api<Record<string, boolean | number>>('admin/settings'),
        api<{ announcement: string }>('home'),
      ])
      if (seq !== tabRequestSeq || adminTab !== tab || host.getView() !== 'admin') return
      for (const [key, value] of Object.entries(settings)) {
        const field = form('service-form').elements.namedItem(key)
        if (!(field instanceof HTMLInputElement)) continue
        if (typeof value === 'boolean') field.checked = value
        else field.value = String(value)
      }
      const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
      if (document.activeElement !== notice) notice.value = home.announcement
      return
    }

    if (tab === 'reviews') {
      renderReviewsTab(area)
      return
    }
    if (tab === 'audit') {
      renderAuditTab(area)
      return
    }
    if (tab === 'matches') {
      renderMatchesTab(area)
      return
    }

    const [data, home, suggestionData, overview] = await Promise.all([
      api<AdminOverview>('admin'),
      tab === 'rooms' ? api<{ announcement: string }>('home') : Promise.resolve(undefined),
      tab === 'words' ? api<{ suggestions: WordSuggestion[] }>('admin/suggestions') : Promise.resolve({ suggestions: [] as WordSuggestion[] }),
      tab === 'rooms' ? api<{ totalUsers: number; activeRooms: number; onlinePlayers: number; uptimeSeconds: number; totalWords: number; totalMatches: number; totalReviews: number }>('admin/overview') : Promise.resolve(undefined),
    ])
    if (seq !== tabRequestSeq || host.getView() !== 'admin' || adminTab !== tab) return

    if (home) {
      const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
      if (document.activeElement !== notice) notice.value = home.announcement
    }

    function section(title: string, rows: { caption: string; label?: string; action?: Record<string, unknown>; extra?: HTMLButtonElement[] }[]) {
      const heading = document.createElement('h2')
      heading.textContent = title
      const list = document.createElement('ul')
      list.className = 'room-list'
      for (const row of rows) {
        const item = document.createElement('li')
        item.textContent = row.caption
        if (row.action && row.label) item.append(makeButton(row.label, () => {
          void manage(row.action!).catch(showError)
        }, `${row.label} ${row.caption}`))
        if (row.extra) item.append(...row.extra)
        list.append(item)
      }
      if (!rows.length) {
        const item = document.createElement('li')
        item.textContent = '暂无记录'
        list.append(item)
      }
      area.append(heading, list)
    }

    if (overview) {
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
      area.append(metricList)
    }

    if (tab === 'rooms') section('在线画室', data.rooms.map(room => ({
      caption: `${room.title} · ${room.id} · ${room.count}/${room.capacity}` + (room.visibility === 'invite' ? ' · 仅邀请' : ''),
      label: '关闭画室',
      action: { type: 'room-close', id: room.id },
    })))

    if (tab === 'users') {
      managedUsers = data.users
      const wrap = document.createElement('div')
      area.append(wrap)
      renderUsersTable(wrap)
      return
    }

    if (tab !== 'words') return
    const words = document.createElement('div')
    words.id = 'managed-words'
    area.append(words)
    managedWords = data.words
    renderManagedWords()
    if (suggestionData.suggestions.length) section('待处理的词条建议', suggestionData.suggestions.map(suggestion => {
      const original = managedWords.find(word => word.word === suggestion.answer)
      return {
        caption: [suggestion.answer, suggestion.alias && '别名：' + suggestion.alias, suggestion.hint && '提示：' + suggestion.hint]
          .filter(Boolean).join(' · '),
        extra: [
          ...(original && suggestion.alias ? [makeButton('编辑并采用别名', () => {
            editWord({ ...original, aliases: [...new Set([...(original.aliases ?? []), suggestion.alias])] })
            editingSuggestion = suggestion.id
          })] : []),
          makeButton('忽略建议', () => {
            void api('admin/suggestions/' + suggestion.id, 'DELETE').then(() => renderAdmin()).catch(showError)
          }),
        ],
      }
    }))
  }

  for (const control of document.querySelectorAll<HTMLButtonElement>('[data-admin]')) {
    control.addEventListener('click', () => { adminTab = control.dataset.admin!; void renderAdmin().catch(showError) })
  }

  async function cleanupReviews(scope: 'all' | 'unfeatured' | 'logs') {
    const label = scope === 'logs' ? '清空对局日志' : scope === 'all' ? '清空全部云端复盘' : '清理非精选云端复盘'
    if (!window.confirm(label + '？') || !window.confirm('再次确认。删除后无法恢复。')) return
    const result = await api<{ deleted: number }>('admin/data/cleanup', 'POST', { scope, confirmed: true })
    feedback('已删除 ' + result.deleted + ' 条记录')
    await renderAdmin()
  }

  bind('preview-data', async () => {
    const data = await api('admin/data/export')
    el('data-preview-content').textContent = JSON.stringify(data, null, 2)
    dialog('data-preview-dialog').showModal()
  })
  bind('cleanup-unfeatured', () => cleanupReviews('unfeatured'))
  bind('cleanup-logs', () => cleanupReviews('logs'))
  bind('cleanup-all', () => cleanupReviews('all'))
  submit('service-form', async fields => {
    await api('admin/settings', 'POST', {
      maxRooms: Number(fields.get('maxRooms')),
      maxCloudReviews: Number(fields.get('maxCloudReviews')),
      maxSoloCloudReviews: Number(fields.get('maxSoloCloudReviews')),
      maxLocalReviews: Number(fields.get('maxLocalReviews')),
      showRooms: fields.has('showRooms'),
      showFeatured: fields.has('showFeatured'),
    })
    feedback('服务配置已保存')
    await host.reloadHome()
  })
  submit('notice-form', fields => manage({ type: 'announcement', value: fields.get('value') }))
  submit('broadcast-form', async fields => { await manage({ type: 'broadcast', value: fields.get('value') }); form('broadcast-form').reset() })
  let wordFilterComposing = false
  input('word-filter').addEventListener('compositionstart', () => { wordFilterComposing = true })
  input('word-filter').addEventListener('compositionend', () => {
    wordFilterComposing = false
    renderManagedWords()
  })
  input('word-filter').addEventListener('input', event => {
    if ((event as InputEvent).isComposing || wordFilterComposing) return
    renderManagedWords()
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
    if (suggestion) await api('admin/suggestions/' + suggestion, 'DELETE')
    resetWordEditor()
    if (suggestion && host.getView() === 'admin') await renderAdmin()
  })

  return { renderAdmin }
}
