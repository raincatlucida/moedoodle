import { z } from 'zod'
import { completedMark } from '../shared/validation.js'
import { draftMarkLimit, draftPointLimit } from '../shared/drafts.js'
import type { Mark } from '../shared/protocol.js'

const storageKey = 'moew-solo-progress'
const marks = z.array(completedMark.extend({ owner: z.string().max(64) })).max(draftMarkLimit)
  .refine(items => items.reduce((count, mark) => count + mark.points.length, 0) <= draftPointLimit)
const record = z.object({
  answer: z.string().max(120).nullable(),
  marks,
  painter: z.string().max(40).optional(),
  localSave: z.enum(['pending', 'saved', 'failed', 'unavailable']),
  cloudSave: z.enum(['pending', 'saved', 'failed', 'unavailable', 'unconfirmed']),
})
const snapshot = z.object({
  id: z.uuid(),
  owner: z.string().max(64).nullable(),
  startedAt: z.number().int().nonnegative(),
  category: z.string().max(60),
  rounds: z.number().int().min(1).max(12),
  index: z.number().int().min(0).max(12),
  seconds: z.number().int().min(0).max(180),
  roundSeconds: z.number().int().min(0).max(180),
  phase: z.enum(['choosing', 'drawing', 'reveal', 'finished']),
  remainingMs: z.number().min(0).max(180_000),
  choices: z.array(z.string().max(120)).max(4),
  answer: z.string().max(120).nullable(),
  records: z.array(record).max(12),
  marks,
}).refine(value => value.phase === 'finished'
  ? value.index === value.rounds && value.records.length === value.rounds
  : value.index < value.rounds && value.records.length === value.index + Number(value.phase === 'reveal')
    && (value.phase === 'choosing' || Boolean(value.answer)))

export type SoloExerciseRecord = Omit<z.infer<typeof record>, 'marks'> & { marks: Mark[] }
export type SoloRecovery = Omit<z.infer<typeof snapshot>, 'marks' | 'records'> & { marks: Mark[]; records: SoloExerciseRecord[] }
export type SoloExercise = Omit<SoloRecovery, 'remainingMs' | 'marks'> & { deadline: number; choiceRequest?: AbortController }

export function readSoloRecovery() {
  try {
    const data = sessionStorage.getItem(storageKey)
    if (!data) return
    const parsed = snapshot.safeParse(JSON.parse(data))
    if (parsed.success) return parsed.data
  } catch { /* A storage restriction leaves the normal practice entry available. */ }
}

export function writeSoloRecovery(value: SoloRecovery) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(value))
    return true
  } catch { return false }
}

export function clearSoloRecovery() {
  try { sessionStorage.removeItem(storageKey) } catch { /* Nothing can be cleared without storage. */ }
}
