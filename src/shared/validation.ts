import { z } from 'zod'

const ratio = z.number().min(0).max(1)
export const pointSchema = z.tuple([ratio, ratio, ratio])
export const penSchema = z.object({
  brush: z.enum(['round', 'pencil', 'marker', 'watercolor', 'spray', 'glow', 'fine', 'crayon', 'calligraphy', 'pixel', 'eraser', 'fill']),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  width: z.number().min(1).max(80),
  opacity: z.number().min(0.05).max(1).optional(),
  pressure: z.boolean().optional(),
  smoothing: ratio.optional(),
})
export const normalizeWord = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s/g, '')
export const wordEntry = z.object({
  word: z.string().trim().min(1).max(30),
  aliases: z.array(z.string().trim().min(1).max(30)).max(8).default([]),
})
export const roomConfig = z.object({
  title: z.string().trim().min(1).max(40),
  mode: z.enum(['guess', 'together', 'host']),
  capacity: z.number().int().min(2).max(8).default(8),
  rounds: z.number().int().min(1).max(12).default(6),
  seconds: z.number().int().min(30).max(180).default(75),
  category: z.string().trim().min(1).max(20).default('全部'),
  visibility: z.enum(['public', 'invite']).default('public'),
  chooseWord: z.boolean().default(false),
  artistOrder: z.enum(['rotate', 'host']).default('rotate'),
  hints: z.enum(['automatic', 'manual', 'off']).default('automatic'),
  wordSource: z.enum(['default', 'private', 'mixed']).default('default'),
  privateWords: z.array(wordEntry).max(100).default([]),
})
export const roomOptions = roomConfig.extend({ password: z.string().max(64).default('') })
export const editRoomConfig = roomConfig.extend({ password: z.string().max(64).optional() })
export const presetInput = z.object({ name: z.string().trim().min(1).max(40), config: roomConfig })
export const roomId = z.string().regex(/^[A-Z2-9]{6}$/)

export const completedMarks = z.array(z.object({
  id: z.uuid(), pen: penSchema, points: z.array(pointSchema).min(1).max(2048),
  complete: z.literal(true),
})).min(1).max(600).refine(marks => marks.reduce((count, mark) => count + mark.points.length, 0) <= 16_000)

export function validatePrivateWords(config: z.infer<typeof roomConfig>) {
  if (config.mode === 'guess' && config.wordSource !== 'default' && !config.privateWords.length) {
    throw new Error('请至少填写一个房间私有题目')
  }
  const answers = new Set<string>()
  for (const entry of config.privateWords) {
    for (const answer of [entry.word, ...entry.aliases].map(normalizeWord)) {
      if (!answer || answers.has(answer)) throw new Error('私有词库有重复答案或同义答案')
      answers.add(answer)
    }
  }
}

const identifier = z.uuid()
export const commandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('join'), room: z.string().regex(/^[A-Z2-9]{6}$/), password: z.string().max(64).default('') }),
  z.object({ type: z.literal('begin'), id: identifier, pen: penSchema, point: pointSchema }),
  z.object({ type: z.literal('points'), id: identifier, points: z.array(pointSchema).min(1).max(64) }),
  z.object({ type: z.literal('end'), id: identifier }),
  z.object({ type: z.literal('cancel'), id: identifier }),
  z.object({ type: z.enum(['undo', 'redo', 'clear', 'start', 'hint', 'flower', 'leave', 'save', 'toggle-host-draw']) }),
  z.object({ type: z.literal('choose'), index: z.number().int().min(0).max(2) }),
  z.object({ type: z.literal('chat'), text: z.string().trim().min(1).max(240) }),
  z.object({ type: z.literal('vote'), action: z.enum(['skip', 'restart', 'kick']), target: z.string().max(36).optional() }),
])

export const galleryTagSchema = z.enum(['动漫', '水果', '素描', '游戏', '风景', '萌宠', '日常', '其他'])
export const profileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(20).optional(),
  bio: z.string().trim().max(200).optional(),
  avatarEmoji: z.string().trim().min(1).max(8).optional(),
  avatarColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  favoriteBrush: z.string().trim().min(1).max(20).optional(),
  website: z.string().trim().max(200).optional(),
  showOnline: z.boolean().optional(),
})
