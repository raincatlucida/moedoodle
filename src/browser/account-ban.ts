import type { AccountBan } from '../shared/protocol.js'
import { dialog, el } from './api.js'

export function formatBanRemaining(expiresAt: number | null, now = Date.now()) {
  if (expiresAt === null) return '永久封禁'
  const remaining = Math.ceil((expiresAt - now) / 1000)
  if (remaining <= 0) return '封禁已到期，可以重新登录'
  const days = Math.floor(remaining / 86400)
  const hours = Math.floor(remaining / 3600) % 24
  const minutes = Math.floor(remaining / 60) % 60
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`
  if (minutes > 0) return `${minutes} 分钟 ${remaining % 60} 秒`
  return `${remaining} 秒`
}

export function showAccountBanDialog(ban: AccountBan) {
  const modal = dialog('account-ban-dialog')
  if (modal.open) return
  const reason = el('account-ban-reason')
  const remaining = el('account-ban-remaining')
  let timer = 0
  const refresh = () => {
    const now = Date.now()
    remaining.textContent = formatBanRemaining(ban.expiresAt, now)
    if (ban.expiresAt !== null && ban.expiresAt > now) timer = window.setTimeout(refresh, 1000)
  }
  reason.textContent = ban.reason || '管理员未填写原因'
  modal.addEventListener('close', () => {
    window.clearTimeout(timer)
    if (!modal.open) {
      reason.textContent = ''
      remaining.textContent = ''
    }
  }, { once: true })
  modal.showModal()
  refresh()
}
