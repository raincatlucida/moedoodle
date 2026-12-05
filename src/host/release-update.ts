import { createRequire } from 'node:module'

const repository = 'raincatlucida/moedoodle'
const github = `https://github.com/${repository}/releases`
const endpoint = `https://api.github.com/repos/${repository}/releases`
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

export type ReleasePlatform = 'docker' | 'windows' | 'source'

function compatibleRelease(data: unknown, current: string, platform: ReleasePlatform) {
  if (!data || typeof data !== 'object') return null
  const release = data as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
  const tag = release.tag_name
  if (typeof tag !== 'string' || !tag.startsWith('v') || !newerVersion(tag.slice(1), current)
    || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) return null
  const url = `${github}/tag/${tag}`
  if (platform === 'source') return { tag, url, downloadUrl: `https://github.com/${repository}/archive/refs/tags/${tag}.zip` }
  const name = `moedoodle-${tag}${platform === 'windows' ? '-win' : ''}.zip`
  const asset = release.assets.find(item => item && item.name === name
    && item.state === 'uploaded' && item.browser_download_url === `${github}/download/${tag}/${name}`
    && Number.isSafeInteger(item.size) && item.size > 0 && item.size <= maxArchive
    && typeof item.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.digest))
  return asset ? { tag, url, downloadUrl: String(asset.browser_download_url), digest: String(asset.digest), size: Number(asset.size) } : null
}

export function createReleaseCheck(fetchRelease: typeof fetch = fetch, installedVersion = currentVersion, now = Date.now, platform: ReleasePlatform = 'docker') {
  let cached: { currentVersion: string; platform: ReleasePlatform; release: ReturnType<typeof compatibleRelease>; checkedAt: number } | undefined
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
        const signal = AbortSignal.timeout(8000)
        let release: ReturnType<typeof compatibleRelease> = null
        for (let page = 1; ; page++) {
          const response = await fetchRelease(`${endpoint}?per_page=100&page=${page}`, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'moewdoodle-update' },
            redirect: 'error', signal,
          })
          if (!response.ok) {
            await response.body?.cancel()
            if (response.status === 404 && page === 1) break
            throw new Error('GitHub releases unavailable')
          }
          const entries: unknown = await response.json()
          if (!Array.isArray(entries)) throw new Error('GitHub releases invalid')
          for (const entry of entries) {
            const candidate = compatibleRelease(entry, release?.tag.slice(1) ?? installedVersion, platform)
            if (candidate) release = candidate
          }
          if (!response.headers.get('link')?.includes('rel="next"')) break
          if (page >= 10) throw new Error('GitHub release page limit exceeded')
        }
        const checkedAt = now()
        retryAt = checkedAt + 5 * 60_000
        cached = { currentVersion: installedVersion, platform, release, checkedAt }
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
