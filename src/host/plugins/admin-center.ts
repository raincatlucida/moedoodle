import type { Express, Request } from 'express'
import { z } from 'zod'
import { appearancePluginArchiveLimit } from '../../shared/appearance-plugins.js'
import { aiPluginArchiveLimit } from '../../shared/ai-plugins.js'
import { audioArchiveLimit, audioPluginIdPattern } from '../../shared/audio.js'
import { gamePluginArchiveLimit } from '../../shared/game-plugins.js'
import { bundledGamePlugins, minigameModes } from '../../shared/minigames.js'
import { pluginCenterAccountHeader, pluginCenterKinds, type PluginCenterActivity, type PluginCenterCatalog } from '../../shared/plugin-center.js'
import { toolPluginArchiveLimit, type ToolPluginCapability } from '../../shared/plugins.js'
import { readAudioArchive } from './audio/archive.js'
import { readGamePluginArchive } from './games/installed/library.js'
import { PluginError } from '../plugin-archive.js'
import { pluginAdmin, pluginZipUpload, type PluginUploadAccess } from '../plugin-upload.js'
import type { Store } from '../store.js'
import { readToolPluginArchive } from './tool/archive.js'
import { readAppearancePluginArchive } from './appearance/archive.js'
import { readAiPluginArchive } from './ai/archive.js'

const kindInput = z.enum(pluginCenterKinds)
const bundledId = z.enum(minigameModes)
const installedId = z.string().regex(audioPluginIdPattern)
const replaceInput = z.enum(['true', 'false']).optional()
const pluginRoute = z.object({ kind: kindInput, origin: z.enum(['bundled', 'installed']), id: installedId })
const enabledInput = z.strictObject({ enabled: z.boolean() })
const trackInput = z.strictObject({ trackId: z.string().max(81).regex(/^[a-z0-9-]+:[a-z0-9-]+$/) })
const toolPermissions: Record<ToolPluginCapability, string> = {
  'studio.pen': '修改当前画笔',
  storage: '读取和保存本插件设置',
}

interface PluginCenterOptions extends PluginUploadAccess {
  store: Pick<Store, 'audio' | 'appearancePlugins' | 'aiPlugins' | 'bundledGames' | 'gamePlugins' | 'toolPlugins'>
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

  function upload<Archive>(limit: number, read: (input: Buffer, signal: AbortSignal) => Promise<Archive>,
    install: (actor: string, archive: Archive, replace: boolean) => void) {
    return pluginZipUpload(verifiedAccess, limit, read, (actor, archive, request) => {
      install(actor, archive, replacing(request))
      return catalog()
    })
  }

  const installed = {
    game: {
      store: store.gamePlugins,
      entries: () => store.gamePlugins.catalog(false).plugins.map(({ id, name, description, version, enabled }) => ({
        id, name, description, version, enabled, capabilities: ['单人答题', '画室联机答题'],
      })),
      upload: upload(gamePluginArchiveLimit, readGamePluginArchive, (actor, { manifest, game }, replace) => {
        store.gamePlugins.install(actor, manifest, game, replace)
      }),
    },
    audio: {
      store: store.audio,
      entries: () => store.audio.adminCatalog().plugins.map(({ id, name, version, enabled, tracks, effects }) => ({
        id, name, version, enabled,
        capabilities: [...(tracks.length ? ['背景音乐'] : []), ...(effects.length ? ['替换提示音'] : [])],
      })),
      upload: upload(audioArchiveLimit, readAudioArchive, (actor, { manifest, assets }, replace) => {
        store.audio.install(actor, manifest, assets, replace)
      }),
    },
    tool: {
      store: store.toolPlugins,
      entries: () => store.toolPlugins.catalog(false).plugins.map(({ id, name, description, version, enabled, capabilities }) => ({
        id, name, description, version, enabled, capabilities: capabilities.map(permission => toolPermissions[permission]),
      })),
      upload: upload(toolPluginArchiveLimit, readToolPluginArchive, (actor, { manifest, source }, replace) => {
        store.toolPlugins.install(actor, manifest, source, replace)
      }),
    },
    appearance: {
      store: store.appearancePlugins,
      entries: () => store.appearancePlugins.catalog(false).plugins.map(({ id, name, description, version, enabled }) => ({
        id, name, description, version, enabled, capabilities: ['界面配色', '深色与浅色方案'],
      })),
      upload: upload(appearancePluginArchiveLimit, readAppearancePluginArchive, (actor, { manifest, palette }, replace) => {
        store.appearancePlugins.install(actor, manifest, palette, replace)
      }),
    },
    ai: {
      store: store.aiPlugins,
      entries: () => store.aiPlugins.catalog(false).map(({ id, name, description, version, enabled, provider }) => ({
        id, name, description, version, enabled,
        capabilities: ['生成可编辑草图', provider === 'openai' ? '提交主题到 OpenAI' : '本机模板'],
      })),
      upload: upload(aiPluginArchiveLimit, readAiPluginArchive, (actor, { manifest, config }, replace) => {
        store.aiPlugins.install(actor, manifest, config, replace)
      }),
    },
  }

  function catalog(): PluginCenterCatalog {
    const publicAudio = store.audio.catalog()
    return {
      plugins: [
        ...store.bundledGames.catalog().plugins.map(({ id, name, description, enabled }) => ({
          kind: 'game' as const, origin: 'bundled' as const, id, name, description, enabled,
          version: bundledGamePlugins[id].version, capabilities: ['多人画室对局', '使用画室画布'],
        })),
        ...pluginCenterKinds.flatMap(kind => installed[kind].entries()
          .map(entry => ({ ...entry, kind, origin: 'installed' as const }))),
      ],
      audio: { defaultTrackId: publicAudio.defaultTrackId, tracks: publicAudio.tracks.map(({ id, title }) => ({ id, title })) },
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
  app.patch(path + '/audio-default', (request, response) => {
    const actor = pluginAdmin(request, owner)
    store.audio.setDefaultTrack(actor, trackInput.parse(request.body).trackId)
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
    else {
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
