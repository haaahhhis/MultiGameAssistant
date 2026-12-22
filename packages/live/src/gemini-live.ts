/**
 * Gemini's Live API: one WebSocket kept open for a whole control, instead of
 * a request with a video for every look. The model answers each picture by
 * calling the one tool it has, `act`; the next picture goes back in that
 * call's result, together with what became of its commands, and the model goes
 * on from there. What it saw before stays in the connection, so nothing is
 * sent twice.
 *
 * It is served beside Google's OpenAI-compatible address, which is what
 * 设置 → 模型 has for Gemini: a model there with `live` in its name goes this
 * way (isGeminiLive), with the same key.
 *
 * Commands come from the tool only. These models answer in speech, which is
 * slower than a call and costs more; what they say is dropped.
 */
import { LiveModelRefused, type LiveModel, type Look, type Tokens } from './model.ts'

export interface GeminiLiveEndpoint {
  /** The provider's address, ending in `/v1beta/openai`. */
  readonly baseURL: string
  readonly key: string
  readonly model: string
  /** Not connected and set up by then: given up. @default 10000 */
  readonly connectMs?: number
}

export const COMPATIBLE = /\/v1beta\/openai\/?$/
export const SERVICE = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

/** Whether this route's model is one of the Live API's. */
export function isGeminiLive(baseURL: string, model: string): boolean {
  return COMPATIBLE.test(new URL(baseURL).pathname) && /(^|[-/])live([-.]|$)/.test(model)
}

/** The tool the model answers with. */
const ACT = 'act'
/**
 * Past pictures are kept up to this much, then the older half goes: enough to
 * see how things moved, and a turn does not carry minutes of old pictures.
 * Without it Google ends a connection with video after two minutes.
 */
const KEEP_TOKENS = 8000

/** What the server sends, as far as it is used. */
interface ServerMessage {
  readonly setupComplete?: unknown
  readonly toolCall?: { readonly functionCalls?: ReadonlyArray<{ readonly id?: string; readonly name?: string; readonly args?: { readonly commands?: unknown } }> }
  readonly toolCallCancellation?: { readonly ids?: readonly string[] }
  readonly serverContent?: { readonly turnComplete?: boolean }
  readonly usageMetadata?: { readonly promptTokenCount?: number; readonly responseTokenCount?: number }
}

export class GeminiLiveModel implements LiveModel {
  readonly takes = 'newest'
  private readonly endpoint: GeminiLiveEndpoint
  private connection: Connection | undefined

  constructor(endpoint: GeminiLiveEndpoint) {
    this.endpoint = endpoint
  }

  /** `system` is taken from the first request of a connection; later ones only carry their picture and text. */
  async ask({ system, text, look, signal, onText }: Parameters<LiveModel['ask']>[0]): Promise<Tokens> {
    signal.throwIfAborted()
    const connection = this.connection ??= new Connection(this.endpoint, system)
    // Given up on (too slow, or the control ended): its answer would come for a picture long gone, so the next look starts afresh.
    const cancel = (): void => connection.end(new Error('aborted'))
    signal.addEventListener('abort', cancel, { once: true })
    try {
      onText(`${(await connection.show(look, text)).join('\n')}\n`)
      return connection.used()
    } catch (error) {
      this.close()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  close(): void {
    this.connection?.end(new Error('closed'))
    this.connection = undefined
  }
}

class Connection {
  private readonly socket: WebSocket
  private readonly ready: Promise<void>
  private readonly host: string
  private ended: Error | undefined
  /** Calls of the model that have had no result yet. */
  private calls: Array<{ id: string | undefined; name: string }> = []
  private waiting: { resolve: (commands: string[]) => void; reject: (error: Error) => void } | undefined
  private tokens = { input: 0, output: 0 }
  private failReady: (error: Error) => void = () => {}

  constructor(endpoint: GeminiLiveEndpoint, system: string) {
    const url = new URL(endpoint.baseURL)
    this.host = url.host
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
    url.pathname = url.pathname.replace(COMPATIBLE, SERVICE)
    url.search = `?key=${encodeURIComponent(endpoint.key)}`
    const model = endpoint.model.replace(/^models\//, '')
    const connectMs = endpoint.connectMs ?? 10_000

    this.socket = new WebSocket(url)
    this.socket.binaryType = 'arraybuffer'
    let open = false
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.end(new LiveModelRefused(`${connectMs / 1000} 秒没有连上 ${this.host}：检查网络或代理`)), connectMs)
      this.failReady = error => { clearTimeout(timer); reject(error) }
      this.socket.addEventListener('open', () => this.send({
        setup: {
          model: `models/${model}`,
          generationConfig: { responseModalities: ['AUDIO'] },
          systemInstruction: { parts: [{ text: system }] },
          tools: [{
            functionDeclarations: [{
              name: ACT,
              description: 'Send command lines to the window. The result says what became of them and shows the window afterwards.',
              parameters: { type: 'OBJECT', properties: { commands: { type: 'ARRAY', items: { type: 'STRING' }, description: 'One command line each, in the order to run them' } }, required: ['commands'] },
              // It waits for the result, which brings the next picture, instead of talking on meanwhile.
              behavior: 'BLOCKING',
            }],
          }],
          contextWindowCompression: { triggerTokens: KEEP_TOKENS, slidingWindow: { targetTokens: KEEP_TOKENS / 2 } },
        },
      }))
      this.socket.addEventListener('message', event => {
        let message: ServerMessage
        // Google sends its JSON as binary frames.
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')) } catch { return }
        if (message.setupComplete !== undefined) { open = true; clearTimeout(timer); resolve() }
        this.take(message)
      })
    })
    // Handled where it is awaited; ended before anything was asked, nobody awaits it.
    this.ready.catch(() => {})
    this.socket.addEventListener('close', event => {
      const why = event.reason === '' ? '' : `：${event.reason.slice(0, 300)}`
      // Turned down before it began (the key, the model's name, a setting it does not take): the same again next time.
      if (!open && [1003, 1007, 1008].includes(event.code)) return this.end(new LiveModelRefused(`模型 ${model} 不能用${why}`))
      this.end(new Error(open ? `和 ${this.host} 的连接断了（${event.code}）${why}` : `连不上 ${this.host}（${event.code}）${why}`))
    })
    // `close` follows it and says why.
    this.socket.addEventListener('error', () => {})
  }

  /** Show it the newest picture. @returns its command lines for it. */
  async show(look: Look, text: string): Promise<string[]> {
    await this.ready
    if (this.ended !== undefined) throw this.ended
    const picture = { inlineData: { mimeType: 'image/jpeg', data: look.still } }
    const answer = new Promise<string[]>((resolve, reject) => { this.waiting = { resolve, reject } })
    const calls = this.calls
    this.calls = []
    if (calls.length === 0) this.send({ clientContent: { turns: [{ role: 'user', parts: [picture, { text }] }], turnComplete: true } })
    else this.send({ toolResponse: { functionResponses: calls.map((call, i) => ({ ...call, response: { result: text }, ...(i === calls.length - 1 ? { parts: [picture] } : {}) })) } })
    return answer
  }

  /** Tokens counted since the last time this was asked. */
  used(): Tokens {
    const used = this.tokens
    this.tokens = { input: 0, output: 0 }
    return used
  }

  end(error: Error): void {
    if (this.ended !== undefined) return
    this.ended = error
    this.failReady(error)
    this.settle()?.reject(error)
    this.socket.close()
  }

  private settle() {
    const waiting = this.waiting
    this.waiting = undefined
    return waiting
  }

  private send(message: object): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  private take(message: ServerMessage): void {
    if (this.ended !== undefined) return
    this.tokens.input += message.usageMetadata?.promptTokenCount ?? 0
    this.tokens.output += message.usageMetadata?.responseTokenCount ?? 0
    const calls = message.toolCall?.functionCalls ?? []
    if (calls.length > 0) {
      this.calls.push(...calls.map(call => ({ id: call.id, name: call.name ?? ACT })))
      // Asked for nothing just now: it was for an older picture. It still gets its result with the next one.
      this.settle()?.resolve(calls.flatMap(call => (Array.isArray(call.args?.commands) ? call.args.commands.map(String) : [])))
      return
    }
    const cancelled = message.toolCallCancellation?.ids
    if (cancelled !== undefined) this.calls = this.calls.filter(call => call.id === undefined || !cancelled.includes(call.id))
    // It finished without calling the tool. A picture can only begin a connection or answer a call, so this one is of no more use.
    if (message.serverContent?.turnComplete === true && this.waiting !== undefined) this.end(new Error('模型没有返回操作'))
  }
}
