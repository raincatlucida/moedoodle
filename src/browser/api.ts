import type { AccountBan } from '../shared/protocol.js'
import { legacyDrawingPreference } from './drawing-tools.js'

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
export const button = (id: string) => el<HTMLButtonElement>(id)
export const form = (id: string) => el<HTMLFormElement>(id)
export const dialog = (id: string) => el<HTMLDialogElement>(id)
export const input = (id: string) => el<HTMLInputElement>(id)
export const select = (id: string) => el<HTMLSelectElement>(id)

let feedbackTimer = 0

export function readPreference(key: string) {
  try { return localStorage.getItem(key) ?? legacyDrawingPreference(key) } catch { return null }
}

export function writePreference(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 本次会话仍可应用偏好。 */ }
}

export function feedback(message: string) {
  const output = el('feedback')
  output.textContent = message
  output.hidden = false
  clearTimeout(feedbackTimer)
  feedbackTimer = window.setTimeout(() => { output.hidden = true }, 4200)
}

export function showError(error: unknown) {
  feedback(error instanceof Error ? error.message : '操作失败，请重试')
}

export class AccountBannedLoginError extends Error {
  constructor(readonly ban: AccountBan) { super('账号已封禁') }
}

export class ApiResponseError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const response = await fetch('/api/' + path, {
    method,
    signal,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) throw new Error('服务器暂时无法响应，请稍后重试')
  const result = await response.json()
  if (!response.ok) {
    const ban = result?.ban
    if (path === 'auth/login' && response.status === 403 && result?.code === 'account_banned'
      && typeof ban?.reason === 'string' && (ban.expiresAt === null || Number.isSafeInteger(ban.expiresAt))) {
      throw new AccountBannedLoginError({ reason: ban.reason, expiresAt: ban.expiresAt })
    }
    throw new ApiResponseError(response.status, typeof result?.code === 'string' ? result.code : undefined,
      typeof result?.error === 'string' ? result.error : '请求失败')
  }
  return result as T
}

export function bind(id: string, action: () => void | Promise<void>) {
  button(id).addEventListener('click', () => { void Promise.resolve().then(action).catch(showError) })
}

export function submit(id: string, action: (data: FormData) => void | Promise<void>) {
  form(id).addEventListener('submit', event => {
    event.preventDefault()
    const fields = new FormData(form(id))
    const submitter = event.submitter as HTMLButtonElement | null
    if (submitter?.disabled) return
    if (submitter) submitter.disabled = true
    void Promise.resolve().then(() => action(fields)).catch(showError).finally(() => {
      if (submitter) submitter.disabled = false
    })
  })
}

export function makeButton(text: string, action: () => void, label?: string) {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = text
  if (label) element.setAttribute('aria-label', label)
  element.addEventListener('click', () => {
    try { action() } catch (error) { showError(error) }
  })
  return element
}
