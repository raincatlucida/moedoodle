import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { defaultPersonalAiBaseUrl, type PersonalAiSettings } from '../../../shared/ai-plugins.js'
import { beijingDay } from '../../../shared/stats.js'
import { PluginError } from '../../plugin-archive.js'

export const defaultPersonalAiSettings: PersonalAiSettings = {
  baseUrl: defaultPersonalAiBaseUrl, model: '', kind: 'sketch', size: 'medium', hasKey: false,
}

type SettingsInput = Omit<PersonalAiSettings, 'hasKey'> & { key?: string | null }
type SettingsRow = Omit<SettingsInput, 'key'> & { secret: string | null; revision: string }
type ProviderApproval = { baseUrl: string; revision: string }
type SharedSettingsInput = Pick<SettingsInput, 'baseUrl' | 'model' | 'key'> & { enabled: boolean; dailyLimit: number }
type SharedSettingsRow = Omit<SharedSettingsInput, 'key' | 'enabled'> & { enabled: number; secret: string | null; revision: string }
const sharedCredentialOwner = 'shared-ai'
const defaultSharedSettings = {
  enabled: false, baseUrl: defaultPersonalAiBaseUrl, model: '', dailyLimit: 50, hasKey: false,
}

export class PersonalAiStore {
  private readonly masterKey?: Buffer

  constructor(private readonly db: DatabaseSync, master = process.env.MOEW_AI_PERSONAL_MASTER_KEY?.trim()) {
    if (master && /^[a-f\d]{64}$/i.test(master)) this.masterKey = Buffer.from(master, 'hex')
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_ai_settings (
        owner TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        baseUrl TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, size TEXT NOT NULL,
        secret TEXT, revision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_ai_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        baseUrl TEXT NOT NULL, model TEXT NOT NULL, secret TEXT, revision TEXT NOT NULL,
        dailyLimit INTEGER NOT NULL CHECK (dailyLimit BETWEEN 1 AND 1000),
        usageDay TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0
      );
    `)
  }

  get encryptionReady() { return Boolean(this.masterKey) }

  private approvals(): ProviderApproval[] {
    const row = this.db.prepare("SELECT value FROM web_settings WHERE key = 'personal-ai-providers'").get()
    return row ? JSON.parse(String(row.value)) as ProviderApproval[] : []
  }

  providers() { return this.approvals().map(approval => approval.baseUrl) }

  setProviders(actor: string, urls: string[]) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = new Map(this.approvals().map(approval => [approval.baseUrl, approval.revision]))
      const updated = urls.map(baseUrl => ({ baseUrl, revision: current.get(baseUrl) ?? randomUUID() }))
      this.db.prepare(`
        INSERT INTO web_settings (key, value) VALUES ('personal-ai-providers', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(JSON.stringify(updated))
      this.db.prepare('INSERT INTO admin_audit (actor, action, target, createdAt) VALUES (?, ?, ?, ?)')
        .run(actor, 'ai-providers-update', String(urls.length), Date.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private approval(baseUrl: string) {
    return baseUrl === defaultPersonalAiBaseUrl ? 'builtin' : this.approvals().find(entry => entry.baseUrl === baseUrl)?.revision
  }

  hasProvider(baseUrl: string) { return Boolean(this.approval(baseUrl)) }

  private sharedRow() {
    return this.db.prepare('SELECT enabled, baseUrl, model, secret, revision, dailyLimit FROM shared_ai_settings WHERE id = 1')
      .get() as SharedSettingsRow | undefined
  }

  sharedSettings() {
    const row = this.sharedRow()
    return row ? {
      enabled: Boolean(row.enabled), baseUrl: row.baseUrl, model: row.model, dailyLimit: row.dailyLimit, hasKey: Boolean(row.secret),
    } : defaultSharedSettings
  }

  saveShared(actor: string, { baseUrl, model, enabled, dailyLimit, key }: SharedSettingsInput) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.sharedRow()
      const allowed = this.hasProvider(baseUrl)
      if (!allowed && (current?.baseUrl !== baseUrl || enabled || typeof key === 'string')) {
        throw new PluginError(400, 'ai_provider_unavailable', '请选择管理员允许的 AI 服务地址')
      }
      if (current?.secret && current.baseUrl !== baseUrl && key === undefined) {
        throw new PluginError(400, 'ai_provider_key_required', '更换服务地址时请填写该服务的 API Key 或删除旧密钥')
      }
      let secret = current?.baseUrl === baseUrl ? current.secret : null
      if (key !== undefined) secret = key === null ? null : this.encrypt(sharedCredentialOwner, baseUrl, key)
      if (enabled && (!model || !secret)) {
        throw new PluginError(400, 'ai_shared_settings_required', '启用共享 AI 前请填写模型和 API Key')
      }
      if (enabled) this.master()
      this.db.prepare(`
        INSERT INTO shared_ai_settings(id, enabled, baseUrl, model, secret, revision, dailyLimit) VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, baseUrl = excluded.baseUrl, model = excluded.model,
          secret = excluded.secret, revision = excluded.revision, dailyLimit = excluded.dailyLimit
      `).run(Number(enabled), baseUrl, model, secret, randomUUID(), dailyLimit)
      this.db.prepare('INSERT INTO admin_audit (actor, action, target, createdAt) VALUES (?, ?, ?, ?)')
        .run(actor, 'ai-shared-update', enabled ? 'enabled' : 'disabled', Date.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.sharedSettings()
  }

  sharedService() {
    const row = this.sharedRow()
    const approval = row && this.approval(row.baseUrl)
    if (row?.enabled && row.model && row.secret && approval && this.encryptionReady) {
      return { baseUrl: row.baseUrl, model: row.model, revision: row.revision + ':' + approval }
    }
  }

  sharedCredentials(baseUrl: string, now = Date.now()) {
    const row = this.sharedRow()
    const approval = row && this.approval(row.baseUrl)
    if (!row?.enabled || !row.secret || !row.model || !approval) {
      throw new PluginError(409, 'ai_shared_unavailable', '全站共享 AI 当前未开放')
    }
    if (row.baseUrl !== baseUrl) throw new PluginError(409, 'ai_provider_changed', '共享 AI 服务地址已变化，请重新确认')
    const revision = row.revision + ':' + approval
    const key = this.decrypt(sharedCredentialOwner, baseUrl, row.secret)
    const day = beijingDay(now)
    const reservation = this.db.prepare(`
      UPDATE shared_ai_settings SET usageDay = ?, attempts = CASE WHEN usageDay = ? THEN attempts + 1 ELSE 1 END
      WHERE id = 1 AND enabled = 1 AND revision = ? AND usageDay <= ? AND (usageDay < ? OR attempts < dailyLimit)
    `).run(day, day, row.revision, day, day)
    if (!reservation.changes) {
      if (this.sharedService()?.revision !== revision) throw new PluginError(409, 'ai_settings_changed', '共享 AI 设置已变化，请重新生成')
      throw new PluginError(429, 'ai_shared_quota', '全站共享 AI 今日额度已用完，请明日再试')
    }
    return { baseUrl, model: row.model, size: defaultPersonalAiSettings.size, revision, key }
  }

  private row(owner: string) {
    return this.db.prepare('SELECT baseUrl, model, kind, size, secret, revision FROM personal_ai_settings WHERE owner = ?')
      .get(owner) as SettingsRow | undefined
  }

  settings(owner: string): PersonalAiSettings {
    const row = this.row(owner)
    return row ? {
      baseUrl: row.baseUrl, model: row.model, kind: row.kind, size: row.size, hasKey: Boolean(row.secret),
    } : defaultPersonalAiSettings
  }

  save(owner: string, { baseUrl, model, kind, size, key }: SettingsInput) {
    const current = this.row(owner)
    let secret = current?.baseUrl === baseUrl ? current.secret : null
    if (key !== undefined) secret = key === null ? null : this.encrypt(owner, baseUrl, key)
    this.db.prepare(`
      INSERT INTO personal_ai_settings (owner, baseUrl, model, kind, size, secret, revision) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET baseUrl = excluded.baseUrl, model = excluded.model, kind = excluded.kind,
        size = excluded.size, secret = excluded.secret, revision = excluded.revision
    `).run(owner, baseUrl, model, kind, size, secret, randomUUID())
    return this.settings(owner)
  }

  valid(owner: string, revision: string) {
    return this.revision(owner) === revision
  }

  revision(owner: string) {
    const row = this.row(owner)
    const approval = row && this.approval(row.baseUrl)
    return row?.secret && row.model && approval ? row.revision + ':' + approval : null
  }

  credentials(owner: string, baseUrl: string) {
    const row = this.row(owner)
    if (!row?.secret || !row.model) throw new PluginError(409, 'ai_settings_required', '请先设置个人 AI 模型和 API Key')
    const approval = this.approval(row.baseUrl)
    if (row.baseUrl !== baseUrl || !approval) {
      throw new PluginError(409, 'ai_provider_changed', 'AI 服务地址已变化，请重新确认')
    }
    const key = this.decrypt(owner, baseUrl, row.secret)
    return { baseUrl, model: row.model, size: row.size, revision: row.revision + ':' + approval, key }
  }

  private decrypt(owner: string, baseUrl: string, secret: string) {
    const masterKey = this.master()
    try {
      const [iv, tag, encrypted] = secret.split('.').map(value => Buffer.from(value, 'base64url'))
      const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
      decipher.setAuthTag(tag)
      decipher.setAAD(Buffer.from(JSON.stringify([owner, baseUrl])))
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    } catch {
      throw new PluginError(503, 'ai_key_unavailable', '无法读取已保存的 API Key，请检查服务端密钥配置或重新保存')
    }
  }

  private master() {
    if (!this.masterKey) throw new PluginError(503, 'ai_encryption_unavailable', '服务端尚未配置个人 AI 加密密钥')
    return this.masterKey
  }

  private encrypt(owner: string, baseUrl: string, key: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.master(), iv)
    cipher.setAAD(Buffer.from(JSON.stringify([owner, baseUrl])))
    const encrypted = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
    return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.')
  }
}
