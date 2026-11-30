import { el, feedback, makeButton, showError } from './api.js'
import type { DraftRecovery } from './draft-sync.js'

export type DraftRecoverySummary = Pick<DraftRecovery, 'key' | 'title' | 'updatedAt'> & { strokeCount: number }

const storeName = 'drawings'
const databaseName = 'moewdoodle-draft-recovery'

export function createDraftRecoveryStore() {
  let connection: Promise<IDBDatabase> | undefined

  function open() {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore(storeName, { keyPath: ['owner', 'key'] }).createIndex('owner', 'owner')
      }
      request.onerror = () => reject(request.error)
      let blocked = false
      request.onblocked = () => {
        blocked = true
        reject(new Error('本机草稿存储正由另一个页面更新'))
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

  async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, complete: (value: T) => void) => void) {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' })
      let result: T
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error ?? new Error('本机草稿操作未完成'))
      work(transaction.objectStore(storeName), value => { result = value })
    })
  }

  return {
    save(record: DraftRecovery) {
      return run<void>('readwrite', store => { store.put(record) })
    },
    remove(owner: string, key: string) {
      return run<void>('readwrite', store => { store.delete([owner, key]) })
    },
    list(owner: string) {
      return run<DraftRecoverySummary[]>('readonly', (store, complete) => {
        const request = store.index('owner').getAll(owner)
        request.onsuccess = () => {
          const records = request.result as DraftRecovery[]
          complete(records.map(record => ({
            key: record.key, title: record.title, updatedAt: record.updatedAt, strokeCount: record.content.marks.length,
          })).sort((a, b) => b.updatedAt - a.updatedAt))
        }
      })
    },
    take(owner: string, key: string, nextKey: string) {
      return run<DraftRecovery | undefined>('readwrite', (store, complete) => {
        const request = store.get([owner, key])
        request.onsuccess = () => {
          const record = request.result as DraftRecovery | undefined
          if (!record) { complete(undefined); return }
          const next = { ...record, key: nextKey }
          // 原页面和恢复后的页面使用各自的键，彼此不能清除对方的恢复记录。
          store.add(next)
          store.delete([owner, key])
          complete(next)
        }
      })
    },
  }
}

export function setupDraftRecoveryPanel(options: {
  store: ReturnType<typeof createDraftRecoveryStore>
  accountId: () => string | undefined
  verifyAccount: (owner: string) => Promise<boolean>
  viewing: () => boolean
  openDrawing: (record: DraftRecovery) => void
  newKey: () => string
}) {
  const panel = el('draft-recovery')
  const list = el('draft-recovery-list')
  const status = el('draft-recovery-status')
  const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
  let generation = 0

  function reset() {
    generation++
    panel.hidden = true
    status.textContent = ''
    list.replaceChildren()
  }

  async function load() {
    reset()
    const owner = options.accountId()
    if (!owner || !options.viewing()) return
    const request = generation
    const active = () => request === generation && options.viewing() && options.accountId() === owner
    try {
      if (!await options.verifyAccount(owner) || !active()) return
      const records = await options.store.list(owner)
      if (!active() || !records.length) return
      list.replaceChildren(...records.map(record => {
        const row = document.createElement('li')
        const info = document.createElement('div')
        const title = document.createElement('strong')
        title.textContent = record.title
        const detail = document.createElement('small')
        detail.textContent = `${record.strokeCount} 笔 · ${dates.format(record.updatedAt)}`
        info.append(title, detail)
        const actions = document.createElement('div')
        actions.className = 'actions'
        async function run(discard: boolean) {
          if (!active() || (discard && !window.confirm(`放弃「${record.title}」在本机的未同步更改？`))) return
          for (const control of actions.querySelectorAll('button')) control.disabled = true
          try {
            if (!await options.verifyAccount(owner!) || !active()) return
            if (discard) {
              await options.store.remove(owner!, record.key)
            } else {
              const drawing = await options.store.take(owner!, record.key, options.newKey())
              if (active() && drawing) { options.openDrawing(drawing); return }
              if (active()) feedback('这份本机记录已由另一个页面恢复或移除')
            }
            if (active()) await load()
          } catch (error) {
            if (active()) showError(error)
          } finally {
            for (const control of actions.querySelectorAll('button')) control.disabled = false
          }
        }
        actions.append(
          makeButton('恢复作画', () => { void run(false) }, `恢复「${record.title}」的本机更改`),
          makeButton('放弃更改', () => { void run(true) }, `放弃「${record.title}」的本机更改`),
        )
        row.append(info, actions)
        return row
      }))
      panel.hidden = false
    } catch {
      if (!active()) return
      status.textContent = '当前浏览器无法读取本机恢复记录'
      panel.hidden = false
    }
  }

  return { load, reset }
}
