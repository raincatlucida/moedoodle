import type { Review, RoomSummary, User } from '../shared/protocol.js'
import { api, bind, button, dialog, el, feedback, form, input, makeButton, showError, submit } from './api.js'

interface AdminUser {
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

  function downloadCsv(filename: string, rows: string[][]) {
    const content = '\uFEFF' + rows.map(row => row.map(v => `"${v.replace(/"/g, '""')}"`).join(',')).join('\n')
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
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
    const q = userSearch.trim().toLocaleLowerCase()
    const filtered = managedUsers.filter(u => {
      if (userRoleFilter === 'banned' && !u.banned) return false
      if (['admin', 'member', 'guest'].includes(userRoleFilter) && u.role !== userRoleFilter) return false
      if (!q) return true
      return [u.name, u.username ?? '', u.email ?? '', u.id].some(v => v.toLocaleLowerCase().includes(q))
    })

    const toolbar = document.createElement('div')
    toolbar.className = 'admin-toolbar'
    const searchInput = document.createElement('input')
    searchInput.type = 'search'
    searchInput.placeholder = '筛选昵称、用户名、邮箱或 ID'
    searchInput.value = userSearch
    searchInput.addEventListener('input', () => { userSearch = searchInput.value; renderUsersTable(container) })

    const roleSelect = document.createElement('select')
    for (const [val, label] of [['all', '全部身份'], ['admin', '管理员'], ['member', '正式成员'], ['guest', '游客'], ['banned', '已封禁']]) {
      roleSelect.add(new Option(label, val))
    }
    roleSelect.value = userRoleFilter
    roleSelect.addEventListener('change', () => { userRoleFilter = roleSelect.value; renderUsersTable(container) })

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
    countSpan.textContent = `显示 ${filtered.length} / ${managedUsers.length} 位成员`
    toolbar.append(searchInput, roleSelect, countSpan, batchBanBtn, batchUnbanBtn)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'admin-table-wrap'
    const table = document.createElement('table')
    table.className = 'admin-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    const checkAllUsers = document.createElement('input')
    checkAllUsers.type = 'checkbox'
    const userChecks: HTMLInputElement[] = []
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

    const currentUser = host.getUser()
    const tbody = document.createElement('tbody')
    for (const account of filtered) {
      const tr = document.createElement('tr')
      const tdUCheck = document.createElement('td')
      if (account.role !== 'admin') {
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = account.id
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
      tbody.append(tr)
    }
    if (!filtered.length) {
      const tr = document.createElement('tr')
      const td = document.createElement('td')
      td.colSpan = 9
      td.textContent = '暂无匹配成员'
      tr.append(td)
      tbody.append(tr)
    }
    table.append(thead, tbody)
    tableWrap.append(table)

    const heading = document.createElement('h2')
    heading.textContent = '成员列表'
    container.replaceChildren(heading, toolbar, tableWrap)
    if (q && document.activeElement !== searchInput) {
      searchInput.focus()
      searchInput.setSelectionRange(q.length, q.length)
    }
  }

  async function manage(action: Record<string, unknown>) {
    await api('admin/action', 'POST', action)
    feedback('操作已保存')
    if (host.getView() === 'admin') await renderAdmin()
  }

  async function renderAdmin() {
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
    const area = el('admin-lists')
    area.replaceChildren()

    if (tab === 'data') {
      const data = await api<{ bytes: number; counts: Record<string, number> }>('admin/data')
      if (adminTab !== tab || host.getView() !== 'admin') return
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
      const settings = await api<Record<string, boolean | number>>('admin/settings')
      if (adminTab !== tab || host.getView() !== 'admin') return
      for (const [key, value] of Object.entries(settings)) {
        const field = form('service-form').elements.namedItem(key)
        if (!(field instanceof HTMLInputElement)) continue
        if (typeof value === 'boolean') field.checked = value
        else field.value = String(value)
      }
    }

    const [data, home, suggestionData, overview] = await Promise.all([
      api<AdminOverview>('admin'),
      api<{ announcement: string }>('home'),
      tab === 'words' ? api<{ suggestions: WordSuggestion[] }>('admin/suggestions') : Promise.resolve({ suggestions: [] as WordSuggestion[] }),
      tab === 'rooms' ? api<{ totalUsers: number; activeRooms: number; onlinePlayers: number; uptimeSeconds: number; totalWords: number; totalMatches: number; totalReviews: number }>('admin/overview') : Promise.resolve(undefined),
    ])
    if (host.getView() !== 'admin' || adminTab !== tab) return

    const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
    if (document.activeElement !== notice) notice.value = home.announcement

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

    if (tab === 'reviews') {
      const selectedIds = new Set<number>()
      const toolbar = document.createElement('div')
      toolbar.className = 'admin-toolbar'
      const batchFeatureBtn = makeButton('批量同意精选', () => {
        if (!selectedIds.size) return
        void manage({ type: 'review-batch-feature', ids: [...selectedIds], enabled: true }).catch(showError)
      })
      const batchUnfeatureBtn = makeButton('批量取消精选', () => {
        if (!selectedIds.size) return
        void manage({ type: 'review-batch-feature', ids: [...selectedIds], enabled: false }).catch(showError)
      })
      const batchDeleteBtn = makeButton('批量删除所选', () => {
        if (!selectedIds.size) return
        if (!window.confirm(`确认删除选中的 ${selectedIds.size} 条投稿/精选？`)) return
        void manage({ type: 'review-batch-remove', ids: [...selectedIds] }).catch(showError)
      })
      batchFeatureBtn.disabled = true
      batchUnfeatureBtn.disabled = true
      batchDeleteBtn.disabled = true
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
      toolbar.append(document.createTextNode(`共 ${data.reviews.length} 条投稿与精选`), selectPendingBtn, batchFeatureBtn, batchUnfeatureBtn, batchDeleteBtn)

      const tableWrap = document.createElement('div')
      tableWrap.className = 'admin-table-wrap'
      const table = document.createElement('table')
      table.className = 'admin-table'
      const thead = document.createElement('thead')
      const headRow = document.createElement('tr')
      const checkAll = document.createElement('input')
      checkAll.type = 'checkbox'
      const rowChecks: HTMLInputElement[] = []
      const syncSel = () => {
        const count = selectedIds.size
        batchFeatureBtn.disabled = !count
        batchUnfeatureBtn.disabled = !count
        batchDeleteBtn.disabled = !count
        batchFeatureBtn.textContent = count ? `批量同意精选 (${count})` : '批量同意精选'
        batchUnfeatureBtn.textContent = count ? `批量取消精选 (${count})` : '批量取消精选'
        batchDeleteBtn.textContent = count ? `批量删除 (${count})` : '批量删除所选'
      }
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
      for (const review of data.reviews) {
        const tr = document.createElement('tr')
        const tdCheck = document.createElement('td')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = String(review.id)
        cb.dataset.pending = review.featured ? '0' : '1'
        cb.addEventListener('change', () => {
          if (cb.checked) selectedIds.add(review.id)
          else selectedIds.delete(review.id)
          checkAll.checked = rowChecks.length > 0 && selectedIds.size === rowChecks.length
          syncSel()
        })
        rowChecks.push(cb)
        tdCheck.append(cb)

        const tdTitle = document.createElement('td')
        const submitted = 'submitted' in review && Number(review.submitted) === 1
        const reason = 'submissionReason' in review ? String(review.submissionReason ?? '') : ''
        tdTitle.textContent = review.title + (review.featured ? ' ★' : '') + (submitted ? ' [投稿]' : '')
        if (reason) tdTitle.title = '投稿原因：' + reason
        const tdAns = document.createElement('td')
        tdAns.textContent = (review.answer ?? '共画') + (reason ? `（原因：${reason}）` : '')
        const tdMode = document.createElement('td')
        tdMode.textContent = review.mode === 'solo' ? '单人' : '多人'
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
          makeButton('删除', () => {
            if (window.confirm('删除这条云端复盘？')) void manage({ type: 'review-remove', id: review.id }).catch(showError)
          }),
        )
        tdAct.append(actWrap)
        tr.append(tdCheck, tdTitle, tdAns, tdMode, tdAuthor, tdTime, tdAct)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      tableWrap.append(table)
      const heading = document.createElement('h2')
      heading.textContent = '历史与精选（批量表格管理）'
      area.append(heading, toolbar, tableWrap)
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
  input('word-filter').addEventListener('input', renderManagedWords)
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
