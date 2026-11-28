import type { z } from 'zod'
import type { commandSchema, penSchema, pointSchema, roomConfig, roomOptions } from './validation.js'

export const modeLabels = {
  guess: '你画我猜',
  together: '茶绘共画',
  host: '仅房主可画',
} as const

export const brushes = {
  round: '圆笔', pencil: '铅笔', marker: '马克笔', watercolor: '水彩笔', spray: '喷枪', glow: '发光笔',
  fine: '针管笔', crayon: '蜡笔', calligraphy: '书法笔', pixel: '像素笔', eraser: '橡皮', fill: '填充',
} as const

export type Command = z.infer<typeof commandSchema>
export type Point = z.infer<typeof pointSchema>
export type Pen = z.infer<typeof penSchema>
export type RoomOptions = z.infer<typeof roomOptions>
export type RoomConfig = z.infer<typeof roomConfig>
export type RoomEditableConfig = RoomConfig & { hasPassword: boolean }
export interface RoomPreset { id: string; name: string; config: RoomConfig }
export type Role = 'guest' | 'member' | 'admin'
export interface User { id: string; name: string; role: Role }
export interface Mark { id: string; owner: string; pen: Pen; points: Point[]; complete: boolean }
export interface Player { id: string; name: string; online: boolean; score: number; guessed: boolean; spectator?: boolean }
export interface RoomSummary {
  id: string; title: string; mode: RoomOptions['mode']; count: number; capacity: number; locked: boolean; visibility: RoomConfig['visibility']
}
export interface RoomState {
  room: RoomSummary; host: string; players: Player[]; artist: string | null;
  phase: 'lobby' | 'choosing' | 'drawing' | 'reveal' | 'finished'; round: number; rounds: number;
  artistOrder: RoomConfig['artistOrder']; hints: RoomConfig['hints'];
  choices?: string[];
  drawSeconds?: number;
  deadline: number | null; prompt: string | null; canDraw: boolean;
}
export interface ChatLine { id: number; from: string | null; name: string; text: string }
export type RoomEvent =
  | { type: 'state'; state: RoomState }
  | { type: 'message'; line: ChatLine }
  | { type: 'guess-feedback'; feedback: 'close' | 'wrong'; matchedChars?: number; sameLength?: boolean }
  | { type: 'mark'; mark: Mark }
  | { type: 'points'; id: string; points: Point[] }
  | { type: 'end' | 'remove'; id: string }
  | { type: 'board'; marks: Mark[] }
  | { type: 'error'; message: string }
  | { type: 'closed'; message: string }
export const galleryTags = ['动漫', '水果', '素描', '游戏', '风景', '萌宠', '日常', '其他'] as const
export type GalleryTag = (typeof galleryTags)[number]
export type ReviewMode = 'solo' | 'multiplayer'
export interface Review {
  id: number; title: string; answer: string | null; createdAt: number; featured: number;
  mode?: ReviewMode; author?: string | null;
  likes?: number; views?: number; tags?: string[]; liked?: boolean;
}
export interface UserProfile {
  id: string; name: string; role: Role;
  bio: string; avatarEmoji: string; avatarColor: string;
  favoriteBrush: string; website: string; showOnline: boolean;
  score: number; flowers: number; gamesPlayed: number; featuredCount: number;
}
