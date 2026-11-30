import type { Express, Request } from 'express'
import { z } from 'zod'
import { gamePluginAccountHeader, gamePluginArchiveLimit } from '../../../../shared/game-plugins.js'
import { minigameModes } from '../../../../shared/minigames.js'
import { toolPluginIdPattern } from '../../../../shared/plugins.js'
import { readGamePluginArchive, type GamePluginLibrary } from './library.js'
import { GamePluginPlay, type GamePluginRunStore } from './play.js'
import type { GameStatsStore } from '../../../game-stats.js'
import { pluginAdmin, pluginZipUpload, type PluginUploadAccess } from '../../../plugin-upload.js'
import { PluginError } from '../../../plugin-archive.js'
import type { BundledGameAvailability } from '../bundled/availability.js'

const pluginId = z.string().regex(toolPluginIdPattern)
const bundledPluginId = z.enum(minigameModes)
const sessionId = z.uuid()
const enabledInput = z.strictObject({ enabled: z.boolean() })
const replaceInput = z.enum(['true', 'false']).optional()
const answerInput = z.strictObject({
  step: z.number().int().min(0).max(30),
  option: z.number().int().min(0).max(5).nullable(),
})

interface GamePluginRoutes extends PluginUploadAccess {
  bundled: BundledGameAvailability
  onBundledAvailabilityChange: () => void
  library: GamePluginLibrary
  runs: GamePluginRunStore
  stats?: Pick<GameStatsStore, 'startPlugin' | 'finishPlugin'>
  account: (request: Request) => string | undefined
  allowAction: (accountId: string, action: 'start' | 'answer') => boolean
}

export function registerGamePluginRoutes(app: Express, {
  bundled, onBundledAvailabilityChange, library, runs, stats, account, allowAction, ...access
}: GamePluginRoutes) {
  const play = new GamePluginPlay(library, runs, undefined, stats)
  const catalog = '/api/game-plugins'
  const sessions = '/api/game-plugin-sessions'
  const adminCatalog = '/api/admin/game-plugins'
  const bundledCatalog = '/api/bundled-game-plugins'
  const adminBundledCatalog = '/api/admin/bundled-game-plugins'

  function checkIdentity(request: Request, actor: string) {
    const expected = request.get(gamePluginAccountHeader)
    if (expected !== undefined && expected !== actor) {
      throw new PluginError(409, 'game_plugin_identity_changed', '登录账号已变化')
    }
  }

  function owner(request: Request) {
    const actor = access.owner(request)
    if (actor) checkIdentity(request, actor)
    return actor
  }

  function player(request: Request, action?: 'start' | 'answer') {
    const playerId = account(request)
    if (!playerId) throw new PluginError(401, 'game_plugin_sign_in', '请登录或使用游客身份后开始游戏')
    checkIdentity(request, playerId)
    if (action && !allowAction(playerId, action)) {
      throw new PluginError(429, 'game_plugin_rate_limit', '操作太频繁，请稍后再试')
    }
    return playerId
  }

  app.get(bundledCatalog, (_, response) => { response.json(bundled.catalog()) })
  app.get(adminBundledCatalog, (request, response) => {
    pluginAdmin(request, owner)
    response.json(bundled.catalog())
  })
  app.patch(adminBundledCatalog + '/:id', (request, response) => {
    const actor = pluginAdmin(request, owner)
    const id = bundledPluginId.parse(request.params.id)
    const { enabled } = enabledInput.parse(request.body)
    const { changed, catalog } = bundled.setEnabled(actor, id, enabled)
    if (changed) onBundledAvailabilityChange()
    response.json(catalog)
  })

  app.get(catalog, (_, response) => { response.json(library.catalog()) })
  app.post(catalog + '/:id/sessions', (request, response) => {
    response.json(play.start(player(request, 'start'), pluginId.parse(request.params.id)))
  })
  app.get(sessions + '/current', (request, response) => {
    response.json(play.active(player(request)))
  })
  app.get(sessions + '/:id', (request, response) => {
    response.json(play.get(player(request), sessionId.parse(request.params.id)))
  })
  app.post(sessions + '/:id/answer', (request, response) => {
    const playerId = player(request, 'answer')
    const { step, option } = answerInput.parse(request.body)
    response.json(play.answer(playerId, sessionId.parse(request.params.id), step, option))
  })

  app.get(adminCatalog, (request, response) => {
    pluginAdmin(request, owner)
    response.json(library.catalog(false))
  })
  app.post(adminCatalog, pluginZipUpload({ ...access, owner }, gamePluginArchiveLimit, readGamePluginArchive,
    (actor, { manifest, game }, request) => library.install(actor, manifest, game, replaceInput.parse(request.query.replace) === 'true')))
  app.patch(adminCatalog + '/:id', (request, response) => {
    response.json(library.setEnabled(pluginAdmin(request, owner), pluginId.parse(request.params.id), enabledInput.parse(request.body).enabled))
  })
  app.delete(adminCatalog + '/:id', (request, response) => {
    response.json(library.remove(pluginAdmin(request, owner), pluginId.parse(request.params.id)))
  })
}
