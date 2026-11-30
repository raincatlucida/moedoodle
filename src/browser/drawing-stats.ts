import { drawingStatsBatchLimit, drawingStatsQueueDays, statsDayMs, type DrawingStroke, type LocalDrawingSource, type LocalDrawingStroke } from '../shared/stats.js'
import { api, ApiResponseError } from './api.js'

const storeName = 'pending-strokes'
const queueLifetime = drawingStatsQueueDays * statsDayMs
const queueLimit = 4_000
const normalDelay = 900
const maximumRetryDelay = 30_000

interface QueuedStroke extends LocalDrawingStroke {
  account: string
  queuedAt: number
}

interface DrawingStatsQueue {
  append: (stroke: QueuedStroke) => Promise<void>
  read: (account: string, now: number) => Promise<QueuedStroke[]>
  remove: (account: string, ids: string[]) => Promise<void>
}

function createQueue(): DrawingStatsQueue {
  let connection: Promise<IDBDatabase> | undefined

  function open() {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('moewdoodle-drawing-stats', 1)
      let blocked = false
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(storeName, { keyPath: ['account', 'id'] })
        store.createIndex('queuedAt', 'queuedAt')
        store.createIndex('accountTime', ['account', 'queuedAt'])
      }
      request.onerror = () => reject(request.error)
      request.onblocked = () => {
        blocked = true
        reject(new Error('笔画统计存储正在更新'))
      }
      request.onsuccess = () => {
        const db = request.result
        if (blocked) { db.close(); return }
        db.onversionchange = () => { db.close(); connection = undefined }
        db.onclose = () => { connection = undefined }
        resolve(db)
      }
    }).catch(error => {
      connection = undefined
      throw error
    })
    return connection
  }

  async function transaction<T>(work: (store: IDBObjectStore, saveResult: (result: T) => void) => void) {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite')
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error ?? new Error('笔画统计存储事务中断'))
      work(tx.objectStore(storeName), value => { result = value })
    })
  }

  function prune(store: IDBObjectStore, now: number) {
    const count = store.count()
    count.onsuccess = () => {
      let excess = count.result - queueLimit
      const cursorRequest = store.index('queuedAt').openCursor()
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result
        if (!cursor || (excess <= 0 && Number(cursor.key) >= now - queueLifetime)) return
        cursor.delete()
        excess--
        cursor.continue()
      }
    }
  }

  return {
    append: stroke => transaction<void>(store => {
      store.put(stroke)
      prune(store, stroke.queuedAt)
    }),
    read: (account, now) => transaction<QueuedStroke[]>((store, result) => {
      prune(store, now)
      const range = IDBKeyRange.bound([account, now - queueLifetime], [account, Number.MAX_SAFE_INTEGER])
      const request = store.index('accountTime').getAll(range, drawingStatsBatchLimit)
      request.onsuccess = () => result(request.result as QueuedStroke[])
    }),
    remove: (account, ids) => transaction<void>(store => {
      for (const id of ids) store.delete([account, id])
    }),
  }
}

export function createLocalDrawingStats(options: {
  accountId: () => string | undefined
  online: () => boolean
  queue?: DrawingStatsQueue
  send?: (account: string, strokes: LocalDrawingStroke[], signal: AbortSignal) => Promise<unknown>
  identityChanged: () => void
  uploaded?: () => void
}) {
  const queue = options.queue ?? createQueue()
  const send = options.send ?? ((account, strokes, signal) =>
    api('stats/drawing', 'POST', { accountId: account, strokes }, signal))
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
  let scheduledDuringRequest = false
  let retryDelay = normalDelay
  let blockedAccount: string | undefined
  let storageWarningShown = false

  function schedule(delay = normalDelay) {
    const owner = options.accountId()
    if (!owner || !options.online() || owner === blockedAccount) return
    if (request) { scheduledDuringRequest = true; return }
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, delay)
  }

  async function flush() {
    const account = options.accountId()
    if (!account || !options.online() || account === blockedAccount || request) return
    clearTimeout(timer)
    timer = undefined
    const controller = new AbortController()
    request = controller
    let nextDelay: number | undefined
    try {
      const batch = await queue.read(account, Date.now())
      if (!batch.length || controller.signal.aborted || options.accountId() !== account) return
      const strokes = batch.map(({ id, brush, color, source }) => ({ id, brush, color, source }))
      await send(account, strokes, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
      // 删除本账号已确认的记录。若确认丢失，服务器会按笔画 ID 去重。
      await queue.remove(account, strokes.map(stroke => stroke.id))
      if (request === controller) {
        retryDelay = normalDelay
        if (batch.length === drawingStatsBatchLimit) nextDelay = normalDelay
        options.uploaded?.()
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof ApiResponseError && (error.code === 'stats_identity_changed' || error.status === 401 || error.status === 403)) {
        blockedAccount = account
        options.identityChanged()
      } else if (!(error instanceof ApiResponseError) || error.status === 429 || error.status >= 500) {
        retryDelay = Math.min(retryDelay * 2, maximumRetryDelay)
        nextDelay = retryDelay
      } else {
        blockedAccount = account
        console.warn('本机笔画统计暂时无法提交', error)
      }
    } finally {
      if (request === controller) {
        request = undefined
        const again = scheduledDuringRequest
        scheduledDuringRequest = false
        if (nextDelay !== undefined || again) schedule(nextDelay)
      }
    }
  }

  function accountChanged() {
    clearTimeout(timer)
    timer = undefined
    request?.abort()
    request = undefined
    scheduledDuringRequest = false
    retryDelay = normalDelay
    blockedAccount = undefined
    schedule()
  }

  function capture(source: LocalDrawingSource) {
    const account = options.accountId()
    if (!account) return undefined
    return (stroke: DrawingStroke) => {
      void queue.append({ ...stroke, account, source, queuedAt: Date.now() }).then(() => {
        storageWarningShown = false
        if (options.accountId() === account) schedule()
      }).catch(error => {
        if (storageWarningShown) return
        storageWarningShown = true
        console.warn('本机笔画统计暂时无法保存', error)
      })
    }
  }

  return { capture, accountChanged, flush }
}
