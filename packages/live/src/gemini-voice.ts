/**
 * Talking to one of Gemini's Live models (gemini-live-1, gemini-4-live…):
 * the microphone goes to it as it is, silence included, and it decides itself
 * when somebody spoke to it. Pictures of the window go beside it, at most one
 * a second. A call's result brings the picture taken after it.
 *
 * Its tools do not block (NON_BLOCKING, these models' own default): it goes on
 * listening while something is done, so that a "stop" reaches it. The one model
 * that only knows blocking calls is not told.
 */
import { COMPATIBLE, isGeminiLive, SERVICE } from './gemini-live.ts'
import { VoiceSocket, type VoiceCall, type VoiceEvents, type VoiceSetup } from './voice.ts'

export interface GeminiVoiceEndpoint {
  /** The provider's address, ending in `/v1beta/openai`. */
  readonly baseURL: string
  readonly key: string
  readonly model: string
  readonly connectMs?: number
}

/** The Live models that hold a conversation with tools: not those that only translate or write down, nor the one with an interface of its own. */
export const isGeminiVoice = (baseURL: string, model: string): boolean => isGeminiLive(baseURL, model) && !/translate|transcribe|duplex/.test(model)

/**
 * What it remembers besides the instructions: past this, the older half goes.
 * Every answer costs what is remembered once more, and Google ends a
 * connection with pictures after two minutes without such a limit.
 */
const KEEP_TOKENS = 24_000

interface ServerMessage {
  readonly setupComplete?: unknown
  readonly serverContent?: {
    readonly modelTurn?: { readonly parts?: ReadonlyArray<{ readonly inlineData?: { readonly mimeType?: string; readonly data?: string } }> }
    readonly turnComplete?: boolean
    readonly interactionStatus?: string
    readonly interrupted?: boolean
    readonly inputTranscription?: { readonly text?: string }
    readonly outputTranscription?: { readonly text?: string }
  }
  readonly toolCall?: { readonly functionCalls?: ReadonlyArray<{ readonly id?: string; readonly name?: string; readonly args?: Record<string, unknown> }> }
  readonly toolCallCancellation?: { readonly ids?: readonly string[] }
  readonly sessionResumptionUpdate?: { readonly newHandle?: string; readonly resumable?: boolean }
  readonly goAway?: unknown
  readonly usageMetadata?: { readonly promptTokenCount?: number; readonly responseTokenCount?: number }
}

export class GeminiVoice extends VoiceSocket {
  protected readonly hint = '检查网络或代理，以及模型服务里的 Key'
  private readonly endpoint: GeminiVoiceEndpoint
  private readonly setup: VoiceSetup
  /** Continues the conversation on the next connection. */
  private handle: string | undefined
  /** Calls without a result. */
  private readonly pending = new Set<string>()
  private inTurn = false
  /** It said that this connection is about to end. */
  private leaving = false

  constructor(endpoint: GeminiVoiceEndpoint, setup: VoiceSetup, events: VoiceEvents) {
    super(events, { connectMs: endpoint.connectMs })
    this.endpoint = endpoint
    this.setup = setup
  }

  protected address() {
    const url = new URL(this.endpoint.baseURL)
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
    url.pathname = url.pathname.replace(COMPATIBLE, SERVICE)
    url.search = `?key=${encodeURIComponent(this.endpoint.key)}`
    return { url, model: this.endpoint.model }
  }

  protected greet(): void {
    const model = this.endpoint.model.replace(/^models\//, '')
    const blocking = /3\.1-flash-live/.test(model)
    this.send({
      setup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ['AUDIO'] },
        systemInstruction: { parts: [{ text: this.setup.instructions }] },
        tools: [{ functionDeclarations: this.setup.tools.map(({ name, description, parameters }) => ({ name, description, parametersJsonSchema: parameters, ...(blocking ? {} : { behavior: 'NON_BLOCKING' }) })) }],
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { triggerTokens: KEEP_TOKENS, slidingWindow: { targetTokens: KEEP_TOKENS / 2 } },
        sessionResumption: this.handle === undefined ? {} : { handle: this.handle },
      },
    })
  }

  audio(pcm: string): void {
    if (this.usable) this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm } } })
  }

  muted(muted: boolean): void {
    if (this.usable && muted) this.send({ realtimeInput: { audioStreamEnd: true } })
  }

  picture(jpeg: string): void {
    if (this.usable) this.send({ realtimeInput: { video: { mimeType: 'image/jpeg', data: jpeg } } })
  }

  async result(call: VoiceCall, outcome: string, silent: boolean, reminder?: string): Promise<void> {
    const text = reminder === undefined ? outcome : `${outcome}\n${reminder}`
    if (!this.pending.has(call.id)) return
    const jpeg = await this.events.picture()
    // Cancelled, or the connection made anew, meanwhile: nobody waits for it.
    if (!this.pending.delete(call.id)) return
    this.send({
      toolResponse: {
        functionResponses: [{
          id: call.id, name: call.name, response: { result: text },
          ...(jpeg === undefined ? {} : { parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpeg } }] }),
          ...(silent ? { scheduling: 'SILENT' } : {}),
        }],
      },
    })
  }

  protected reset(): void {
    this.pending.clear()
    this.inTurn = this.leaving = false
  }

  protected override another(): boolean {
    // The conversation it was to go on with is no longer there: a new one.
    const had = this.handle !== undefined
    this.handle = undefined
    return had
  }

  protected take(message: ServerMessage): void {
    if (message.setupComplete !== undefined) this.ready()
    const resume = message.sessionResumptionUpdate
    if (resume?.resumable === true && resume.newHandle !== undefined && resume.newHandle !== '') this.handle = resume.newHandle
    const used = message.usageMetadata
    if (used !== undefined) this.events.tokens({ input: used.promptTokenCount ?? 0, output: used.responseTokenCount ?? 0 })

    const content = message.serverContent
    if (content?.inputTranscription?.text) this.events.heard(content.inputTranscription.text)
    if (content?.interrupted === true) { this.inTurn = false; this.events.interrupted() }
    for (const part of content?.modelTurn?.parts ?? []) {
      const sound = part.inlineData
      if (sound?.data === undefined || !(sound.mimeType ?? '').startsWith('audio/')) continue
      this.inTurn = true
      this.events.voice(sound.data)
    }
    if (content?.outputTranscription?.text) this.events.said(content.outputTranscription.text)

    for (const call of message.toolCall?.functionCalls ?? []) {
      if (call.id === undefined || call.name === undefined) continue
      this.inTurn = true
      this.pending.add(call.id)
      this.events.call({ id: call.id, name: call.name, args: call.args ?? {} })
    }
    const cancelled = message.toolCallCancellation?.ids
    if (cancelled !== undefined && cancelled.length > 0) {
      for (const id of cancelled) this.pending.delete(id)
      this.events.cancelled(cancelled)
    }

    // With a call still open it goes on once that has its result.
    if (content?.turnComplete === true && content.interactionStatus !== 'IN_PROGRESS' && this.pending.size === 0) {
      this.inTurn = false
      this.events.turnEnd()
    }
    if (message.goAway !== undefined) this.leaving = true
    if (this.leaving && !this.inTurn) this.renew('')
  }
}
