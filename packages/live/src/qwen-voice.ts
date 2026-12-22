/**
 * Talking to 阿里云百炼's Qwen-Omni-Realtime models. Beside the address of its
 * OpenAI-compatible service, with the same key.
 *
 * It takes pictures only together with sound, and when it decides itself when
 * somebody has finished speaking, only with theirs: it would never see what a
 * click did before the person speaks again. So it is told each time (its
 * manual mode): the person's words with a picture once they have finished,
 * and after a call its result, then a moment of silence with the new picture.
 * That also sends it no sound while nobody speaks.
 */
import type { SpeechChange } from './speech.ts'
import { VoiceSocket, type VoiceCall, type VoiceEvents, type VoiceSetup } from './voice.ts'

export interface QwenVoiceEndpoint {
  /** The provider's address, ending in `/compatible-mode/v1`. */
  readonly baseURL: string
  readonly key: string
  readonly model: string
  readonly connectMs?: number
  /** No sign of life for this long while it should be answering: connected anew. @default 25000 */
  readonly answerMs?: number
}

const COMPATIBLE = /\/compatible-mode\/v1\/?$/
const SERVICE = '/api-ws/v1/realtime'

/** Any of 百炼's realtime models that take sound and pictures. */
export const isQwenRealtime = (baseURL: string, model: string): boolean => COMPATIBLE.test(new URL(baseURL).pathname) && /omni.*realtime/.test(model)
/** Those before qwen3.5 have no tools. */
export const qwenHasTools = (model: string): boolean => { const version = /qwen(\d+)(?:\.(\d+))?/.exec(model); return version !== null && Number(version[1]) * 100 + Number(version[2] ?? 0) >= 305 }

/** Pieces (of 80 ms) of the microphone kept back, so that a sentence's first sound is there when it is noticed. */
const BEFORE = 6
/** 200 ms without a sound. */
const SILENCE = Buffer.alloc(6400).toString('base64')
/** As base64; larger ones it refuses. */
const MAX_PICTURE = 256 * 1024

interface ServerMessage {
  readonly type?: string
  readonly delta?: unknown
  readonly transcript?: unknown
  readonly name?: string
  readonly call_id?: string
  readonly arguments?: string
  readonly error?: { readonly message?: string; readonly code?: string }
  readonly response?: { readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number } }
}

export class QwenVoice extends VoiceSocket {
  protected readonly hint: string
  private readonly endpoint: QwenVoiceEndpoint
  private readonly setup: VoiceSetup
  private readonly before: string[] = []
  /** The person is speaking: their words go out as they come. */
  private speaking = false
  /** Words of theirs were sent and not answered yet. */
  private spoken = false
  /** It is answering. */
  private busy = false
  /** An answer was called off; the service complains when it was over already. */
  private calledOff = false
  /** Calls without a result, and results not sent yet. */
  private readonly calls = new Set<string>()
  private results: Array<{ id: string; text: string; silent: boolean }> = []
  private advancing = false
  private watch: NodeJS.Timeout | undefined

  constructor(endpoint: QwenVoiceEndpoint, setup: VoiceSetup, events: VoiceEvents) {
    super(events, { connectMs: endpoint.connectMs })
    this.endpoint = endpoint
    this.setup = setup
    this.hint = '检查 Key 和模型名；qwen3.8 的实时模型要用带业务空间 ID 的地址（https://业务空间ID.cn-beijing.maas.aliyuncs.com/compatible-mode/v1）'
  }

  protected address() {
    const url = new URL(this.endpoint.baseURL)
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
    url.pathname = url.pathname.replace(COMPATIBLE, SERVICE)
    url.search = `?model=${encodeURIComponent(this.endpoint.model)}`
    return { url, headers: { authorization: `Bearer ${this.endpoint.key}` }, model: this.endpoint.model }
  }

  /** It speaks first (`session.created`). */
  protected greet(): void {}

  audio(pcm: string, change: SpeechChange): void {
    if (!this.usable) return
    if (change === 'start') {
      this.speaking = this.spoken = true
      this.callOff()
      this.events.interrupted()
      for (const piece of this.before.splice(0)) this.append(piece)
    }
    if (this.speaking) this.append(pcm)
    else { this.before.push(pcm); if (this.before.length > BEFORE) this.before.shift() }
    if (change === 'end' && this.speaking) { this.speaking = false; void this.advance() }
  }

  muted(muted: boolean): void {
    if (!muted) return
    this.before.length = 0
    if (this.speaking) { this.speaking = false; void this.advance() }
  }

  /** Only with sound: while the person speaks. */
  picture(jpeg: string): void {
    if (this.usable && this.speaking) this.show(jpeg)
  }

  async result(call: VoiceCall, outcome: string, silent: boolean, reminder?: string): Promise<void> {
    const text = reminder === undefined ? outcome : `${outcome}\n${reminder}`
    if (!this.calls.delete(call.id)) return
    this.results.push({ id: call.id, text, silent })
    await this.advance()
  }

  protected reset(): void {
    clearTimeout(this.watch)
    this.calls.clear()
    this.results = []
    this.before.length = 0
    this.speaking = this.spoken = this.busy = this.calledOff = false
  }

  override close(): void {
    clearTimeout(this.watch)
    super.close()
  }

  private append(pcm: string): void { this.send({ type: 'input_audio_buffer.append', audio: pcm }) }
  private show(jpeg: string): void { if (jpeg.length <= MAX_PICTURE) this.send({ type: 'input_image_buffer.append', image: jpeg }) }

  private callOff(): void {
    if (!this.busy) return
    this.calledOff = true
    this.send({ type: 'response.cancel' })
  }

  private setBusy(busy: boolean): void {
    this.busy = busy
    clearTimeout(this.watch)
    if (!busy) return
    this.watch = setTimeout(() => this.renew('模型没有回应'), this.endpoint.answerMs ?? 25_000)
    this.watch.unref()
  }

  /** Ask for the next answer once everything it is to know is there: results of its calls, the person's words. */
  private async advance(): Promise<void> {
    if (this.advancing) return
    this.advancing = true
    try {
      if (this.busy || this.calls.size > 0 || !this.usable) return
      const results = this.results.splice(0)
      for (const { id, text } of results) this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: id, output: text } })
      // While they speak the next answer waits for their last word.
      if (this.speaking || (!this.spoken && results.every(r => r.silent))) return
      const jpeg = await this.events.picture()
      if (this.speaking || !this.usable) { if (results.some(r => !r.silent)) this.spoken = true; return }
      if (!this.spoken) this.append(SILENCE)
      if (jpeg !== undefined) this.show(jpeg)
      this.spoken = false
      this.send({ type: 'input_audio_buffer.commit' })
      this.send({ type: 'response.create' })
      this.setBusy(true)
    } finally {
      this.advancing = false
    }
  }

  protected take(message: ServerMessage): void {
    if (this.busy) this.setBusy(true)
    const delta = typeof message.delta === 'string' ? message.delta : undefined
    switch (message.type) {
      case 'session.created':
        this.send({
          type: 'session.update',
          session: {
            modalities: this.setup.speak ? ['text', 'audio'] : ['text'],
            instructions: this.setup.instructions,
            input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
            turn_detection: null,
            tools: this.setup.tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })),
          },
        })
        return
      case 'session.updated': if (!this.usable) this.ready(); return
      case 'response.created': this.calledOff = false; return
      case 'response.audio.delta': if (delta !== undefined && !this.calledOff) this.events.voice(delta); return
      case 'response.audio_transcript.delta': case 'response.text.delta': if (delta !== undefined && !this.calledOff) this.events.said(delta); return
      case 'conversation.item.input_audio_transcription.completed': if (typeof message.transcript === 'string' && message.transcript !== '') this.events.heard(message.transcript); return
      case 'response.function_call_arguments.done': {
        const { call_id: id, name } = message
        if (id === undefined || name === undefined || this.calls.has(id)) return
        this.calls.add(id)
        // Called off: it still wants to hear of its call.
        if (this.calledOff) { void this.result({ id, name, args: {} }, 'Not run: the user spoke.', true); return }
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(message.arguments ?? '{}') as Record<string, unknown> } catch { /* answered as a call without anything in it */ }
        this.events.call({ id, name, args })
        return
      }
      case 'response.done': {
        this.setBusy(false)
        const used = message.response?.usage
        if (used !== undefined) this.events.tokens({ input: used.input_tokens ?? 0, output: used.output_tokens ?? 0 })
        // A call is still being run, or its result waits: it goes on after that.
        if (this.calls.size === 0 && this.results.length === 0) this.events.turnEnd()
        void this.advance()
        return
      }
      case 'error': {
        const text = message.error?.message ?? message.error?.code ?? '没有说原因'
        if (!this.usable) return this.refuse(`模型 ${this.endpoint.model} 不能用：${text.slice(0, 300)}`)
        // Calling off an answer that was just over: nothing is wrong.
        if (this.calledOff) { this.calledOff = false; return }
        this.setBusy(false)
        this.events.trouble(`模型的服务报错：${text.slice(0, 300)}`)
        return
      }
    }
  }
}
