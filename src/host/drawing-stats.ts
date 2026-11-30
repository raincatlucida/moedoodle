import type { DatabaseSync } from 'node:sqlite'
import type { BrushKind } from '../shared/protocol.js'
import { beijingDay, drawingColorFamily, drawingStatsReceiptDays, statsDayMs, type ColorFamily, type DrawingSource, type DrawingStatsSummary, type DrawingStroke, type LocalDrawingStroke } from '../shared/stats.js'

const receiptLifetime = drawingStatsReceiptDays * statsDayMs

export class DrawingStatsStore {
  constructor(private readonly db: DatabaseSync, private readonly resolveActor: (account: string) => string | undefined) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS drawing_stat_receipts (
        actor TEXT NOT NULL REFERENCES stats_actors(id),
        id TEXT NOT NULL,
        recordedAt INTEGER NOT NULL,
        PRIMARY KEY (actor, id)
      );
      CREATE INDEX IF NOT EXISTS drawing_receipts_recorded_at ON drawing_stat_receipts(recordedAt);
      CREATE TABLE IF NOT EXISTS drawing_brush_usage (
        actor TEXT NOT NULL REFERENCES stats_actors(id),
        day TEXT NOT NULL,
        source TEXT NOT NULL,
        key TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (actor, day, source, key)
      );
      CREATE INDEX IF NOT EXISTS drawing_brush_usage_day ON drawing_brush_usage(day);
      CREATE TABLE IF NOT EXISTS drawing_color_usage (
        actor TEXT NOT NULL REFERENCES stats_actors(id),
        day TEXT NOT NULL,
        source TEXT NOT NULL,
        key TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (actor, day, source, key)
      );
      CREATE INDEX IF NOT EXISTS drawing_color_usage_day ON drawing_color_usage(day);
    `)
  }

  record(account: string, source: DrawingSource, strokes: DrawingStroke[], now = Date.now()) {
    return this.write(account, strokes.map(stroke => ({ ...stroke, source })), now)
  }

  recordLocal(account: string, strokes: LocalDrawingStroke[], now = Date.now()) {
    return this.write(account, strokes, now)
  }

  private write(account: string, strokes: Array<DrawingStroke & { source: DrawingSource }>, now: number) {
    if (!strokes.length) return 0
    const day = beijingDay(now)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const actor = this.resolveActor(account)
      if (!actor) {
        this.db.exec('COMMIT')
        return 0
      }
      const receipt = this.db.prepare(`
        INSERT INTO drawing_stat_receipts (actor, id, recordedAt) VALUES (?, ?, ?)
        ON CONFLICT (actor, id) DO NOTHING
      `)
      const addBrush = this.db.prepare(`
        INSERT INTO drawing_brush_usage (actor, day, source, key, count) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (actor, day, source, key) DO UPDATE SET count = count + 1
      `)
      const addColor = this.db.prepare(`
        INSERT INTO drawing_color_usage (actor, day, source, key, count) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (actor, day, source, key) DO UPDATE SET count = count + 1
      `)
      let accepted = 0
      for (const stroke of strokes) {
        if (!receipt.run(actor, stroke.id.toLowerCase(), now).changes) continue
        addBrush.run(actor, day, stroke.source, stroke.brush)
        if (stroke.brush !== 'eraser') addColor.run(actor, day, stroke.source, drawingColorFamily(stroke.color))
        accepted++
      }
      this.db.exec('COMMIT')
      return accepted
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  pruneReceipts(now = Date.now()) {
    return this.db.prepare('DELETE FROM drawing_stat_receipts WHERE recordedAt < ?').run(now - receiptLifetime).changes
  }

  summary(sinceDay: string | undefined, actor?: string): DrawingStatsSummary {
    const filters: string[] = []
    const params: string[] = []
    if (sinceDay !== undefined) { filters.push('day >= ?'); params.push(sinceDay) }
    if (actor !== undefined) { filters.push('actor = ?'); params.push(actor) }
    const where = filters.length ? 'WHERE ' + filters.join(' AND ') : ''
    const usage = <Key extends string>(table: 'drawing_brush_usage' | 'drawing_color_usage') => this.db.prepare(`
      SELECT key, SUM(count) AS count, COUNT(DISTINCT actor) AS players FROM ${table} ${where}
      GROUP BY key ORDER BY count DESC, key ASC
    `).all(...params).map(row => ({ key: row.key as Key, count: Number(row.count), players: Number(row.players) }))
    const brushes = usage<BrushKind>('drawing_brush_usage')
    return {
      strokes: brushes.reduce((total, row) => total + row.count, 0),
      brushes,
      colors: usage<ColorFamily>('drawing_color_usage'),
    }
  }
}
