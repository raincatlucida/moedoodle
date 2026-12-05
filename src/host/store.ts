import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { promisify } from 'node:util'
import type { CleanupCounts, CleanupPreview, CleanupScope, ReviewBatchOperation, ReviewBatchPreview, ReviewBatchRequest } from '../shared/admin-data.js'
import type {
  AccountBan, ActivityAward, AdminAuditEntry, DrawingActivity, FeaturedActivity, LeaderboardEntry, Mark, MatchLogEntry, PublicProfile,
  Review, ReviewDetail, ReviewDownloadFormat, ReviewDownloads, ReviewMode, ReviewSummary, Role, RoomConfig, RoomPreset, User,
} from '../shared/protocol.js'
import { AudioStore } from './plugins/audio/store.js'
import { DraftStore, type CategoryFilter } from './draft-store.js'
import { GamePluginLibrary } from './plugins/games/installed/library.js'
import { SqliteGamePluginRunStore } from './plugins/games/installed/run-store.js'
import { MinigameReplayStore } from './minigame-replays.js'
import { AppearancePluginStore } from './plugins/appearance/store.js'
import { AiPluginStore } from './plugins/ai/store.js'
import { PersonalAiStore } from './plugins/ai/personal-store.js'
import { BundledGameAvailability } from './plugins/games/bundled/availability.js'
import { readPluginActivity } from './plugins/plugin-activity.js'
import { PluginReleaseSources } from './plugins/release-sources.js'
import { pluginCenterKinds } from '../shared/plugin-center.js'
import { statsDayMs } from '../shared/stats.js'
import type { ReviewImage } from './review-images.js'
import { StatsStore } from './stats.js'
import { ToolPluginStore } from './plugins/tool/store.js'
import { builtInWords } from './words.js'

const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&')

interface ReviewFilters {
  tag?: string
  q?: string
  searchFields?: 'title-answer'
  authorId?: string
  mine?: boolean
  mineStatus?: 'all' | 'saved' | 'pending' | 'featured'
  categoryId?: CategoryFilter
  activityId?: number
  createdSince?: number
  publishedSince?: number
  history?: boolean
  favoriteOnly?: boolean
  mode?: ReviewMode
}

interface ReviewOptions extends ReviewFilters {
  sort?: 'latest' | 'likes' | 'views' | 'published' | 'recommended'
  viewerId?: string
  limit?: number
  offset?: number
}

type ActivityInput = Omit<DrawingActivity, 'id'>

interface AdminUserFilters {
  q?: string
  role?: Role | 'all'
  ban?: 'all' | 'active' | 'normal'
  sort?: 'registered' | 'login'
  limit?: number
  offset?: number
}

const adminAccounts = 'FROM accounts LEFT JOIN account_emails ON accounts.id = account_emails.account'

export class InactiveActivityError extends Error {
  constructor() { super('该活动已结束或不存在') }
}

const favoriteReviewDeleteMessage = '该作品已被收藏，取消收藏后才能删除'
export class FavoriteReviewError extends Error {
  constructor() { super(favoriteReviewDeleteMessage) }
}

function mapActivity(row: Record<string, unknown>): DrawingActivity {
  return { id: Number(row.id), title: String(row.title), description: String(row.description), active: Boolean(row.active) }
}

function mapReviewExtras(row: Record<string, unknown>) {
  return {
    pngDownloads: Number(row.pngDownloads ?? 0),
    pdfDownloads: Number(row.pdfDownloads ?? 0),
    activityId: row.activityId == null ? null : Number(row.activityId),
    activityTitle: row.activityTitle == null ? null : String(row.activityTitle),
    activityAward: row.activityAward == null ? null : String(row.activityAward),
  }
}

function mapReviewPost(row: Record<string, unknown>) {
  return {
    body: row.body == null ? null : String(row.body),
    publishedAt: row.publishedAt == null ? null : Number(row.publishedAt),
    hasImage: Boolean(row.hasImage),
  }
}

const reviewAccess = `(featured = 1 OR ? = 1 OR authorId = ? OR EXISTS (
  SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?
))`
const reviewPublicationTime = 'coalesce(web_reviews.publishedAt, web_reviews.createdAt)'
const reviewHistoryAccess = '(web_reviews.authorId = ? OR EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?))'
const reviewUnpinned = 'NOT EXISTS (SELECT 1 FROM review_favorites WHERE review = web_reviews.id)'

function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function sanitizeWebsite(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return ''
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : ''
  } catch {
    return ''
  }
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    name: String(row.name),
    role: String(row.role) as Role,
    avatarEmoji: String(row.avatarEmoji ?? '🐱'),
    avatarColor: String(row.avatarColor ?? '#3b82f6'),
    favoriteBrush: String(row.favoriteBrush ?? 'round'),
    showOnline: Boolean(row.showOnline ?? 1),
  }
}

const deriveKey = promisify(scrypt)
const maxDefaultWords = 3000
const sessionLifetime = 30 * 24 * 60 * 60 * 1000
const guestActivityInterval = 5 * 60_000
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const dummyPasswordRecord = '0'.repeat(32) + ':' + '0'.repeat(128)
// banExpiresAt 为 NULL 时保留原先永久封禁的语义。
const activeBan = 'accounts.banned <> 0 AND (accounts.banExpiresAt IS NULL OR accounts.banExpiresAt > ?)'
const hasCredentials = "coalesce(accounts.username, '') <> '' AND coalesce(accounts.password, '') <> ''"

export class AccountBannedError extends Error {
  constructor(readonly ban: AccountBan) { super('账号已封禁') }
}

interface Word { word: string; category: string; aliases: string[] }

async function derivePasswordRecord(password: string) {
  const salt = randomBytes(16).toString('hex')
  const key = await deriveKey(password, salt, 64) as Buffer
  return salt + ':' + key.toString('hex')
}

async function matchesPassword(password: string, record: string) {
  const legacy = /^dart-sha256:([a-f0-9]{32}):([a-f0-9]{64})$/i.exec(record)
  if (legacy) {
    const key = createHash('sha256').update(legacy[1] + ':' + password, 'utf8').digest()
    // Keep a password derivation on the failed legacy path, as on unknown accounts.
    if (timingSafeEqual(key, Buffer.from(legacy[2], 'hex'))) return true
    await deriveKey(password, '0'.repeat(32), 64)
    return false
  }
  const current = /^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(record)
  const [salt, hash] = (current ? record : dummyPasswordRecord).split(':')
  const key = await deriveKey(password, salt, 64) as Buffer
  return timingSafeEqual(key, Buffer.from(hash, 'hex')) && current
}

export interface ServiceSettings {
  maxRooms: number
  maxCloudReviews: number
  maxSoloCloudReviews: number
  maxLocalReviews: number
  historyRetentionDays: number
  guestCleanupEnabled: boolean
  guestRetentionDays: number
  showRooms: boolean
  showFeatured: boolean
}

const defaultSettings: ServiceSettings = {
  maxRooms: 100, maxCloudReviews: 500, maxSoloCloudReviews: 20, maxLocalReviews: 20, historyRetentionDays: 30,
  guestCleanupEnabled: true, guestRetentionDays: 30,
  showRooms: true, showFeatured: true,
}

export class Store {
  private readonly db: DatabaseSync
  readonly audio: AudioStore
  readonly appearancePlugins: AppearancePluginStore
  readonly aiPlugins: AiPluginStore
  readonly personalAi: PersonalAiStore
  readonly pluginReleaseSources: PluginReleaseSources
  readonly bundledGames: BundledGameAvailability
  readonly drafts: DraftStore
  readonly gamePlugins: GamePluginLibrary
  readonly gamePluginRuns: SqliteGamePluginRunStore
  readonly minigameReplays: MinigameReplayStore
  readonly stats: StatsStore
  readonly toolPlugins: ToolPluginStore
  private closed = false

  constructor(private readonly path: string, personalAiMasterKey?: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE,
          password TEXT, role TEXT NOT NULL, banned INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS accounts_role ON accounts(role);
        CREATE TABLE IF NOT EXISTS web_sessions (
          digest TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS web_sessions_expiry ON web_sessions(expires);
        CREATE INDEX IF NOT EXISTS web_sessions_user ON web_sessions(user);
        CREATE TABLE IF NOT EXISTS drawing_activities (
          id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          active INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS web_reviews (
          id INTEGER PRIMARY KEY, title TEXT NOT NULL, answer TEXT, marks TEXT NOT NULL,
          createdAt INTEGER NOT NULL, featured INTEGER NOT NULL DEFAULT 0,
          mode TEXT NOT NULL DEFAULT 'multiplayer', author TEXT, authorId TEXT, roomCode TEXT
        );
        CREATE TABLE IF NOT EXISTS review_access (
          review INTEGER REFERENCES web_reviews(id) ON DELETE CASCADE,
          user TEXT NOT NULL, PRIMARY KEY (review, user)
        );
        CREATE INDEX IF NOT EXISTS review_access_user ON review_access(user, review);
        CREATE TABLE IF NOT EXISTS custom_words (
          id INTEGER PRIMARY KEY, word TEXT NOT NULL UNIQUE, category TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS custom_words_category_word ON custom_words(category, word);
        CREATE TABLE IF NOT EXISTS word_suggestions (
          id INTEGER PRIMARY KEY, answer TEXT NOT NULL, alias TEXT NOT NULL, hint TEXT NOT NULL,
          createdAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS match_logs (
          id INTEGER PRIMARY KEY, title TEXT NOT NULL, players INTEGER NOT NULL,
          completedRounds INTEGER NOT NULL, createdAt INTEGER NOT NULL, winner TEXT, roomCode TEXT
        );
        CREATE INDEX IF NOT EXISTS match_logs_created_at ON match_logs(createdAt DESC);
        CREATE TABLE IF NOT EXISTS account_emails (
          account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          email TEXT UNIQUE NOT NULL, verified INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS email_verifications (
          account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          email TEXT NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS password_resets (
          account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          digest TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rankings (
          account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          score INTEGER NOT NULL DEFAULT 0, flowers INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS rankings_score ON rankings(score DESC, account ASC);
        CREATE INDEX IF NOT EXISTS rankings_flowers ON rankings(flowers DESC, account ASC);
        CREATE TABLE IF NOT EXISTS room_presets (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          name TEXT NOT NULL, config TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_profiles (
          account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          bio TEXT NOT NULL DEFAULT '',
          avatarEmoji TEXT NOT NULL DEFAULT '🐱',
          avatarColor TEXT NOT NULL DEFAULT '#3b82f6',
          favoriteBrush TEXT NOT NULL DEFAULT 'round',
          website TEXT NOT NULL DEFAULT '',
          showOnline INTEGER NOT NULL DEFAULT 1,
          updatedAt INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS review_likes (
          review INTEGER NOT NULL REFERENCES web_reviews(id) ON DELETE CASCADE,
          user TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          createdAt INTEGER NOT NULL,
          PRIMARY KEY (review, user)
        );
        CREATE INDEX IF NOT EXISTS review_likes_user ON review_likes(user);
        CREATE TABLE IF NOT EXISTS review_favorites (
          review INTEGER NOT NULL REFERENCES web_reviews(id) ON DELETE CASCADE,
          user TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (review, user)
        );
        CREATE INDEX IF NOT EXISTS review_favorites_user ON review_favorites(user, review);
        CREATE INDEX IF NOT EXISTS room_presets_owner ON room_presets(owner);
        CREATE TABLE IF NOT EXISTS admin_audit (
          id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, createdAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS admin_audit_created_at ON admin_audit(createdAt DESC);
        CREATE INDEX IF NOT EXISTS admin_audit_action_id ON admin_audit(action, id DESC);
        CREATE TABLE IF NOT EXISTS web_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `)
      this.migrateStorage()
      this.pluginReleaseSources = new PluginReleaseSources(this.db)
      const auditPlugin = (actor: string, action: string, target: string | null) => {
        this.audit(actor, action, target)
        const removed = pluginCenterKinds.find(kind => action === `${kind}-plugin-remove`)
        if (removed && target !== null) this.pluginReleaseSources.remove(removed, target)
      }
      this.audio = new AudioStore(this.db, auditPlugin)
      this.appearancePlugins = new AppearancePluginStore(this.db, auditPlugin)
      this.aiPlugins = new AiPluginStore(this.db, auditPlugin)
      this.personalAi = new PersonalAiStore(this.db, personalAiMasterKey)
      this.bundledGames = new BundledGameAvailability(this.db, (actor, action, target) => this.audit(actor, action, target))
      this.drafts = new DraftStore(this.db)
      this.gamePlugins = new GamePluginLibrary(this.db, auditPlugin)
      this.gamePluginRuns = new SqliteGamePluginRunStore(this.db)
      this.gamePluginRuns.purgeExpired(Date.now())
      this.minigameReplays = new MinigameReplayStore(this.db)
      this.stats = new StatsStore(this.db)
      this.toolPlugins = new ToolPluginStore(this.db, auditPlugin)
      this.db.prepare('DELETE FROM web_sessions WHERE expires <= ?').run(Date.now())
      this.db.prepare('DELETE FROM email_verifications WHERE expires <= ?').run(Date.now())
      this.db.prepare('DELETE FROM password_resets WHERE expires <= ?').run(Date.now())
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  async createUser(name: string, username?: string, password?: string, role: Role = 'member', firstAdmin = false): Promise<User> {
    const id = randomUUID()
    const passwordRecord = password === undefined ? null : await derivePasswordRecord(password)
    const now = Date.now()
    const result = this.db.prepare(`
      INSERT INTO accounts(id, name, username, password, role, createdAt, lastLoginAt, gamesPlayed)
      SELECT ?, ?, ?, ?, ?, ?, ?, 0 WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM accounts WHERE role = 'admin')
    `).run(id, name, username ?? null, passwordRecord, role, now, now, Number(firstAdmin))
    if (!result.changes) throw new Error('管理员已经初始化')
    return {
      id,
      name,
      role,
      avatarEmoji: '🐱',
      avatarColor: '#3b82f6',
      favoriteBrush: 'round',
      showOnline: true,
    }
  }

  hasAdmin() {
    return Boolean(this.db.prepare("SELECT 1 FROM accounts WHERE role = 'admin' LIMIT 1").get())
  }

  profile(id: string) {
    const row = this.db.prepare('SELECT email, verified FROM account_emails WHERE account = ?').get(id)
    return { email: row?.email ?? null, verified: Boolean(row?.verified) }
  }

  username(id: string) {
    const username = this.db.prepare('SELECT username FROM accounts WHERE id = ?').get(id)?.username
    return typeof username === 'string' ? username : null
  }

  rename(id: string, name: string) {
    this.db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(name, id)
  }

  async bindRecoveryEmail(id: string, email: string, current: string) {
    const record = this.db.prepare('SELECT password FROM accounts WHERE id = ?').get(id)?.password
    if (typeof record !== 'string' || !await matchesPassword(current, record)) return 'denied'
    return this.updateBoundEmail(id, email, record)
  }

  bindEmail(id: string, email: string) {
    return this.updateBoundEmail(id, email) === 'bound'
  }

  private updateBoundEmail(id: string, email: string, expectedPassword?: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (expectedPassword !== undefined && !this.db.prepare(`SELECT 1 FROM accounts
        WHERE id = ? AND password = ? AND role <> 'guest' AND NOT (${activeBan})`).get(id, expectedPassword, Date.now())) {
        this.db.exec('ROLLBACK')
        return 'denied'
      }
      if (this.db.prepare('SELECT 1 FROM account_emails WHERE email = ? AND account <> ?').get(email, id)) {
        this.db.exec('ROLLBACK')
        return 'duplicate'
      }
      const updated = this.db.prepare(`
        INSERT INTO account_emails(account, email) VALUES (?, ?)
        ON CONFLICT(account) DO UPDATE SET email = excluded.email, verified = 0 WHERE email <> excluded.email
      `).run(id, email)
      if (updated.changes) {
        this.db.prepare('DELETE FROM email_verifications WHERE account = ?').run(id)
        this.db.prepare('DELETE FROM password_resets WHERE account = ?').run(id)
        if (expectedPassword !== undefined) this.audit(id, 'account-email-changed', id)
      }
      this.db.exec('COMMIT')
      return 'bound'
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  setEmailVerification(id: string, verified: boolean) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const updated = this.db.prepare('UPDATE account_emails SET verified = ? WHERE account = ?').run(Number(verified), id)
      this.db.prepare('DELETE FROM email_verifications WHERE account = ?').run(id)
      if (!verified) this.db.prepare('DELETE FROM password_resets WHERE account = ?').run(id)
      this.db.exec('COMMIT')
      return updated.changes > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  startEmailVerification(id: string, email: string) {
    const token = randomBytes(24).toString('base64url')
    const result = this.db.prepare(`
      INSERT INTO email_verifications(account, email, digest, expires)
      SELECT account, email, ?, ? FROM account_emails WHERE account = ? AND email = ? AND verified = 0
      ON CONFLICT(account) DO UPDATE SET email = excluded.email, digest = excluded.digest, expires = excluded.expires
    `).run(tokenHash(token), Date.now() + 30 * 60 * 1000, id, email)
    return result.changes ? token : undefined
  }

  discardEmailVerification(id: string, token: string) {
    this.db.prepare('DELETE FROM email_verifications WHERE account = ? AND digest = ?').run(id, tokenHash(token))
  }

  verifyEmail(id: string, token: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.db.prepare(`
        UPDATE account_emails SET verified = 1 WHERE account = ? AND verified = 0 AND EXISTS (
          SELECT 1 FROM email_verifications
          WHERE account = account_emails.account AND email = account_emails.email AND digest = ? AND expires > ?
        )
      `).run(id, tokenHash(token), Date.now())
      if (result.changes) this.discardEmailVerification(id, token)
      this.db.exec('COMMIT')
      return result.changes > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async changePassword(id: string, current: string, replacement: string) {
    const record = this.db.prepare('SELECT password FROM accounts WHERE id = ?').get(id)?.password
    if (typeof record !== 'string' || !await matchesPassword(current, record)) return false
    const next = await derivePasswordRecord(replacement)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const updated = this.db.prepare(`UPDATE accounts SET password = ?
        WHERE id = ? AND password = ? AND role <> 'guest' AND NOT (${activeBan})`)
        .run(next, id, record, Date.now())
      if (updated.changes) this.revokePasswordCredentials(id)
      this.db.exec('COMMIT')
      return updated.changes > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async changeUsername(id: string, current: string, username: string) {
    const record = this.db.prepare('SELECT password FROM accounts WHERE id = ?').get(id)?.password
    if (typeof record !== 'string' || !await matchesPassword(current, record)) return 'denied'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const duplicate = this.db.prepare('SELECT 1 FROM accounts WHERE lower(username) = ? AND id <> ?').get(username, id)
      const updated = !duplicate && this.db.prepare(`UPDATE accounts SET username = ?
        WHERE id = ? AND password = ? AND role <> 'guest' AND NOT (${activeBan})`)
        .run(username, id, record, Date.now())
      if (updated && updated.changes) this.audit(id, 'account-username-changed', id)
      this.db.exec('COMMIT')
      if (duplicate) return 'duplicate'
      return updated && updated.changes ? 'changed' : 'denied'
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  startPasswordReset(email: string) {
    const token = randomBytes(24).toString('base64url')
    const now = Date.now()
    const row = this.db.prepare(`
      INSERT INTO password_resets(account, digest, expires)
      SELECT accounts.id, ?, ? FROM account_emails JOIN accounts ON account_emails.account = accounts.id
      WHERE email = ? AND verified = 1 AND role <> 'guest' AND ${hasCredentials} AND NOT (${activeBan})
      ON CONFLICT(account) DO UPDATE SET digest = excluded.digest, expires = excluded.expires
      RETURNING account
    `).get(tokenHash(token), now + 30 * 60_000, email, now)
    if (typeof row?.account === 'string') return { id: row.account, token }
  }

  discardPasswordReset(id: string, token: string) {
    this.db.prepare('DELETE FROM password_resets WHERE account = ? AND digest = ?').run(id, tokenHash(token))
  }

  async resetPassword(email: string, token: string, replacement: string) {
    const record = await derivePasswordRecord(replacement)
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare(`
        UPDATE accounts SET password = ?
        WHERE role <> 'guest' AND NOT (${activeBan}) AND id = (
          SELECT account_emails.account FROM account_emails JOIN password_resets USING (account)
          WHERE email = ? AND verified = 1 AND digest = ? AND expires > ?
        ) RETURNING id
      `).get(record, now, email, tokenHash(token), now)
      const id = typeof row?.id === 'string' ? row.id : undefined
      if (id) {
        this.revokePasswordCredentials(id)
        this.audit(id, 'account-password-reset', id)
      }
      this.db.exec('COMMIT')
      return id
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private revokePasswordCredentials(id: string) {
    this.db.prepare('DELETE FROM web_sessions WHERE user = ?').run(id)
    this.db.prepare('DELETE FROM password_resets WHERE account = ?').run(id)
  }

  changeRole(id: string, role: Role) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const account = this.db.prepare(`SELECT role FROM accounts
        WHERE id = ? AND ${hasCredentials} AND NOT (${activeBan})`).get(id, Date.now())
      if (account && account.role !== role) {
        this.db.prepare('UPDATE accounts SET role = ? WHERE id = ?').run(role, id)
        this.db.prepare('DELETE FROM web_sessions WHERE user = ?').run(id)
      }
      this.db.exec('COMMIT')
      return Boolean(account)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  removeAccount(id: string) {
    this.stats.flushOnline()
    return this.db.prepare("DELETE FROM accounts WHERE id = ? AND role <> 'admin'").run(id).changes > 0
  }

  accountExists(username: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username))
  }

  async login(username: string, password: string): Promise<User | null> {
    const lookup = this.db.prepare('SELECT id, username, password FROM accounts WHERE username = ?')
    const account = lookup.get(username) ?? lookup.get(username.toLowerCase())
    const record = typeof account?.password === 'string' ? account.password : dummyPasswordRecord
    const match = await matchesPassword(password, record)
    if (!match || typeof account?.id !== 'string' || typeof account.username !== 'string' || typeof account.password !== 'string') return null
    const id = account.id
    const currentUsername = account.username
    const lookupCurrent = this.db.prepare(`
      SELECT accounts.id, accounts.name, accounts.role,
        (${activeBan}) AS banned, accounts.banExpiresAt, accounts.banReason,
        coalesce(account_profiles.avatarEmoji, '🐱') AS avatarEmoji,
        coalesce(account_profiles.avatarColor, '#3b82f6') AS avatarColor,
        coalesce(account_profiles.favoriteBrush, 'round') AS favoriteBrush,
        coalesce(account_profiles.showOnline, 1) AS showOnline
      FROM accounts
      LEFT JOIN account_profiles ON accounts.id = account_profiles.account
      WHERE accounts.id = ? AND accounts.password = ? AND accounts.username = ?
    `)
    // 密码校验期间凭据或封禁状态可能发生变化，使用当前记录判断能否登录。
    const readCurrent = (expected: string) => {
      const row = lookupCurrent.get(Date.now(), id, expected, currentUsername)
      if (row?.banned) throw new AccountBannedError({
        expiresAt: row.banExpiresAt === null ? null : Number(row.banExpiresAt),
        reason: String(row.banReason ?? ''),
      })
      return row
    }
    let current = readCurrent(record)
    if (!current) return null
    if (record.startsWith('dart-sha256:')) {
      const expected = await derivePasswordRecord(password)
      const upgraded = this.db.prepare(`UPDATE accounts SET password = ?
        WHERE id = ? AND password = ? AND username = ? AND NOT (${activeBan})`).run(expected, id, record, currentUsername, Date.now())
      if (!upgraded.changes) {
        readCurrent(record)
        return null
      }
      current = readCurrent(expected)
      if (!current) return null
    }
    this.db.prepare('UPDATE accounts SET lastLoginAt = ? WHERE id = ?').run(Date.now(), id)
    return mapUser(current)
  }

  session(user: string) {
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    const added = this.db.prepare(`INSERT INTO web_sessions(digest, user, expires)
      SELECT ?, id, ? FROM accounts WHERE id = ? AND NOT (${activeBan})`).run(tokenHash(token), now + sessionLifetime, user, now)
    if (!added.changes) return null
    return { token, maxAge: sessionLifetime }
  }

  authenticate(token?: string) {
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return
    const now = Date.now()
    const row = this.db.prepare(`
      SELECT accounts.id, accounts.name, accounts.role,
        coalesce(accounts.guestLastActivityAt, accounts.lastLoginAt, accounts.createdAt, 0) AS guestActivity,
        accounts.username IS NULL AND accounts.password IS NULL AS ephemeral,
        coalesce(account_profiles.avatarEmoji, '🐱') AS avatarEmoji,
        coalesce(account_profiles.avatarColor, '#3b82f6') AS avatarColor,
        coalesce(account_profiles.favoriteBrush, 'round') AS favoriteBrush,
        coalesce(account_profiles.showOnline, 1) AS showOnline
      FROM accounts
      JOIN web_sessions ON accounts.id = web_sessions.user
      LEFT JOIN account_profiles ON accounts.id = account_profiles.account
      WHERE web_sessions.digest = ? AND web_sessions.expires > ? AND NOT (${activeBan})
    `).get(tokenHash(token), now, now) as Record<string, unknown> | undefined
    if (!row) return
    if (row.role === 'guest' && row.ephemeral && Number(row.guestActivity) <= now - guestActivityInterval) {
      this.db.prepare("UPDATE accounts SET guestLastActivityAt = ? WHERE id = ? AND role = 'guest'").run(now, String(row.id))
    }
    return mapUser(row)
  }

  isSessionActive(token?: string) {
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return false
    const now = Date.now()
    return Boolean(this.db.prepare(`
      SELECT 1 FROM web_sessions
      JOIN accounts ON accounts.id = web_sessions.user
      WHERE web_sessions.digest = ? AND web_sessions.expires > ? AND NOT (${activeBan})
      LIMIT 1
    `).get(tokenHash(token), now, now))
  }

  pruneExpired(now = Date.now(), batchSize = 500, protectedGuests: Iterable<string> = []) {
    const limit = Math.max(1, Math.min(500, Math.trunc(batchSize)))
    const sessions = Number(this.db.prepare(`
      DELETE FROM web_sessions WHERE digest IN (
        SELECT digest FROM web_sessions WHERE expires <= ? LIMIT ?
      )
    `).run(now, limit).changes)
    const verifications = Number(this.db.prepare(`
      DELETE FROM email_verifications WHERE account IN (
        SELECT account FROM email_verifications WHERE expires <= ? LIMIT ?
      )
    `).run(now, limit).changes)
    this.db.prepare(`DELETE FROM password_resets WHERE account IN (
      SELECT account FROM password_resets WHERE expires <= ? LIMIT ?
    )`).run(now, limit)
    const settings = this.serviceSettings()
    const guests = settings.guestCleanupEnabled ? this.pruneGuestAccounts(now, settings.guestRetentionDays, limit, protectedGuests) : 0
    return { sessions, verifications, guests }
  }

  private pruneGuestAccounts(now: number, days: number, limit: number, protectedGuests: Iterable<string>) {
    const protectedIds = JSON.stringify([...new Set(protectedGuests)])
    return this.withTransaction(true, () => {
      // 房间席位包含正在重连的游客。续记活动时间，避免刚退出画室就到期。
      this.db.prepare(`
        UPDATE accounts SET guestLastActivityAt = ?
        WHERE role = 'guest' AND username IS NULL AND password IS NULL AND id IN (SELECT value FROM json_each(?))
          AND coalesce(guestLastActivityAt, lastLoginAt, createdAt, 0) <= ?
      `).run(now, protectedIds, now - guestActivityInterval)
      const rows = this.db.prepare(`
        SELECT id FROM accounts
        WHERE role = 'guest' AND username IS NULL AND password IS NULL
          AND coalesce(guestLastActivityAt + ?, lastLoginAt, createdAt, 0) <= ?
          AND id NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM web_sessions WHERE user = accounts.id AND expires > ?)
          AND NOT EXISTS (SELECT 1 FROM web_reviews WHERE authorId = accounts.id)
          AND NOT EXISTS (
            SELECT 1 FROM review_access access JOIN web_reviews review ON review.id = access.review
            WHERE access.user = accounts.id AND review.authorId IS NULL AND review.author = accounts.name
          )
          AND NOT EXISTS (SELECT 1 FROM cloud_drafts WHERE owner = accounts.id)
          AND NOT EXISTS (SELECT 1 FROM review_favorites WHERE user = accounts.id)
          AND NOT EXISTS (SELECT 1 FROM minigame_replay_access WHERE account = accounts.id AND favorite = 1)
        ORDER BY coalesce(guestLastActivityAt, lastLoginAt, createdAt, 0), id
        LIMIT ?
      `).all(guestActivityInterval, now - days * statsDayMs, protectedIds, now, limit)
      if (!rows.length) return 0
      const ids = rows.map(row => String(row.id))
      const holders = ids.map(() => '?').join(',')
      this.db.prepare(`
        UPDATE web_reviews SET likes = max(0, likes - (
          SELECT count(*) FROM review_likes WHERE review = web_reviews.id AND user IN (${holders})
        ))
        WHERE id IN (SELECT review FROM review_likes WHERE user IN (${holders}))
      `).run(...ids, ...ids)
      this.db.prepare(`DELETE FROM review_access WHERE user IN (${holders})`).run(...ids)
      const deleted = Number(this.db.prepare(`DELETE FROM accounts WHERE id IN (${holders})`).run(...ids).changes)
      this.audit('system', 'guest-cleanup', String(deleted))
      return deleted
    })
  }

  logout(token?: string) {
    if (token && /^[a-zA-Z0-9_-]{43}$/.test(token)) {
      const digest = tokenHash(token)
      const now = Date.now()
      this.db.prepare(`
        UPDATE accounts SET guestLastActivityAt = ?
        WHERE role = 'guest' AND username IS NULL AND password IS NULL
          AND id IN (SELECT user FROM web_sessions WHERE digest = ? AND expires > ?)
      `).run(now, digest, now)
      this.db.prepare('DELETE FROM web_sessions WHERE digest = ?').run(digest)
    }
  }

  private migrateStorage() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const columns = this.db.prepare('PRAGMA table_info(custom_words)').all()
      if (!columns.some(column => column.name === 'aliases')) {
        this.db.exec("ALTER TABLE custom_words ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'")
      }
      const reviewColumns = this.db.prepare('PRAGMA table_info(web_reviews)').all()
      if (!reviewColumns.some(column => column.name === 'mode')) {
        this.db.exec("ALTER TABLE web_reviews ADD COLUMN mode TEXT NOT NULL DEFAULT 'multiplayer'")
      }
      if (!reviewColumns.some(column => column.name === 'author')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN author TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'roomCode')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN roomCode TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'submissionReason')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN submissionReason TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'submitted')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN submitted INTEGER NOT NULL DEFAULT 0')
      }
      if (!reviewColumns.some(column => column.name === 'likes')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN likes INTEGER NOT NULL DEFAULT 0')
      }
      if (!reviewColumns.some(column => column.name === 'views')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN views INTEGER NOT NULL DEFAULT 0')
      }
      if (!reviewColumns.some(column => column.name === 'tags')) {
        this.db.exec("ALTER TABLE web_reviews ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")
      }
      if (!reviewColumns.some(column => column.name === 'authorId')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN authorId TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'activityId')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN activityId INTEGER REFERENCES drawing_activities(id)')
      }
      if (!reviewColumns.some(column => column.name === 'activityAward')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN activityAward TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'pngDownloads')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN pngDownloads INTEGER NOT NULL DEFAULT 0')
      }
      if (!reviewColumns.some(column => column.name === 'pdfDownloads')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN pdfDownloads INTEGER NOT NULL DEFAULT 0')
      }
      if (!reviewColumns.some(column => column.name === 'body')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN body TEXT')
      }
      if (!reviewColumns.some(column => column.name === 'publishedAt')) {
        this.db.exec('ALTER TABLE web_reviews ADD COLUMN publishedAt INTEGER')
        this.db.exec('UPDATE web_reviews SET publishedAt = createdAt WHERE featured = 1')
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS review_images (
        review INTEGER PRIMARY KEY REFERENCES web_reviews(id) ON DELETE CASCADE,
        image BLOB NOT NULL,
        thumbnail BLOB NOT NULL
      )`)
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_featured_published ON web_reviews(featured, publishedAt DESC, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_author_id ON web_reviews(authorId)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_featured_id ON web_reviews(featured, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_featured_created_at ON web_reviews(featured, createdAt)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_activity_featured ON web_reviews(activityId, featured, id DESC) WHERE activityId IS NOT NULL')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_featured_likes ON web_reviews(featured, likes DESC, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_featured_views ON web_reviews(featured, views DESC, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_submitted_featured_id ON web_reviews(submitted, featured, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_mode_trim ON web_reviews(mode, featured, submitted, id DESC)')
      this.db.exec('CREATE INDEX IF NOT EXISTS web_reviews_history_expiry ON web_reviews(createdAt, id) WHERE featured = 0 AND submitted = 0')
      const logColumns = this.db.prepare('PRAGMA table_info(match_logs)').all()
      if (!logColumns.some(column => column.name === 'winner')) {
        this.db.exec('ALTER TABLE match_logs ADD COLUMN winner TEXT')
      }
      if (!logColumns.some(column => column.name === 'roomCode')) {
        this.db.exec('ALTER TABLE match_logs ADD COLUMN roomCode TEXT')
      }
      const accountColumns = this.db.prepare('PRAGMA table_info(accounts)').all()
      if (!accountColumns.some(column => column.name === 'createdAt')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN createdAt INTEGER')
      }
      if (!accountColumns.some(column => column.name === 'lastLoginAt')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN lastLoginAt INTEGER')
      }
      if (!accountColumns.some(column => column.name === 'guestLastActivityAt')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN guestLastActivityAt INTEGER')
      }
      if (!accountColumns.some(column => column.name === 'gamesPlayed')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN gamesPlayed INTEGER NOT NULL DEFAULT 0')
      }
      if (!accountColumns.some(column => column.name === 'banExpiresAt')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN banExpiresAt INTEGER')
      }
      if (!accountColumns.some(column => column.name === 'banReason')) {
        this.db.exec('ALTER TABLE accounts ADD COLUMN banReason TEXT')
      }
      const marker = this.db.prepare("SELECT 1 FROM web_settings WHERE key = 'default_words_v1'").get()
      if (!marker) {
        const add = this.db.prepare('INSERT OR IGNORE INTO custom_words(word, category, aliases) VALUES (?, ?, ?)')
        for (const word of builtInWords) add.run(word.word, word.category, JSON.stringify(word.aliases))
        this.db.prepare("INSERT INTO web_settings VALUES ('default_words_v1', '1')").run()
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  categories() {
    const rows = this.db.prepare("SELECT DISTINCT category FROM custom_words WHERE category <> '全部' ORDER BY category").all()
    return ['全部', ...rows.map(row => String(row.category))]
  }

  words(category: string): (Word & { id: number })[] {
    const rows = category === '全部'
      ? this.db.prepare('SELECT id, word, category, aliases FROM custom_words ORDER BY category, word').all()
      : this.db.prepare('SELECT id, word, category, aliases FROM custom_words WHERE category = ? ORDER BY word').all(category)
    return rows.map(row => ({
      id: Number(row.id), word: String(row.word), category: String(row.category),
      aliases: JSON.parse(String(row.aliases)) as string[],
    }))
  }

  moveWordCategory(actor: string, source: string, target: string, mode: 'rename' | 'merge') {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const categoryExists = this.db.prepare('SELECT 1 FROM custom_words WHERE category = ? LIMIT 1')
      if (!categoryExists.get(source)) {
        this.db.exec('ROLLBACK')
        return { status: 404 as const, error: '源分类不存在' }
      }
      const targetExists = Boolean(categoryExists.get(target))
      if (targetExists !== (mode === 'merge')) {
        this.db.exec('ROLLBACK')
        return { status: 409 as const, error: targetExists ? '目标分类已存在，请选择合并' : '目标分类不存在' }
      }
      const words = Number(this.db.prepare('UPDATE custom_words SET category = ? WHERE category = ?').run(target, source).changes)
      const presets = Number(this.db.prepare(`
        UPDATE room_presets SET config = json_set(config, '$.category', ?)
        WHERE CASE WHEN json_valid(config) THEN json_extract(config, '$.category') END = ?
      `).run(target, source).changes)
      this.audit(actor, 'word-category-' + mode, source + ' → ' + target)
      this.db.exec('COMMIT')
      return { status: 200 as const, words, presets }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  presets(owner: string): RoomPreset[] {
    return this.db.prepare('SELECT id, name, config FROM room_presets WHERE owner = ? ORDER BY name, id')
      .all(owner).map(row => ({ id: String(row.id), name: String(row.name), config: JSON.parse(String(row.config)) as RoomConfig }))
  }

  addPreset(owner: string, name: string, config: RoomConfig): RoomPreset | undefined {
    const id = randomUUID()
    const result = this.db.prepare(`
      INSERT INTO room_presets(id, owner, name, config) SELECT ?, ?, ?, ?
      WHERE (SELECT count(*) FROM room_presets WHERE owner = ?) < 20
    `).run(id, owner, name, JSON.stringify(config), owner)
    if (result.changes) return { id, name, config }
  }

  updatePreset(owner: string, id: string, name: string, config: RoomConfig): RoomPreset | undefined {
    const result = this.db.prepare('UPDATE room_presets SET name = ?, config = ? WHERE id = ? AND owner = ?')
      .run(name, JSON.stringify(config), id, owner)
    if (result.changes) return { id, name, config }
  }

  removePreset(owner: string, id: string) {
    return this.db.prepare('DELETE FROM room_presets WHERE id = ? AND owner = ?').run(id, owner).changes > 0
  }

  activities(publicOnly = false): DrawingActivity[] {
    const visibility = publicOnly ? `WHERE active = 1 OR EXISTS (
      SELECT 1 FROM web_reviews WHERE activityId = drawing_activities.id AND featured = 1
    )` : ''
    return this.db.prepare(`
      SELECT id, title, description, active FROM drawing_activities
      ${visibility}
      ORDER BY active DESC, id DESC
    `).all().map(mapActivity)
  }

  homeActivities(): FeaturedActivity[] {
    const awards = new Map<number, ActivityAward[]>()
    const rows = this.db.prepare(`
      SELECT activityId, id, title, author, authorId, activityAward,
        EXISTS (SELECT 1 FROM review_images WHERE review = web_reviews.id) AS hasImage
      FROM web_reviews
      WHERE activityId IS NOT NULL AND featured = 1 AND activityAward IS NOT NULL ORDER BY id DESC
    `).all()
    for (const row of rows) {
      const activityId = Number(row.activityId)
      const entries = awards.get(activityId) ?? []
      entries.push({
        id: Number(row.id),
        title: String(row.title),
        author: row.author == null ? null : String(row.author),
        authorId: row.authorId == null ? null : String(row.authorId),
        award: String(row.activityAward),
        ...(row.hasImage ? { hasImage: true } : {}),
      })
      awards.set(activityId, entries)
    }
    return this.activities(true)
      .map(activity => ({ ...activity, awards: awards.get(activity.id) ?? [] }))
      .filter(activity => activity.active || activity.awards.length > 0)
  }

  saveActivity(activity: ActivityInput, id?: number): DrawingActivity | undefined {
    const { title, description, active } = activity
    const row = id === undefined
      ? this.db.prepare('INSERT INTO drawing_activities(title, description, active) VALUES (?, ?, ?) RETURNING id')
        .get(title, description, Number(active))
      : this.db.prepare('UPDATE drawing_activities SET title = ?, description = ?, active = ? WHERE id = ? RETURNING id')
        .get(title, description, Number(active), id)
    if (row) return { ...activity, id: Number(row.id) }
  }

  setActivityAward(id: number, award: string | null) {
    return this.db.prepare(`
      UPDATE web_reviews SET activityAward = ?
      WHERE id = ? AND activityId IS NOT NULL AND featured = 1
    `).run(award, id).changes > 0
  }

  saveReview(title: string, answer: string | null, marks: Mark[], users: Iterable<string>,
    { mode = 'multiplayer', author = null, authorId = null, roomCode = null, submissionReason = null, submitted = 0, tags = [], activityId = null, body = null, image }:
      { mode?: ReviewMode; author?: string | null; authorId?: string | null; roomCode?: string | null; submissionReason?: string | null; submitted?: number; tags?: string[]; activityId?: number | null; body?: string | null; image?: ReviewImage } = {},
  ) {
    if (!marks.length && !image) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const createdAt = Date.now()
      const cleanTags = JSON.stringify(tags)
      const activity = activityId === null ? undefined : this.db.prepare('SELECT title FROM drawing_activities WHERE id = ? AND active = 1').get(activityId)
      if (activityId !== null && !activity) throw new InactiveActivityError()
      const result = this.db.prepare(
        'INSERT INTO web_reviews(title, answer, marks, createdAt, mode, author, authorId, roomCode, submissionReason, submitted, tags, activityId, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(title, answer, JSON.stringify(marks), createdAt, mode, author, authorId, roomCode, submissionReason, submitted, cleanTags, activityId, body)
      if (image) {
        this.db.prepare('INSERT INTO review_images(review, image, thumbnail) VALUES (?, ?, ?)')
          .run(result.lastInsertRowid, image.image, image.thumbnail)
      }
      const addAccess = this.db.prepare('INSERT INTO review_access VALUES (?, ?)')
      for (const user of new Set(users)) addAccess.run(result.lastInsertRowid, user)
      this.db.exec('COMMIT')
      return {
        id: Number(result.lastInsertRowid),
        title,
        ...(body ? { body } : {}),
        ...(image ? { hasImage: true } : {}),
        answer,
        createdAt,
        featured: 0,
        mode,
        author,
        authorId,
        roomCode,
        markCount: marks.length,
        likes: 0,
        views: 0,
        pngDownloads: 0,
        pdfDownloads: 0,
        activityId,
        activityTitle: activity ? String(activity.title) : null,
        activityAward: null,
        tags,
        submitted,
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private deleteUnpinnedReviews(condition: string, bindings: SQLInputValue[] = []) {
    const targets = `SELECT id FROM web_reviews WHERE ${reviewUnpinned} AND (${condition})`
    // 兼容仍需手动维护关联表的旧数据库。
    this.db.prepare(`DELETE FROM review_likes WHERE review IN (${targets})`).run(...bindings)
    this.db.prepare(`DELETE FROM review_access WHERE review IN (${targets})`).run(...bindings)
    return Number(this.db.prepare(`DELETE FROM web_reviews WHERE id IN (${targets})`).run(...bindings).changes)
  }

  private pruneReviewHistoryRows(now: number, days: number) {
    const createdBefore = now - days * statsDayMs
    const reviews = this.deleteUnpinnedReviews(`id IN (
      SELECT id FROM web_reviews WHERE featured = 0 AND submitted = 0 AND createdAt <= ? AND ${reviewUnpinned}
      ORDER BY createdAt, id LIMIT 500
    )`, [createdBefore])
    return reviews + this.minigameReplays.prune(createdBefore)
  }

  pruneReviewHistory(now = Date.now()) {
    this.stats.games.backfill()
    return this.withTransaction(true, () => this.pruneReviewHistoryRows(now, this.serviceSettings().historyRetentionDays))
  }

  private buildReviewWhere(
    user: string | undefined,
    before: number,
    featured: boolean,
    options: ReviewFilters,
    includeBefore: boolean,
  ) {
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    if (includeBefore && before < Number.MAX_SAFE_INTEGER) {
      conditions.push('web_reviews.id < ?')
      params.push(before)
    }
    if (options.history) {
      conditions.push(user ? reviewHistoryAccess : '0 = 1')
      if (user) params.push(user, user)
      if (options.favoriteOnly) {
        conditions.push('EXISTS (SELECT 1 FROM review_favorites WHERE review = web_reviews.id AND user = ?)')
        params.push(user ?? '')
      }
      if (options.mode) {
        conditions.push('web_reviews.mode = ?')
        params.push(options.mode)
      }
    } else if (options.mine) {
      if (!user) {
        conditions.push('0 = 1')
      } else {
        conditions.push(`(
          web_reviews.authorId = ?
          OR (
            web_reviews.authorId IS NULL
            AND EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?)
            AND (
              (web_reviews.featured = 1 AND web_reviews.author = (SELECT name FROM accounts WHERE id = ?))
              OR (web_reviews.featured = 0 AND (web_reviews.mode = 'solo' OR web_reviews.submitted = 1))
            )
          )
        )`)
        params.push(user, user, user)
      }
      if (featured || options.mineStatus === 'featured') {
        conditions.push('web_reviews.featured = 1')
      }
      if (options.mineStatus === 'saved' || options.mineStatus === 'pending') {
        conditions.push('web_reviews.featured = 0 AND web_reviews.submitted = ?')
        params.push(Number(options.mineStatus === 'pending'))
      }
      if (user && options.categoryId) {
        const ownCategory = 'owner = ? AND review = web_reviews.id'
        if (options.categoryId === 'uncategorized') {
          conditions.push(`NOT EXISTS (SELECT 1 FROM personal_review_categories WHERE ${ownCategory})`)
          params.push(user)
        } else {
          conditions.push(`EXISTS (SELECT 1 FROM personal_review_categories WHERE ${ownCategory} AND category = ?)`)
          params.push(user, options.categoryId)
        }
      }
    } else if (featured) {
      conditions.push('web_reviews.featured = 1')
    } else {
      conditions.push('(web_reviews.featured = 1 OR EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?))')
      params.push(user ?? '')
    }
    if (options.authorId) {
      conditions.push('(web_reviews.authorId = ? OR (web_reviews.authorId IS NULL AND web_reviews.author = (SELECT name FROM accounts WHERE id = ?)))')
      params.push(options.authorId, options.authorId)
    }
    if (options.tag && options.tag !== '全部') {
      conditions.push("json_valid(web_reviews.tags) = 1 AND EXISTS (SELECT 1 FROM json_each(web_reviews.tags) WHERE value = ?)")
      params.push(options.tag)
    }
    if (options.createdSince !== undefined) {
      conditions.push('web_reviews.createdAt >= ?')
      params.push(options.createdSince)
    }
    if (options.publishedSince !== undefined) {
      conditions.push(`${reviewPublicationTime} >= ?`)
      params.push(options.publishedSince)
    }
    if (options.activityId !== undefined) {
      conditions.push('web_reviews.activityId = ?')
      params.push(options.activityId)
    }
    const keyword = options.q?.trim()
    if (keyword) {
      const pattern = `%${escapeLike(keyword)}%`
      const matches = ["web_reviews.title LIKE ? ESCAPE '\\'", "coalesce(web_reviews.answer, '') LIKE ? ESCAPE '\\'"]
      if (options.searchFields !== 'title-answer') matches.push("coalesce(web_reviews.author, '') LIKE ? ESCAPE '\\'")
      conditions.push(`(${matches.join(' OR ')})`)
      params.push(...matches.map(() => pattern))
    }
    return {
      whereClause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
      params,
    }
  }

  private queryReviews(
    user: string | undefined,
    before: number,
    featured: boolean,
    options: ReviewOptions,
    limit: number,
  ): ReviewSummary[] {
    const latestPublished = `${reviewPublicationTime} DESC, web_reviews.id DESC`
    const orders = {
      latest: 'web_reviews.id DESC',
      likes: 'web_reviews.likes DESC, web_reviews.id DESC',
      views: 'web_reviews.views DESC, web_reviews.id DESC',
      published: latestPublished,
      recommended: `(4 * max(0, 30 - (unixepoch('now') - ${reviewPublicationTime} / 1000.0) / 86400.0)
        + 6 * min(web_reviews.likes, 80) + 0.15 * min(web_reviews.views, 300)) DESC, ${latestPublished}`,
    }
    const orderBy = options.history ? 'favorite DESC, web_reviews.id DESC' : orders[options.sort ?? 'latest']
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const { whereClause, params } = this.buildReviewWhere(user, before, featured, options, true)
    const viewer = options.viewerId ?? user ?? ''
    const includeFavorite = options.history || options.mine
    const rows = this.db.prepare(`
      SELECT web_reviews.id, web_reviews.title, web_reviews.answer, web_reviews.createdAt,
        web_reviews.featured, web_reviews.mode, web_reviews.author, web_reviews.authorId,
        web_reviews.roomCode, web_reviews.likes, web_reviews.views, web_reviews.tags,
        web_reviews.submitted, web_reviews.submissionReason, web_reviews.body, web_reviews.publishedAt,
        EXISTS (SELECT 1 FROM review_images WHERE review = web_reviews.id) AS hasImage,
        web_reviews.pngDownloads, web_reviews.pdfDownloads, web_reviews.activityId, web_reviews.activityAward,
        (SELECT title FROM drawing_activities WHERE id = web_reviews.activityId) AS activityTitle,
        CASE WHEN json_valid(web_reviews.marks) = 1 THEN json_array_length(web_reviews.marks) ELSE 0 END AS markCount,
        EXISTS (SELECT 1 FROM review_likes WHERE review = web_reviews.id AND user = ?) AS liked,
        EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?) AS hasAccess,
        EXISTS (SELECT 1 FROM accounts WHERE id = ? AND role = 'admin') AS isAdmin
        ${options.mine ? ', (SELECT category FROM personal_review_categories WHERE owner = ? AND review = web_reviews.id) AS categoryId' : ''}
        ${includeFavorite ? ', EXISTS (SELECT 1 FROM review_favorites WHERE review = web_reviews.id AND user = ?) AS favorite' : ''}
      FROM web_reviews
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(viewer, viewer, viewer, ...(options.mine ? [user ?? ''] : []), ...(includeFavorite ? [user ?? ''] : []),
      ...params, limit, offset) as Record<string, unknown>[]
    return rows.map(row => {
      const canSeeReason = Boolean(options.mine) && (
        Boolean(row.isAdmin) ||
        (Boolean(viewer) && (
          row.authorId != null
            ? String(row.authorId) === viewer
            : Boolean(row.hasAccess)
        ))
      )
      return {
        id: Number(row.id),
        title: String(row.title),
        answer: row.answer == null ? null : String(row.answer),
        createdAt: Number(row.createdAt),
        featured: Number(row.featured),
        mode: String(row.mode) as ReviewMode,
        author: row.author == null ? null : String(row.author),
        authorId: row.authorId == null ? null : String(row.authorId),
        roomCode: row.roomCode == null ? null : String(row.roomCode),
        markCount: Number(row.markCount ?? 0),
        likes: Number(row.likes ?? 0),
        views: Number(row.views ?? 0),
        tags: parseTags(row.tags),
        liked: Boolean(row.liked),
        ...mapReviewExtras(row),
        ...mapReviewPost(row),
        ...(includeFavorite ? { favorite: Boolean(row.favorite) } : {}),
        ...(options.mine ? {
          categoryId: row.categoryId == null ? null : String(row.categoryId),
          submitted: Number(row.submitted ?? 0),
          ...(canSeeReason ? { submissionReason: row.submissionReason == null ? null : String(row.submissionReason) } : {}),
        } : {}),
      }
    })
  }

  categorizeReviews(owner: string, ids: number[], categoryId: string | null) {
    const { whereClause, params } = this.buildReviewWhere(owner, Number.MAX_SAFE_INTEGER, false, { mine: true }, false)
    const accessible = this.db.prepare(`SELECT 1 FROM web_reviews ${whereClause} AND web_reviews.id = ?`)
    this.drafts.setReviewCategories(owner, ids, categoryId, id => Boolean(accessible.get(...params, id)))
  }

  reviews(user: string | undefined, before: number, featured: boolean,
    options: ReviewOptions = {},
  ): Review[] {
    const limit = Math.min(60, Math.max(1, Math.trunc(options.limit ?? 24)))
    return this.queryReviews(user, before, featured, options, limit)
  }

  reviewsPage(user: string | undefined, before: number, featured: boolean,
    options: ReviewOptions = {},
  ) {
    const limit = Math.min(60, Math.max(1, Math.trunc(options.limit ?? 24)))
    const fetched = this.queryReviews(user, before, featured, options, limit + 1)
    const total = this.reviewCount(user, featured, options)
    return {
      reviews: fetched.slice(0, limit),
      total,
      hasMore: fetched.length > limit,
    }
  }

  setReviewFavorite(id: number, user: string, favorite: boolean) {
    return this.withTransaction(true, () => {
      const accessible = this.db.prepare(`SELECT 1 FROM web_reviews WHERE id = ? AND ${reviewHistoryAccess}`)
        .get(id, user, user)
      if (!accessible) return
      if (favorite) this.db.prepare('INSERT OR IGNORE INTO review_favorites (review, user) VALUES (?, ?)').run(id, user)
      else this.db.prepare('DELETE FROM review_favorites WHERE review = ? AND user = ?').run(id, user)
      return favorite
    })
  }

  incrementReviewViews(id: number) {
    this.db.prepare('UPDATE web_reviews SET views = views + 1 WHERE id = ?').run(id)
  }

  recordReviewDownload(id: number, format: ReviewDownloadFormat, user?: User): ReviewDownloads | undefined {
    const column = format === 'png' ? 'pngDownloads' : 'pdfDownloads'
    const viewer = user?.id ?? ''
    const row = this.db.prepare(`
      UPDATE web_reviews SET ${column} = ${column} + 1
      WHERE id = ? AND ${reviewAccess}
      RETURNING pngDownloads, pdfDownloads
    `).get(id, Number(user?.role === 'admin'), viewer, viewer)
    if (row) return { pngDownloads: Number(row.pngDownloads), pdfDownloads: Number(row.pdfDownloads) }
  }

  toggleReviewLike(reviewId: number, accountId: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const exists = this.db.prepare('SELECT 1 FROM review_likes WHERE review = ? AND user = ?').get(reviewId, accountId)
      if (exists) {
        this.db.prepare('DELETE FROM review_likes WHERE review = ? AND user = ?').run(reviewId, accountId)
        this.db.prepare('UPDATE web_reviews SET likes = max(0, likes - 1) WHERE id = ?').run(reviewId)
      } else {
        this.db.prepare('INSERT INTO review_likes(review, user, createdAt) VALUES (?, ?, ?)').run(reviewId, accountId, Date.now())
        this.db.prepare('UPDATE web_reviews SET likes = likes + 1 WHERE id = ?').run(reviewId)
      }
      const row = this.db.prepare('SELECT likes FROM web_reviews WHERE id = ?').get(reviewId) as { likes?: number } | undefined
      this.db.exec('COMMIT')
      return { likes: Number(row?.likes ?? 0), liked: !exists }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getProfile(accountId: string, viewerId = ''): PublicProfile | null {
    const row = this.db.prepare(`
      SELECT accounts.id, accounts.name, accounts.role, accounts.gamesPlayed, accounts.createdAt,
        coalesce(rankings.score, 0) AS score, coalesce(rankings.flowers, 0) AS flowers,
        coalesce(account_profiles.bio, '') AS bio,
        coalesce(account_profiles.avatarEmoji, '🐱') AS avatarEmoji,
        coalesce(account_profiles.avatarColor, '#3b82f6') AS avatarColor,
        coalesce(account_profiles.favoriteBrush, 'round') AS favoriteBrush,
        coalesce(account_profiles.website, '') AS website,
        coalesce(account_profiles.showOnline, 1) AS showOnline,
        (
          SELECT count(*) FROM web_reviews
          WHERE featured = 1 AND (authorId = accounts.id OR (authorId IS NULL AND author = accounts.name))
        ) AS featuredCount
      FROM accounts
      LEFT JOIN rankings ON accounts.id = rankings.account
      LEFT JOIN account_profiles ON accounts.id = account_profiles.account
      WHERE accounts.id = ?
    `).get(accountId) as Record<string, unknown> | undefined
    if (!row) return null
    const featuredWorks = this.reviews(undefined, Number.MAX_SAFE_INTEGER, true, {
      authorId: accountId,
      limit: 24,
      viewerId,
    })
    return {
      id: String(row.id),
      name: String(row.name),
      role: String(row.role) as Role,
      bio: String(row.bio ?? ''),
      avatarEmoji: String(row.avatarEmoji ?? '🐱'),
      avatarColor: String(row.avatarColor ?? '#3b82f6'),
      favoriteBrush: String(row.favoriteBrush ?? 'round'),
      website: sanitizeWebsite(row.website),
      showOnline: Boolean(row.showOnline),
      score: Number(row.score ?? 0),
      flowers: Number(row.flowers ?? 0),
      gamesPlayed: Number(row.gamesPlayed ?? 0),
      featuredCount: Number(row.featuredCount ?? 0),
      createdAt: row.createdAt == null ? null : Number(row.createdAt),
      featuredWorks,
    }
  }

  updateProfile(accountId: string, patch: {
    name?: string; bio?: string; avatarEmoji?: string; avatarColor?: string;
    favoriteBrush?: string; website?: string; showOnline?: boolean;
  }) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (patch.name) {
        this.db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(patch.name, accountId)
      }
      const existing = this.getProfile(accountId, accountId)
      if (!existing) { this.db.exec('ROLLBACK'); return null }
      this.db.prepare(`
        INSERT INTO account_profiles(account, bio, avatarEmoji, avatarColor, favoriteBrush, website, showOnline, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET
          bio = excluded.bio, avatarEmoji = excluded.avatarEmoji, avatarColor = excluded.avatarColor,
          favoriteBrush = excluded.favoriteBrush, website = excluded.website,
          showOnline = excluded.showOnline, updatedAt = excluded.updatedAt
      `).run(
        accountId,
        patch.bio ?? existing.bio,
        patch.avatarEmoji ?? existing.avatarEmoji,
        patch.avatarColor ?? existing.avatarColor,
        patch.favoriteBrush ?? existing.favoriteBrush,
        patch.website ?? existing.website,
        Number(patch.showOnline ?? existing.showOnline),
        Date.now(),
      )
      this.db.exec('COMMIT')
      return this.getProfile(accountId, accountId)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  reviewCount(
    user: string | undefined,
    featured: boolean,
    options: ReviewFilters = {},
  ) {
    const { whereClause, params } = this.buildReviewWhere(user, Number.MAX_SAFE_INTEGER, featured, options, false)
    return Number(this.db.prepare(`SELECT count(*) AS count FROM web_reviews ${whereClause}`).get(...params)?.count ?? 0)
  }

  logMatch(title: string, players: number, rounds: number, roomCode: string, winner: string | null) {
    this.db.prepare('INSERT INTO match_logs(title, players, completedRounds, createdAt, roomCode, winner) VALUES (?, ?, ?, ?, ?, ?)')
      .run(title, players, rounds, Date.now(), roomCode, winner)
    this.db.exec('DELETE FROM match_logs WHERE id IN (SELECT id FROM match_logs ORDER BY id DESC LIMIT -1 OFFSET 2000)')
  }

  review(id: number, user?: User): ReviewDetail | undefined {
    const viewer = user?.id ?? ''
    const row = this.db.prepare(`
      SELECT id, title, answer, createdAt, featured, mode, author, authorId, roomCode,
        submitted, submissionReason, likes, views, tags, marks, body, publishedAt,
        EXISTS (SELECT 1 FROM review_images WHERE review = web_reviews.id) AS hasImage,
        pngDownloads, pdfDownloads, activityId, activityAward,
        (SELECT title FROM drawing_activities WHERE id = web_reviews.activityId) AS activityTitle,
        EXISTS (SELECT 1 FROM review_likes WHERE review = web_reviews.id AND user = ?) AS liked,
        EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?) AS hasAccess
      FROM web_reviews
      WHERE id = ? AND ${reviewAccess}
    `).get(viewer, viewer, id, Number(user?.role === 'admin'), viewer, viewer) as Record<string, unknown> | undefined
    if (!row) return
    const isOwnerOrAdmin = user?.role === 'admin' || Boolean(
      user && (row.authorId === user.id || (row.authorId == null && row.author === user.name && Boolean(row.hasAccess))),
    )
    return {
      id: Number(row.id),
      title: String(row.title),
      answer: row.answer == null ? null : String(row.answer),
      createdAt: Number(row.createdAt),
      featured: Number(row.featured),
      mode: String(row.mode) as ReviewMode,
      author: row.author == null ? null : String(row.author),
      authorId: row.authorId == null ? null : String(row.authorId),
      roomCode: row.roomCode == null ? null : String(row.roomCode),
      marks: JSON.parse(String(row.marks)) as Mark[],
      likes: Number(row.likes ?? 0),
      views: Number(row.views ?? 0),
      tags: parseTags(row.tags),
      liked: Boolean(row.liked),
      ...mapReviewExtras(row),
      ...mapReviewPost(row),
      submitted: Number(row.submitted ?? 0),
      ...(isOwnerOrAdmin ? { submissionReason: row.submissionReason == null ? null : String(row.submissionReason) } : {}),
    }
  }

  reviewImage(id: number, thumbnail: boolean, user?: User) {
    const viewer = user?.id ?? ''
    const column = thumbnail ? 'thumbnail' : 'image'
    const row = this.db.prepare(`
      SELECT review_images.${column} AS data FROM review_images JOIN web_reviews ON web_reviews.id = review_images.review
      WHERE web_reviews.id = ? AND ${reviewAccess}
    `).get(id, Number(user?.role === 'admin'), viewer, viewer)
    return row?.data instanceof Uint8Array ? row.data : undefined
  }

  serviceSettings(): ServiceSettings {
    const row = this.db.prepare("SELECT value FROM web_settings WHERE key = 'service'").get()
    return row ? { ...defaultSettings, ...JSON.parse(String(row.value)) } : { ...defaultSettings }
  }

  saveServiceSettings(settings: ServiceSettings) {
    this.stats.games.backfill()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("INSERT INTO web_settings VALUES ('service', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(settings))
      this.pruneReviewHistoryRows(Date.now(), settings.historyRetentionDays)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  announcement() {
    return String(this.db.prepare("SELECT value FROM web_settings WHERE key = 'announcement'").get()?.value ?? '')
  }

  setAnnouncement(value: string) {
    this.db.prepare("INSERT INTO web_settings VALUES ('announcement', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value)
  }

  recordRanking(account: string, score: number, flowers: number) {
    this.db.prepare(`
      INSERT INTO rankings(account, score, flowers)
      SELECT id, ?, ? FROM accounts WHERE id = ? AND role <> 'guest' AND NOT (${activeBan})
      ON CONFLICT(account) DO UPDATE SET score = score + excluded.score, flowers = flowers + excluded.flowers
    `).run(score, flowers, account, Date.now())
  }

  leaderboard(): { score: LeaderboardEntry[]; flowers: LeaderboardEntry[] } {
    const now = Date.now()
    const entries = (column: 'score' | 'flowers'): LeaderboardEntry[] => this.db.prepare(`
      SELECT accounts.id AS id, accounts.name AS name, rankings.score AS score, rankings.flowers AS flowers,
        coalesce(account_profiles.avatarEmoji, '🐱') AS avatarEmoji,
        coalesce(account_profiles.avatarColor, '#3b82f6') AS avatarColor
      FROM rankings
      JOIN accounts ON accounts.id = rankings.account
      LEFT JOIN account_profiles ON accounts.id = account_profiles.account
      WHERE NOT (${activeBan}) AND rankings.${column} > 0
      ORDER BY rankings.${column} DESC, rankings.account ASC
      LIMIT 20
    `).all(now).map(row => ({
      id: String(row.id),
      name: String(row.name),
      score: Number(row.score ?? 0),
      flowers: Number(row.flowers ?? 0),
      avatarEmoji: String(row.avatarEmoji ?? '🐱'),
      avatarColor: String(row.avatarColor ?? '#3b82f6'),
    }))
    return { score: entries('score'), flowers: entries('flowers') }
  }

  suggestWord(answer: string, alias: string, hint: string) {
    this.db.prepare('INSERT INTO word_suggestions(answer, alias, hint, createdAt) VALUES (?, ?, ?, ?)').run(answer, alias, hint, Date.now())
    this.db.exec('DELETE FROM word_suggestions WHERE id IN (SELECT id FROM word_suggestions ORDER BY id DESC LIMIT -1 OFFSET 500)')
  }

  suggestions(before: number) {
    return this.db.prepare('SELECT id, answer, alias, hint, createdAt FROM word_suggestions WHERE id < ? ORDER BY id DESC LIMIT 50').all(before)
  }

  deleteSuggestion(id: number) {
    return this.db.prepare('DELETE FROM word_suggestions WHERE id = ?').run(id).changes > 0
  }

  reviewStats() {
    const row = this.db.prepare(`
      SELECT
        count(CASE WHEN mode = 'solo' THEN 1 END) AS solo,
        count(CASE WHEN mode <> 'solo' THEN 1 END) AS multiplayer,
        count(CASE WHEN featured = 1 THEN 1 END) AS featured
      FROM web_reviews
    `).get()!
    return { solo: Number(row.solo), multiplayer: Number(row.multiplayer), featured: Number(row.featured) }
  }

  pluginActivity() {
    return readPluginActivity(this.db)
  }

  dataStats() {
    const tables = [
      'accounts', 'web_sessions', 'web_reviews', 'cloud_drafts', 'minigame_replays', 'drawing_activities', 'custom_words',
      'word_suggestions', 'match_logs', 'room_presets', 'admin_audit', 'game_plugins', 'game_plugin_stats', 'game_plugin_runs',
      'bundled_game_plugin_settings',
    ] as const
    const bytes = [this.path, this.path + '-wal'].reduce((total, file) => total + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0)
    const counts: Record<string, number> = Object.fromEntries(tables.map(table => [table,
      Number(this.db.prepare('SELECT count(*) AS count FROM ' + table).get()?.count ?? 0),
    ]))
    const reviews = this.reviewStats()
    counts.solo_reviews = reviews.solo
    counts.multi_reviews = reviews.multiplayer
    counts.featured_reviews = reviews.featured
    return { bytes, counts }
  }

  backupDatabase(destination: string) {
    this.stats.flushForBackup()
    return backup(this.db, destination)
  }

  private describeCleanup(scope: CleanupScope): CleanupPreview {
    const counts: CleanupCounts = {
      reviews: 0, soloReviews: 0, multiplayerReviews: 0, featuredReviews: 0,
      pendingReviews: 0, reviewLikes: 0, reviewAccess: 0, reviewCategories: 0, logs: 0,
    }
    const digest = createHash('sha256').update(scope + '\n')
    const record = (row: Record<string, unknown>) => { digest.update(JSON.stringify(row) + '\n') }
    if (scope === 'logs') {
      for (const log of this.db.prepare('SELECT * FROM match_logs ORDER BY id').iterate()) {
        record(log)
        counts.logs++
      }
    } else {
      const condition = `WHERE ${reviewUnpinned}${scope === 'unfeatured' ? ' AND featured = 0' : ''}`
      const reviewRows = this.db.prepare(`
        SELECT id, mode, submitted, featured, createdAt, activityAward, likes, views, pngDownloads, pdfDownloads
        FROM web_reviews ${condition} ORDER BY id
      `).iterate()
      for (const review of reviewRows) {
        record(review)
        counts.reviews++
        if (review.mode === 'solo') counts.soloReviews++
        else counts.multiplayerReviews++
        if (review.featured) counts.featuredReviews++
        else if (review.submitted) counts.pendingReviews++
      }
      // 将关联记录计入预览，识别数量相同但记录已替换的情况。
      const linked = `WHERE review IN (SELECT id FROM web_reviews ${condition})`
      for (const [table, columns, count] of [
        ['review_likes', 'review, user', 'reviewLikes'],
        ['review_access', 'review, user', 'reviewAccess'],
        ['personal_review_categories', 'review, owner, category', 'reviewCategories'],
      ] as const) {
        digest.update(table + '\n')
        for (const row of this.db.prepare(`SELECT ${columns} FROM ${table} ${linked} ORDER BY ${columns}`).iterate()) {
          record(row)
          counts[count]++
        }
      }
    }
    return { scope, counts, revision: digest.digest('hex') }
  }

  cleanupPreview(scope: CleanupScope): CleanupPreview {
    this.db.exec('BEGIN')
    try {
      const preview = this.describeCleanup(scope)
      this.db.exec('COMMIT')
      return preview
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  runCleanup(scope: CleanupScope, revision: string, actor: string): number | null {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.describeCleanup(scope).revision !== revision) {
        this.db.exec('ROLLBACK')
        return null
      }
      let changes
      if (scope === 'logs') {
        changes = this.db.prepare('DELETE FROM match_logs').run().changes
      } else {
        changes = this.deleteUnpinnedReviews(scope === 'all' ? '1 = 1' : 'featured = 0')
      }
      this.audit(actor, 'cleanup-reviews', scope)
      this.db.exec('COMMIT')
      return Number(changes)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  deleteReview(id: number) {
    return this.withTransaction(true, () => {
      if (this.db.prepare('SELECT 1 FROM review_favorites WHERE review = ? LIMIT 1').get(id)) throw new FavoriteReviewError()
      return this.deleteUnpinnedReviews('id = ?', [id])
    })
  }

  withdrawReview(id: number, user: User) {
    return this.withTransaction(true, () => {
      const row = this.db.prepare(`
        SELECT id, featured, author, authorId, ${reviewUnpinned} AS unpinned,
          EXISTS (SELECT 1 FROM review_access WHERE review = web_reviews.id AND user = ?) AS hasAccess
        FROM web_reviews WHERE id = ?
      `).get(user.id, id) as Record<string, unknown> | undefined
      if (!row) return { ok: false as const, status: 404 as const, error: '作品不存在' }
      const isOwner = row.authorId != null
        ? String(row.authorId) === user.id
        : Boolean(row.hasAccess) && row.author === user.name
      if (!isOwner) return { ok: false as const, status: 403 as const, error: '无权删除他人作品' }
      if (Number(row.featured) !== 0) return { ok: false as const, status: 403 as const, error: '已精选作品不可删除' }
      if (!row.unpinned) return { ok: false as const, status: 409 as const, error: favoriteReviewDeleteMessage }
      this.deleteUnpinnedReviews('id = ?', [id])
      return { ok: true as const }
    })
  }

  dataSnapshot() {
    return {
      createdAt: Date.now(), announcement: this.announcement(), settings: this.serviceSettings(), leaderboard: this.leaderboard(),
      words: this.words('全部'), featured: this.reviews(undefined, Number.MAX_SAFE_INTEGER, true),
      activities: this.activities(),
      matchLogs: this.db.prepare('SELECT id, title, players, completedRounds, createdAt, winner, roomCode FROM match_logs ORDER BY id DESC LIMIT 200').all(),
      reviews: this.db.prepare('SELECT id, title, mode, featured, createdAt, author, roomCode FROM web_reviews ORDER BY id DESC LIMIT 200').all(),
    }
  }

  incrementGamesPlayed(ids: Iterable<string>) {
    const stmt = this.db.prepare('UPDATE accounts SET gamesPlayed = gamesPlayed + 1 WHERE id = ?')
    for (const id of ids) stmt.run(id)
  }

  private selectAdminUsers(now: number, orderBy: string, limit: number, offset = 0, whereClause = '', params: SQLInputValue[] = []) {
    return this.db.prepare(`
      SELECT accounts.id, accounts.name, accounts.username, accounts.role, (${activeBan}) AS banned,
        accounts.banExpiresAt, accounts.banReason,
        (${hasCredentials}) AS hasCredentials,
        accounts.createdAt, accounts.lastLoginAt, accounts.gamesPlayed,
        account_emails.email, account_emails.verified,
        coalesce(rankings.score, 0) AS score, coalesce(rankings.flowers, 0) AS flowers
      ${adminAccounts}
      LEFT JOIN rankings ON accounts.id = rankings.account
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(now, ...params, limit, offset).map(row => ({
      ...row,
      banExpiresAt: row.banned ? row.banExpiresAt : null,
      banReason: row.banned ? row.banReason : null,
    }))
  }

  adminUsers(options: AdminUserFilters = {}) {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 25)))
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const now = Date.now()
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    const keyword = options.q?.trim()
    if (keyword) {
      const pattern = `%${escapeLike(keyword)}%`
      conditions.push(`(accounts.name LIKE ? ESCAPE '\\' OR coalesce(accounts.username, '') LIKE ? ESCAPE '\\'
        OR coalesce(account_emails.email, '') LIKE ? ESCAPE '\\' OR accounts.id LIKE ? ESCAPE '\\')`)
      params.push(pattern, pattern, pattern, pattern)
    }
    if (options.role && options.role !== 'all') {
      conditions.push('accounts.role = ?')
      params.push(options.role)
    }
    if (options.ban === 'active' || options.ban === 'normal') {
      conditions.push(options.ban === 'active' ? `(${activeBan})` : `NOT (${activeBan})`)
      params.push(now)
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const orderBy = options.sort === 'login' ? 'accounts.lastLoginAt DESC, accounts.rowid DESC' : 'accounts.createdAt DESC, accounts.rowid DESC'
    const total = Number(this.db.prepare(`SELECT count(*) AS count ${adminAccounts} ${whereClause}`).get(...params)?.count ?? 0)
    return { users: this.selectAdminUsers(now, orderBy, limit, offset, whereClause, params), total }
  }

  adminOverview() {
    return {
      users: this.selectAdminUsers(Date.now(), 'accounts.rowid DESC', 500),
      reviews: this.db.prepare('SELECT id, title, answer, createdAt, featured, mode, author, roomCode, submissionReason, submitted FROM web_reviews WHERE submitted = 1 OR featured = 1 ORDER BY featured ASC, submitted DESC, id DESC LIMIT 200').all(),
      words: this.words('全部'),
    }
  }

  audit(actor: string, action: string, target: string | null) {
    this.db.prepare('INSERT INTO admin_audit(actor, action, target, createdAt) VALUES (?, ?, ?, ?)')
      .run(actor, action, target, Date.now())
  }

  setBan(id: string, banned: boolean) {
    this.setBans([id], banned ? { expiresAt: null, reason: '' } : null)
  }

  setBans(ids: readonly string[], ban: AccountBan | null) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const update = this.db.prepare(`UPDATE accounts SET banned = ?, banExpiresAt = ?, banReason = ?
        WHERE id = ? AND role <> 'admin'`)
      const revoke = this.db.prepare('DELETE FROM web_sessions WHERE user = ?')
      const changed = new Set<string>()
      for (const id of ids) {
        if (changed.has(id) || !update.run(Number(ban !== null), ban?.expiresAt ?? null, ban?.reason ?? null, id).changes) continue
        changed.add(id)
        if (ban) revoke.run(id)
      }
      this.db.exec('COMMIT')
      return changed
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  featureReview(id: number, featured: boolean) {
    return this.writeReviewBatch(featured ? 'feature' : 'unfeature', [id])
  }

  addWord(word: string, category: string, aliases: string[]) {
    return this.db.prepare(`
      INSERT INTO custom_words(word, category, aliases) SELECT ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM custom_words WHERE word = ?) OR (SELECT count(*) FROM custom_words) < ?
      ON CONFLICT(word) DO UPDATE SET category=excluded.category, aliases=excluded.aliases
    `).run(word, category, JSON.stringify(aliases), word, maxDefaultWords).changes > 0
  }

  updateWord(id: number, word: string, category: string, aliases: string[]) {
    return this.db.prepare('UPDATE custom_words SET word = ?, category = ?, aliases = ? WHERE id = ?')
      .run(word, category, JSON.stringify(aliases), id).changes > 0
  }

  removeWord(id: number) { this.db.prepare('DELETE FROM custom_words WHERE id = ?').run(id) }

  batchRemoveWords(ids: number[]) {
    const stmt = this.db.prepare('DELETE FROM custom_words WHERE id = ?')
    let removed = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of ids) removed += Number(stmt.run(id).changes)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return removed
  }

  batchAddWords(entries: { word: string; category: string; aliases: string[] }[]) {
    let added = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const entry of entries) {
        if (this.addWord(entry.word, entry.category, entry.aliases)) added++
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return added
  }

  private withTransaction<T>(write: boolean, operation: () => T): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private writeReviewBatch(operation: ReviewBatchOperation, ids: number[]) {
    if (!ids.length) return 0
    if (operation === 'delete') return this.deleteUnpinnedReviews(`id IN (${ids.map(() => '?').join(',')})`, ids)
    const statements: Record<Exclude<ReviewBatchOperation, 'delete'>, string> = {
      feature: "UPDATE web_reviews SET publishedAt = coalesce(publishedAt, unixepoch('subsec') * 1000), featured = 1 WHERE id = ?",
      unfeature: 'UPDATE web_reviews SET publishedAt = NULL, featured = 0 WHERE id = ?',
      reject: 'UPDATE web_reviews SET submitted = 0, featured = 0, publishedAt = NULL, activityAward = NULL WHERE id = ?',
    }
    const statement = this.db.prepare(statements[operation])
    let affected = 0
    for (const id of ids) {
      affected += Number(statement.run(id).changes)
    }
    return affected
  }

  batchRemoveReviews(ids: number[]) {
    return this.withTransaction(true, () => this.writeReviewBatch('delete', ids))
  }

  batchFeatureReviews(ids: number[], featured: boolean) {
    return this.withTransaction(true, () => this.writeReviewBatch(featured ? 'feature' : 'unfeature', ids))
  }

  rejectReviews(ids: number[]) {
    return this.withTransaction(true, () => this.writeReviewBatch('reject', ids))
  }

  private describeReviewBatch(actor: string, { operation, ids }: ReviewBatchRequest): ReviewBatchPreview {
    const orderedIds = [...ids].sort((a, b) => a - b)
    const digest = createHash('sha256').update(JSON.stringify([actor, operation, orderedIds]))
    const record = (row: unknown) => { digest.update('\n' + JSON.stringify(row)) }
    const counts = { affected: 0, reviewLikes: 0, reviewAccess: 0, reviewCategories: 0 }
    const review = this.db.prepare(`
      SELECT title, createdAt, authorId, submitted, featured, activityId, activityAward
        ${operation === 'delete' ? `, ${reviewUnpinned} AS unpinned` : ''}
      FROM web_reviews WHERE id = ?
    `)
    const eligibleStatuses = {
      feature: ['pending'], unfeature: ['featured'], reject: ['pending', 'featured'], delete: ['pending', 'featured'],
    }
    const items = orderedIds.map((id): ReviewBatchPreview['items'][number] => {
      const row = review.get(id)
      record(row ?? null)
      if (!row) return { id, title: null, status: 'missing', affected: false }
      const status = row.featured ? 'featured' : row.submitted ? 'pending' : 'saved'
      const affected = eligibleStatuses[operation].includes(status) && (operation !== 'delete' || Boolean(row.unpinned))
      if (affected) counts.affected++
      return { id, title: String(row.title), status, affected }
    })
    if (operation === 'delete' && counts.affected) {
      const targets = items.filter(item => item.affected).map(item => item.id)
      const condition = `WHERE review IN (${targets.map(() => '?').join(',')})`
      // 关联对象替换后数量可能相同，删除前仍须重新确认。
      for (const [table, columns, count] of [
        ['review_likes', 'review, user, createdAt', 'reviewLikes'],
        ['review_access', 'review, user', 'reviewAccess'],
        ['personal_review_categories', 'review, owner, category', 'reviewCategories'],
      ] as const) {
        record(table)
        for (const row of this.db.prepare(`SELECT ${columns} FROM ${table} ${condition} ORDER BY ${columns}`).iterate(...targets)) {
          record(row)
          counts[count]++
        }
      }
    }
    return { revision: digest.digest('hex'), items, counts }
  }

  reviewBatchPreview(actor: string, request: ReviewBatchRequest) {
    return this.withTransaction(false, () => this.describeReviewBatch(actor, request))
  }

  confirmReviewBatch(actor: string, request: ReviewBatchRequest, revision: string) {
    return this.withTransaction(true, () => {
      const preview = this.describeReviewBatch(actor, request)
      if (preview.revision !== revision) return null
      const ids = preview.items.filter(item => item.affected).map(item => item.id)
      if (!ids.length) return 0
      const auditActions: Record<ReviewBatchOperation, string> = {
        feature: 'review-batch-feature', unfeature: 'review-batch-unfeature', reject: 'review-reject', delete: 'review-batch-remove',
      }
      const affected = this.writeReviewBatch(request.operation, ids)
      this.audit(actor, auditActions[request.operation], ids.join(','))
      return affected
    })
  }

  adminAudit(options: {
    limit?: number; offset?: number; q?: string; action?: string; createdSince?: number; memberId?: string
  } = {}): { entries: AdminAuditEntry[]; total: number } {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)))
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const keyword = options.q?.trim()
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    if (keyword) {
      const pattern = `%${escapeLike(keyword)}%`
      conditions.push("(admin_audit.action LIKE ? ESCAPE '\\' OR coalesce(admin_audit.target, '') LIKE ? ESCAPE '\\' OR admin_audit.actor LIKE ? ESCAPE '\\' OR coalesce(accounts.name, '') LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern, pattern, pattern)
    }
    if (options.action) {
      conditions.push('admin_audit.action = ?')
      params.push(options.action)
    }
    if (options.memberId) {
      conditions.push("(admin_audit.actor = ? OR instr(',' || coalesce(admin_audit.target, '') || ',', ',' || ? || ',') > 0)")
      params.push(options.memberId, options.memberId)
    }
    if (options.createdSince !== undefined) {
      conditions.push('admin_audit.createdAt >= ?')
      params.push(options.createdSince)
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = Number(this.db.prepare(`
      SELECT count(*) AS count
      FROM admin_audit
      LEFT JOIN accounts ON accounts.id = admin_audit.actor
      ${whereClause}
    `).get(...params)?.count ?? 0)
    const rows = this.db.prepare(`
      SELECT admin_audit.id, admin_audit.actor, accounts.name AS actorName,
        admin_audit.action, admin_audit.target, admin_audit.createdAt
      FROM admin_audit
      LEFT JOIN accounts ON accounts.id = admin_audit.actor
      ${whereClause}
      ORDER BY admin_audit.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as Record<string, unknown>[]
    return {
      entries: rows.map(row => ({
        id: Number(row.id),
        actor: String(row.actor),
        actorName: row.actorName == null ? null : String(row.actorName),
        action: String(row.action),
        target: row.target == null ? null : String(row.target),
        createdAt: Number(row.createdAt),
      })),
      total,
    }
  }

  matchLogs(options: { limit?: number; offset?: number; q?: string; createdSince?: number } = {}): { matches: MatchLogEntry[]; total: number } {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)))
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const keyword = options.q?.trim()
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    if (keyword) {
      const pattern = `%${escapeLike(keyword)}%`
      conditions.push("(title LIKE ? ESCAPE '\\' OR coalesce(winner, '') LIKE ? ESCAPE '\\' OR coalesce(roomCode, '') LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern, pattern)
    }
    if (options.createdSince !== undefined) {
      conditions.push('createdAt >= ?')
      params.push(options.createdSince)
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = Number(this.db.prepare(`SELECT count(*) AS count FROM match_logs ${whereClause}`).get(...params)?.count ?? 0)
    const rows = this.db.prepare(`
      SELECT id, title, players, completedRounds, createdAt, winner, roomCode
      FROM match_logs
      ${whereClause}
      ORDER BY id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as Record<string, unknown>[]
    return {
      matches: rows.map(row => ({
        id: Number(row.id),
        title: String(row.title),
        players: Number(row.players ?? 0),
        completedRounds: Number(row.completedRounds ?? 0),
        createdAt: Number(row.createdAt),
        winner: row.winner == null ? null : String(row.winner),
        roomCode: row.roomCode == null ? null : String(row.roomCode),
      })),
      total,
    }
  }

  adminReviews(options: {
    status?: 'all' | 'pending' | 'featured'
    q?: string
    activityId?: number
    mode?: ReviewMode
    createdSince?: number
    limit?: number
    offset?: number
  } = {}) {
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)))
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const status = options.status ?? 'all'
    const conditions: string[] = [
      status === 'pending'
        ? '(submitted = 1 AND featured = 0)'
        : status === 'featured'
          ? 'featured = 1'
          : '(submitted = 1 OR featured = 1)',
    ]
    const params: SQLInputValue[] = []
    if (options.activityId !== undefined) {
      conditions.push('activityId = ?')
      params.push(options.activityId)
    }
    if (options.mode) {
      conditions.push('mode = ?')
      params.push(options.mode)
    }
    if (options.createdSince !== undefined) {
      conditions.push('createdAt >= ?')
      params.push(options.createdSince)
    }
    const keyword = options.q?.trim()
    if (keyword) {
      const pattern = `%${escapeLike(keyword)}%`
      conditions.push("(title LIKE ? ESCAPE '\\' OR coalesce(answer, '') LIKE ? ESCAPE '\\' OR coalesce(author, '') LIKE ? ESCAPE '\\' OR coalesce(submissionReason, '') LIKE ? ESCAPE '\\' OR coalesce(roomCode, '') LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern, pattern, pattern, pattern)
    }
    const whereClause = `WHERE ${conditions.join(' AND ')}`
    const total = Number(this.db.prepare(`SELECT count(*) AS count FROM web_reviews ${whereClause}`).get(...params)?.count ?? 0)
    const pendingCount = Number(this.db.prepare('SELECT count(*) AS count FROM web_reviews WHERE submitted = 1 AND featured = 0').get()?.count ?? 0)
    const featuredCount = Number(this.db.prepare('SELECT count(*) AS count FROM web_reviews WHERE featured = 1').get()?.count ?? 0)
    const rows = this.db.prepare(`
      SELECT id, title, answer, createdAt, featured, mode, author, authorId, roomCode,
        submissionReason, submitted, likes, views, tags, body, publishedAt,
        EXISTS (SELECT 1 FROM review_images WHERE review = web_reviews.id) AS hasImage,
        pngDownloads, pdfDownloads, activityId, activityAward,
        (SELECT title FROM drawing_activities WHERE id = web_reviews.activityId) AS activityTitle,
        CASE WHEN json_valid(marks) = 1 THEN json_array_length(marks) ELSE 0 END AS markCount
      FROM web_reviews
      ${whereClause}
      ORDER BY featured ASC, submitted DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as Record<string, unknown>[]
    const reviews: ReviewSummary[] = rows.map(row => ({
      id: Number(row.id),
      title: String(row.title),
      answer: row.answer == null ? null : String(row.answer),
      createdAt: Number(row.createdAt),
      featured: Number(row.featured),
      mode: String(row.mode) as ReviewMode,
      author: row.author == null ? null : String(row.author),
      authorId: row.authorId == null ? null : String(row.authorId),
      roomCode: row.roomCode == null ? null : String(row.roomCode),
      markCount: Number(row.markCount ?? 0),
      likes: Number(row.likes ?? 0),
      views: Number(row.views ?? 0),
      tags: parseTags(row.tags),
      submitted: Number(row.submitted ?? 0),
      submissionReason: row.submissionReason == null ? null : String(row.submissionReason),
      ...mapReviewExtras(row),
      ...mapReviewPost(row),
    }))
    return { reviews, pendingCount, featuredCount, total }
  }

  isReady() {
    if (this.closed) return false
    try {
      return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'web_settings'").get())
    } catch {
      return false
    }
  }

  close() {
    if (this.closed) return
    this.stats.flushOnline(false)
    try { this.db.exec('PRAGMA optimize') } catch { /* 优化可在下次关闭时重试。 */ }
    this.db.close()
    this.closed = true
  }
}
