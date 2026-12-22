/**
 * A model that is talked to: one connection that stays open, on which it gets
 * the person's voice and pictures of the window, and answers by speaking and
 * by calling its tools. The live mode (mode.ts) knows only this interface;
 * the services behind it are gemini-voice.ts, qwen-voice.ts and, for models
 * asked one request at a time, chat-voice.ts. No speech is
 * turned into text on the way: the texts of what was said come from the
 * service and are only for people to read, and to notice a "stop".
 *
 * A connection that breaks is made again a few times before it is given up.
 */
import { LiveModelRefused, type Look, type LookKind, type Tokens } from './model.ts'
import type { SpeechChange } from './speech.ts'

export interface VoiceTool {
  readonly name: string
  readonly description: string
  /** JSON Schema. */
  readonly parameters: Readonly<Record<string, unknown>>
}

export interface VoiceSetup {
  readonly instructions: string
  readonly tools: readonly VoiceTool[]
  /** Off: its voice is not wanted; a service that can answer in text alone is told to. */
  readonly speak: boolean
}

export interface VoiceCall {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

export interface VoiceEvents {
  /** The newest picture (JPEG, base64); undefined: there is none now. */
  picture(): Promise<string | undefined>
  /** The same with the last moments as a model takes them, and its number; what `act` is told to go by. */
  look(kind: LookKind): Promise<(Look & { readonly n: number }) | undefined>
  /** A piece of its voice: 16-bit PCM, 24 kHz, base64. */
  voice(pcm: string): void
  /** A piece of what it says, as text. */
  said(text: string): void
  /** A piece of what the person said, as text; it can come well after they said it. */
  heard(text: string): void
  /** The person spoke up: what it was saying, and what it wanted done, no longer holds. */
  interrupted(): void
  call(call: VoiceCall): void
  /** These calls are not to be run (any more), nor answered. */
  cancelled(ids: readonly string[]): void
  /** It has finished answering and waits for the person. */
  turnEnd(): void
  tokens(tokens: Tokens): void
  /** The service complained about something, and goes on. */
  trouble(text: string): void
  connection(state: 'open' | 'reconnecting'): void
  /** The connection is gone for good. */
  ended(error: Error): void
}

export interface VoiceLink {
  /** It has a voice of its own; else what it says is only text. */
  readonly speaks: boolean
  /** @throws Error in people's words when the model or the service refuses, or is not reached. */
  open(): Promise<void>
  /** A piece of the microphone (16-bit PCM, 16 kHz, base64), and whether somebody began or finished speaking with it. */
  audio(pcm: string, change: SpeechChange): void
  /** The microphone was turned off, or on again. */
  muted(muted: boolean): void
  /** How the window looks now, in passing. */
  picture(jpeg: string): void
  /** What became of a call; a new picture goes with it. `silent`: nothing is to be said or done about it. `reminder`: for a model that forgets what it is doing. */
  result(call: VoiceCall, text: string, silent: boolean, reminder?: string): Promise<void>
  close(): void
}

/** Waits before the attempts to connect again. */
const RETRY_MS = [300, 1500, 4000]
/** Lost this soon after it was set up, so many times in a row: the service does not want it. */
const SHORT_MS = 10_000
const MAX_SHORT = 3

export abstract class VoiceSocket implements VoiceLink {
  readonly speaks = true
  protected readonly events: VoiceEvents
  private readonly connectMs: number
  private socket: WebSocket | undefined
  /** Set up and usable. */
  private up = false
  private upAt = 0
  private short = 0
  private over = false
  private onReady: () => void = () => {}
  private onRefused: (error: Error) => void = () => {}

  constructor(events: VoiceEvents, options: { readonly connectMs?: number | undefined } = {}) {
    this.events = events
    this.connectMs = options.connectMs ?? 10_000
  }

  /** Where to connect; the name is for messages. */
  protected abstract address(): { readonly url: URL; readonly headers?: Record<string, string>; readonly model: string }
  /** The connection is open: say who we are. */
  protected abstract greet(): void
  protected abstract take(message: any): void
  /** The connection is gone: whatever was under way on it is, too. */
  protected abstract reset(): void
  /** Turned down when connecting again. @returns whether there is another way to try. */
  protected another(): boolean { return false }
  /** What to look at when it cannot be reached. */
  protected abstract readonly hint: string

  abstract audio(pcm: string, change: SpeechChange): void
  abstract muted(muted: boolean): void
  abstract picture(jpeg: string): void
  abstract result(call: VoiceCall, text: string, silent: boolean, reminder?: string): Promise<void>

  open(): Promise<void> { return this.connect() }

  close(): void {
    this.over = true
    this.drop()
  }

  protected get usable(): boolean { return this.up }

  protected send(message: object): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  /** The service has accepted the setup. */
  protected ready(): void {
    this.up = true
    this.upAt = Date.now()
    this.onReady()
  }

  /** The service turned the setup down. */
  protected refuse(message: string): void { this.onRefused(new LiveModelRefused(message)) }

  /** Make a new connection now: this one is about to end, or no longer answers. */
  protected renew(why: string): void {
    if (this.over || !this.up) return
    this.drop()
    void this.again(why)
  }

  private drop(): void {
    const socket = this.socket
    this.socket = undefined
    this.up = false
    socket?.close()
  }

  private connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const { url, headers, model } = this.address()
      const socket = new WebSocket(url, headers === undefined ? {} : { headers })
      socket.binaryType = 'arraybuffer'
      this.socket = socket
      const fail = (error: Error): void => {
        clearTimeout(timer)
        if (this.socket === socket) this.drop()
        reject(error)
      }
      const timer = setTimeout(() => fail(new Error(`${this.connectMs / 1000} 秒没有连上 ${url.host}：检查网络或代理`)), this.connectMs)
      this.onReady = () => { clearTimeout(timer); resolve() }
      this.onRefused = fail
      socket.addEventListener('open', () => { if (this.socket === socket) this.greet() })
      socket.addEventListener('message', event => {
        if (this.socket !== socket) return
        let message: unknown
        // Google sends its JSON as binary frames.
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')) } catch { return }
        this.take(message)
      })
      // `close` follows it and says why.
      socket.addEventListener('error', () => {})
      socket.addEventListener('close', event => {
        if (this.socket !== socket) { clearTimeout(timer); reject(new Error('已经关掉')); return }
        const why = event.reason === '' ? '' : `：${event.reason.slice(0, 300)}`
        if (this.up) {
          this.drop()
          void this.again(`和 ${url.host} 的连接断了（${event.code}）${why}`)
          return
        }
        // Turned down with a reason (the key, the model's name, a setting it does not take): the same again next time.
        fail([1003, 1007, 1008].includes(event.code) ? new LiveModelRefused(`模型 ${model} 不能用${why}`) : new Error(`连不上 ${url.host}（${event.code}）${why === '' ? `：${this.hint}` : why}`))
      })
    })
  }

  private async again(why: string): Promise<void> {
    this.reset()
    this.short = Date.now() - this.upAt < SHORT_MS ? this.short + 1 : 0
    this.events.connection('reconnecting')
    let last = why
    if (this.short < MAX_SHORT) {
      for (const wait of RETRY_MS) {
        await new Promise(resolve => setTimeout(resolve, wait))
        if (this.over) return
        try {
          await this.connect()
          this.events.connection('open')
          return
        } catch (error) {
          if (this.over) return
          last = error instanceof Error ? error.message : String(error)
          if (error instanceof LiveModelRefused && !this.another()) break
        }
      }
    }
    if (this.over) return
    this.over = true
    this.events.ended(new Error(last))
  }
}
