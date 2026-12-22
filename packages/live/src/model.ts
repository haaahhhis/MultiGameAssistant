/**
 * The model behind the live control, as one small interface: it is handed the
 * newest look and streams its answer back. The pilot knows nothing else about
 * it. Live control sends it pictures and text, never sound; the live mode
 * (chat-voice.ts) asks a ChatModel with a recording as well.
 *
 * ChatModel: OpenAI's Chat Completions. Every look is a request of its own,
 * so every look brings its last moments: as a `video_url` part, as Gemini
 * behind relays, 千问 and 豆包 take it, or as a few pictures for models and
 * services that take no video. What services want written differently is in
 * services.ts.
 * GeminiLiveModel (gemini-live.ts): one connection held open, which remembers
 * the pictures it was shown.
 */
import type { LiveControlSend } from '@adg/protocol'
import { serviceOf } from './services.ts'

/** What a look brings besides its newest frame: the last moments as a video or as pictures, or nothing. */
export type LookKind = LiveControlSend | 'newest'

/** What the model is shown: the last moments, and the newest frame as a picture. Base64. */
export interface Look {
  /** The helper's clock when the last frame was taken. */
  readonly at: number
  readonly from: number
  readonly frames: number
  readonly width: number
  readonly height: number
  /** The last moments as a slowed-down MP4; empty when it was not asked for. */
  readonly video: string
  /** The last moments as JPEGs, oldest first, without the newest frame; empty when they were not asked for. */
  readonly earlier: ReadonlyArray<{ readonly at: number; readonly still: string }>
  /** The newest frame, JPEG. */
  readonly still: string
}

/** `cached`: part of `input`; `reasoning`: part of `output`; each when the service says. */
export interface Tokens { readonly input: number; readonly output: number; readonly cached?: number; readonly reasoning?: number }

export interface LiveModel {
  /** What it is to be shown. `newest`: it remembers the looks before (one conversation for the whole control), and `system` counts only the first time. */
  readonly takes: LookKind
  /** @param onText called with each piece of the answer as it arrives. @throws Error in people's words when the model refuses or the connection fails. */
  ask(request: { readonly system: string; readonly text: string; readonly look: Look; readonly signal: AbortSignal; readonly onText: (text: string) => void }): Promise<Tokens>
  /** Let go of what it holds open. */
  close?(): void
}

export interface ChatEndpoint {
  /** Up to and including `/v1`. */
  readonly baseURL: string
  readonly key: string | undefined
  readonly model: string
  /** `reasoning_effort` as the route sends it; `off`: no thinking. Neither: as little as the service is known to do, else the model's own default. */
  readonly effort?: string | undefined
  readonly off?: boolean
  /** How it is shown the last moments. @default what its service takes */
  readonly send?: LiveControlSend | undefined
  readonly fetch?: typeof fetch
}

/** An answer is a few command lines, but thinking counts too: gemini-3.8-flash cannot be told not to, and thinks up to about 1,500 tokens. */
const MAX_TOKENS = 4000

/** A model or relay that will not take the request at all (wrong key, no video): asking again changes nothing. */
export class LiveModelRefused extends Error {
  /** The HTTP status, when it was one. */
  readonly status: number | undefined
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

/** Statuses of a request it could not make sense of, as opposed to a wrong key or model name. */
const NOT_UNDERSTOOD = [400, 415, 422]
export const notUnderstood = (error: unknown): boolean => error instanceof LiveModelRefused && error.status !== undefined && NOT_UNDERSTOOD.includes(error.status)

const jpeg = (data: string) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data}` } })

export interface ChatRequest {
  readonly system: string
  readonly text: string
  readonly look?: Look
  /** How to show the look this time. @default the model's own `takes` */
  readonly takes?: LookKind
  /** What was said: a WAV file in base64. */
  readonly sound?: string
  readonly signal: AbortSignal
  readonly onText: (text: string) => void
}

export class ChatModel implements LiveModel {
  readonly takes: LiveControlSend
  /** Its name, for messages. */
  readonly name: string
  private readonly soundAsUrl: boolean
  private readonly endpoint: ChatEndpoint
  private readonly video: Readonly<Record<string, unknown>> | undefined
  /** Request fields about thinking. */
  private thinking: Readonly<Record<string, unknown>>
  /** Nobody chose those fields: a model that refuses them (some can only think) goes without. */
  private guessed: boolean

  constructor(endpoint: ChatEndpoint) {
    this.endpoint = endpoint
    const { effort, off = false, send, baseURL } = endpoint
    const service = serviceOf(baseURL)
    this.name = endpoint.model
    this.takes = send ?? service.send
    this.soundAsUrl = service.soundAsUrl === true
    this.video = service.video
    this.thinking = effort !== undefined && !off ? { reasoning_effort: effort } : service.least ?? (off ? { reasoning_effort: 'none' } : {})
    this.guessed = effort === undefined && !off && service.least !== undefined
  }

  async ask(request: ChatRequest): Promise<Tokens> {
    try {
      return await this.request(request)
    } catch (error) {
      if (!this.guessed || !notUnderstood(error)) throw error
      this.guessed = false
      this.thinking = {}
      return await this.request(request)
    }
  }

  private async request({ system, text, look, takes = this.takes, sound, signal, onText }: ChatRequest): Promise<Tokens> {
    const { baseURL, key, model } = this.endpoint
    const response = await (this.endpoint.fetch ?? fetch)(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key === undefined || key === '' ? {} : { authorization: `Bearer ${key}` }) },
      body: JSON.stringify({
        model, stream: true, stream_options: { include_usage: true }, max_tokens: MAX_TOKENS,
        ...this.thinking,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user', content: [
              ...(look === undefined ? [] : [
                ...(takes === 'video' ? [{ type: 'video_url', video_url: { url: `data:video/mp4;base64,${look.video}`, ...this.video } }] : look.earlier.map(frame => jpeg(frame.still))),
                jpeg(look.still),
              ]),
              ...(sound === undefined ? [] : [{ type: 'input_audio', input_audio: { data: this.soundAsUrl ? `data:audio/wav;base64,${sound}` : sound, format: 'wav' } }]),
              { type: 'text', text },
            ],
          },
        ],
      }),
      signal,
    })
    if (!response.ok) {
      const message = reason(await response.text().catch(() => ''))
      const text = `模型 ${model} 返回 ${response.status}${message === '' ? '' : `：${message}`}`
      // 408, 409, 425 and 429 pass; so do the server's own errors.
      if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) throw new LiveModelRefused(text, response.status)
      throw new Error(text)
    }
    if (response.body === null) throw new Error(`模型 ${model} 没有返回内容`)
    let tokens: Tokens = { input: 0, output: 0 }
    const decoder = new TextDecoder()
    let rest = ''
    const event = (line: string): void => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (data === '' || data === '[DONE]') return
      let body: { error?: unknown; choices?: Array<{ delta?: { content?: unknown } }>; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null; completion_tokens_details?: { reasoning_tokens?: number } | null } | null }
      try { body = JSON.parse(data) } catch { return }
      if (body.error !== undefined && body.error !== null) throw new Error(`模型 ${model} 出错：${reason(data)}`)
      if (body.usage !== undefined && body.usage !== null) {
        const { prompt_tokens: input = 0, completion_tokens: output = 0, prompt_tokens_details: into, completion_tokens_details: out } = body.usage
        tokens = { input, output, ...(into?.cached_tokens ? { cached: into.cached_tokens } : {}), ...(out?.reasoning_tokens ? { reasoning: out.reasoning_tokens } : {}) }
      }
      const piece = body.choices?.[0]?.delta?.content
      if (typeof piece === 'string' && piece !== '') onText(piece)
    }
    for await (const chunk of response.body) {
      rest += decoder.decode(chunk as Uint8Array, { stream: true })
      const lines = rest.split(/\r?\n/)
      rest = lines.pop()!
      for (const line of lines) event(line)
    }
    event(rest)
    return tokens
  }
}

/** The message inside an error body, short. */
function reason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown }
    const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message
    if (typeof message === 'string') return message.slice(0, 300)
  } catch { /* not JSON */ }
  return body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
}
