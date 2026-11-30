import type { DatabaseSync } from 'node:sqlite'
import { pluginCenterKinds, type PluginCenterActivity } from '../../shared/plugin-center.js'

type ActivityKind = Pick<PluginCenterActivity, 'kind' | 'origin' | 'action'>
const actions = new Map<string, ActivityKind>()
for (const kind of pluginCenterKinds) {
  for (const action of ['install', 'upgrade', 'enable', 'disable', 'remove'] as const) {
    actions.set(`${kind}-plugin-${action}`, { kind, origin: 'installed', action })
  }
}
for (const action of ['enable', 'disable'] as const) {
  actions.set(`bundled-game-plugin-${action}`, { kind: 'game', origin: 'bundled', action })
}

export function readPluginActivity(db: DatabaseSync): PluginCenterActivity[] {
  return db.prepare(`
    SELECT audit.id, audit.action, audit.target, audit.createdAt, audit.actor, accounts.name AS actorName
    FROM admin_audit audit LEFT JOIN accounts ON accounts.id = audit.actor
    WHERE audit.action IN (${[...actions.keys()].map(() => '?').join(',')}) AND audit.target IS NOT NULL
    ORDER BY audit.id DESC LIMIT 30
  `).all(...actions.keys()).map(row => ({
    ...actions.get(String(row.action))!,
    id: Number(row.id), pluginId: String(row.target), at: Number(row.createdAt),
    actorId: String(row.actor), actorName: typeof row.actorName === 'string' ? row.actorName : null,
  }))
}
