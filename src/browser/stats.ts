import { brushes, modeLabels } from '../shared/protocol.js'
import { colorFamilies, statsAccountHeader, type GameStatsRow, type PublicStats, type StatsRange, type StatsReport } from '../shared/stats.js'
import { api, ApiResponseError, button, el, select } from './api.js'

interface RankEntry {
  label: string
  count: number
  swatch?: string
  players?: number
}

const numbers = new Intl.NumberFormat('zh-CN')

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

function gameResult(game: GameStatsRow) {
  const node = document.createElement('ul')
  node.className = 'stats-results'
  for (const [label, count] of [
    ['正常完赛', game.completed], ['提前结束', game.endedEarly],
    ['中断', game.interrupted], ['进行中', game.active],
  ] as const) node.append(textNode('li', `${label} ${numbers.format(count)}`))
  return node
}

function gamesTable(games: GameStatsRow[], admin: boolean) {
  const section = document.createElement('section')
  section.className = 'stats-games'
  section.append(textNode('h3', '小游戏'))
  if (!games.some(game => game.starts > 0)) {
    section.append(textNode('p', '这段时间暂无小游戏记录', 'muted'))
    return section
  }
  const columns = gamesHeadings(admin)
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
  for (const game of games) {
    const row = tbody.insertRow()
    row.setAttribute('role', 'row')
    const reference = game.averageSeconds === null ? '暂无时长记录' : formatDuration(game.averageSeconds)
    const duration = textNode('span', reference)
    if (game.durationSamples) duration.append(textNode('small', `计 ${numbers.format(game.durationSamples)} 局`))
    const completions = textNode('span', numbers.format(game.completed))
    if (game.unknownCompletions) completions.append(textNode('small', `${numbers.format(game.unknownCompletions)} 局完赛未知`))
    const cells = admin ? [
      modeLabels[game.mode], numbers.format(game.starts), numbers.format(game.participations),
      numbers.format(game.players), gameResult(game), duration,
    ] : [
      modeLabels[game.mode], numbers.format(game.participations), completions,
    ]
    cells.forEach((value, index) => {
      const cell = row.insertCell()
      cell.setAttribute('role', 'cell')
      cell.dataset.label = columns[index]
      cell.append(value)
    })
  }
  section.append(table)
  if (games.some(game => game.backfilled)) {
    section.append(textNode('p', admin
      ? '旧局按补录时保留的回放计入，时长可能缺失。'
      : '旧局按补录时保留的回放计入，个人完赛可能缺失。', 'stats-history-note'))
  }
  return section
}

function fullReport(report: StatsReport, admin: boolean) {
  const panel = document.createDocumentFragment()
  const metrics = document.createElement('dl')
  metrics.className = 'stats-totals'
  const games = report.games
  metrics.append(
    metric('完成笔数', report.drawing.strokes),
    metric(admin ? '小游戏开局' : '参赛次数', games.reduce((sum, game) => sum + (admin ? game.starts : game.participations), 0)),
    metric('正常完赛', games.reduce((sum, game) => sum + game.completed, 0)),
  )
  const usage = document.createElement('div')
  usage.className = 'stats-report-ranks'
  usage.append(...drawingRanks(report.drawing.brushes, report.drawing.colors, admin ? Infinity : 5, admin, '这段时间暂无使用记录'))
  panel.append(legend(report), metrics, usage, gamesTable(games, admin))
  return panel
}

function setupStatsPanel<T>(area: 'lobby' | 'profile' | 'admin', account: () => string | undefined, requestPath: () => string, render: (value: T) => DocumentFragment) {
  const root = area + '-stats'
  const content = el(root + '-body')
  const status = el(root + '-status')
  const retry = button(root + '-retry')
  let request: AbortController | undefined

  function clear() {
    request?.abort()
    request = undefined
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
    request = controller
    const { signal } = controller
    const current = () => !signal.aborted && request === controller && account() === owner
    status.textContent = '正在加载统计…'
    content.setAttribute('aria-busy', 'true')
    try {
      const headers = area === 'lobby' ? undefined : { [statsAccountHeader]: owner }
      const data = await api<T>(requestPath(), 'GET', undefined, signal, headers)
      if (!current()) return
      content.replaceChildren(render(data))
      status.textContent = ''
    } catch (error) {
      if (!current()) return
      status.textContent = error instanceof ApiResponseError && error.code === 'stats_identity_changed'
        ? '登录账号已变更，请重新打开页面。' : '统计暂时无法加载。'
      retry.hidden = false
    } finally {
      if (current()) {
        content.setAttribute('aria-busy', 'false')
        request = undefined
      }
    }
  }

  retry.addEventListener('click', () => { void load() })
  return { clear, load }
}

export function setupPublicStats(isLobby: () => boolean) {
  return setupStatsPanel('lobby', () => isLobby() ? 'public' : undefined, () => 'stats/public', publicRanks)
}

export function setupStatsReport(area: 'profile' | 'admin', account: () => string | undefined) {
  const range = select(area + '-stats-range')
  const admin = area === 'admin'
  const panel = setupStatsPanel(area, account, () => {
    const query = new URLSearchParams({ range: range.value as StatsRange })
    return (admin ? 'admin/stats?' : 'stats/me?') + query
  }, (data: StatsReport) => fullReport(data, admin))
  range.addEventListener('change', () => { void panel.load() })
  return {
    ...panel,
    reset() {
      panel.clear()
      range.value = admin ? '7d' : '30d'
    },
  }
}
