import { api, bind, button, dialog, el } from './api.js'

interface UpdateInfo {
  currentVersion: string
  release: { tag: string; url: string } | null
  checkedAt: number
}

const releasePage = 'https://github.com/raincatlucida/moedoodle/releases/tag/'
const releaseTag = /^v(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function setupAdminUpdate(activeOperator: () => string | undefined) {
  const checkButton = button('admin-update-check')
  const detailsButton = button('admin-update-details')
  const status = el('admin-update-status')
  const popup = dialog('admin-update-dialog')
  const summary = el('admin-update-summary')
  const command = el('admin-update-command')
  const releaseLink = el<HTMLAnchorElement>('admin-update-release')
  const copyStatus = el('admin-update-copy-status')
  const prompted = new Set<string>()
  let operator: string | undefined
  let controller: AbortController | undefined
  let releaseAvailable = false

  function clearRelease() {
    releaseAvailable = false
    detailsButton.hidden = true
    if (popup.open) popup.close()
    releaseLink.removeAttribute('href')
    copyStatus.textContent = ''
  }

  function showDetails() {
    if (!releaseAvailable || operator !== activeOperator() || popup.open) return
    copyStatus.textContent = ''
    popup.showModal()
  }

  function promptFor(tag: string) {
    if (prompted.has(tag) || document.querySelector('dialog[open]')) return
    const key = 'moedoodle:admin-update:' + tag
    try {
      if (sessionStorage.getItem(key)) return
    } catch { /* 页面会话仍可记录已提示版本。 */ }
    showDetails()
    if (!popup.open) return
    prompted.add(tag)
    try { sessionStorage.setItem(key, '1') } catch { /* 页面会话仍可记录已提示版本。 */ }
  }

  async function check() {
    if (!operator || operator !== activeOperator() || controller) return
    const pending = new AbortController()
    controller = pending
    const authorized = () => controller === pending && operator === activeOperator()
    status.textContent = '正在检查更新…'
    checkButton.disabled = true
    try {
      const { currentVersion, release, checkedAt } = await api<UpdateInfo>('admin/update', 'GET', undefined, pending.signal)
      if (!authorized()) return
      if (release && (!releaseTag.test(release.tag) || release.url !== releasePage + release.tag)) {
        throw new Error('版本信息无效')
      }
      status.textContent = release ? `发现新版本 ${release.tag}` : `暂无可用更新 · 当前版本 ${currentVersion}`
      status.title = Number.isFinite(checkedAt) ? '检查于 ' + dateTime.format(checkedAt) : ''
      if (!release) {
        clearRelease()
        return
      }
      summary.textContent = `当前版本 ${currentVersion}，可更新到 ${release.tag}。`
      command.textContent = './update.sh --release ' + release.tag
      releaseLink.href = release.url
      releaseAvailable = true
      detailsButton.hidden = false
      promptFor(release.tag)
    } catch {
      if (!authorized()) return
      clearRelease()
      status.textContent = '暂时无法检查更新'
      status.title = ''
    } finally {
      if (controller === pending) {
        controller = undefined
        checkButton.disabled = false
      }
    }
  }

  function leave() {
    controller?.abort()
    controller = undefined
    operator = undefined
    checkButton.disabled = false
    clearRelease()
    status.textContent = ''
    status.title = ''
  }

  function enter(id: string) {
    if (operator === id) return
    leave()
    operator = id
    void check()
  }

  bind('admin-update-check', check)
  bind('admin-update-details', showDetails)
  bind('admin-update-copy', async () => {
    if (!popup.open || operator !== activeOperator()) return
    try {
      await navigator.clipboard.writeText(command.textContent || '')
      if (popup.open) copyStatus.textContent = '已复制命令'
    } catch {
      if (popup.open) copyStatus.textContent = '请选中命令并手动复制'
    }
  })

  return { enter, leave }
}
