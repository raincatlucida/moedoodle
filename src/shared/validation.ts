import { z } from 'zod'
import { minigameModes, roomModes } from './minigames.js'
import { toolPluginIdPattern } from './plugins.js'

const ratio = z.number().min(0).max(1)
export const pointSchema = z.tuple([ratio, ratio, ratio])
export const penSchema = z.object({
  brush: z.enum(['round', 'pencil', 'marker', 'watercolor', 'spray', 'glow', 'fine', 'crayon', 'calligraphy', 'pixel', 'fountain', 'eraser', 'fill']),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  width: z.number().min(1).max(80),
  opacity: z.number().min(0.05).max(1).optional(),
  strength: ratio.optional(),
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
  mode: z.enum(roomModes),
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
export const roomWordbank = roomConfig.pick({ category: true, wordSource: true, privateWords: true })
export const presetInput = z.object({ name: z.string().trim().min(1).max(40), config: roomConfig })
export const roomId = z.string().regex(/^[A-Z2-9]{6}$/)

export const completedMark = z.object({
  id: z.uuid(), pen: penSchema, points: z.array(pointSchema).min(1).max(2048),
  complete: z.literal(true),
})
export const completedMarks = z.array(completedMark).min(1).max(600)
  .refine(marks => marks.reduce((count, mark) => count + mark.points.length, 0) <= 16_000)

export function validatePrivateWords(config: z.infer<typeof roomConfig>) {
  if ((config.mode === 'guess' || config.mode === 'lightning') && config.wordSource !== 'default' && !config.privateWords.length) {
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
export const voiceCandidateSchema = z.union([
  z.null(),
  z.string().max(2048),
  z.object({
    candidate: z.string().max(2048).optional(),
    sdpMid: z.string().max(64).nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
    usernameFragment: z.string().max(256).nullable().optional(),
  }),
])
export const voiceSignalSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('offer'), sdp: z.string().min(1).max(32_768) }),
  z.object({ type: z.literal('answer'), sdp: z.string().min(1).max(32_768) }),
  z.object({ type: z.literal('candidate'), candidate: voiceCandidateSchema }),
])
export const voteKindSchema = z.enum(['skip', 'restart', 'kick', 'mute', 'unmute', 'reroll', 'end', 'wordbank'])
export const roundActionSchema = z.enum(['skip', 'restart', 'reroll', 'end'])
const pluginStep = z.number().int().min(0).max(29)
const roomGamePluginCommands = [
  z.object({ type: z.literal('room-game-plugin-invite'), pluginId: z.string().regex(toolPluginIdPattern) }),
  z.object({ type: z.literal('room-game-plugin-join'), gameId: identifier, joined: z.boolean() }),
  z.object({ type: z.literal('room-game-plugin-start'), gameId: identifier }),
  z.object({ type: z.literal('room-game-plugin-answer'), gameId: identifier, step: pluginStep, option: z.number().int().min(0).max(5) }),
  z.object({ type: z.literal('room-game-plugin-next'), gameId: identifier, step: pluginStep }),
  z.object({ type: z.literal('room-game-plugin-close'), gameId: identifier }),
] as const
export type RoomGamePluginCommand = z.infer<(typeof roomGamePluginCommands)[number]>

export const commandSchema = z.discriminatedUnion('type', [
  ...roomGamePluginCommands,
  z.object({ type: z.literal('join'), room: z.string().regex(/^[A-Z2-9]{6}$/), password: z.string().max(64).default(''), resume: identifier.optional() }),
  z.object({ type: z.literal('begin'), id: identifier, pen: penSchema, point: pointSchema }),
  z.object({ type: z.literal('points'), id: identifier, points: z.array(pointSchema).min(1).max(64) }),
  z.object({ type: z.literal('end'), id: identifier }),
  z.object({ type: z.literal('cancel'), id: identifier }),
  z.object({ type: z.literal('undo') }),
  z.object({ type: z.literal('redo') }),
  z.object({ type: z.literal('ai-apply'), previewId: identifier }),
  z.object({ type: z.literal('clear') }),
  z.object({ type: z.enum(['start', 'hint', 'flower', 'leave', 'save', 'toggle-host-draw']) }),
  z.object({ type: z.literal('choose'), index: z.number().int().min(0).max(3), choiceSetId: z.number().int().positive().optional() }),
  z.object({ type: z.literal('minigame-action'), stepId: z.string().min(1).max(96), action: z.enum(['submit', 'guess']), text: z.string().trim().min(1).max(60).optional() }),
  z.object({ type: z.literal('chat'), text: z.string().trim().min(1).max(240) }),
  z.object({
    type: z.literal('vote'),
    action: voteKindSchema.optional(),
    kind: voteKindSchema.optional(),
    target: z.string().max(36).optional(),
    targetId: z.string().max(36).optional(),
  }),
  z.object({ type: z.literal('host-mute'), target: identifier, muted: z.boolean() }),
  z.object({ type: z.literal('host-kick'), target: identifier }),
  z.object({ type: z.literal('host-round-action'), action: roundActionSchema }),
  roomWordbank.extend({ type: z.literal('wordbank') }),
  z.object({ type: z.literal('voice-join'), muted: z.boolean().optional() }),
  z.object({ type: z.literal('voice-leave') }),
  z.object({ type: z.literal('voice-mute'), muted: z.boolean() }),
  z.object({ type: z.literal('voice-speaking'), speaking: z.boolean() }),
  z.object({ type: z.literal('voice-signal'), to: identifier, signal: voiceSignalSchema }),
]).refine(cmd => cmd.type !== 'vote' || Boolean(cmd.action ?? cmd.kind), '请指定投票类型')
export const wsMessageSchema = commandSchema

export const galleryTagSchema = z.enum(['动漫', '水果', '素描', '游戏', '风景', '萌宠', '日常', '其他'])
export const profileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(24).optional(),
  bio: z.string().trim().max(200).optional(),
  avatarEmoji: z.string().trim().min(1).max(8).optional(),
  avatarColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  favoriteBrush: z.union([penSchema.shape.brush, z.literal('')]).optional(),
  website: z.string().trim().max(200).refine(value => {
    if (!value) return true
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      return false
    }
  }, '个人主页需为 http:// 或 https:// 链接').optional(),
  showOnline: z.boolean().optional(),
})

export const reviewPostFields = z.object({
  title: z.string().trim().min(1).max(40),
  reason: z.string().trim().min(1).max(200),
  body: z.string().trim().max(2000).optional(),
  answer: z.string().trim().min(1).max(30).nullable().default(null),
  tags: z.array(galleryTagSchema).max(5).default([]),
  activityId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
})

export const reviewSubmitSchema = reviewPostFields.extend({
  marks: completedMarks.refine(items => new Set(items.map(item => item.id)).size === items.length),
  mode: z.enum(['solo', 'multiplayer', 'guess', 'together', 'host', ...minigameModes]).default('solo'),
})

const adminNumericId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const adminCategory = z.string().trim().min(1).max(20).refine(value => value !== '全部')
const banOptions = {
  enabled: z.boolean(),
  durationMinutes: z.number().int().min(1).max(365 * 24 * 60).nullable().optional(),
  reason: z.string().trim().max(300).optional(),
}
export const adminActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('announcement'), value: z.string().trim().max(2000) }),
  z.object({ type: z.literal('broadcast'), value: z.string().trim().min(1).max(240) }),
  z.object({ type: z.literal('account-role'), id: z.uuid(), role: z.enum(['guest', 'member', 'admin']) }),
  z.object({ type: z.literal('account-remove'), id: z.uuid() }),
  z.object({ type: z.literal('email-verify'), id: z.uuid(), enabled: z.boolean() }),
  z.object({ type: z.literal('ban'), id: z.uuid(), ...banOptions }),
  z.object({ type: z.literal('user-batch-ban'), ids: z.array(z.uuid()).min(1).max(200), ...banOptions }),
  z.object({ type: z.literal('review-remove'), id: adminNumericId }),
  z.object({ type: z.literal('feature'), id: adminNumericId, enabled: z.boolean() }),
  wordEntry.extend({ type: z.literal('word-add'), category: adminCategory }),
  wordEntry.extend({ type: z.literal('word-update'), id: adminNumericId, category: adminCategory }),
  z.object({ type: z.literal('word-remove'), id: adminNumericId }),
  z.object({ type: z.literal('word-batch-remove'), ids: z.array(adminNumericId).min(1).max(500) }),
  z.object({ type: z.literal('word-batch-add'), entries: z.array(wordEntry.extend({ category: adminCategory })).min(1).max(500) }),
  z.object({ type: z.literal('review-batch-remove'), ids: z.array(adminNumericId).min(1).max(500) }),
  z.object({ type: z.literal('review-batch-feature'), ids: z.array(adminNumericId).min(1).max(500), enabled: z.boolean() }),
  z.object({ type: z.literal('review-reject'), id: adminNumericId.optional(), ids: z.array(adminNumericId).min(1).max(500).optional() }),
  z.object({ type: z.literal('room-close'), id: z.string().regex(/^[A-Z2-9]{6}$/) }),
]).refine(
  action => action.type !== 'review-reject' || action.id !== undefined || Boolean(action.ids?.length),
  '请提供要驳回的作品编号',
)
