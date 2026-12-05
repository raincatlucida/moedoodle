import { createRequire } from 'node:module'

const repository = 'raincatlucida/moedoodle'
const github = `https://github.com/${repository}/releases`
const endpoint = `https://api.github.com/repos/${repository}/releases/latest`
const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(-fix)?$/
const maxArchive = 128 * 1024 * 1024
const currentVersion = (createRequire(import.meta.url)('../../package.json') as { version: string }).version

function newerVersion(candidate: string, current: string) {
  const next = versionPattern.exec(candidate)
  const before = versionPattern.exec(current)
  if (!next || !before) return false
  for (let i = 1; i <= 3; i++) {
    if (next[i] !== before[i]) return Number(next[i]) > Number(before[i])
  }
  return Boolean(before[4] && !next[4])
}

function dockerRelease(data: unknown, current: string) {
  if (!data || typeof data !== 'object') return null
  const release = data as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
  const tag = release.tag_name
  if (typeof tag !== 'string' || !tag.startsWith('v') || !newerVersion(tag.slice(1), current)
    || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) return null
  const name = `moedoodle-${tag}.zip`
  const asset = release.assets.find(item => item && item.name === name
    && item.state === 'uploaded' && item.browser_download_url === `${github}/download/${tag}/${name}`
    && Number.isSafeInteger(item.size) && item.size > 0 && item.size <= maxArchive
    && typeof item.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.digest))
  return asset ? { tag, url: `${github}/tag/${tag}` } : null
}

export function createReleaseCheck(fetchRelease: typeof fetch = fetch, installedVersion = currentVersion, now = Date.now) {
  let cached: { currentVersion: string; release: ReturnType<typeof dockerRelease>; checkedAt: number } | undefined
  let retryAt = 0
  let pending: Promise<NonNullable<typeof cached>> | undefined

  return async () => {
    if (pending) return pending
    if (now() < retryAt) {
      if (cached) return cached
      throw new Error('暂时无法检查更新')
    }
    pending = (async () => {
      try {
        const response = await fetchRelease(endpoint, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'moewdoodle-update' },
          redirect: 'error', signal: AbortSignal.timeout(5000),
        })
        if (!response.ok && response.status !== 404) {
          await response.body?.cancel()
          throw new Error('GitHub releases unavailable')
        }
        const release = response.ok ? dockerRelease(await response.json(), installedVersion) : null
        if (!response.ok) await response.body?.cancel()
        const checkedAt = now()
        retryAt = checkedAt + 5 * 60_000
        cached = { currentVersion: installedVersion, release, checkedAt }
        return cached
      } catch {
        cached = undefined
        retryAt = now() + 30_000
        throw new Error('暂时无法检查更新')
      } finally {
        pending = undefined
      }
    })()
    return pending
  }
}
