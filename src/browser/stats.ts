import { brushes, modeLabels } from '../shared/protocol.js'
import { colorFamilies, statsAccountHeader, type GamePluginMatch, type GamePluginMatchDetail, type GamePluginPlayedRound, type GamePluginReport, type GameStatsRow, type PublicStats, type StatsRange, type StatsReport } from '../shared/stats.js'
import { api, ApiResponseError, button, el, select } from './api.js'

interface RankEntry {
  label: string
  count: number
  swatch?: string
  players?: number
}

const numbers = new Intl.NumberFormat('zh-CN')
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const matchDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai',
})
const pluginSessionLabels = { solo: '单人', room: '画室联机' } as const
const matchStatusLabels = { completed: '正常完赛', endedEarly: '提前结束', interrupted: '中断', active: '进行中' } as const

interface StatsViewContext { owner: string; signal: AbortSignal; current: () => boolean }

function textNode<K extends keyof HTMLElementTagNameMap>(tag: K, content: string, className?: string) {
  const node = document.createElement(tag)
  node.textContent = content
  if (className) node.className = className
  return node
}

function rank(title: string, entries: RankEntry[], unit: '笔' | '局', empty: string) {
  const section = document.createElement('section')
  section.className = 'stats-rank'
  section.append(textNode('h3', title))
  if (!entries.length) {
    section.append(textNode('p', empty, 'muted'))
    return section
  }
  const list = document.createElement('ol')
  const max = Math.max(...entries.map(entry => entry.count), 1)
  for (const entry of entries) {
    const row = document.createElement('li')
    const label = textNode('span', entry.label, 'stats-rank-label')
    if (entry.swatch) {
      const swatch = document.createElement('span')
      swatch.className = 'stats-swatch'
      swatch.style.backgroundColor = entry.swatch
      swatch.setAttribute('aria-hidden', 'true')
      label.prepend(swatch)
    }
    const total = textNode('strong', `${numbers.format(entry.count)} ${unit}`, 'stats-rank-count')
    if (entry.players !== undefined) total.append(textNode('small', `${numbers.format(entry.players)} 人`))
    const track = document.createElement('span')
    const bar = document.createElement('span')
    track.className = 'stats-meter'
    track.setAttribute('aria-hidden', 'true')
    bar.style.width = `${entry.count / max * 100}%`
    if (entry.swatch) bar.style.backgroundColor = entry.swatch
    track.append(bar)
    row.append(label, total, track)
    list.append(row)
  }
  section.append(list)
  return section
}

function drawingRanks(brushRows: StatsReport['drawing']['brushes'] | PublicStats['brushes'], colorRows: StatsReport['drawing']['colors'] | PublicStats['colors'], limit: number, showPlayers: boolean, empty: string) {
  const playerCount = (row: object) => showPlayers && 'players' in row ? Number(row.players) : undefined
  return [
    rank('画笔', brushRows.slice(0, limit).map(row => ({
      label: brushes[row.key], count: row.count, players: playerCount(row),
    })), '笔', empty),
    rank('色系', colorRows.slice(0, limit).map(row => ({
      ...colorFamilies[row.key], count: row.count, players: playerCount(row),
    })), '笔', empty),
  ]
}

function legend(report: StatsReport | PublicStats) {
  const dates = report.fromDay ? `${report.fromDay} 至 ${report.toDay}` : `累计至 ${report.toDay}`
  return textNode('p', dates + ' · 北京时间', 'stats-period')
}

function publicRanks(report: PublicStats) {
  const panel = document.createDocumentFragment()
  panel.append(legend(report))
  const empty = '暂无达到 3 位玩家的项目'
  if (!report.brushes.length && !report.colors.length && !report.games.length) {
    panel.append(textNode('p', empty, 'stats-empty'))
    return panel
  }
  const groups = document.createElement('div')
  groups.className = 'stats-public-groups'
  groups.append(...drawingRanks(report.brushes, report.colors, 3, false, empty))
  groups.append(rank('小游戏', report.games.slice(0, 3).map(row => ({
    label: modeLabels[row.mode], count: row.starts,
  })), '局', empty))
  panel.append(groups)
  return panel
}

function metric(label: string, count: number) {
  const node = document.createElement('div')
  node.append(textNode('dt', label), textNode('dd', numbers.format(count)))
  return node
}

function gamesHeadings(admin: boolean) {
  return admin
    ? ['玩法', '开局', '参赛人次', '参与玩家', '对局结果', '平均时长']
    : ['玩法', '我的参赛', '我的完赛']
}

function formatDuration(seconds: number) {
  const rounded = Math.round(seconds)
  const minutes = Math.floor(rounded / 60)
  const remaining = rounded % 60
  return minutes ? `${minutes} 分 ${remaining} 秒` : `${rounded} 秒`
}

function gameResult(game: Pick<GameStatsRow, keyof typeof matchStatusLabels>, left?: number, settlementPending?: number) {
  const node = document.createElement('ul')
  node.className = 'stats-results'
  for (const [label, count] of [
    ['正常完赛', game.completed], ['提前结束', game.endedEarly],
    ['中断', game.interrupted], ['进行中', game.active],
  ] as const) node.append(textNode('li', `${label} ${numbers.format(count)}`))
  if (left) node.append(textNode('li', `离场 ${numbers.format(left)}`))
  if (settlementPending) node.append(textNode('li', `待结算 ${numbers.format(settlementPending)}`))
  return node
}

function statsTable(columns: string[], records: (string | HTMLElement)[][]) {
  const table = document.createElement('table')
  table.className = 'stats-table'
  table.setAttribute('role', 'table')
  const thead = table.createTHead()
  thead.setAttribute('role', 'rowgroup')
  const header = thead.insertRow()
  header.setAttribute('role', 'row')
  for (const label of columns) {
    const cell = textNode('th', label)
    cell.scope = 'col'
    cell.setAttribute('role', 'columnheader')
    header.append(cell)
  }
  const tbody = table.createTBody()
  tbody.setAttribute('role', 'rowgroup')
  for (const values of records) {
    const row = tbody.insertRow()
    row.setAttribute('role', 'row')
    for (const [index, value] of values.entries()) {
      const cell = row.insertCell()
      cell.setAttribute('role', 'cell')
      cell.dataset.label = columns[index]
      cell.append(value)
    }
  }
  return table
}

function gamesTable(games: GameStatsRow[], admin: boolean) {
  const section = document.createElement('section')
  section.className = 'stats-games'
  section.append(textNode('h3', '内置小游戏'))
  if (!games.some(game => game.starts > 0)) {
    section.append(textNode('p', '这段时间暂无内置小游戏记录', 'muted'))
    return section
  }
  const records = games.map(game => {
    const reference = game.averageSeconds === null ? '暂无时长记录' : formatDuration(game.averageSeconds)
    const duration = textNode('span', reference)
    if (game.durationSamples) duration.append(textNode('small', `计 ${numbers.format(game.durationSamples)} 局`))
    const completions = textNode('span', numbers.format(game.completed))
    if (game.unknownCompletions) completions.append(textNode('small', `${numbers.format(game.unknownCompletions)} 局完赛未知`))
    return admin ? [
      modeLabels[game.mode], numbers.format(game.starts), numbers.format(game.participations),
      numbers.format(game.players), gameResult(game), duration,
    ] : [
      modeLabels[game.mode], numbers.format(game.participations), completions,
    ]
  })
  section.append(statsTable(gamesHeadings(admin), records))
  if (games.some(game => game.backfilled)) {
    section.append(textNode('p', admin
      ? '旧局按补录时保留的回放计入，时长可能缺失。'
      : '旧局按补录时保留的回放计入，个人完赛可能缺失。', 'stats-history-note'))
  }
  return section
}

function matchTime(at: number) {
  const time = textNode('time', matchDate.format(at))
  time.dateTime = new Date(at).toISOString()
  return time
}

function matchResult(result: HTMLElement, match: GamePluginMatch) {
  result.textContent = match.settlementPending ? '待结算' : matchStatusLabels[match.status]
  if (match.score !== null) {
    result.append(textNode('strong', `${numbers.format(match.score)} / ${numbers.format(match.totalRounds)} 分`))
  }
}

function matchRounds(rounds: GamePluginPlayedRound[], session: GamePluginMatch['session']) {
  if (!rounds.length) return textNode('p', '暂无可查看的答题记录', 'muted')
  const list = document.createElement('ol')
  list.className = 'stats-played-rounds'
  for (const round of rounds) {
    const row = document.createElement('li')
    const outcome = session === 'room' ? `${numbers.format(round.answered)} 人作答 · ${numbers.format(round.correct)} 人答对`
      : round.correct ? '答对' : round.answered ? '答错' : '未作答'
    row.append(textNode('strong', round.prompt), textNode('p', `正确答案 ${round.correctLabel} · ${outcome}`))
    list.append(row)
  }
  return list
}

function matchDisclosure(match: GamePluginMatch, admin: boolean, context: StatsViewContext) {
  const disclosure = document.createElement('details')
  disclosure.name = admin ? 'admin-game-stat-detail' : 'personal-game-stat-detail'
  const summary = document.createElement('summary')
  const heading = textNode('span', '', 'stats-recent-heading')
  const details = textNode('span', `${pluginSessionLabels[match.session]} · ${match.version} · `, 'stats-recent-meta')
  const result = textNode('span', '', 'stats-recent-result')
  const status = textNode('p', '', 'stats-status')
  status.setAttribute('role', 'status')
  const body = textNode('div', '', 'stats-match-body')
  details.append(matchTime(match.startedAt))
  matchResult(result, match)
  heading.append(textNode('strong', match.name), result, details)
  summary.append(heading)
  disclosure.append(summary, status, body)

  let pending: AbortController | undefined
  let loaded = false
  async function load() {
    if (loaded || pending || !disclosure.open || !context.current()) return
    const controller = new AbortController()
    pending = controller
    const signal = AbortSignal.any([controller.signal, context.signal])
    const base = admin ? 'admin/stats/games/' : 'stats/me/games/'
    body.replaceChildren()
    status.textContent = '正在读取对局…'
    try {
      const response = await api<GamePluginMatchDetail>(
        base + encodeURIComponent(match.id), 'GET', undefined, signal, { [statsAccountHeader]: context.owner },
      )
      if (signal.aborted || !context.current()) return
      loaded = response.match.status !== 'active'
      matchResult(result, response.match)
      if (response.match.settledAt !== null) {
        const settled = textNode('p', '结算于 ', 'stats-history-note')
        settled.append(matchTime(response.match.settledAt))
        body.append(settled)
      }
      body.append(matchRounds(response.rounds, match.session))
      status.textContent = ''
    } catch (error) {
      if (signal.aborted || !context.current()) return
      status.textContent = error instanceof ApiResponseError && error.code === 'stats_identity_changed'
        ? '登录账号已变更，请重新打开页面。' : '对局暂时无法读取。'
      const retry = textNode('button', '重试读取对局', 'quiet compact-btn')
      retry.type = 'button'
      retry.addEventListener('click', () => { void load() }, { once: true })
      body.append(retry)
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  disclosure.addEventListener('toggle', () => {
    if (disclosure.open) {
      void load()
    } else {
      pending?.abort()
      pending = undefined
    }
  })
  return disclosure
}

function gamePluginStats(report: GamePluginReport, admin: boolean, context: StatsViewContext) {
  const section = document.createElement('section')
  section.className = 'stats-games stats-plugin-games'
  section.append(textNode('h3', '答题插件'))
  if (report.rows.length) {
    const columns = admin
      ? ['游戏与玩法', '开局', '参赛人次', '参与玩家', '对局结果', '最佳正确率']
      : ['游戏与玩法', '我的参赛', '对局结果', '最佳正确率']
    const rows = report.rows.map(game => {
      const name = textNode('strong', game.name)
      name.append(textNode('small', pluginSessionLabels[game.session]))
      const plays = numbers.format(game.participations)
      const best = game.bestPercent === null ? '暂无' : percent.format(game.bestPercent / 100)
      const outcomes = gameResult(game, game.left, game.settlementPending)
      return admin
        ? [name, numbers.format(game.starts), plays, numbers.format(game.players), outcomes, best]
        : [name, plays, outcomes, best]
    })
    section.append(statsTable(columns, rows))
  } else {
    section.append(textNode('p', '这段时间暂无答题插件记录', 'muted'))
  }
  if (report.legacyCompleted) {
    const completed = numbers.format(report.legacyCompleted)
    section.append(textNode('h4', `旧版累计完赛 ${completed} 局`))
    if (report.legacy?.length) {
      const list = document.createElement('ul')
      list.className = 'stats-legacy-games'
      for (const game of report.legacy) {
        list.append(textNode('li', `${game.name} · ${numbers.format(game.completed)} 局`))
      }
      section.append(list)
    }
  }
  if (report.recent.length) {
    const list = document.createElement('ol')
    list.className = 'stats-recent-games'
    for (const match of report.recent) {
      const row = document.createElement('li')
      row.append(matchDisclosure(match, admin, context))
      list.append(row)
    }
    section.append(textNode('h4', '最近对局'), list)
  }
  return section
}

function fullReport(report: StatsReport, admin: boolean, context: StatsViewContext, openReplay?: (id: string) => Promise<void>) {
  const panel = document.createDocumentFragment()
  const metrics = document.createElement('dl')
  metrics.className = 'stats-totals'
  const games = [...report.games, ...(report.gamePlugins?.rows ?? [])]
  metrics.append(
    metric('完成笔数', report.drawing.strokes),
    metric(admin ? '小游戏开局' : '参赛次数', games.reduce((sum, game) => sum + (admin ? game.starts : game.participations), 0)),
    metric('正常完赛', games.reduce((sum, game) => sum + game.completed, 0)),
  )
  const usage = document.createElement('div')
  usage.className = 'stats-report-ranks'
  usage.append(...drawingRanks(report.drawing.brushes, report.drawing.colors, admin ? Infinity : 5, admin, '这段时间暂无使用记录'))
  panel.append(legend(report), metrics, usage, gamesTable(report.games, admin))
  if (admin && report.recentBundledGames?.length) {
    const list = document.createElement('ul')
    list.className = 'stats-recent-games'
    for (const match of report.recentBundledGames) {
      const item = document.createElement('li')
      const metadata = [matchStatusLabels[match.status], match.version ? 'v' + match.version : '版本未知',
        matchDate.format(match.startedAt)].join(' · ')
      item.append(textNode('strong', modeLabels[match.mode]), textNode('p', metadata, 'stats-recent-meta'),
        textNode('code', match.id))
      list.append(item)
    }
    panel.append(textNode('h3', '近期内置小游戏对局'), list)
  }
  if (openReplay && report.bundledReplays?.length) {
    const list = document.createElement('ul')
    list.className = 'stats-recent-games'
    for (const replay of report.bundledReplays) {
      const item = document.createElement('li')
      const label = [modeLabels[replay.mode], replay.version ? 'v' + replay.version : '版本未知', matchDate.format(replay.startedAt)].join(' · ')
      const action = textNode('button', '查看回放')
      action.type = 'button'
      action.className = 'quiet'
      action.setAttribute('aria-label', '查看回放「' + replay.title + '」')
      action.addEventListener('click', () => { if (context.current()) void openReplay(replay.id) })
      item.append(textNode('strong', replay.title), textNode('p', label, 'stats-recent-meta'), action)
      list.append(item)
    }
    panel.append(textNode('h3', '最近的小游戏回放'), list)
  }
  if (report.gamePlugins) panel.append(gamePluginStats(report.gamePlugins, admin, context))
  return panel
}

function setupStatsPanel<T>(area: 'lobby' | 'profile' | 'admin', account: () => string | undefined, requestPath: () => string, render: (value: T, context: StatsViewContext) => DocumentFragment) {
  const root = area + '-stats'
  const content = el(root + '-body')
  const status = el(root + '-status')
  const retry = button(root + '-retry')
  let reportController: AbortController | undefined

  function clear() {
    reportController?.abort()
    reportController = undefined
    status.textContent = ''
    content.removeAttribute('aria-busy')
    content.replaceChildren()
    retry.hidden = true
  }

  async function load() {
    const owner = account()
    if (!owner) return
    clear()
    const controller = new AbortController()
    reportController = controller
    const { signal } = controller
    const current = () => !signal.aborted && reportController === controller && account() === owner
    status.textContent = '正在加载统计…'
    content.setAttribute('aria-busy', 'true')
    try {
      const headers = area === 'lobby' ? undefined : { [statsAccountHeader]: owner }
      const data = await api<T>(requestPath(), 'GET', undefined, signal, headers)
      if (!current()) return
      content.replaceChildren(render(data, { owner, signal, current }))
      status.textContent = ''
    } catch (error) {
      if (!current()) return
      status.textContent = error instanceof ApiResponseError && error.code === 'stats_identity_changed'
        ? '登录账号已变更，请重新打开页面。' : '统计暂时无法加载。'
      retry.hidden = false
    } finally {
      if (current()) {
        content.setAttribute('aria-busy', 'false')
      }
    }
  }

  retry.addEventListener('click', () => { void load() })
  return { clear, load }
}

export function setupPublicStats(isLobby: () => boolean) {
  return setupStatsPanel('lobby', () => isLobby() ? 'public' : undefined, () => 'stats/public', publicRanks)
}

export function setupStatsReport(area: 'profile' | 'admin', account: () => string | undefined, openReplay?: (id: string) => Promise<void>) {
  const range = select(area + '-stats-range')
  const admin = area === 'admin'
  const panel = setupStatsPanel(area, account, () => {
    const query = new URLSearchParams({ range: range.value as StatsRange })
    return (admin ? 'admin/stats?' : 'stats/me?') + query
  }, (data: StatsReport, context) => fullReport(data, admin, context, openReplay))
  range.addEventListener('change', () => { void panel.load() })
  return {
    ...panel,
    reset() {
      panel.clear()
      range.value = admin ? '7d' : '30d'
    },
  }
}
