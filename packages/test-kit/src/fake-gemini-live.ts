/**
 * A fake of Gemini's Live API (BidiGenerateContent over a WebSocket), enough
 * for live control: the setup, pictures arriving as a user turn or in a tool's
 * result, and the model answering with a call of its tool. As the real one, it
 * sends its JSON in binary frames, says audio beside its calls, and turns a
 * wrong key or model down by closing with a reason.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

export interface FakeLivePicture {
  /** The picture's number since the server started, from 0; and the connection it came on. */
  readonly n: number
  readonly connection: number
  readonly jpeg: Buffer
  readonly text: string
  /** `turn`: it began a conversation; `result`: it came in the result of a call. */
  readonly by: 'turn' | 'result'
}

/** What to do about a picture: command lines for the tool; `speak`: end the turn with words only; `silent`: nothing; or close the connection. */
export type FakeLiveAnswer = readonly string[] | 'speak' | 'silent' | { readonly close: number; readonly reason: string }

export interface FakeGeminiLiveOptions {
  readonly key: string
  readonly model: string
  readonly respond: (picture: FakeLivePicture) => FakeLiveAnswer | Promise<FakeLiveAnswer>
  readonly port?: number
}

const PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

export async function startFakeGeminiLive(options: FakeGeminiLiveOptions) {
  const pictures: FakeLivePicture[] = []
  const setups: Array<Record<string, any>> = []
  const problems: string[] = []
  const open = new Set<WebSocket>()
  let calls = 0
  const http = createServer((_request, response) => { response.writeHead(404); response.end() })
  const server = new WebSocketServer({ server: http, path: PATH })
  server.on('connection', (socket, request) => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    const send = (message: object) => { if (socket.readyState === socket.OPEN) socket.send(Buffer.from(JSON.stringify(message))) }
    const connection = setups.length
    let pending: string | undefined
    let set = false
    socket.on('message', async data => {
      const message = JSON.parse(String(data)) as Record<string, any>
      if (!set) {
        if (new URL(request.url ?? '/', 'http://x').searchParams.get('key') !== options.key) return socket.close(1007, 'API key not valid. Please pass a valid API key.')
        if (message.setup?.model !== `models/${options.model}`) return socket.close(1008, `${message.setup?.model} is not found for API version v1beta, or is not supported for bidiGenerateContent.`)
        set = true
        setups.push(message.setup)
        return send({ setupComplete: {} })
      }
      const parts: any[] = message.clientContent?.turns?.at(-1)?.parts ?? []
      const results: any[] = message.toolResponse?.functionResponses ?? []
      const by = results.length > 0 ? 'result' : 'turn'
      if (by === 'result' && results.at(-1).id !== pending) problems.push(`a result for ${results.at(-1).id}, but ${pending} was called`)
      if (by === 'turn' && pending !== undefined) problems.push(`a new turn while ${pending} waits for its result`)
      const image = (by === 'result' ? results.at(-1).parts ?? [] : parts).find((p: any) => p.inlineData !== undefined)?.inlineData
      if (image?.mimeType !== 'image/jpeg') { problems.push('no picture'); return }
      pending = undefined
      const picture: FakeLivePicture = { n: pictures.length, connection, by, jpeg: Buffer.from(image.data, 'base64'), text: by === 'result' ? results.at(-1).response.result : parts.find(p => p.text !== undefined)?.text ?? '' }
      pictures.push(picture)
      const answer = await options.respond(picture)
      if (answer === 'silent') return
      if (typeof answer === 'object' && 'close' in answer) return socket.close(answer.close, answer.reason)
      send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } })
      if (answer === 'speak') return send({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 300, responseTokenCount: 20, totalTokenCount: 320 } })
      pending = `call-${++calls}`
      send({ toolCall: { functionCalls: [{ id: pending, name: 'act', args: { commands: answer } }] }, usageMetadata: { promptTokenCount: 300, responseTokenCount: 10, totalTokenCount: 310 } })
    })
  })
  await new Promise<void>(resolve => http.listen(options.port ?? 0, '127.0.0.1', resolve))
  return {
    /** What a provider is given as its address. */
    baseURL: `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1beta/openai`,
    pictures,
    /** The setup of every connection that was let in, in order. */
    setups,
    /** What the client did against the protocol. */
    problems,
    open: () => open.size,
    close: async () => {
      for (const socket of open) socket.terminate()
      server.close()
      await new Promise(resolve => http.close(resolve))
    },
  }
}
export type FakeGeminiLive = Awaited<ReturnType<typeof startFakeGeminiLive>>
