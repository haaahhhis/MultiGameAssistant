/**
 * The QQ channel (远程连接 → QQ 机器人): settings, connection and self-check;
 * notices and 助手's conversation out as text to the allowed people; their
 * direct messages in, answered as replies. What a message means is decided
 * by `@adg/notify` (a reply like "停止" acts on a notice, anything else goes
 * to 助手). Messages go as markdown, with buttons under notices, approvals and
 * the agent's questions (to the person whose conversation asks; other
 * sessions' stay in the app): a button sends its choice as the person's
 * message, answered like a typed one. QQ may refuse buttons (custom ones can
 * need the platform's approval) or markdown: then the message goes without
 * them, as text saying what to reply, and the bot remembers not to try again
 * until it reconnects.
 *
 * A person's message goes to 助手 at once, also while it works: into the turn
 * going on, like a message typed in the app (插入当前轮次). What 助手 says while
 * it works reaches them while it types it: each piece one streamed message
 * that fills in (stream_messages) and closes as soon as the piece is said —
 * QQ shows a streamed message closed after later messages once more, at the
 * end; the round's last piece is then its summary, so the reply adds only why
 * it stopped early, if it did. Where QQ takes no streams, each piece goes
 * as a message once it is said. Everything to one person goes out in order,
 * as replies to their latest message while QQ takes them (an hour, a few per
 * message), else as active messages.
 *
 * Pictures go both ways: a notice's screenshot and what 助手 sends with
 * chat_send_image go as pictures (uploaded and sent in one request); pictures a
 * person sends come to 助手 with their message.
 */
import type { ApprovalRequested, ChannelCheck, ChannelStatus, QQPending, QQSettings, QuestionItem, QuestionRequested } from '@adg/protocol'
import { approvalText, finalKey, questionText, replyMarkdown, replyPlain, replyRest, type Actor, type Channel, type MirrorPost, type Notice, type Reply, type Said, type Typing } from '@adg/notify'
import { QQError, type ConnectionState, type QQApi, type QQButton, type QQMessage } from './api.ts'

/** What the bot needs from `@adg/notify`. */
export interface NotifyPort {
  /** `onSay`: what the agent says while it works, as it says it; `onTyping`: its words while it types them. */
  inbound(message: { actor: Actor; text: string; images?: readonly Buffer[]; onSay?: (said: Said) => void; onTyping?: (typing: Typing) => void }): Promise<Reply>
  /** The question the agent waits for this person to answer next: its choices go under the reply. */
  nextQuestion?(actor: Actor): QuestionItem | undefined
}

/** A message as markdown with buttons, and as the text it falls back to. */
export interface Outgoing {
  readonly markdown: string
  readonly plain: string
  readonly buttons?: readonly (readonly QQButton[])[]
}

/** Codes that are not about the message's form: sending it another way would not help. */
const NOT_FORMAT = new Set([11241, 11243, 11265, 22009, 40034005, 40054005])

export interface QQState {
  settings: QQSettings
  pending: QQPending[]
}

export interface BotOptions {
  readonly createApi: (credentials: { appId: string; secret: string }) => QQApi
  readonly secret: () => Promise<string | undefined>
  readonly load: () => Promise<QQState>
  readonly save: (state: QQState) => Promise<void>
  readonly notify: () => NotifyPort | undefined
  readonly changed: () => void
  readonly log: { info(message: string): void; warn(message: string): void }
  /** How long a reply may take before "收到，正在处理…" is sent. @default 4000 */
  readonly ackAfterMs?: number
  /** Waits before trying again after a start that did not connect; the last repeats. @default [5s, 15s, 30s, 1min, 5min] */
  readonly retryDelaysMs?: readonly number[]
  /** How often a message being typed is brought up to date, at most. @default 400 */
  readonly streamEveryMs?: number
  /** Downloads a picture a person sent. @default fetch */
  readonly download?: (url: string) => Promise<Buffer>
}

/** A message 助手 is typing to one person, shown as QQ's streamed message (stream_messages). */
interface Stream {
  readonly openId: string
  readonly reply: { readonly msgId: string; readonly seq: number }
  readonly wakeup: boolean
  /** QQ's id for it, once its first piece is in. */
  id: string | undefined
  /** The next piece's index. */
  index: number
  /** What it shows. */
  shown: string
  /** What it should show next. */
  want: string
  /** When a piece last went. */
  last: number
  timer: ReturnType<typeof setTimeout> | undefined
  /** Closing (its words are said); then what to send instead if it cannot show them. */
  closing: Outgoing | undefined
  /** QQ refused a piece: what it shows stays as it is. */
  broken: boolean
}

export const DEFAULT_QQ: QQSettings = { enabled: false, allowedUsers: [] }

const KEEP_PENDING = 20
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 300_000]
/** A reply to a person's message is a passive message for an hour; later it goes as an active one. */
const PASSIVE_MS = 55 * 60_000
/** QQ takes this many replies to one message. */
const MAX_REPLIES = 5
/** A message being typed is brought up to date this often, at most: often enough to read as typing, well under QQ's limit. */
const STREAM_EVERY_MS = 400
/** QQ: pieces of a streamed message came too fast. */
const STREAM_TOO_FAST = 50002
/** A picture sent to the bot is taken up to this size. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** What of 助手's words each person got, at most (keys). */
const KEEP_GOT = 200

export class QQBot implements Channel {
  readonly id = 'qq'
  readonly name = 'QQ'
  readonly #options: BotOptions
  #state: QQState = { settings: DEFAULT_QQ, pending: [] }
  #api: QQApi | undefined
  #connection: ConnectionState = 'idle'
  #error: string | undefined
  #checks: ChannelCheck[] = []
  #secretConfigured = false
  /** Each person's messages out, one after another: what 助手 says arrives in the order it said it. */
  readonly #outbox = new Map<string, Promise<void>>()
  /** Each person's latest message: what goes to them is a reply to it while QQ takes one. */
  readonly #replyTo = new Map<string, { msgId: string; at: number; seq: number }>()
  /** What of 助手's words each person got (reply.ts keys): answers to two messages following one turn, and the mirror, say each thing once. */
  readonly #got = new Map<string, Set<string>>()
  /** Messages being typed, by `openId:attempt`. */
  readonly #streams = new Map<string, Stream>()
  /** Approvals and questions asked of a person here: id → their user_openid. */
  readonly #asked = new Map<string, string>()
  /** What QQ took or refused since connecting (undefined: not tried yet). */
  #formats: { markdown?: boolean; buttons?: boolean; stream?: boolean } = {}
  #generation = 0
  #retryTimer: ReturnType<typeof setTimeout> | undefined
  #retries = 0

  constructor(options: BotOptions) {
    this.#options = options
  }

  get state(): Readonly<QQState> & { secretConfigured: boolean } {
    return { ...this.#state, secretConfigured: this.#secretConfigured }
  }

  async start(): Promise<void> {
    this.#state = await this.#options.load()
    await this.restart()
  }

  /** (Re)connect with the current settings and secret; runs the self-check. */
  async restart(): Promise<void> {
    const generation = ++this.#generation
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#api?.close()
    this.#api = undefined
    this.#connection = 'idle'
    this.#error = undefined
    const secret = await this.#options.secret().catch(() => undefined)
    this.#secretConfigured = secret !== undefined && secret !== ''
    const { settings } = this.#state
    if (!settings.enabled || settings.appId === undefined || !this.#secretConfigured) {
      this.#checks = this.#configChecks()
      this.#options.changed()
      return
    }
    const api = this.#options.createApi({ appId: settings.appId, secret: secret! })
    this.#api = api
    this.#formats = {}
    await this.check()
    if (generation !== this.#generation) return
    if (this.#checks.find(c => c.id === 'token')?.ok !== true) {
      this.#retryLater(generation)
      return
    }
    try {
      await api.connect({ message: event => this.#onMessage(event) }, (state, error) => {
        if (generation !== this.#generation) return
        this.#connection = state
        this.#error = error
        // Connecting again (after a drop, the computer waking up) shows why the last try failed, if it did.
        this.#setCheck('ws', state === 'connected' ? true : state === 'failed' ? false : null, state === 'failed' ? error : state === 'connecting' && error !== undefined ? `正在重新连接（上次：${error}）` : undefined)
        if (state === 'connected') this.#retries = 0
        this.#options.changed()
      })
    } catch (error) {
      this.#connection = 'failed'
      this.#error = message(error)
      this.#setCheck('ws', false, this.#error)
      this.#retryLater(generation)
    }
    this.#options.changed()
  }

  #retryLater(generation: number): void {
    if (generation !== this.#generation || this.#retryTimer !== undefined) return
    const delays = this.#options.retryDelaysMs ?? RETRY_DELAYS_MS
    if (delays.length === 0) return
    const delay = delays[Math.min(this.#retries, delays.length - 1)]!
    this.#retries++
    this.#options.log.info(`qq: not connected, trying again in ${Math.round(delay / 1000)}s`)
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      if (generation === this.#generation) void this.restart().catch(error => this.#options.log.warn(`qq reconnect failed: ${message(error)}`))
    }, delay)
    this.#retryTimer.unref?.()
  }

  stop(): void {
    this.#generation++
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#api?.close()
    this.#api = undefined
    this.#connection = 'idle'
    for (const stream of this.#streams.values()) clearTimeout(stream.timer)
    this.#streams.clear()
  }

  // ── settings ──────────────────────────────────────────────────────────

  async configure(patch: { enabled?: boolean | undefined; appId?: string | null | undefined }): Promise<void> {
    const next: QQSettings = { ...this.#state.settings }
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.appId !== undefined) { if (patch.appId === null || patch.appId === '') delete next.appId; else next.appId = patch.appId }
    const reconnect = next.enabled !== this.#state.settings.enabled || next.appId !== this.#state.settings.appId
    this.#state = { ...this.#state, settings: next }
    await this.#options.save(this.#state)
    if (reconnect) await this.restart()
    else this.#options.changed()
  }

  async allow(openId: string, name: string | undefined, now = Date.now()): Promise<void> {
    const users = this.#state.settings.allowedUsers.filter(u => u.openId !== openId)
    users.push({ openId, addedAt: now, ...(name === undefined || name === '' ? {} : { name }) })
    this.#state = { settings: { ...this.#state.settings, allowedUsers: users }, pending: this.#state.pending.filter(p => p.openId !== openId) }
    await this.#options.save(this.#state)
    this.#setCheck('users', true)
    this.#options.changed()
    await this.#api?.sendText(openId, '你已被允许使用 MultiGameAssistant 机器人：和 MultiGameAssistant 的对话会同步到这里，脚本出问题时也会通知你。直接发消息就能让它干活，例如「现在什么状态」。').catch(() => {})
  }

  /** Take someone off the list, or dismiss them from the pending ones. */
  async remove(openId: string): Promise<void> {
    this.#state = {
      settings: { ...this.#state.settings, allowedUsers: this.#state.settings.allowedUsers.filter(u => u.openId !== openId) },
      pending: this.#state.pending.filter(p => p.openId !== openId),
    }
    await this.#options.save(this.#state)
    this.#options.changed()
  }

  // ── status and self-check ─────────────────────────────────────────────

  status(): ChannelStatus {
    const { settings } = this.#state
    const configured = settings.appId !== undefined && this.#secretConfigured
    const state: ChannelStatus['state'] = !settings.enabled || !configured ? 'off'
      : this.#connection === 'connected' ? 'ready'
        : this.#connection === 'failed' || this.#checks.some(c => c.ok === false && c.id !== 'users') ? 'error'
          : this.#api === undefined ? 'off' : 'connecting'
    const detail = !settings.enabled ? '填写 AppID 和 AppSecret，保存后启用'
      : !configured ? '还没有填写 AppID 和 AppSecret'
        : this.#error ?? this.#checks.find(c => c.ok === false)?.detail
    return { id: this.id, name: this.name, state, ...(detail === undefined ? {} : { detail }), recipients: settings.allowedUsers.length, checks: this.#checks }
  }

  /** Credentials, the gateway, recipients. */
  async check(): Promise<ChannelCheck[]> {
    const checks = this.#configChecks()
    const api = this.#api
    if (api !== undefined) {
      try {
        await api.token()
        put(checks, 'token', true, '凭证有效')
      } catch (error) {
        put(checks, 'token', false, message(error))
      }
      const state = api.connectionState()
      put(checks, 'ws', state === 'connected' ? true : state === 'failed' ? false : null, state === 'connected' ? '已连接' : state === 'failed' ? this.#error ?? '连接失败' : '正在连接…')
    }
    this.#checks = checks
    this.#options.changed()
    return checks
  }

  #configChecks(): ChannelCheck[] {
    const { settings } = this.#state
    const configured = settings.appId !== undefined && this.#secretConfigured
    const people = settings.allowedUsers.length > 0
    return [
      { id: 'config', label: 'AppID 与 AppSecret', ok: configured, ...(configured ? {} : { detail: settings.appId === undefined ? '填写 AppID' : '填写 AppSecret' }) },
      { id: 'token', label: '凭证有效', ok: null },
      { id: 'ws', label: '消息连接（WebSocket）', ok: null },
      { id: 'users', label: '已允许的用户', ok: people, ...(people ? {} : { detail: '在 QQ 里给机器人发一条消息，然后在下面「待允许」里允许自己' }) },
    ]
  }

  #setCheck(id: string, ok: boolean | null, detail?: string): void {
    put(this.#checks, id, ok, detail)
  }

  // ── out ───────────────────────────────────────────────────────────────

  async send(notice: Notice): Promise<void> {
    this.#ready()
    const people = this.#state.settings.allowedUsers
    if (people.length === 0) throw new Error('还没有允许任何 QQ 用户')
    const errors: string[] = []
    let delivered = 0
    for (const { openId } of people) {
      try {
        await this.#post(openId, noticeMessage(notice))
        delivered++
      } catch (error) {
        errors.push(message(error))
        continue
      }
      if (notice.image !== undefined) await this.#picture(openId, notice.image).catch(error => this.#post(openId, `（截图没发出去：${message(error)}；在软件里能看到）`).catch(() => {}))
    }
    if (delivered === 0) throw new Error(errors[0] ?? '没有发出去')
  }

  /** A picture to every allowed person, `caption` first. */
  async sendImage(image: Buffer, caption: string | undefined): Promise<void> {
    this.#ready()
    const people = this.#state.settings.allowedUsers
    if (people.length === 0) throw new Error('还没有允许任何 QQ 用户')
    const errors: string[] = []
    for (const { openId } of people) {
      try {
        if (caption !== undefined && caption !== '') await this.#post(openId, caption)
        await this.#picture(openId, image)
      } catch (error) {
        errors.push(message(error))
      }
    }
    if (errors.length === people.length) throw new Error(errors[0]!)
  }

  /** A picture to one person, after what is already on its way to them. */
  #picture(openId: string, image: Buffer): Promise<void> {
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.${image[0] === 0xff && image[1] === 0xd8 ? 'jpg' : 'png'}`
    return this.#enqueue(openId, async () => { await this.#ready().sendImage(openId, image, name) })
  }

  async sendTo(openId: string, notice: Notice): Promise<void> {
    if (!this.#allowed(openId)) throw new Error('这个 QQ 用户没有被允许')
    this.#ready()
    await this.#post(openId, noticeText(notice))
    if (notice.image !== undefined) await this.#picture(openId, notice.image).catch(error => this.#post(openId, `（截图没发出去：${message(error)}；在软件里能看到）`).catch(() => {}))
  }

  /** 助手's conversation, to each allowed person but `except`, and but whoever got these words already. */
  async mirror(post: MirrorPost, except: string | undefined): Promise<void> {
    this.#ready()
    const message: Outgoing = post.markdown === true ? { markdown: post.text, plain: plainText(post.text) } : { markdown: post.text, plain: post.text }
    const sends: Promise<void>[] = []
    for (const { openId } of this.#state.settings.allowedUsers) {
      if (openId === except || !this.#first(openId, post.key)) continue
      sends.push(this.#post(openId, message))
    }
    await Promise.all(sends)
  }

  /** A conversation's approvals, to its person only, as text; other sessions' stay in the app. */
  readonly approvals = {
    active: (owner: string | undefined) => owner !== undefined && this.#connection === 'connected' && this.#allowed(owner),
    ask: async (request: ApprovalRequested, owner: string | undefined) => {
      this.#ready()
      await this.#post(owner!, approvalMessage(request))
      this.#asked.set(request.approvalId, owner!)
    },
    resolved: async (approvalId: string, outcome: string) => this.#settled(approvalId, outcome === 'cancelled' ? 'agent 已取消这个操作' : outcome === 'unavailable' ? '这个确认已失效' : undefined),
  }

  /** The agent's questions, routed like approvals. */
  readonly questions = {
    active: (owner: string | undefined) => this.approvals.active(owner),
    ask: async (request: QuestionRequested, owner: string | undefined) => {
      this.#ready()
      await this.#post(owner!, questionMessage(request))
      this.#asked.set(request.questionId, owner!)
    },
    resolved: async (questionId: string, outcome: string) => this.#settled(questionId, outcome === 'cancelled' ? 'agent 不再等这个回答了' : outcome === 'unavailable' ? '这个问题已失效' : undefined),
  }

  /** An approval or question is over: say so when it ended without an answer (an answer's reply says itself). */
  async #settled(id: string, note: string | undefined): Promise<void> {
    const owner = this.#asked.get(id)
    this.#asked.delete(id)
    if (owner === undefined || note === undefined || this.#api === undefined) return
    await this.#post(owner, `（${note}）`).catch(() => {})
  }

  /**
   * To one person, after what is already on its way to them: as a reply to their latest message while QQ
   * takes one, else (or when QQ refuses the reply) as an active message.
   */
  #post(openId: string, message: Outgoing | string): Promise<void> {
    return this.#enqueue(openId, () => this.#sendNow(openId, message))
  }

  /** Run `job` for this person after what is already on its way to them. */
  #enqueue(openId: string, job: () => Promise<void>): Promise<void> {
    const next = (this.#outbox.get(openId) ?? Promise.resolve()).catch(() => {}).then(job)
    this.#outbox.set(openId, next)
    void next.catch(() => {}).then(() => { if (this.#outbox.get(openId) === next) this.#outbox.delete(openId) })
    return next
  }

  async #sendNow(openId: string, message: Outgoing | string): Promise<void> {
    const api = this.#ready()
    const send = async (reply?: { msgId: string; seq: number }) => {
      if (typeof message === 'string') await api.sendText(openId, message, reply)
      else await this.#deliver(api, openId, message, reply)
    }
    const reply = this.#nextReply(openId)
    if (reply === undefined) return send()
    try {
      await send(reply)
    } catch {
      this.#replyTo.delete(openId)
      await send()
    }
  }

  // ── typing: QQ's streamed messages ────────────────────────────────────

  /** 助手's words while it types them: one QQ message that fills in, kept up to date about once a second. */
  #typing(openId: string, typing: Typing): void {
    const at = `${openId}:${typing.id}`
    const stream = this.#streams.get(at)
    if (typing.kind !== 'typing') {
      this.#streams.delete(at)
      if (stream === undefined) return
      if (typing.kind === 'committed' && this.#first(openId, typing.key)) {
        // Its words are said: it closes now, before anything else reaches this person — QQ shows a streamed message
        // closed after later messages once more, at the end. They are this person's now: said again (a reply, the mirror), they do not go again.
        const words = typing.key.slice(typing.key.indexOf(':') + 1)
        void this.#finish(stream, words, { markdown: words, plain: plainText(words) }).catch(() => {})
        return
      }
      // Came to nothing (or its words already went as a message of their own): what it shows cannot be taken back, so it ends there.
      void this.#finish(stream, typing.kind === 'dropped' && stream.want !== '' ? `${stream.want}…` : stream.want, undefined).catch(() => {})
      return
    }
    if (stream === undefined) {
      if (this.#formats.stream === false || this.#formats.markdown === false) return
      const reply = this.#streamReply(openId)
      if (reply === undefined) return
      const started: Stream = { openId, ...reply, id: undefined, index: 0, shown: '', want: typing.text, last: 0, timer: undefined, closing: undefined, broken: false }
      this.#streams.set(at, started)
      this.#schedule(started)
      return
    }
    if (stream.closing !== undefined || stream.broken) return
    stream.want = typing.text
    this.#schedule(stream)
  }

  /**
   * The message still being typed whose words `text` turned out to be (they, or the summary that starts
   * with them): the words were said before the stream's end came. Taken, to be closed with `text`.
   */
  #typed(openId: string, key: string | undefined, text: string): Stream | undefined {
    if (key === undefined) return undefined
    for (const [at, stream] of this.#streams) {
      if (stream.openId !== openId || stream.closing !== undefined || stream.want === '' || !text.startsWith(stream.want)) continue
      this.#streams.delete(at)
      return stream
    }
    return undefined
  }

  /** A stream is a reply to the person's latest message: while QQ takes replies to it, else as a wake-up (is_wakeup). */
  #streamReply(openId: string): { reply: { msgId: string; seq: number }; wakeup: boolean } | undefined {
    const passive = this.#nextReply(openId)
    if (passive !== undefined) return { reply: passive, wakeup: false }
    const latest = this.#replyTo.get(openId)
    return latest === undefined ? undefined : { reply: { msgId: latest.msgId, seq: ++latest.seq }, wakeup: true }
  }

  #schedule(stream: Stream): void {
    if (stream.timer !== undefined) return
    const wait = Math.max(0, stream.last + (this.#options.streamEveryMs ?? STREAM_EVERY_MS) - Date.now())
    stream.timer = setTimeout(() => {
      stream.timer = undefined
      void this.#enqueue(stream.openId, () => this.#piece(stream)).catch(() => {})
    }, wait)
    stream.timer.unref?.()
  }

  /**
   * Close a typed message with `text` (what its words became). When QQ cannot show them there (the text
   * no longer starts with what it shows, or QQ refuses), `instead` goes as a message of its own.
   */
  #finish(stream: Stream, text: string, instead: Outgoing | undefined): Promise<void> {
    clearTimeout(stream.timer)
    stream.timer = undefined
    stream.want = text
    stream.closing = instead ?? { markdown: '', plain: '' }
    return this.#enqueue(stream.openId, () => this.#piece(stream))
  }

  /** Bring a typed message up to date, or close it; runs in the person's outbox. */
  async #piece(stream: Stream): Promise<void> {
    const closing = stream.closing
    if (closing === undefined && (stream.broken || stream.want === stream.shown || !stream.want.startsWith(stream.shown))) return
    if (closing !== undefined && stream.index < 0) return
    const instead = closing !== undefined && closing.markdown !== '' ? closing : undefined
    // Closing one that shows nothing yet with nothing to say, or one QQ stopped taking: the words, if any, as a message.
    if (closing !== undefined && (stream.broken || stream.id === undefined && (instead === undefined || stream.want === ''))) {
      stream.index = -1
      if (instead !== undefined) await this.#sendNow(stream.openId, instead)
      return
    }
    const fits = stream.want.startsWith(stream.shown)
    const text = fits ? stream.want : stream.shown
    const done = closing !== undefined
    try {
      const id = await this.#ready().streamMessage(stream.openId, { text, index: stream.index, done, streamId: stream.id, reply: stream.reply, wakeup: stream.wakeup })
      stream.id ??= id
      stream.index = done ? -1 : stream.index + 1
      stream.shown = text
      stream.last = Date.now()
      this.#formats.stream = true
      if (done && !fits && instead !== undefined) await this.#sendNow(stream.openId, instead)
    } catch (error) {
      // Too fast: this piece is skipped, the next one brings it up to date.
      if (!done && error instanceof QQError && error.code === STREAM_TOO_FAST) {
        stream.last = Date.now()
        this.#schedule(stream)
        return
      }
      const first = stream.id === undefined
      stream.broken = true
      if (first && !stream.wakeup && error instanceof QQError && this.#formats.stream !== true) {
        this.#formats.stream = false
        this.#options.log.info(`qq: streamed messages not accepted (${errorText(error)}), sending each part when it is said`)
      }
      if (done) {
        stream.index = -1
        if (instead !== undefined) await this.#sendNow(stream.openId, instead)
      }
    }
  }

  /** The next reply to this person's latest message, while QQ takes one. */
  #nextReply(openId: string): { msgId: string; seq: number } | undefined {
    const latest = this.#replyTo.get(openId)
    if (latest === undefined || Date.now() - latest.at >= PASSIVE_MS || latest.seq >= MAX_REPLIES) return undefined
    return { msgId: latest.msgId, seq: ++latest.seq }
  }

  /** @returns whether these words (a reply.ts key) are new to this person, noting that they now have them; no key: always new. */
  #first(openId: string, key: string | undefined): boolean {
    if (key === undefined) return true
    let got = this.#got.get(openId)
    if (got === undefined) this.#got.set(openId, got = new Set())
    if (got.has(key)) return false
    got.add(key)
    if (got.size > KEEP_GOT) got.delete(got.values().next().value!)
    return true
  }

  /**
   * Send as markdown with its buttons; what QQ refuses is dropped — the buttons, then markdown — and not
   * tried again until the bot reconnects. Without buttons the text says what to reply.
   */
  async #deliver(api: QQApi, openId: string, message: Outgoing, reply?: { msgId: string; seq: number }): Promise<void> {
    const buttons = message.buttons !== undefined && message.buttons.length > 0
    const tries: { buttons: boolean }[] = this.#formats.markdown === false ? [] : [...(buttons && this.#formats.buttons !== false ? [{ buttons: true }] : []), { buttons: false }]
    for (const attempt of tries) {
      try {
        await api.sendMessage(openId, { text: attempt.buttons || !buttons ? message.markdown : `${message.markdown}\n\n${replyHint(message.buttons!)}`, markdown: true, ...(attempt.buttons ? { buttons: message.buttons! } : {}) }, reply)
        this.#formats.markdown = true
        if (attempt.buttons) this.#formats.buttons = true
        return
      } catch (error) {
        if (!(error instanceof QQError) || (error.code !== undefined && NOT_FORMAT.has(error.code))) throw error
        const what = attempt.buttons ? 'buttons' : 'markdown'
        this.#formats[what] = false
        this.#options.log.info(`qq: ${what} not accepted (${errorText(error)}), sending without`)
      }
    }
    await api.sendText(openId, buttons ? `${message.plain}\n${replyHint(message.buttons!)}` : message.plain, reply)
  }

  #ready(): QQApi {
    if (this.#api === undefined || this.#connection !== 'connected') throw new Error(this.status().detail ?? 'QQ 机器人还没有连接')
    return this.#api
  }

  #allowed(openId: string): boolean {
    return this.#state.settings.allowedUsers.some(u => u.openId === openId)
  }

  // ── in ────────────────────────────────────────────────────────────────

  #onMessage(event: QQMessage): void {
    const api = this.#api
    if (api === undefined) return
    if (!this.#allowed(event.openId)) {
      void this.#rememberStranger(event)
      void api.sendText(event.openId, `你还没有被允许使用这个机器人。\n你的 user_openid：${event.openId}\n请在 MultiGameAssistant 的「设置 → 远程连接 → QQ 机器人」里允许你自己。`, { msgId: event.id, seq: 1 }).catch(() => {})
      return
    }
    this.#replyTo.set(event.openId, { msgId: event.id, at: Date.now(), seq: 0 })
    if (event.text === '' && (event.images ?? []).length === 0) {
      void this.#post(event.openId, '目前只看得懂文字和图片。').catch(() => {})
      return
    }
    // At once, also while 助手 works: into the turn going on (dsh takes it in at the next step), or as the answer the agent waits for.
    void this.#answer(event).catch(error => this.#options.log.warn(`qq reply failed: ${message(error)}`))
  }

  async #answer(event: QQMessage): Promise<void> {
    const { openId } = event
    const notify = this.#options.notify()
    if (notify === undefined) {
      await this.#post(openId, '消息服务没有加载。')
      return
    }
    let heard = false
    const ack = setTimeout(() => { if (!heard) void this.#post(openId, '收到，正在处理…').catch(() => {}) }, this.#options.ackAfterMs ?? 4000)
    const failed = (error: unknown) => this.#options.log.warn(`qq message failed: ${message(error)}`)
    const onTyping = (typing: Typing) => {
      heard = true
      this.#typing(openId, typing)
    }
    const onSay = (said: Said) => {
      heard = true
      if (!this.#first(openId, said.key)) return
      const out: Outgoing = { markdown: said.text, plain: plainText(said.text) }
      const typed = this.#typed(openId, said.key, said.text)
      void (typed === undefined ? this.#post(openId, out) : this.#finish(typed, said.text, out)).catch(failed)
    }
    try {
      const actor = this.#actor(event)
      const { images, missed } = await this.#pictures(event)
      const text = missed === 0 ? event.text : `${event.text}${event.text === '' ? '' : '\n'}（还有 ${missed} 张图片没能下载下来）`
      const answer = await notify.inbound({ actor, text, ...(images.length === 0 ? {} : { images }), onSay, onTyping })
      heard = true
      const key = finalKey(answer)
      if (!this.#first(openId, key)) {
        // Its last words reached this person already (said, then only steps taken; or a message of theirs joined the same turn): only why it stopped early, if it did.
        const rest = replyRest(answer)
        if (rest !== '' && this.#first(openId, `${key}|rest`)) await this.#post(openId, rest)
        return
      }
      // Still a question waiting for this person (one of several): its choices go under the reply.
      const next = notify.nextQuestion?.(actor)
      const out: Outgoing = { markdown: replyMarkdown(answer), plain: plainText(replyPlain(answer)), ...(next === undefined ? {} : { buttons: choiceButtons(next) }) }
      const typed = this.#typed(openId, key, out.markdown)
      if (typed === undefined) return await this.#post(openId, out)
      // The words were typed into a message: it fills in the rest of the summary; choices, which a streamed message cannot carry, under it.
      await this.#finish(typed, out.markdown, { ...out, buttons: [] })
      if (out.buttons !== undefined) await this.#post(openId, { markdown: replyHint(out.buttons), plain: replyHint(out.buttons), buttons: out.buttons })
    } catch (error) {
      heard = true
      await this.#post(openId, `出错了：${message(error)}`).catch(() => {})
    } finally {
      clearTimeout(ack)
    }
  }

  /** The pictures a person sent with a message, downloaded; those that could not be, counted. */
  async #pictures(event: QQMessage): Promise<{ images: Buffer[]; missed: number }> {
    const images: Buffer[] = []
    let missed = 0
    const download = this.#options.download ?? (async (url: string) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    })
    for (const { url } of event.images ?? []) {
      try {
        const image = await download(url)
        if (image.length === 0 || image.length > MAX_IMAGE_BYTES) throw new Error(`${image.length} bytes`)
        images.push(image)
      } catch (error) {
        missed++
        this.#options.log.warn(`qq: a picture from ${event.openId} not downloaded: ${message(error)}`)
      }
    }
    return { images, missed }
  }

  #actor(event: QQMessage): Actor {
    const shown = this.#state.settings.allowedUsers.find(u => u.openId === event.openId)?.name ?? event.name
    return { channel: this.id, userId: event.openId, ...(shown === undefined ? {} : { name: shown }) }
  }

  async #rememberStranger(event: QQMessage): Promise<void> {
    const pending = [{ openId: event.openId, at: Date.now(), text: event.text.slice(0, 100) }, ...this.#state.pending.filter(p => p.openId !== event.openId)].slice(0, KEEP_PENDING)
    this.#state = { ...this.#state, pending }
    await this.#options.save(this.#state).catch(() => {})
    this.#options.changed()
  }
}

/** A notice as markdown, its actions as buttons. */
export function noticeMessage(notice: Notice): Outgoing {
  const actions = notice.actions ?? []
  return {
    markdown: [`**${notice.title}**`, notice.text].join('\n'),
    plain: noticeText({ ...notice, actions: [] }),
    ...(actions.length === 0 ? {} : { buttons: [actions.map(a => ({ label: a.label, send: a.label, primary: a.style === 'primary' }))] }),
  }
}

/** An approval: what the agent wants to do, 同意 / 拒绝 as buttons. */
export function approvalMessage(request: ApprovalRequested): Outgoing {
  const text = approvalText(request)
  return {
    markdown: text.replace(/^【需要你确认】/, '**需要你确认**'),
    plain: text,
    buttons: [[{ label: '同意（这一次）', send: '同意', primary: true }, { label: '拒绝', send: '拒绝' }]],
  }
}

/** The agent's question: the first one, its choices as buttons (each sends its number). */
export function questionMessage(request: QuestionRequested): Outgoing {
  const first = request.questions[0]
  const text = questionText(request)
  return {
    markdown: text.replace(/^【(MultiGameAssistant |助手)问你】/, '**$1问你**'),
    plain: text,
    ...(first === undefined || (first.options ?? []).length === 0 ? {} : { buttons: choiceButtons(first) }),
  }
}

/** A question's choices as buttons, up to 5 rows of 2; each sends its number (a reply picks a choice by number). */
export function choiceButtons(item: QuestionItem): QQButton[][] {
  const buttons = (item.options ?? []).slice(0, 10).map((o, i) => ({ label: clip(`${i + 1}. ${o.label}`, 16), send: String(i + 1), primary: i === 0 }))
  const rows: QQButton[][] = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  return rows
}

/** For when the buttons do not show: what to reply instead. */
function replyHint(rows: readonly (readonly QQButton[])[]): string {
  return `回复「${rows.flat().map(b => b.send).join('」「')}」`
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** A notice as one text message: its title, then its text, then what to reply to act on it. */
export function noticeText(notice: Notice): string {
  const actions = notice.actions ?? []
  return [
    `【${notice.title}】`,
    notice.text,
    ...(actions.length === 0 ? [] : [`回复「${actions.map(a => a.label).join('」「')}」处理`]),
  ].join('\n')
}

/** Markdown read as text QQ shows well: no emphasis or heading marks; links keep their address. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt: string, url: string) => `${alt === '' ? '图片' : alt}：${url}`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_m, text: string, url: string) => (url.startsWith('#') ? text : `${text}（${url}）`))
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function put(checks: ChannelCheck[], id: string, ok: boolean | null, detail?: string): void {
  const check = checks.find(c => c.id === id)
  if (check === undefined) return
  check.ok = ok
  if (detail === undefined) delete check.detail
  else check.detail = detail
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const errorText = message
