import type { Review, RoomSummary, User } from '../shared/protocol.js'
import { api, bind, button, dialog, el, feedback, form, input, makeButton, showError, submit } from './api.js'

interface AdminOverview {
  rooms: RoomSummary[]
  users: { id: string; name: string; role: string; banned: number; email?: string; verified?: number }[]
  words: { id: number; category: string; word: string; aliases: string[] }[]
  reviews: Review[]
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

export function setupAdmin(host: AdminHost) {
  let adminTab = 'rooms'
  let managedWords: AdminOverview['words'] = []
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

  function renderManagedWords() {
    const area = document.getElementById('managed-words')
    if (!area) return
    const query = input('word-filter').value.trim().toLocaleLowerCase()
    const list = document.createElement('ul')
    list.className = 'room-list'
    const words = managedWords.filter(word => !query ||
      [word.category, word.word, ...(word.aliases ?? [])].some(value => value.toLocaleLowerCase().includes(query)),
    )
    for (const word of words) {
      const row = document.createElement('li')
      const caption = document.createElement('span')
      caption.textContent = [word.category, word.word, ...(word.aliases ?? [])].join(' · ')
      const controls = document.createElement('div')
      controls.className = 'actions'
      controls.append(
        makeButton('编辑', () => editWord(word), '编辑 ' + word.word),
        makeButton('移除', () => { void manage({ type: 'word-remove', id: word.id }).catch(showError) }, '移除 ' + word.word),
      )
      row.append(caption, controls)
      list.append(row)
    }
    if (!words.length) {
      const empty = document.createElement('li')
      empty.textContent = '没有匹配的题目'
      list.append(empty)
    }
    const heading = document.createElement('h2')
    heading.textContent = '全站默认题库'
    area.replaceChildren(heading, list)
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
      tab === 'rooms' ? api<{ totalUsers: number; activeRooms: number; onlinePlayers: number; uptimeSeconds: number }>('admin/overview') : Promise.resolve(undefined),
    ])
    if (host.getView() !== 'admin' || adminTab !== tab) return

    const notice = form('notice-form').elements.namedItem('value') as HTMLTextAreaElement
    if (document.activeElement !== notice) notice.value = home.announcement

    function section(title: string, rows: { caption: string; label?: string; action?: Record<string, unknown>; review?: number; extra?: HTMLButtonElement[] }[]) {
      const heading = document.createElement('h2')
      heading.textContent = title
      const list = document.createElement('ul')
      list.className = 'room-list'
      for (const row of rows) {
        const item = document.createElement('li')
        item.textContent = row.caption
        if (row.review) item.append(
          makeButton('预览', () => { void host.openReplay(row.review!).catch(showError) }),
          makeButton('删除', () => {
            if (window.confirm('删除这条云端复盘？')) void manage({ type: 'review-remove', id: row.review }).catch(showError)
          }),
        )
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
        ['当前在线', overview.onlinePlayers], ['运行时间', Math.floor(overview.uptimeSeconds / 60) + ' 分钟'],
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
      caption: room.title + (room.visibility === 'invite' ? ' · 仅邀请' : ''),
      label: '关闭',
      action: { type: 'room-close', id: room.id },
    })))

    const currentUser = host.getUser()
    if (tab === 'users') section('成员', data.users.map(account => ({
      caption: account.name + ' · ' + ({ admin: '管理员', guest: '游客', member: '成员' }[account.role] ?? account.role) +
        (account.email ? ' · ' + account.email + (account.verified ? '（已验证）' : '（待验证）') : ''),
      extra: [
        ...(account.email ? [makeButton(account.verified ? '取消验证' : '标记已验证', () => {
          void manage({ type: 'email-verify', id: account.id, enabled: !account.verified }).catch(showError)
        })] : []),
        ...(account.id !== currentUser?.id && account.role !== 'guest' && !account.banned ? [makeButton(account.role === 'admin' ? '取消管理员' : '设为管理员', () => {
          if (window.confirm('确认修改此账号的管理权限？')) {
            void manage({ type: 'account-role', id: account.id, role: account.role === 'admin' ? 'member' : 'admin' }).catch(showError)
          }
        })] : []),
        ...(account.role !== 'admin' ? [makeButton('注销', () => {
          if (window.confirm('永久注销此账号？')) void manage({ type: 'account-remove', id: account.id }).catch(showError)
        })] : []),
      ],
      label: account.role === 'admin' ? undefined : account.banned ? '解除封禁' : '封禁',
      action: { type: 'ban', id: account.id, enabled: !account.banned },
    })))

    if (tab === 'reviews') section('复盘', data.reviews.map(review => ({
      caption: review.title,
      review: review.id,
      label: review.featured ? '取消精选' : '设为精选',
      action: { type: 'feature', id: review.id, enabled: !review.featured },
    })))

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
