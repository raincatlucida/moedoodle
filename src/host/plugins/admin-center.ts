import type { Express, Request } from 'express'
import { z } from 'zod'
import { appearancePluginArchiveLimit } from '../../shared/appearance-plugins.js'
import { aiPluginArchiveLimit } from '../../shared/ai-plugins.js'
import { audioArchiveLimit, audioPluginIdPattern, neteasePluginId, neteaseSongId } from '../../shared/audio.js'
import { gamePluginArchiveLimit } from '../../shared/game-plugins.js'
import { bundledGamePlugins, minigameModes } from '../../shared/minigames.js'
import { pluginCenterAccountHeader, pluginCenterKinds, type PluginCenterActivity, type PluginCenterCatalog, type PluginCenterKind, type PluginReleaseSource } from '../../shared/plugin-center.js'
import { toolPluginArchiveLimit, type ToolPluginCapability } from '../../shared/plugins.js'
import { readAudioArchive } from './audio/archive.js'
import { readGamePluginArchive } from './games/installed/library.js'
import { PluginError } from '../plugin-archive.js'
import { pluginAdmin, pluginZipUpload, type PluginUploadAccess } from '../plugin-upload.js'
import type { Store } from '../store.js'
import { readToolPluginArchive } from './tool/archive.js'
import { readAppearancePluginArchive } from './appearance/archive.js'
import { readAiPluginArchive } from './ai/archive.js'
import { downloadGithubPlugin, githubAssetName, githubRepository } from './github-release.js'

const kindInput = z.enum(pluginCenterKinds)
const bundledId = z.enum(minigameModes)
const installedId = z.string().regex(audioPluginIdPattern)
const replaceInput = z.enum(['true', 'false']).optional()
const pluginRoute = z.object({ kind: kindInput, origin: z.enum(['bundled', 'installed']), id: installedId })
const enabledInput = z.strictObject({ enabled: z.boolean() })
const trackInput = z.strictObject({ trackId: z.string().max(81).regex(/^[a-z0-9-]+:[a-z0-9-]+$/) })
const neteaseInput = z.strictObject({
  enabled: z.boolean(),
  songId: z.string().trim().max(400).refine(value => !value || neteaseSongId(value) !== undefined),
  title: z.string().trim().max(80),
  recommend: z.boolean().optional(),
})
const githubInput = z.strictObject({
  kind: kindInput, repository: githubRepository, assetName: githubAssetName, pluginId: installedId.optional(),
})
const githubUpdateRoute = z.object({ kind: kindInput, id: installedId })
const toolPermissions: Record<ToolPluginCapability, string> = {
  'studio.pen': '修改当前画笔',
  storage: '读取和保存本插件设置',
}

interface PluginCenterOptions extends PluginUploadAccess {
  store: Pick<Store, 'audio' | 'appearancePlugins' | 'aiPlugins' | 'bundledGames' | 'gamePlugins' | 'pluginReleaseSources' | 'toolPlugins'>
  activity: () => PluginCenterActivity[]
  onBundledAvailabilityChange: () => void
}

export function registerPluginCenter(app: Express, { store, activity, onBundledAvailabilityChange, ...access }: PluginCenterOptions) {
  const path = '/api/admin/plugin-center'

  function owner(request: Request) {
    const actor = access.owner(request)
    const expected = request.get(pluginCenterAccountHeader)
    if (actor && expected !== undefined && expected !== actor) {
      throw new PluginError(409, 'plugin_identity_changed', '登录账号已变化')
    }
    return actor
  }

  const verifiedAccess = { ...access, owner }
  const replacing = (request: Request) => replaceInput.parse(request.query.replace) === 'true'

  function packageAccess<Archive extends { manifest: { id: string; version: string } }>(
    limit: number, read: (input: Buffer, signal: AbortSignal) => Promise<Archive>,
    install: (actor: string, archive: Archive, replace: boolean, onInstalled?: () => void) => void,
  ) {
    return {
      upload: pluginZipUpload(verifiedAccess, limit, read, (actor, archive, request) => {
        install(actor, archive, replacing(request))
        return catalog()
      }),
      async fromRelease(repository: string, assetName: string, signal: AbortSignal) {
        const { buffer, source } = await downloadGithubPlugin(repository, assetName, limit, signal)
        const archive = await read(buffer, signal)
        return {
          manifest: archive.manifest,
          source,
          install: (actor: string, replace: boolean, onInstalled: () => void) => install(actor, archive, replace, onInstalled),
        }
      },
    }
  }

  const installed = {
    game: {
      store: store.gamePlugins,
      entries: () => store.gamePlugins.catalog(false).plugins.map(({ id, name, description, version, enabled }) => ({
        id, name, description, version, enabled, capabilities: ['单人答题', '画室联机答题'],
      })),
      ...packageAccess(gamePluginArchiveLimit, readGamePluginArchive, (actor, { manifest, game }, replace, onInstalled) => {
        store.gamePlugins.install(actor, manifest, game, replace, onInstalled)
      }),
    },
    audio: {
      store: store.audio,
      entries: () => store.audio.adminCatalog().plugins.map(({ id, name, version, enabled, tracks, effects }) => ({
        id, name, version, enabled,
        capabilities: [...(tracks.length ? ['背景音乐'] : []), ...(effects.length ? ['替换提示音'] : [])],
      })),
      ...packageAccess(audioArchiveLimit, readAudioArchive, (actor, { manifest, assets }, replace, onInstalled) => {
        store.audio.install(actor, manifest, assets, replace, onInstalled)
      }),
    },
    tool: {
      store: store.toolPlugins,
      entries: () => store.toolPlugins.catalog(false).plugins.map(({ id, name, description, version, enabled, capabilities }) => ({
        id, name, description, version, enabled, capabilities: capabilities.map(permission => toolPermissions[permission]),
      })),
      ...packageAccess(toolPluginArchiveLimit, readToolPluginArchive, (actor, { manifest, source }, replace, onInstalled) => {
        store.toolPlugins.install(actor, manifest, source, replace, onInstalled)
      }),
    },
    appearance: {
      store: store.appearancePlugins,
      entries: () => store.appearancePlugins.catalog(false).plugins.map(({ id, name, description, version, enabled }) => ({
        id, name, description, version, enabled, capabilities: ['界面配色', '深色与浅色方案'],
      })),
      ...packageAccess(appearancePluginArchiveLimit, readAppearancePluginArchive, (actor, { manifest, palette }, replace, onInstalled) => {
        store.appearancePlugins.install(actor, manifest, palette, replace, onInstalled)
      }),
    },
    ai: {
      store: store.aiPlugins,
      entries: () => store.aiPlugins.catalog(false).map(({ id, name, description, version, enabled, provider }) => ({
        id, name, description, version, enabled,
        capabilities: ['生成可编辑草图', provider === 'openai' ? '提交主题到 OpenAI' : '本机模板'],
      })),
      ...packageAccess(aiPluginArchiveLimit, readAiPluginArchive, (actor, { manifest, config }, replace, onInstalled) => {
        store.aiPlugins.install(actor, manifest, config, replace, onInstalled)
      }),
    },
  }

  function catalog(): PluginCenterCatalog {
    const publicAudio = store.audio.catalog()
    const netease = store.audio.neteaseSettings()
    return {
      plugins: [
        {
          kind: 'audio', origin: 'bundled', id: neteasePluginId, name: '网易云音乐', version: '1.0.0',
          enabled: netease.enabled, capabilities: ['官方外链播放器', '全站推荐和个人曲目'],
        },
        ...store.bundledGames.catalog().plugins.map(({ id, name, description, enabled }) => ({
          kind: 'game' as const, origin: 'bundled' as const, id, name, description, enabled,
          version: bundledGamePlugins[id].version, capabilities: ['多人画室对局', '使用画室画布'],
        })),
        ...pluginCenterKinds.flatMap(kind => installed[kind].entries().map(entry => {
          const releaseSource = store.pluginReleaseSources.get(kind, entry.id)
          return { ...entry, kind, origin: 'installed' as const, ...(releaseSource && { releaseSource }) }
        })),
      ],
      audio: { defaultTrackId: publicAudio.defaultTrackId, tracks: publicAudio.tracks.map(({ id, title }) => ({ id, title })), netease },
      appearance: { defaultPluginId: store.appearancePlugins.catalog(false).defaultPluginId },
      activity: activity(),
    }
  }

  app.get(path, (request, response) => {
    pluginAdmin(request, owner)
    response.json(catalog())
  })
  app.post(path, (request, response, next) => {
    pluginAdmin(request, owner)
    const kind = kindInput.parse(request.query.kind)
    replacing(request)
    return installed[kind].upload(request, response, next)
  })
  let releaseActive = false
  const releaseRoute = (parameters: (request: Request) => {
    kind: PluginCenterKind
    pluginId?: string
    repository: string
    assetName: string
  }) => access.asyncRoute(async (request, response) => {
    const actor = pluginAdmin(request, owner)
    const { kind, pluginId, repository, assetName } = parameters(request)
    const findCurrent = () => pluginId ? installed[kind].entries().find(entry => entry.id === pluginId) : undefined
    const previous = findCurrent()
    if (pluginId && !previous) throw new PluginError(404, 'plugin_missing', '插件不存在，请重新加载列表')
    const previousSource = pluginId ? store.pluginReleaseSources.get(kind, pluginId) : undefined
    if (releaseActive || !access.canUpload(actor)) {
      response.set('Retry-After', '3')
      throw new PluginError(429, 'plugin_upload_busy', '已有插件正在从 GitHub 导入，或操作太频繁，请稍后重试')
    }
    const controller = new AbortController()
    const abort = () => controller.abort()
    response.once('close', abort)
    releaseActive = true
    try {
      const release = await installed[kind].fromRelease(repository, assetName, controller.signal)
      if (controller.signal.aborted) return
      if (pluginAdmin(request, owner) !== actor) throw new PluginError(403, 'plugin_admin_required', '需要管理员权限')
      if (pluginId && release.manifest.id !== pluginId) {
        throw new PluginError(409, 'plugin_github_wrong_id', 'Release 插件 ID 与当前插件不一致')
      }
      if (previous && (findCurrent()?.version !== previous.version ||
        !sameSource(previousSource, store.pluginReleaseSources.get(kind, previous.id)))) {
        throw new PluginError(409, 'plugin_changed', '插件已变化，请重新加载列表后重试')
      }
      const id = release.manifest.id
      if (previous?.version === release.manifest.version) {
        if (!sameSource(previousSource, release.source)) store.pluginReleaseSources.attach(actor, kind, id, release.source)
      } else {
        release.install(actor, Boolean(pluginId), () => store.pluginReleaseSources.save(kind, id, release.source))
      }
      response.json(catalog())
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      releaseActive = false
      response.off('close', abort)
    }
  })
  app.post(path + '/github', releaseRoute(request => githubInput.parse(request.body)))
  app.post(path + '/:kind/installed/:id/github', releaseRoute(request => {
    const { kind, id } = githubUpdateRoute.parse(request.params)
    const source = store.pluginReleaseSources.get(kind, id)
    if (!source) throw new PluginError(404, 'plugin_github_source_missing', '请先为插件设置 GitHub Release 来源')
    return { kind, pluginId: id, ...source }
  }))
  app.patch(path + '/audio-default', (request, response) => {
    const actor = pluginAdmin(request, owner)
    store.audio.setDefaultTrack(actor, trackInput.parse(request.body).trackId)
    response.json(catalog())
  })
  app.get(path + '/netease', (request, response) => {
    pluginAdmin(request, owner)
    response.json(store.audio.neteaseSettings())
  })
  app.put(path + '/netease', (request, response) => {
    const actor = pluginAdmin(request, owner)
    const { enabled, songId, title, recommend } = neteaseInput.parse(request.body)
    store.audio.configureNetease(actor, { enabled, songId: neteaseSongId(songId) ?? '', title }, recommend)
    response.json(catalog())
  })
  app.patch(path + '/appearance-default', (request, response) => {
    const actor = pluginAdmin(request, owner)
    const { pluginId } = z.strictObject({ pluginId: installedId.nullable() }).parse(request.body)
    store.appearancePlugins.setDefault(actor, pluginId)
    response.json(catalog())
  })
  app.patch(path + '/:kind/:origin/:id', (request, response) => {
    const actor = pluginAdmin(request, owner)
    const { kind, origin, id } = pluginRoute.parse(request.params)
    const { enabled } = enabledInput.parse(request.body)
    if (origin === 'installed') installed[kind].store.setEnabled(actor, id, enabled)
    else if (kind === 'audio' && id === neteasePluginId) {
      store.audio.configureNetease(actor, { ...store.audio.neteaseSettings(), enabled })
    } else {
      if (kind !== 'game') throw new PluginError(404, 'plugin_missing', '内置插件不存在')
      if (store.bundledGames.setEnabled(actor, bundledId.parse(id), enabled).changed) onBundledAvailabilityChange()
    }
    response.json(catalog())
  })
  app.delete(path + '/:kind/:origin/:id', (request, response) => {
    const actor = pluginAdmin(request, owner)
    const { kind, origin, id } = pluginRoute.parse(request.params)
    if (origin === 'bundled') throw new PluginError(409, 'plugin_bundled', '内置游戏可停用')
    installed[kind].store.remove(actor, id)
    response.json(catalog())
  })
}

function sameSource(previous: PluginReleaseSource | undefined, next: PluginReleaseSource | undefined) {
  return previous?.repository === next?.repository && previous?.assetName === next?.assetName && previous?.tag === next?.tag
}
