/**
 * Fakes of the two services the live mode talks to: Gemini's Live API with the
 * microphone open, and 阿里云百炼's Qwen-Omni-Realtime. Written from their
 * documentation, not from recordings: they check what the client may send and
 * when (`problems`), and answer as `respond` says once somebody has spoken or
 * a call has its result. For the Gemini one, sound louder than a hum is
 * speech, and 400 ms of quiet after it the end; Qwen is told by the client.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { startFakeLlm, type FakeLlm, type FakeReply } from './fake-llm.ts'

export interface FakeTurn {
  readonly by: 'speech' | 'result'
  /** From 0, over all connections. */
  readonly n: number
  readonly connection: number
  /** The newest picture it has. */
  readonly picture: Buffer | undefined
  /** A call's result. */
  readonly text: string
}
export interface FakeTurnAnswer {
  /** What the person said, as the service wrote it down. */
  readonly heard?: string
  readonly say?: string
  readonly call?: { readonly name: string; readonly args: object }
}
export interface FakeVoiceOptions {
  readonly key: string
  readonly model: string
  readonly respond: (turn: FakeTurn) => FakeTurnAnswer | Promise<FakeTurnAnswer>
  readonly port?: number
}

type Send = (message: object) => void
interface Connection { readonly socket: WebSocket; readonly send: Send }

/** 100 ms of its voice. */
const VOICE = Buffer.alloc(4800, 1).toString('base64')

function loud(pcm: Buffer): boolean {
  let sum = 0
  for (let i = 0; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2
  return Math.sqrt(sum / Math.max(1, pcm.length / 2)) > 700
}

async function serve(path: string, port: number | undefined, accept: (connection: Connection, request: { url: URL; authorization: string | undefined }) => void) {
  const connections: Connection[] = []
  const http = createServer((_request, response) => { response.writeHead(404); response.end() })
  const server = new WebSocketServer({ server: http, path })
  server.on('connection', (socket, request) => {
    const connection: Connection = { socket, send: message => { if (socket.readyState === socket.OPEN) socket.send(Buffer.from(JSON.stringify(message)), { binary: true }) } }
    connections.push(connection)
    accept(connection, { url: new URL(request.url ?? '/', 'http://x'), authorization: request.headers.authorization })
  })
  await new Promise<void>(resolve => http.listen(port ?? 0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    connections,
    close: async () => {
      for (const { socket } of connections) socket.terminate()
      server.close()
      await new Promise(resolve => http.close(resolve))
    },
  }
}

/** What both offer a test. */
interface Common {
  /** What a provider is given as its address. */
  readonly baseURL: string
  /** Every message of the client, but for its sound. */
  readonly received: Array<Record<string, any>>
  /** What the client did against the documentation. */
  readonly problems: string[]
  /** The setup of every connection that was let in, in order. */
  readonly setups: Array<Record<string, any>>
  /** Milliseconds of sound that arrived. */
  sound(): number
  /** Say something of its own accord, on the newest connection. */
  push(message: object): void
  /** End the newest connection. */
  drop(code: number, reason?: string): void
  close(): Promise<void>
}

export async function startFakeGeminiVoice(options: FakeVoiceOptions): Promise<Common> {
  const received: Array<Record<string, any>> = [], setups: Array<Record<string, any>> = [], problems: string[] = []
  let sound = 0, turns = 0, calls = 0
  const served = await serve('/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', options.port, ({ socket, send }, { url }) => {
    let set = false, speaking = false, quiet = 0
    let picture: Buffer | undefined
    let connection = -1
    const pending = new Set<string>()
    const answer = async (by: FakeTurn['by'], text: string): Promise<void> => {
      const reply = await options.respond({ by, n: turns++, connection, picture, text })
      if (reply.heard !== undefined) send({ serverContent: { inputTranscription: { text: reply.heard } } })
      if (reply.say !== undefined) {
        send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: VOICE } }] } } })
        send({ serverContent: { outputTranscription: { text: reply.say } } })
      }
      if (reply.call !== undefined) {
        const id = `call-${++calls}`
        pending.add(id)
        send({ toolCall: { functionCalls: [{ id, name: reply.call.name, args: reply.call.args }] } })
      }
      send({ serverContent: { generationComplete: true } })
      send({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 500, responseTokenCount: 30, totalTokenCount: 530 } })
    }
    socket.on('message', data => {
      const message = JSON.parse(String(data)) as Record<string, any>
      if (!set) {
        if (url.searchParams.get('key') !== options.key) return socket.close(1007, 'API key not valid. Please pass a valid API key.')
        if (message.setup?.model !== `models/${options.model}`) return socket.close(1008, `${message.setup?.model} is not found for API version v1beta, or is not supported for bidiGenerateContent.`)
        set = true
        connection = setups.length
        setups.push(message.setup)
        send({ setupComplete: {} })
        return send({ sessionResumptionUpdate: { newHandle: `handle-${connection}`, resumable: true } })
      }
      const audio = message.realtimeInput?.audio
      if (audio !== undefined) {
        if (audio.mimeType !== 'audio/pcm;rate=16000') problems.push(`sound as ${audio.mimeType}`)
        const pcm = Buffer.from(audio.data, 'base64')
        const ms = pcm.length / 32
        sound += ms
        if (loud(pcm)) {
          quiet = 0
          if (!speaking) {
            speaking = true
            // Speaking up ends what it was saying and calls off what it asked for.
            send({ serverContent: { interrupted: true } })
            if (pending.size > 0) { send({ toolCallCancellation: { ids: [...pending] } }); pending.clear() }
          }
        } else if (speaking && (quiet += ms) >= 400) { speaking = false; void answer('speech', '') }
        return
      }
      received.push(message)
      const video = message.realtimeInput?.video
      if (video !== undefined) {
        if (video.mimeType !== 'image/jpeg') problems.push(`a picture as ${video.mimeType}`)
        picture = Buffer.from(video.data, 'base64')
      }
      for (const result of message.toolResponse?.functionResponses ?? []) {
        if (!pending.delete(result.id)) { problems.push(`a result for ${result.id}, which does not wait for one`); continue }
        const image = result.parts?.find((p: any) => p.inlineData !== undefined)?.inlineData
        if (image !== undefined) picture = Buffer.from(image.data, 'base64')
        if (result.scheduling !== 'SILENT') void answer('result', result.response.result)
      }
    })
  })
  return {
    baseURL: `${served.origin}/v1beta/openai`, received, problems, setups, sound: () => sound, close: served.close,
    push: message => served.connections.at(-1)!.send(message),
    drop: (code, reason) => served.connections.at(-1)!.socket.close(code, reason),
  }
}

export async function startFakeQwenVoice(options: FakeVoiceOptions): Promise<Common> {
  const received: Array<Record<string, any>> = [], setups: Array<Record<string, any>> = [], problems: string[] = []
  let sound = 0, turns = 0, calls = 0
  const served = await serve('/api-ws/v1/realtime', options.port, ({ socket, send }, { url, authorization }) => {
    if (authorization !== `Bearer ${options.key}`) return socket.close(1008, 'Incorrect API key provided.')
    if (url.searchParams.get('model') !== options.model) return socket.close(1008, `Model not exist: ${url.searchParams.get('model')}`)
    let connection = -1
    let buffered = 0, picture: Buffer | undefined, committed = false, asked = false
    let running: { cancelled: boolean } | undefined
    const pending = new Set<string>()
    const fault = (text: string) => { problems.push(text); send({ type: 'error', error: { type: 'invalid_request_error', message: text } }) }
    let result = ''
    send({ type: 'session.created', session: {} })
    socket.on('message', async data => {
      const message = JSON.parse(String(data)) as Record<string, any>
      if (message.type !== 'input_audio_buffer.append') received.push(message)
      switch (message.type) {
        case 'session.update':
          connection = setups.length
          setups.push(message.session)
          return send({ type: 'session.updated', session: message.session })
        case 'input_audio_buffer.append': { const ms = Buffer.from(message.audio, 'base64').length / 32; sound += ms; buffered += ms; return }
        case 'input_image_buffer.append':
          if (buffered === 0) return fault('a picture before any sound')
          if (message.image.length > 256 * 1024) return fault('the picture is too large')
          picture = Buffer.from(message.image, 'base64')
          return
        case 'input_audio_buffer.commit':
          if (buffered === 0) return fault('the buffer is empty')
          buffered = 0
          committed = true
          return send({ type: 'input_audio_buffer.committed' })
        case 'conversation.item.create':
          if (!pending.delete(message.item?.call_id)) return fault(`a result for ${message.item?.call_id}, which does not wait for one`)
          result = message.item.output
          asked = true
          return
        case 'response.cancel':
          if (running === undefined) return send({ type: 'error', error: { message: 'Conversation has none active response' } })
          running.cancelled = true
          return
        case 'response.create': {
          if (running !== undefined) return fault('Conversation already has an active response')
          if (!committed && !asked) return fault('nothing to answer')
          if (pending.size > 0) return fault('a call still waits for its result')
          const by = asked ? 'result' : 'speech'
          committed = asked = false
          const mine = running = { cancelled: false }
          send({ type: 'response.created', response: { status: 'in_progress' } })
          const reply = await options.respond({ by, n: turns++, connection, picture, text: by === 'result' ? result : '' })
          if (reply.heard !== undefined) send({ type: 'conversation.item.input_audio_transcription.completed', transcript: reply.heard })
          if (reply.say !== undefined && !mine.cancelled) {
            if (setups.at(-1)!.modalities.includes('audio')) {
              send({ type: 'response.audio_transcript.delta', delta: reply.say })
              send({ type: 'response.audio.delta', delta: VOICE })
            } else send({ type: 'response.text.delta', delta: reply.say })
          }
          if (reply.call !== undefined && !mine.cancelled) {
            const id = `call-${++calls}`
            pending.add(id)
            send({ type: 'response.function_call_arguments.done', call_id: id, name: reply.call.name, arguments: JSON.stringify(reply.call.args) })
          }
          running = undefined
          return send({ type: 'response.done', response: { status: mine.cancelled ? 'cancelled' : 'completed', usage: { input_tokens: 400, output_tokens: 20 } } })
        }
        default: return fault(`unknown event ${message.type}`)
      }
    })
  })
  return {
    baseURL: `${served.origin}/compatible-mode/v1`, received, problems, setups, sound: () => sound, close: served.close,
    push: message => served.connections.at(-1)!.send(message),
    drop: (code, reason) => served.connections.at(-1)!.socket.close(code, reason),
  }
}
export type FakeVoice = Common

/** Sound for tests, 16 kHz: a tone as loud as speech, or a quiet hum. Pieces of 80 ms, base64. */
export function fakeSpeech(ms: number): string[] { return tone(ms, 6000) }
export function fakeQuiet(ms: number): string[] { return tone(ms, 40) }
function tone(ms: number, height: number): string[] {
  const pieces: string[] = []
  for (let from = 0; from < ms; from += 80) {
    const pcm = Buffer.alloc(2560)
    for (let i = 0; i < 1280; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 1280 * 2 * Math.PI * 20) * height), i * 2)
    pieces.push(pcm.toString('base64'))
  }
  return pieces
}

export interface FakeChatVoiceOptions {
  readonly respond: (turn: FakeTurn) => FakeTurnAnswer & { readonly reply?: FakeReply }
  /** It leaves recordings out, as some relays do. */
  readonly deaf?: boolean
  /** The numbers in the clip it is tried out with, by the number of that check (@adg/live's `senseLabels`): it has no eyes. Absent: it leaves videos out. */
  readonly sees?: (check: number) => readonly string[]
}
export interface FakeChatVoice {
  readonly baseURL: string
  /** What came that it could make nothing of. */
  readonly problems: string[]
  /** The requests, without the first one: whether it hears. */
  readonly requests: ReadonlyArray<Record<string, unknown>>
  /** The recordings that came with them, as WAV files. */
  readonly recordings: ReadonlyArray<Buffer | undefined>
  close(): Promise<void>
}

/**
 * A model that hears and sees and is asked one request at a time over Chat
 * Completions, as gemini-3.8-flash is: `input_audio` is what it hears, the
 * last picture the present. It answers in the lines it is told to
 * (`call.args.commands` are the commands), or with `reply` as it is.
 */
export async function startFakeChatVoice(options: FakeChatVoiceOptions & { readonly model: string }): Promise<FakeChatVoice> {
  const problems: string[] = [], requests: Array<Record<string, unknown>> = [], recordings: Array<Buffer | undefined> = []
  const data = (url: unknown): Buffer => Buffer.from(String(url).replace(/^data:[^,]*,/, ''), 'base64')
  const llm: FakeLlm = await startFakeLlm({
    models: [options.model],
    respond: body => {
      const parts = ((body['messages'] as Array<{ content: unknown }>).at(-1)!.content as Array<Record<string, any>>)
      const sound = parts.find(part => part['type'] === 'input_audio')?.['input_audio']
      const wav = sound === undefined ? undefined : data(sound.data)
      if (wav !== undefined && (sound.format !== 'wav' || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(40) !== wav.length - 44 || !loud(wav.subarray(44)))) problems.push('a recording that is no WAV file with sound')
      const text = String(parts.find(part => part['type'] === 'text')?.['text'] ?? '')
      const picture = parts.filter(part => part['type'] === 'image_url').at(-1)?.['image_url'].url
      const check = /^Check (\d+)\./.exec(text)?.[1]
      if (check !== undefined) {
        if (wav === undefined || !parts.some(part => part['type'] === 'video_url')) problems.push('tried out without a recording or without a video')
        return { text: `${options.deaf === true ? 'none' : '3'}\n${options.sees?.(Number(check)).join(' ') ?? 'none'}` }
      }
      if (picture === undefined) { problems.push('no picture'); return { text: '' } }
      const answer = options.respond({ by: wav === undefined ? 'result' : 'speech', n: requests.length, connection: 0, picture: data(picture), text })
      requests.push(body)
      recordings.push(wav)
      if (answer.reply !== undefined) return answer.reply
      const commands = (answer.call?.args as { commands?: string[] } | undefined)?.commands ?? []
      return { text: [...(answer.heard === undefined ? [] : [`heard ${answer.heard}`]), ...(answer.say === undefined ? [] : [`say ${answer.say}`]), ...commands].join('\n') }
    },
  })
  return { baseURL: `${llm.url}/v1`, problems, requests, recordings, close: () => llm.close() }
}
