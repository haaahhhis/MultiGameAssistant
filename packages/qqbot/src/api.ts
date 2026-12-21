/**
 * The QQ official bot's open API (bot.q.qq.com, API v2): an access token from
 * the AppID and AppSecret, direct messages out over HTTPS, and direct
 * messages in over the WebSocket gateway — so, like Feishu's long
 * connection, no public address is needed.
 *
 * - Token: POST /app/getAppAccessToken; valid about two hours, asked again a
 *   minute before it runs out.
 * - Gateway: GET /gateway gives the address; Hello → Identify (intents
 *   GROUP_AND_C2C_EVENT) → READY; heartbeats with the last sequence; after a
 *   drop, Resume with the session, else Identify again.
 * - Staying connected: a connection can die without closing (the screen off
 *   and the machine asleep, Wi-Fi gone): a heartbeat QQ did not acknowledge by
 *   the next one, a connection not READY within a while, or the clock jumping
 *   ahead (the process was suspended) drops it and connects again at once.
 *   Connecting again never gives up while the network is down: it waits
 *   longer each time, up to a minute; only the close codes after which
 *   connecting cannot help (wrong credentials, a banned bot) stop it.
 * - Send: POST /v2/users/{openid}/messages, text (msg_type 0) or markdown
 *   (msg_type 2, open to every bot in direct messages), which may carry a
 *   keyboard of buttons. Ours are command buttons that send at once (action
 *   type 2, enter): pressing one sends its text as the person's message, so
 *   it is answered like a typed reply and needs no INTERACTION intent (which
 *   must be applied for; Identify fails without it). A reply carries the
 *   message's id and a sequence (several replies to one message); without
 *   them it is an active message, which a person may have turned off.
 * - Stream: POST /v2/users/{openid}/stream_messages, a markdown message that
 *   fills in as it is written (replace mode: each piece is the whole text so
 *   far, starting with what is shown), as a reply to a message.
 * - Image: POST /v2/users/{openid}/files with the picture itself (file_data,
 *   plain base64) and srv_send_msg, which uploads and sends it in one request
 *   as an active message. Uploading first and sending its file_info as a
 *   media message (msg_type 7) is refused by QQ for some bots (40034004
 *   富媒体信息转存失败), so it is not used.
 * - In: a person's pictures come as the message's attachments, each with a
 *   download address (sometimes without its https://).
 */

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'failed'

/** A direct message to the bot. */
export interface QQMessage {
  readonly id: string
  /** The sender's user_openid (one per bot). */
  readonly openId: string
  readonly name?: string
  readonly text: string
  /** Pictures sent with it: where to download each. */
  readonly images?: readonly { readonly url: string; readonly contentType?: string }[]
}

/** A button under a message: pressing it sends `send` as the person's message. */
export interface QQButton {
  readonly label: string
  readonly send: string
  readonly primary?: boolean
}

/** A message out: text, or markdown with buttons in rows (at most 5 rows of 5). */
export interface QQOutgoing {
  readonly text: string
  readonly markdown?: boolean
  readonly buttons?: readonly (readonly QQButton[])[]
}

/** A piece of a streamed message (see {@link QQApi.streamMessage}). */
export interface QQStreamPiece {
  readonly text: string
  /** 0, 1, 2, … within the stream. */
  readonly index: number
  readonly done: boolean
  readonly streamId?: string | undefined
  readonly reply: { readonly msgId: string; readonly seq: number }
  /** A reply to a message older than QQ takes replies to (is_wakeup). */
  readonly wakeup?: boolean
}

export interface QQApi {
  /** @throws QQError when the AppID / AppSecret are wrong. */
  token(): Promise<string>
  /** @returns the sent message's id. `reply`: the message answered and which answer to it this is (1, 2, …). */
  sendText(openId: string, text: string, reply?: { readonly msgId: string; readonly seq: number }): Promise<string>
  /** The same for any message: markdown, and buttons under it. @throws QQError when QQ does not take it (e.g. buttons the bot may not send). */
  sendMessage(openId: string, message: QQOutgoing, reply?: { readonly msgId: string; readonly seq: number }): Promise<string>
  /**
   * One piece of a streamed markdown message (stream_messages): the whole text so far, which must start
   * with what the message already shows. The first piece (no `streamId`) makes the message and gives its
   * id; `done` closes it. A stream is always a reply to a person's message. @returns the stream's id.
   */
  streamMessage(openId: string, piece: QQStreamPiece): Promise<string>
  /** A picture (PNG or JPEG), uploaded and sent in one request (an active message). @returns the sent message's id. */
  sendImage(openId: string, image: Buffer, name: string): Promise<string>
  /** Open the gateway; reconnects by itself after a drop. */
  connect(handlers: { message(event: QQMessage): void }, onState: (state: ConnectionState, error?: string) => void): Promise<void>
  connectionState(): ConnectionState
  close(): void
}

/** A QQ open platform error, with its code and a hint for people. */
export class QQError extends Error {
  readonly code: number | undefined
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'QQError'
    this.code = code
  }
}

/** Hints for the codes people hit while setting up a bot. */
const HINTS: Readonly<Record<number, string>> = {
  100007: 'AppID 不对，或者机器人被封禁、删除了',
  100016: 'AppID 或 AppSecret 不对',
  10004: '没有这个机器人：检查 AppID',
  11241: '缺少凭证',
  11243: '凭证不对',
  11253: '机器人还没有这个接口的权限：在 QQ 开放平台申请',
  11265: '机器人已被封禁',
  40034005: '要回复的消息已经过期',
  22009: '消息发送太频繁，被限制了',
  40054005: '对方关闭了机器人的主动消息',
  40007: '流式消息已经显示的开头不能改',
  50002: '流式消息发得太频繁，被限制了',
}

/** The gateway's close codes after which connecting again cannot help. */
const FATAL_CLOSE: Readonly<Record<number, string>> = {
  4004: '鉴权失败：AppID 或 AppSecret 不对',
  4013: '订阅的事件无效',
  4014: '机器人没有接收单聊消息的权限：在 QQ 开放平台开通「单聊」能力',
  4914: '机器人已下架，只能连接沙箱环境',
  4915: '机器人已被封禁',
}

/** GROUP_AND_C2C_EVENT: direct messages (C2C_MESSAGE_CREATE). */
const INTENTS = 1 << 25
const TOKEN_MARGIN_MS = 60_000
const RECONNECT_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000]
const SEEN_KEPT = 500
/** A request to the open platform gives up after this long (after a wake the network may hang rather than fail). */
const REQUEST_TIMEOUT_MS = 30_000
/** A connection not READY (or RESUMED) this long after it opened is dropped. */
const READY_TIMEOUT_MS = 30_000
/** How often the clock is checked for a jump (the process suspended while the machine slept). */
const WATCH_EVERY_MS = 10_000
/** A tick this much later than due means the process did not run in between. */
const SLEPT_MS = 30_000

export interface HttpApiOptions {
  readonly appId: string
  readonly secret: string
  /** API base. @default https://api.bot.qq.com */
  readonly base?: string
  readonly fetch?: typeof fetch
  readonly WebSocket?: typeof WebSocket
  readonly now?: () => number
  /** Waits before connecting again after a drop; the last repeats. @default [1s, 5s, 15s, 30s, 1min] */
  readonly reconnectDelaysMs?: readonly number[]
  /** How long a new connection may take to be READY. @default 30s */
  readonly readyTimeoutMs?: number
  /** How often the clock is checked for a jump; 0: not checked. @default 10s */
  readonly watchEveryMs?: number
  readonly log: { info(message: string): void; warn(message: string): void }
}

export function httpApi(options: HttpApiOptions): QQApi {
  const base = (options.base ?? 'https://api.bot.qq.com').replace(/\/$/, '')
  const doFetch = options.fetch ?? fetch
  const Socket = options.WebSocket ?? WebSocket
  const now = options.now ?? Date.now
  const delays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
  const readyTimeout = options.readyTimeoutMs ?? READY_TIMEOUT_MS
  const watchEvery = options.watchEveryMs ?? WATCH_EVERY_MS
  let cached: { token: string; until: number } | undefined
  let state: ConnectionState = 'idle'
  let socket: WebSocket | undefined
  let closed = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let session: { id: string; seq: number | null } | undefined
  let attempts = 0
  let listeners: { handlers: { message(event: QQMessage): void }; onState: (state: ConnectionState, error?: string) => void } | undefined
  const seen = new Set<string>()

  const token = async (): Promise<string> => {
    if (cached !== undefined && now() < cached.until - TOKEN_MARGIN_MS) return cached.token
    const response = await doFetch(`${base}/app/getAppAccessToken`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId: options.appId, clientSecret: options.secret }), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const body = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number | string; code?: number; message?: string }
    if (typeof body.access_token !== 'string' || body.access_token === '') throw platformError('获取凭证', body.code, body.message ?? `HTTP ${response.status}`)
    cached = { token: body.access_token, until: now() + Number(body.expires_in ?? 7200) * 1000 }
    return cached.token
  }

  const request = async <T>(what: string, method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> => {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: { Authorization: `QQBot ${await token()}`, 'Content-Type': 'application/json; charset=utf-8' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let json: unknown = {}
    try { json = text === '' ? {} : JSON.parse(text) } catch { json = { message: `HTTP ${response.status}` } }
    const parsed = json as T & { err_code?: number; code?: number; message?: string }
    const code = parsed.err_code ?? (response.ok ? undefined : parsed.code)
    if (!response.ok || (code !== undefined && code !== 0)) throw platformError(what, code, parsed.message ?? `HTTP ${response.status}`)
    return parsed
  }

  const setState = (next: ConnectionState, error?: string) => {
    state = next
    listeners?.onState(next, error)
  }

  /** Stop listening to a connection: what it does from now on counts for nothing. @returns whether it was the one in use. */
  const detach = (ws: WebSocket): boolean => {
    if (socket !== ws) return false
    socket = undefined
    clearInterval(heartbeat)
    heartbeat = undefined
    clearTimeout(readyTimer)
    readyTimer = undefined
    return true
  }

  /** Connect again after a while (at once: `soon`); a failed try schedules the next, waiting longer each time. */
  const reconnect = (why: string, error?: string, soon = false): void => {
    if (closed || reconnectTimer !== undefined) return
    setState('connecting', error)
    const delay = soon ? 0 : delays[Math.min(attempts, delays.length - 1)] ?? 0
    attempts++
    options.log.info(`qq: ${why}, connecting again in ${Math.round(delay / 1000)}s`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void open().catch(error => {
        if (closed) return
        if (isFatal(error)) setState('failed', messageOf(error))
        else reconnect(`connecting failed (${messageOf(error)})`, messageOf(error))
      })
    }, delay)
    reconnectTimer.unref?.()
  }

  /** Give up on a connection that went quiet or never became ready (its close may never come) and connect again. */
  const drop = (ws: WebSocket, why: string, soon: boolean): void => {
    if (!detach(ws)) return
    try { ws.close(4000) } catch { /* already closing */ }
    reconnect(why, undefined, soon)
  }

  const open = async (): Promise<void> => {
    if (closed) return
    if (state !== 'connecting') setState('connecting')
    const { url } = await request<{ url: string }>('获取连接地址', 'GET', '/gateway')
    if (closed) return
    const ws = new Socket(url)
    socket = ws
    readyTimer = setTimeout(() => drop(ws, 'the gateway was not ready in time', false), readyTimeout)
    readyTimer.unref?.()
    /** Whether QQ acknowledged the last heartbeat. */
    let acked = true
    const send = (payload: object) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload)) }
    ws.addEventListener('message', event => {
      if (socket !== ws) return
      let payload: { op?: number; d?: unknown; s?: number; t?: string }
      try { payload = JSON.parse(String(event.data)) as typeof payload } catch { return }
      if (typeof payload.s === 'number' && session !== undefined) session.seq = payload.s
      if (payload.op === 10) {
        const interval = Number((payload.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval ?? 41_250)
        clearInterval(heartbeat)
        acked = true
        heartbeat = setInterval(() => {
          // The last one went unanswered: the connection is dead even if it never closed.
          if (!acked) return drop(ws, 'a heartbeat was not acknowledged', true)
          acked = false
          send({ op: 1, d: session?.seq ?? null })
        }, interval)
        heartbeat.unref?.()
        void token().then(t => {
          if (session !== undefined) send({ op: 6, d: { token: `QQBot ${t}`, session_id: session.id, seq: session.seq } })
          else send({ op: 2, d: { token: `QQBot ${t}`, intents: INTENTS, shard: [0, 1], properties: {} } })
        }, error => {
          if (!isFatal(error)) return drop(ws, `no token (${messageOf(error)})`, false)
          detach(ws)
          ws.close()
          setState('failed', messageOf(error))
        })
      } else if (payload.op === 11) {
        acked = true
      } else if (payload.op === 0 && (payload.t === 'READY' || payload.t === 'RESUMED')) {
        if (payload.t === 'READY') session = { id: String((payload.d as { session_id?: string }).session_id ?? ''), seq: payload.s ?? null }
        clearTimeout(readyTimer)
        readyTimer = undefined
        attempts = 0
        setState('connected')
      } else if (payload.op === 0 && payload.t === 'C2C_MESSAGE_CREATE') {
        const d = payload.d as { id?: string; content?: string; author?: { user_openid?: string; id?: string; username?: string }; attachments?: { content_type?: string; url?: string }[] }
        const id = String(d.id ?? '')
        const openId = d.author?.user_openid ?? d.author?.id ?? ''
        // The same message may come twice (and again after a resume).
        if (id === '' || openId === '' || seen.has(id)) return
        seen.add(id)
        if (seen.size > SEEN_KEPT) seen.delete(seen.values().next().value!)
        const images = (d.attachments ?? [])
          .filter(a => typeof a.url === 'string' && a.url !== '' && (a.content_type === undefined || a.content_type.startsWith('image/')))
          .map(a => ({ url: /^https?:\/\//i.test(a.url!) ? a.url! : `https://${a.url!.replace(/^\/+/, '')}`, ...(a.content_type === undefined ? {} : { contentType: a.content_type }) }))
        listeners?.handlers.message({ id, openId, text: (d.content ?? '').trim(), ...(d.author?.username ? { name: d.author.username } : {}), ...(images.length === 0 ? {} : { images }) })
      } else if (payload.op === 7) {
        ws.close(4009)
      } else if (payload.op === 9) {
        // The session cannot be resumed: identify again on the next connection.
        session = undefined
        ws.close(4006)
      }
    })
    ws.addEventListener('close', event => {
      if (!detach(ws) || closed) return
      const fatal = FATAL_CLOSE[event.code]
      if (fatal !== undefined) {
        setState('failed', fatal)
        return
      }
      if (event.code === 4006 || event.code === 4007) session = undefined
      reconnect(`gateway closed (${event.code})`)
    })
    ws.addEventListener('error', () => { /* the close that follows says what to do */ })
  }

  /**
   * The clock, checked every few seconds: a tick far later than due means the process did not run (the
   * machine slept, the screen off). Its connection is most likely dead by now: connect again at once.
   */
  const startWatch = (): void => {
    clearInterval(watch)
    if (watchEvery <= 0) return
    let last = now()
    watch = setInterval(() => {
      const at = now()
      const late = at - last - watchEvery
      last = at
      if (late < SLEPT_MS || closed) return
      options.log.info(`qq: the clock jumped ${Math.round(late / 1000)}s ahead (the computer slept?)`)
      attempts = 0
      if (socket !== undefined) drop(socket, 'woke up', true)
      else if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        reconnect('woke up', undefined, true)
      }
    }, watchEvery)
    watch.unref?.()
  }

  const sendMessage = async (openId: string, message: QQOutgoing, reply?: { readonly msgId: string; readonly seq: number }): Promise<string> => {
    const body = message.markdown === true
      ? { msg_type: 2, markdown: { content: message.text }, ...(message.buttons === undefined || message.buttons.length === 0 ? {} : { keyboard: keyboardOf(message.buttons) }) }
      : { msg_type: 0, content: message.text }
    const sent = await request<{ id?: string }>('发送消息', 'POST', `/v2/users/${encodeURIComponent(openId)}/messages`, {
      ...body, ...(reply === undefined ? {} : { msg_id: reply.msgId, msg_seq: reply.seq }),
    })
    return sent.id ?? ''
  }

  return {
    token,
    sendText: (openId, text, reply) => sendMessage(openId, { text }, reply),
    sendMessage,
    async streamMessage(openId, piece) {
      const sent = await request<{ id?: string }>('发送流式消息', 'POST', `/v2/users/${encodeURIComponent(openId)}/stream_messages`, {
        input_mode: 'replace', input_state: piece.done ? 10 : 1, index: piece.index, content_type: 'markdown', content_raw: piece.text,
        msg_id: piece.reply.msgId, msg_seq: piece.reply.seq,
        ...(piece.streamId === undefined ? {} : { stream_msg_id: piece.streamId }), ...(piece.wakeup === true ? { is_wakeup: true } : {}),
      })
      return sent.id ?? piece.streamId ?? ''
    },
    async sendImage(openId, image, name) {
      const sent = await request<{ id?: string }>('发送图片', 'POST', `/v2/users/${encodeURIComponent(openId)}/files`, {
        file_type: 1, file_name: name, file_data: image.toString('base64'), srv_send_msg: true,
      }, 120_000)
      return sent.id ?? ''
    },
    async connect(handlers, onState) {
      closed = false
      listeners = { handlers, onState }
      attempts = 0
      startWatch()
      await open()
    },
    connectionState: () => state,
    close() {
      closed = true
      listeners = undefined
      clearInterval(watch)
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      const ws = socket
      if (ws !== undefined) detach(ws)
      ws?.close()
      session = undefined
      state = 'idle'
    },
  }
}

/** Our buttons as QQ's custom keyboard: command buttons anyone in the chat may press, sending at once. */
export function keyboardOf(rows: readonly (readonly QQButton[])[]): object {
  return {
    content: {
      rows: rows.slice(0, 5).map((row, r) => ({
        buttons: row.slice(0, 5).map((button, i) => ({
          id: `${r}-${i}`,
          render_data: { label: button.label, visited_label: button.label, style: button.primary === true ? 1 : 0 },
          action: { type: 2, permission: { type: 2 }, data: button.send, enter: true, unsupport_tips: `请直接回复「${button.send}」` },
        })),
      })),
    },
  }
}

function platformError(what: string, code: number | undefined, detail: string): QQError {
  const hint = code === undefined ? undefined : HINTS[code]
  return new QQError(`${what}失败：${hint ?? detail}${code === undefined ? '' : `（${code}）`}`, code)
}

/** Codes after which trying again cannot help: wrong credentials, a bot that is gone or banned. */
const FATAL_CODES = new Set([100007, 100016, 10004, 11265])

/** An error connecting again would only repeat (anything else — the network, a timeout, a 5xx — is worth another try). */
function isFatal(error: unknown): boolean {
  return error instanceof QQError && error.code !== undefined && FATAL_CODES.has(error.code)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
