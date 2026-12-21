/**
 * A fake QQ bot open platform (API v2), enough for the QQ channel: the
 * access token, the gateway address, the WebSocket gateway (Hello, Identify,
 * READY, heartbeats, Resume) and direct messages both ways — text, or markdown
 * with a keyboard, or streamed (stream_messages: one message that fills in),
 * and pictures (uploaded and sent in one request; a person's come as attachments);
 * `refuse` makes it turn down keyboards, markdown or streams the way QQ does
 * for a bot not allowed them.
 */
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

export interface FakeQQSent {
  readonly openId: string
  readonly text: string
  readonly msgId?: string
  readonly seq?: number
  readonly markdown?: boolean
  /** The keyboard's buttons by row: what each shows and sends. */
  readonly buttons?: readonly (readonly { label: string; data: string }[])[]
  /** A streamed message: `text` is what it shows now; each piece's text in order; whether it is closed. */
  readonly stream?: { readonly id: string; readonly pieces: readonly string[]; readonly done: boolean }
  /** A picture: its file name and bytes. */
  readonly image?: { readonly name: string; readonly bytes: Buffer }
}

export async function startFakeQQ(options: { appId: string; secret: string; port?: number; heartbeatMs?: number }) {
  const sent: FakeQQSent[] = []
  const identified: { intents: number }[] = []
  const resumed: string[] = []
  const waiters: { match: (m: FakeQQSent) => boolean; resolve: (m: FakeQQSent) => void }[] = []
  let socket: WebSocket | undefined
  let seq = 0
  let messages = 0
  let connections = 0
  const refuse = { keyboard: false, markdown: false, stream: false, tooFast: 0, image: false }
  /**
   * `silent`: the connection in use stays open but nothing comes through either way (a machine asleep, a
   * network gone without a close); a new connection is answered again. `gateway`: this many next /gateway
   * requests fail (the network not back yet).
   */
  const outage: { silent: WebSocket | undefined; gateway: number } = { silent: undefined, gateway: 0 }
  const streams = new Map<string, { message: { text: string; stream: { id: string; pieces: string[]; done: boolean } } & FakeQQSent; index: number }>()
  const token = `tok-${options.appId}`

  const read = (req: IncomingMessage) => new Promise<string>(resolve => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => resolve(body))
  })

  const server = createServer(async (req, res) => {
    const reply = (status: number, body: object) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/app/getAppAccessToken') {
      const body = JSON.parse(await read(req)) as { appId?: string; clientSecret?: string }
      if (body.appId !== options.appId || body.clientSecret !== options.secret) return reply(200, { code: 100016, message: 'invalid appid or secret' })
      return reply(200, { access_token: token, expires_in: '7200' })
    }
    if (req.headers.authorization !== `QQBot ${token}`) return reply(401, { err_code: 11243, message: 'token invalid' })
    if (url.pathname === '/gateway') {
      if (outage.gateway > 0) { outage.gateway--; return reply(502, { code: 502, message: 'bad gateway' }) }
      return reply(200, { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/websocket` })
    }
    const streamTo = /^\/v2\/users\/([^/]+)\/stream_messages$/.exec(url.pathname)
    if (streamTo !== null && req.method === 'POST') {
      const body = JSON.parse(await read(req)) as { input_mode?: string; input_state?: number; index?: number; content_raw?: string; msg_id?: string; msg_seq?: number; stream_msg_id?: string; is_wakeup?: boolean }
      const fail = (code: number, message: string) => reply(200, { code, err_code: code, message })
      if (refuse.stream) return fail(11253, 'no permission')
      if (body.msg_id === undefined) return fail(40034005, 'msg_id required')
      let stream = body.stream_msg_id === undefined ? undefined : streams.get(body.stream_msg_id)
      if (body.stream_msg_id !== undefined && stream === undefined) return fail(40004, 'no such stream')
      if (stream === undefined) {
        if (body.index !== 0) return fail(40004, 'the first piece is index 0')
        const id = `stream-${streams.size + 1}`
        const message = { openId: decodeURIComponent(streamTo[1]!), text: '', markdown: true, msgId: body.msg_id, ...(body.msg_seq === undefined ? {} : { seq: body.msg_seq }), stream: { id, pieces: [] as string[], done: false } }
        stream = { message, index: -1 }
        streams.set(id, stream)
        sent.push(message)
      }
      const text = body.content_raw ?? ''
      if (stream.message.stream.done) return fail(40004, 'stream closed')
      if (refuse.tooFast > 0 && body.index !== 0 && body.input_state !== 10) { refuse.tooFast--; return fail(50002, 'too fast') }
      if (body.index !== stream.index + 1) return fail(40004, 'index out of order')
      if (!text.startsWith(stream.message.text)) return fail(40007, 'prefix changed')
      stream.index++
      stream.message.stream.pieces.push(text)
      stream.message.text = text
      stream.message.stream.done = body.input_state === 10
      for (const waiter of [...waiters]) if (waiter.match(stream.message)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(stream.message) }
      return reply(200, { id: stream.message.stream.id, timestamp: new Date().toISOString() })
    }
    const files = /^\/v2\/users\/([^/]+)\/files$/.exec(url.pathname)
    if (files !== null && req.method === 'POST') {
      const body = JSON.parse(await read(req)) as { file_type?: number; file_name?: string; file_data?: string; url?: string; srv_send_msg?: boolean }
      const fail = (code: number, message: string) => reply(400, { code, err_code: code, message })
      if (body.file_type !== 1) return fail(40034001, 'file_type')
      // As QQ: a data: URL is not base64.
      if (body.file_data === undefined || body.file_data === '' || body.file_data.startsWith('data:')) return fail(40011007, '请求协议解析失败')
      if (refuse.image) return fail(40034004, '富媒体信息转存失败，请重试')
      if (body.srv_send_msg !== true) return reply(200, { file_uuid: 'uuid', file_info: 'info', ttl: 86400 })
      const message: FakeQQSent = { openId: decodeURIComponent(files[1]!), text: '', image: { name: body.file_name ?? '', bytes: Buffer.from(body.file_data, 'base64') } }
      sent.push(message)
      for (const waiter of [...waiters]) if (waiter.match(message)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message) }
      return reply(200, { id: `ROBOT1.0_img_${sent.length}`, file_uuid: 'uuid', file_info: 'info', ttl: 86400 })
    }
    const to = /^\/v2\/users\/([^/]+)\/messages$/.exec(url.pathname)
    if (to !== null && req.method === 'POST') {
      const body = JSON.parse(await read(req)) as { content?: string; msg_type?: number; markdown?: { content?: string }; keyboard?: { content?: { rows?: { buttons?: { render_data?: { label?: string }; action?: { data?: string } }[] }[] } }; msg_id?: string; msg_seq?: number }
      if (body.keyboard !== undefined && refuse.keyboard) return reply(200, { code: 304003, err_code: 304003, message: 'keyboard not allowed' })
      if (body.msg_type === 2 && refuse.markdown) return reply(200, { code: 304004, err_code: 304004, message: 'markdown not allowed' })
      const buttons = body.keyboard?.content?.rows?.map(r => (r.buttons ?? []).map(b => ({ label: b.render_data?.label ?? '', data: b.action?.data ?? '' })))
      const message: FakeQQSent = {
        openId: decodeURIComponent(to[1]!), text: body.msg_type === 2 ? body.markdown?.content ?? '' : body.content ?? '',
        ...(body.msg_type === 2 ? { markdown: true } : {}), ...(buttons === undefined ? {} : { buttons }),
        ...(body.msg_id === undefined ? {} : { msgId: body.msg_id }), ...(body.msg_seq === undefined ? {} : { seq: body.msg_seq }),
      }
      sent.push(message)
      for (const waiter of [...waiters]) if (waiter.match(message)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message) }
      return reply(200, { id: `ROBOT1.0_${sent.length}`, timestamp: new Date().toISOString() })
    }
    reply(404, { err_code: 404, message: 'not found' })
  })
  const wss = new WebSocketServer({ server, path: '/websocket' })
  wss.on('connection', ws => {
    socket = ws
    connections++
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: options.heartbeatMs ?? 30_000 } }))
    ws.on('message', data => {
      if (outage.silent === ws) return
      const payload = JSON.parse(String(data)) as { op: number; d: { token?: string; intents?: number; session_id?: string } }
      if (payload.op === 2) {
        if (payload.d.token !== `QQBot ${token}`) { ws.close(4004); return }
        identified.push({ intents: payload.d.intents ?? 0 })
        ws.send(JSON.stringify({ op: 0, s: ++seq, t: 'READY', d: { version: 1, session_id: 'sess-1', user: { id: 'bot', username: 'ADG', bot: true }, shard: [0, 1] } }))
      } else if (payload.op === 6) {
        resumed.push(payload.d.session_id ?? '')
        ws.send(JSON.stringify({ op: 0, s: ++seq, t: 'RESUMED', d: '' }))
      } else if (payload.op === 1) {
        ws.send(JSON.stringify({ op: 11 }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    base,
    sent,
    identified,
    resumed,
    /** Turn down messages with a keyboard, any markdown, or streams; `tooFast`: this many next pieces of a stream, as too frequent. */
    refuse,
    connected: () => socket !== undefined && socket.readyState === socket.OPEN,
    outage,
    /** How many times the bot has opened the gateway connection. */
    connections: () => connections,
    /** The connection in use goes quiet without closing (see `outage.silent`). */
    silence() { outage.silent = socket },
    /** A person's direct message to the bot; `repeat` sends the same message twice, as QQ may; `images`: pictures with it (their addresses). @returns its id. */
    sendMessage(input: { openId: string; text: string; repeat?: boolean; images?: { url: string; contentType?: string }[] }): string {
      const id = `ROBOT1.0_in_${++messages}`
      const attachments = input.images?.map(i => ({ content_type: i.contentType ?? 'image/jpeg', filename: 'photo.jpg', url: i.url }))
      const frame = JSON.stringify({ op: 0, s: ++seq, t: 'C2C_MESSAGE_CREATE', id: `C2C_MESSAGE_CREATE:${id}`, d: { id, content: input.text, author: { id: input.openId, user_openid: input.openId }, timestamp: new Date().toISOString(), ...(attachments === undefined ? {} : { attachments }) } })
      if (outage.silent !== socket) {
        socket?.send(frame)
        if (input.repeat === true) socket?.send(frame)
      }
      return id
    },
    /** Drop the connection the way the gateway does when it wants a reconnect. */
    drop(code = 4009) { socket?.close(code) },
    waitForMessage(match: (m: FakeQQSent) => boolean, timeoutMs = 5000): Promise<FakeQQSent> {
      const found = sent.find(match)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no such QQ message in time')), timeoutMs)
        waiters.push({ match, resolve: m => { clearTimeout(timer); resolve(m) } })
      })
    },
    async close() {
      for (const client of wss.clients) client.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
