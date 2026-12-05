import { randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { z } from 'zod'
import { defaultPersonalAiBaseUrl, type PersonalAiKind, type PersonalAiSize } from '../../../shared/ai-plugins.js'
import type { Mark } from '../../../shared/protocol.js'
import { PluginError } from '../../plugin-archive.js'

const blocked = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(network, prefix)

export function normalizeAiBaseUrl(input: string) {
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password
      || url.search || url.hash || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || isIP(url.hostname)
      || !/^\/(?:[a-z\d_.~-]+\/)*[a-z\d_.~-]*$/i.test(url.pathname)) return
    return url.origin + url.pathname.replace(/\/$/, '')
  } catch { return undefined }
}

const xy = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
const envelope = z.object({
  choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]).rest(z.unknown()),
})
const drawing = z.strictObject({
  strokes: z.array(z.strictObject({
    color: z.string().regex(/^#[\da-f]{6}$/i),
    width: z.number().min(1).max(80),
    points: z.array(xy).min(2).max(128),
  })).min(1).max(120)
    .refine(strokes => strokes.reduce((count, stroke) => count + stroke.points.length, 0) <= 3_000),
})

const maxResponseBytes = 192 * 1024

async function chat(url: URL, key: string, body: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  const resolver = new Resolver()
  const cancelDns = () => resolver.cancel()
  signal.addEventListener('abort', cancelDns, { once: true })
  let addresses: string[]
  try {
    addresses = await resolver.resolve4(url.hostname)
  } finally {
    signal.removeEventListener('abort', cancelDns)
  }
  signal.throwIfAborted()
  const address = addresses[0]
  if (!address || addresses.some(ip => blocked.check(ip))) {
    throw new PluginError(502, 'ai_provider_address', 'AI 服务地址必须解析为公网地址')
  }
  // 使用已校验的地址建立连接，并以原服务名校验 TLS 证书。
  return await new Promise((resolve, reject) => {
    const outgoing = request({
      hostname: address,
      servername: url.hostname,
      checkServerIdentity: (_host, certificate) => checkServerIdentity(url.hostname, certificate),
      path: url.pathname,
      method: 'POST',
      agent: false,
      signal,
      headers: {
        Host: url.host,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, incoming => {
      async function read() {
        if (incoming.statusCode !== 200) {
          incoming.destroy()
          if (incoming.statusCode === 401 || incoming.statusCode === 403) {
            throw new PluginError(502, 'ai_provider_key', 'AI 服务拒绝了 API Key，请检查个人插件配置')
          }
          throw new PluginError(502, 'ai_provider_response', 'AI 服务暂时无法生成画作')
        }
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of incoming as AsyncIterable<Buffer>) {
          bytes += chunk.length
          if (bytes > maxResponseBytes) throw new Error('response too large')
          chunks.push(chunk)
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
      }
      void read().then(resolve, reject)
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

const scales = { small: 0.42, medium: 0.66, large: 0.9 }

export function parsePersonalDrawing(payload: unknown, kind: PersonalAiKind, size: PersonalAiSize, owner: string): Mark[] {
  const reply = envelope.parse(payload).choices[0].message.content
  const { strokes } = drawing.parse(JSON.parse(reply.replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi, '')))
  const scale = scales[size]
  const offset = (1 - scale) / 2
  return strokes.map(({ color, width, points }) => ({
    id: randomUUID(), owner, complete: true,
    pen: { brush: 'round', color: kind === 'art' ? color : '#292738', width: Math.max(1, width * scale) },
    points: points.map(([x, y]) => [offset + x * scale, offset + y * scale, 0.65]),
  }))
}

export async function generatePersonalDrawing(input: {
  baseUrl: string; key: string; model: string; size: PersonalAiSize; kind: PersonalAiKind;
  owner: string; prompt: string; hint?: string; signal: AbortSignal;
}) {
  const { baseUrl, key, model, size, kind, owner, prompt, hint, signal } = input
  const timeout = AbortSignal.timeout(20_000)
  const task = kind === 'art'
    ? 'Draw a finished, recognizably composed color illustration with color areas, contours and detail. Use layers of wide and fine strokes.'
    : 'Draw a recognizable monochrome outline with a few simple strokes.'
  const body = JSON.stringify({
    model,
    ...(baseUrl === defaultPersonalAiBaseUrl ? { max_completion_tokens: 6_000 } : { max_tokens: 6_000 }),
    messages: [
      { role: 'system', content: `${task} Return only JSON: {"strokes":[{"color":"#123456","width":3,"points":[[0.2,0.2],[0.8,0.8]]}]}. Coordinates must be 0 to 1, width 1 to 80, points 2 to 40 per stroke. Use at most 70 strokes and no prose, code, tools or external references. The subject and hint describe the artwork.` },
      { role: 'user', content: JSON.stringify({ subject: prompt, hint }) },
    ],
  })
  try {
    const result = await chat(new URL(baseUrl + '/chat/completions'), key, body, AbortSignal.any([signal, timeout]))
    return parsePersonalDrawing(result, kind, size, owner)
  } catch (error) {
    signal.throwIfAborted()
    if (timeout.aborted) throw new PluginError(504, 'ai_provider_timeout', '生成超时，请重试')
    if (error instanceof PluginError) throw error
    throw new PluginError(502, 'ai_invalid_drawing', 'AI 服务返回了无效画作或连接失败，请检查配置后重试')
  }
}
