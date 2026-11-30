import type { DraftDetail, DraftSummary } from '../shared/drafts.js'
import type { Mark } from '../shared/protocol.js'
import { appendIndex, mergeAppendedDraft, sameDrawing, type DraftContent } from './draft-content.js'
export type { DraftContent } from './draft-content.js'

export interface NewDraft extends DraftContent {
  id: string
  title: string
  categoryId: string | null
}

export type DraftPhase = 'idle' | 'dirty' | 'syncing' | 'synced' | 'offline' | 'error' | 'conflict'
type LocalDraftPhase = 'saving' | 'saved' | 'error'

export interface DraftSyncState {
  phase: DraftPhase
  draft?: DraftSummary
  dirty: boolean
  local?: LocalDraftPhase
  missing?: boolean
  message?: string
}

interface DraftSyncOptions {
  accountId: () => string | undefined
  online: () => boolean
  content: () => DraftContent
  apply: (draft: DraftDetail) => void
  changed: (status: DraftSyncState) => void
  create: (draft: NewDraft, signal: AbortSignal) => Promise<DraftSummary>
  update: (draft: DraftSummary, content: DraftContent, signal: AbortSignal) => Promise<DraftSummary>
  append?: (draft: DraftSummary, marks: Mark[], signal: AbortSignal) => Promise<DraftSummary>
  get: (id: string, signal: AbortSignal) => Promise<DraftDetail>
  recovery?: {
    save: (record: DraftRecovery) => Promise<void>
    remove: (owner: string, key: string) => Promise<void>
  }
  debounce?: number
  maxDelay?: number
  checkpointDelay?: number
  timeout?: number
  newId?: () => string
}

type DraftAttempt =
  | { type: 'create' | 'copy'; data: NewDraft; version: number }
  | { type: 'update'; draft: DraftSummary; content: DraftContent; version: number; appendFrom?: number }

export interface DraftRecovery {
  key: string
  owner: string
  id: string
  title: string
  draft?: DraftSummary
  content: DraftContent
  version: number
  attempt?: DraftAttempt
  updatedAt: number
}

interface DraftSession {
  owner: string
  id: string
  title: string
  signal: AbortController
  draft?: DraftSummary
  phase: DraftPhase
  missing?: boolean
  message?: string
  version: number
  acknowledged: number
  dirtySince?: number
  savedContent?: DraftContent
  paused: boolean
  attempt?: DraftAttempt
  checkCloud?: boolean
  localKey?: string
  localVersion?: number
  localRequestedVersion?: number
  localFailed?: boolean
  localQueue?: Promise<boolean>
  localPending?: { key: string; record?: DraftRecovery }
  captureTimer?: ReturnType<typeof setTimeout>
  latest?: { version: number; content: DraftContent }
  request?: Promise<boolean>
}

function requestFailure(error: unknown) {
  const response = error as { status?: number; code?: string; message?: string; name?: string } | undefined
  const message = response?.name === 'TimeoutError' ? '云草稿同步超时，请重试'
    : response?.name === 'TypeError' ? '暂时无法连接服务器，请重试'
      : response?.message || '云草稿同步失败，请重试'
  return {
    conflict: response?.code === 'draft_conflict',
    missing: response?.status === 404,
    message,
  }
}

function toSummary({ id, title, categoryId, paperColor, revision, updatedAt, strokeCount }: DraftSummary): DraftSummary {
  return { id, title, categoryId, paperColor, revision, updatedAt, strokeCount }
}

export function createDraftSync(options: DraftSyncOptions) {
  let session: DraftSession | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const newId = options.newId ?? (() => crypto.randomUUID())
  const dirty = (current: DraftSession) => current.version !== current.acknowledged
  const owns = (current: DraftSession) => current === session && current.owner === options.accountId()
  const needsCheckpoint = (current: DraftSession) =>
    dirty(current) && current.version !== (current.localRequestedVersion ?? current.localVersion)

  function content(current: DraftSession) {
    if (current.latest?.version !== current.version) {
      current.latest = { version: current.version, content: options.content() }
    }
    return current.latest.content
  }

  function cancelTimer() {
    clearTimeout(timer)
    timer = undefined
  }

  function state(): DraftSyncState {
    if (!session) return { phase: 'idle', dirty: false }
    const pending = dirty(session)
    const local = options.recovery && pending
      ? session.localVersion === session.version ? 'saved' : session.localFailed ? 'error' : 'saving'
      : undefined
    return { phase: session.phase, draft: session.draft, dirty: pending, missing: session.missing, message: session.message, local }
  }

  function publish(phase: DraftPhase, current: DraftSession, message?: string) {
    if (!owns(current)) return
    current.phase = phase
    current.message = message
    options.changed(state())
  }

  function stop() {
    cancelTimer()
    if (session) {
      // 退出前只记录当前画板，旧会话的异步写入不再读取画布。
      persistLocal()
      cancelCapture(session)
      session.signal.abort()
    }
    session = undefined
    options.changed(state())
  }

  function start(title: string, draft?: DraftSummary | DraftDetail, recovered?: DraftRecovery) {
    stop()
    const owner = options.accountId()
    if (!owner || (recovered && recovered.owner !== owner)) return
    const version = recovered?.version ?? 0
    const base = recovered?.draft ?? draft
    const current: DraftSession = {
      owner, id: recovered?.id ?? draft?.id ?? newId(), title, draft: base && toSummary(base), signal: new AbortController(),
      phase: 'idle', version, acknowledged: 0, paused: false, attempt: recovered?.attempt,
      dirtySince: recovered ? Date.now() : undefined,
      savedContent: !recovered && draft && 'marks' in draft ? { paperColor: draft.paperColor, marks: draft.marks } : undefined,
      localKey: recovered?.key, localVersion: recovered?.version, checkCloud: Boolean(recovered?.draft),
      latest: recovered && { version, content: recovered.content },
    }
    session = current
    if (recovered) schedule(current)
    else publish(!options.online() ? 'offline' : draft ? 'synced' : 'idle', current)
  }

  function cancelCapture(current: DraftSession) {
    clearTimeout(current.captureTimer)
    current.captureTimer = undefined
  }

  function scheduleCapture(current: DraftSession) {
    if (!owns(current) || !options.recovery || !needsCheckpoint(current) || current.captureTimer !== undefined || current.localQueue) return
    current.captureTimer = setTimeout(() => {
      current.captureTimer = undefined
      if (owns(current) && needsCheckpoint(current)) void checkpoint(current)
    }, options.checkpointDelay ?? 24)
  }

  function persistLocal() {
    const current = session
    if (current && owns(current) && needsCheckpoint(current)) void checkpoint(current)
  }

  function checkpoint(current: DraftSession, remove = false) {
    const recovery = options.recovery
    cancelCapture(current)
    if (remove) current.localRequestedVersion = current.version
    if (!recovery || (!current.localKey && (remove || !dirty(current)))) return undefined
    const key = current.localKey ??= newId()
    const record: DraftRecovery | undefined = !remove && dirty(current) ? {
      key, owner: current.owner, id: current.id, title: current.title, draft: current.draft,
      content: content(current), version: current.version, attempt: current.attempt, updatedAt: Date.now(),
    } : undefined
    current.localRequestedVersion = record?.version ?? current.version
    // 写入串行进行，只保留最新待写版本。发送云请求前会等待队列落盘。
    current.localPending = { key, record }
    current.localQueue ??= Promise.resolve().then(async () => {
      let saved = true
      try {
        while (current.localPending) {
          const pending = current.localPending
          current.localPending = undefined
          try {
            if (pending.record) await recovery.save(pending.record)
            else await recovery.remove(current.owner, pending.key)
            current.localVersion = pending.record?.version
            current.localFailed = false
            saved = true
          } catch {
            current.localFailed = (pending.record?.version ?? current.localRequestedVersion) === current.version
            saved = false
          }
          if (owns(current)) options.changed(state())
        }
        return saved
      } finally {
        current.localQueue = undefined
        scheduleCapture(current)
      }
    })
    return current.localQueue
  }

  function schedule(current: DraftSession) {
    if (!owns(current)) return false
    cancelTimer()
    if (current.paused || current.request || !dirty(current) || current.phase === 'conflict') return false
    if (!options.online()) { publish('offline', current); return true }
    publish('dirty', current)
    const debounce = options.debounce ?? 800
    const elapsed = Math.max(0, Date.now() - (current.dirtySince ?? Date.now()))
    const remaining = Math.max(0, (options.maxDelay ?? 3_000) - elapsed)
    timer = setTimeout(() => { void save(current) }, Math.min(debounce, remaining))
    return true
  }

  function noteEdit() {
    if (!session || !owns(session)) return
    session.dirtySince ??= Date.now()
    session.version += 1
    if (options.recovery) {
      session.localFailed = false
      scheduleCapture(session)
    }
    if (!schedule(session) && options.recovery) options.changed(state())
  }

  function requestSignal(current: DraftSession) {
    return AbortSignal.any([current.signal.signal, AbortSignal.timeout(options.timeout ?? 12_000)])
  }

  function acknowledge(current: DraftSession, draft: DraftSummary, version: number, saved: DraftContent) {
    current.draft = toSummary(draft)
    current.id = draft.id
    current.title = draft.title
    current.acknowledged = version
    current.savedContent = { paperColor: saved.paperColor, marks: saved.marks }
    if (!dirty(current)) current.dirtySince = undefined
    current.attempt = undefined
    current.checkCloud = false
    current.missing = undefined
    void checkpoint(current)
    publish(dirty(current) ? 'dirty' : 'synced', current)
  }

  async function compareCloud(current: DraftSession) {
    const cloud = await options.get(current.id, requestSignal(current))
    if (!owns(current)) return false
    const base = current.draft!
    if (cloud.revision === base.revision) {
      current.checkCloud = false
      return true
    }
    const attempted = current.attempt?.type === 'update' ? current.attempt : undefined
    const drawing = content(current)
    if (cloud.revision > base.revision && sameDrawing(cloud, drawing)) {
      acknowledge(current, cloud, current.version, cloud)
      return false
    }
    if (cloud.revision > base.revision && attempted && sameDrawing(cloud, attempted.content)) {
      acknowledge(current, cloud, attempted.version, cloud)
      return true
    }
    const merged = cloud.revision > base.revision && !current.paused && current.savedContent
      ? mergeAppendedDraft(current.savedContent, cloud, drawing) : undefined
    if (merged) {
      if (merged.marks.length !== drawing.marks.length) options.apply({ ...cloud, ...merged, strokeCount: merged.marks.length })
      current.draft = toSummary(cloud)
      current.title = cloud.title
      current.savedContent = cloud
      current.latest = { content: merged, version: current.version }
      current.attempt = undefined
      current.checkCloud = false
      return true
    }
    publish('conflict', current, '这份草稿已在其他位置更新')
    return false
  }

  function submitAttempt(current: DraftSession, attempt: DraftAttempt) {
    current.attempt = attempt
    const persisted = checkpoint(current)
    function send() {
      if (!owns(current)) return undefined
      const signal = requestSignal(current)
      if (attempt.type !== 'update') return options.create(attempt.data, signal)
      if (options.append && attempt.appendFrom !== undefined) {
        return options.append(attempt.draft, attempt.content.marks.slice(attempt.appendFrom), signal)
      }
      return options.update(attempt.draft, attempt.content, signal)
    }
    return persisted ? persisted.then(send) : send()
  }

  function save(current: DraftSession): Promise<boolean> {
    if (!owns(current) || current.phase === 'conflict') return Promise.resolve(false)
    if (current.request) return current.request
    if (!dirty(current)) return Promise.resolve(true)
    if (!options.online()) { publish('offline', current); return Promise.resolve(false) }
    cancelTimer()
    publish('syncing', current)
    current.request = Promise.resolve().then(async () => {
      if (!owns(current)) return false
      try {
        for (let retry = 0; retry < 2; retry++) {
          if (current.checkCloud && current.draft && current.attempt?.type !== 'copy' && !await compareCloud(current)) {
            return owns(current) && !dirty(current)
          }
          if (!owns(current)) return false
          const drawing = content(current)
          const saved = current.savedContent
          const version = current.version
          if (!current.attempt && current.draft && saved && sameDrawing(saved, drawing)) {
            acknowledge(current, current.draft, version, saved)
            return true
          }
          const appendFrom = options.append && saved ? appendIndex(saved, drawing) : undefined
          const attempt = current.attempt ?? (current.draft
            ? { type: 'update', draft: current.draft, content: drawing, version, appendFrom } as const
            : { type: 'create', data: { id: current.id, title: current.title, categoryId: null, ...drawing }, version } as const)
          try {
            const draft = await submitAttempt(current, attempt)
            if (!draft || !owns(current)) return false
            acknowledge(current, draft, attempt.version, attempt.type === 'update' ? attempt.content : attempt.data)
            return true
          } catch (error) {
            if (retry || attempt.type !== 'update' || !current.savedContent || !requestFailure(error).conflict) throw error
            current.checkCloud = true
          }
        }
        return false
      } catch (error) {
        if (!owns(current)) return false
        const failure = requestFailure(error)
        current.missing = failure.missing
        if (current.attempt?.type === 'update' && !failure.conflict && !failure.missing) current.checkCloud = true
        if (current.attempt?.type === 'copy' && (failure.conflict || failure.missing)) {
          current.attempt = undefined
          void checkpoint(current)
        }
        publish(failure.conflict || failure.missing ? 'conflict' : options.online() ? 'error' : 'offline', current, failure.message)
        return false
      }
    }).finally(() => {
      current.request = undefined
      if (current.phase === 'dirty') schedule(current)
    })
    return current.request
  }

  async function flush(): Promise<boolean> {
    const current = session
    cancelTimer()
    if (!current || !owns(current)) return false
    while (dirty(current)) {
      if (!await save(current) || !owns(current)) return false
    }
    cancelTimer()
    return true
  }

  async function resolve(useCloud: boolean): Promise<boolean> {
    const current = session
    if (!current || !owns(current) || current.phase !== 'conflict' || current.request || !options.online()) return false
    if (useCloud && current.missing) return false
    publish('syncing', current)
    current.request = Promise.resolve().then(async () => {
      try {
        if (useCloud) {
          const draft = await options.get(current.id, requestSignal(current))
          if (!owns(current)) return false
          options.apply(draft)
          current.latest = undefined
          acknowledge(current, draft, current.version, draft)
        } else {
          const attempt: DraftAttempt = current.attempt?.type === 'copy' ? current.attempt : {
            type: 'copy',
            data: {
              id: newId(), title: current.title.slice(0, 56) + '（副本）',
              categoryId: null, ...content(current),
            },
            version: current.version,
          }
          const draft = await submitAttempt(current, attempt)
          if (!draft || !owns(current)) return false
          acknowledge(current, draft, attempt.version, attempt.data)
        }
        return true
      } catch (error) {
        if (!owns(current)) return false
        const failure = requestFailure(error)
        if (useCloud && failure.missing) current.missing = true
        if (!useCloud && (failure.conflict || failure.missing)) {
          current.attempt = undefined
          void checkpoint(current)
        }
        publish('conflict', current, failure.message)
        return false
      }
    }).finally(() => {
      current.request = undefined
      if (current.phase === 'dirty') schedule(current)
    })
    return current.request
  }

  function networkChanged() {
    const current = session
    if (!current || !owns(current) || current.phase === 'conflict' || current.request) return
    if (!options.online()) { cancelTimer(); publish('offline', current); return }
    if (dirty(current)) schedule(current)
    else publish(current.draft ? 'synced' : 'idle', current)
  }

  return {
    start, stop, state, noteEdit, persistLocal, flush, resolve, networkChanged,
    async discard() {
      const current = session
      if (!current || !owns(current)) return true
      if (current.request) return false
      const removed = await checkpoint(current, true)
      return removed !== false || current.localVersion === undefined
    },
    pause(paused: boolean) {
      if (!session) return
      session.paused = paused
      if (paused) cancelTimer()
      else if (dirty(session) || session.phase === 'offline') networkChanged()
    },
  }
}
