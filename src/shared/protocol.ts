import type { z } from 'zod'
import type { BoardEvent } from './board.js'
import type { commandSchema, penSchema, pointSchema, roomConfig, roomOptions, roundActionSchema, voiceSignalSchema, voteKindSchema } from './validation.js'
import { bundledGamePlugins, type MinigameView } from './minigames.js'
import type { RoomGamePluginView } from './game-plugins.js'

export const modeLabels = {
  guess: '你画我猜',
  together: '茶绘共画',
  host: '仅房主可画',
  relay: bundledGamePlugins.relay.name,
  lightning: bundledGamePlugins.lightning.name,
  duet: bundledGamePlugins.duet.name,
  telephone: bundledGamePlugins.telephone.name,
} as const

export const brushes = {
  round: '圆笔', pencil: '铅笔', marker: '马克笔', watercolor: '水彩笔', spray: '喷枪', glow: '发光笔',
  fine: '针管笔', crayon: '蜡笔', calligraphy: '书法笔', pixel: '像素笔', fountain: '压感钢笔', eraser: '橡皮', fill: '填充',
} as const

export type Command = z.infer<typeof commandSchema>
export type Point = z.infer<typeof pointSchema>
export type Pen = z.infer<typeof penSchema>
export type BrushKind = Pen['brush']
export type RoomOptions = z.infer<typeof roomOptions>
export type RoomConfig = z.infer<typeof roomConfig>
export type RoomEditableConfig = RoomConfig & { hasPassword: boolean }
export type RoomWordbank = Pick<RoomConfig, 'category' | 'wordSource' | 'privateWords'>
export type RoomWordbankSummary = Pick<RoomWordbank, 'category' | 'wordSource'> & { privateWordCount: number }
export interface RoomPreset { id: string; name: string; config: RoomConfig }
export type Role = 'guest' | 'member' | 'admin'
export interface AccountBan {
  expiresAt: number | null
  reason: string
}
export interface AccountBannedResponse {
  code: 'account_banned'
  error: string
  ban: AccountBan
}
export interface User {
  id: string; name: string; role: Role;
  username?: string; email?: string; emailVerified?: boolean;
  avatarEmoji?: string; avatarColor?: string; favoriteBrush?: string; showOnline?: boolean;
}
export type UserSummary = User
export interface Mark { id: string; owner: string; pen: Pen; points: Point[]; complete: boolean }
export type VoteKind = z.infer<typeof voteKindSchema>
export type RoundAction = z.infer<typeof roundActionSchema>
export interface RoomVoteState {
  kind: VoteKind
  action: VoteKind
  targetId?: string
  targetName?: string
  wordbank?: RoomWordbankSummary
  initiatorId: string
  voters: string[]
  needed: number
}
export type Vote = RoomVoteState
export interface Player {
  id: string; name: string; online: boolean; score: number; guessed: boolean; spectator?: boolean; muted?: boolean;
  avatarEmoji?: string; avatarColor?: string; showOnline?: boolean;
  moderationProtected?: boolean;
}
export type RoomPlayer = Player
export interface RoomSummary {
  id: string; title: string; mode: RoomOptions['mode']; count: number; capacity: number; locked: boolean; visibility: RoomConfig['visibility']
  inProgress?: boolean
  minigameEnabled?: boolean
}
export interface VoiceMember {
  id: string; name: string; muted: boolean; speaking: boolean;
}
export type VoiceSignal = z.infer<typeof voiceSignalSchema>
export interface RoomState {
  room: RoomSummary; host: string; players: Player[]; artist: string | null;
  phase: 'lobby' | 'choosing' | 'drawing' | 'reveal' | 'finished'; round: number; rounds: number;
  artistOrder: RoomConfig['artistOrder']; hints: RoomConfig['hints'];
  choices?: string[];
  choiceSetId?: number;
  reveal?: { answer: string; correctPlayers: Pick<Player, 'id' | 'name'>[] };
  wordbank?: RoomWordbankSummary;
  canModerate?: boolean;
  drawSeconds?: number;
  deadline: number | null; prompt: string | null; canDraw: boolean;
  aiRoundKey?: string;
  aiPrompt?: string;
  voice: VoiceMember[];
  vote?: RoomVoteState | null;
  minigame?: MinigameView;
}
export interface ChatLine { id: number; from: string | null; name: string; text: string; cue?: 'correct' | 'hint' }
export type RoomEvent =
  | BoardEvent
  | { type: 'state'; state: RoomState }
  | { type: 'room-game-plugin'; game: RoomGamePluginView | null }
  | { type: 'message'; line: ChatLine }
  | { type: 'guess-feedback'; feedback: 'close' | 'wrong'; matchedChars?: number; sameLength?: boolean }
  | { type: 'voice-state'; members: VoiceMember[] }
  | { type: 'voice-signal'; from: string; signal: VoiceSignal }
  | { type: 'ai-applied'; previewId: string }
  | { type: 'error'; message: string; scope?: 'room-game-plugin' | 'ai' }
  | { type: 'closed'; message: string }
export type ClientMessage = Command
export type ServerMessage = RoomEvent
export const galleryTags = ['动漫', '水果', '素描', '游戏', '风景', '萌宠', '日常', '其他'] as const
export type GalleryTag = (typeof galleryTags)[number]
export const galleryPeriods = ['all', 'today', 'week', 'month'] as const
export type GalleryPeriod = (typeof galleryPeriods)[number]
export interface ReviewDownloads { pngDownloads: number; pdfDownloads: number }
export type ReviewDownloadFormat = 'png' | 'pdf'
export interface DrawingActivity {
  id: number
  title: string
  description: string
  active: boolean
}
export interface FeaturedActivity extends DrawingActivity {
  awards: ActivityAward[]
}
export interface ActivityAward {
  id: number
  title: string
  author: string | null
  authorId: string | null
  award: string
  hasImage?: boolean
}
export type ReviewMode = 'solo' | 'multiplayer' | RoomOptions['mode']
export interface Review extends Partial<ReviewDownloads> {
  id: number; title: string; answer: string | null; createdAt: number; featured: number;
  body?: string | null; publishedAt?: number | null; hasImage?: boolean;
  mode?: ReviewMode; author?: string | null; authorId?: string | null; roomCode?: string | null;
  markCount?: number; previewMarks?: Mark[];
  likes?: number; views?: number; tags?: string[]; liked?: boolean; favorite?: boolean;
  submitted?: number; submissionReason?: string | null;
  categoryId?: string | null;
  activityId?: number | null; activityTitle?: string | null; activityAward?: string | null;
}
export type ReviewSummary = Review
export interface ReviewDetail extends Review {
  marks: Mark[];
  likes: number;
  views: number;
  tags: string[];
  liked: boolean;
  submitted: number;
}
export interface UserProfile {
  id: string; name: string; role: Role;
  bio: string; avatarEmoji: string; avatarColor: string;
  favoriteBrush: string; website: string; showOnline: boolean;
  score: number; flowers: number; gamesPlayed: number; featuredCount: number;
  createdAt?: number | null;
  featuredWorks?: ReviewSummary[];
}
export interface PublicProfile extends UserProfile {
  createdAt: number | null;
  featuredWorks: ReviewSummary[];
}
export interface LeaderboardEntry {
  id: string; name: string; score: number; flowers: number;
  avatarEmoji: string; avatarColor: string;
}
export interface AdminAuditEntry {
  id: number; actor: string; actorName?: string | null; action: string; target: string | null; createdAt: number;
}
export interface MatchLogEntry {
  id: number; title: string; players: number; completedRounds: number; createdAt: number;
  winner: string | null; roomCode: string | null;
}
