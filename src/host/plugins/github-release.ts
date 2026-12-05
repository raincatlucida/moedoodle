import { createHash } from 'node:crypto'
import { z } from 'zod'
import { PluginError } from '../plugin-archive.js'

export const githubRepository = z.string().trim().max(140)
  .regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i)
  .refine(value => !value.endsWith('/.') && !value.endsWith('/..'))
  .transform(value => value.toLowerCase())
export const githubAssetName = z.string().trim().max(160).regex(/^[a-z0-9][a-z0-9_.-]*\.zip$/i)

const releaseMetadata = z.object({
  tag_name: z.string().min(1).max(200).refine(tag => !/[\u0000-\u001f\u007f]/.test(tag)),
  draft: z.literal(false),
  prerelease: z.literal(false),
  assets: z.array(z.unknown()),
})
const assetMetadata = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  name: z.string(),
  state: z.literal('uploaded'),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/i),
})

const metadataLimit = 1024 * 1024
const downloadHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
const userAgent = 'moewdoodle-plugin-center'

async function boundedBody(response: Response, limit: number, tooLarge: PluginError) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw tooLarge
  }
  const reader = response.body?.getReader()
  if (!reader) throw new PluginError(502, 'plugin_github_download', 'GitHub 返回了空响应')
  const buffers: Uint8Array[] = []
  let bytes = 0
  let finished = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        finished = true
        return Buffer.concat(buffers, bytes)
      }
      bytes += chunk.value.length
      if (bytes > limit) throw tooLarge
      buffers.push(chunk.value)
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function downloadGithubPlugin(
  repository: string, assetName: string, limit: number, signal: AbortSignal, request: typeof fetch = fetch,
) {
  repository = githubRepository.parse(repository)
  assetName = githubAssetName.parse(assetName)
  const endpoint = `https://api.github.com/repos/${repository}/releases`
  const timeout = AbortSignal.timeout(20_000)
  const operation = AbortSignal.any([signal, timeout])
  const tooLarge = new PluginError(413, 'plugin_archive_limit', 'GitHub 插件 ZIP 文件超过大小限制')
  try {
    const response = await request(endpoint + '/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
      redirect: 'error', signal: operation,
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404) throw new PluginError(404, 'plugin_github_release_missing', '找不到公开仓库或正式 Release')
      throw new PluginError(502, 'plugin_github_release', '暂时无法读取 GitHub Release')
    }
    const metadata = await boundedBody(response, metadataLimit,
      new PluginError(502, 'plugin_github_release', 'GitHub Release 清单过大'))
    const release = releaseMetadata.safeParse(JSON.parse(metadata.toString('utf8')))
    if (!release.success) throw new PluginError(502, 'plugin_github_release', 'GitHub 返回了无效的正式 Release 清单')
    const candidates = release.data.assets.filter(item => item && typeof item === 'object' && 'name' in item && item.name === assetName)
    if (candidates.length !== 1) throw new PluginError(404, 'plugin_github_asset_missing', '最新正式 Release 没有指定的 ZIP 附件')
    const asset = assetMetadata.safeParse(candidates[0])
    if (!asset.success) throw new PluginError(422, 'plugin_github_asset_invalid', 'Release 附件缺少可校验的 SHA-256 摘要或附件信息无效')
    if (asset.data.size > limit) throw tooLarge
    let download = await request(endpoint + '/assets/' + asset.data.id, {
      headers: { Accept: 'application/octet-stream', 'User-Agent': userAgent },
      redirect: 'manual', signal: operation,
    })
    if (download.status === 302) {
      const location = download.headers.get('location')
      await download.body?.cancel()
      const target = location ? URL.parse(location) : null
      if (!target || target.protocol !== 'https:' || target.port || target.username || target.password || !downloadHosts.has(target.hostname)) {
        throw new PluginError(502, 'plugin_github_download', 'GitHub 附件下载地址无效')
      }
      download = await request(target, { redirect: 'error', signal: operation })
    }
    if (download.status !== 200) {
      await download.body?.cancel()
      throw new PluginError(502, 'plugin_github_download', '暂时无法下载 GitHub 插件 ZIP')
    }
    const buffer = await boundedBody(download, asset.data.size, tooLarge)
    if (buffer.length !== asset.data.size || createHash('sha256').update(buffer).digest('hex') !== asset.data.digest.slice(7).toLowerCase()) {
      throw new PluginError(422, 'plugin_github_digest', 'GitHub 插件 ZIP 完整性校验失败')
    }
    return { buffer, source: { repository, assetName, tag: release.data.tag_name } }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof PluginError) throw error
    if (timeout.aborted) throw new PluginError(504, 'plugin_github_timeout', 'GitHub 插件下载超时')
    throw new PluginError(502, 'plugin_github_download', '暂时无法获取 GitHub 插件 ZIP')
  }
}
