/** Messages address a role's home. App tasks execute in native children of that home. */
import type { SessionController, SessionFollowFrame, SessionRequestId, SessionSummary } from '@deepseek-ai/dsh-api-session-controller'
import { convertLiveFrame, convertRecord, type AdgGateway } from '@adg/gateway'
import { isQuiet, summarizeToolArgs, type HandOff, type LiveFrame } from '@adg/protocol'
import { createHandOffDesk, type DeliveryOptions, type HandOffDesk } from './handoff.ts'
import type { Conversations } from './notify.ts'
import { finalText, saidKey, type Reply, type ReplyBlock, type ReplyStep, type Said, type Typing } from './reply.ts'

type Sessions = Pick<SessionController, 'list' | 'follow' | 'prompt' | 'projections'> & Partial<Pick<SessionController, 'cancel' | 'updateQueue'>>
type SessionId = SessionSummary['sessionId']
/** The gateway's part: a new conversation's preset, role and model; each agent's own one; the hand-offs it keeps. */
interface AppSessions extends Pick<AdgGateway, 'promptChild' | 'stopSubAgent'> {
  runChild(owner: string, childId: string, title: string, instruction: string, signal: AbortSignal, images?: readonly Buffer[]): Promise<string>
  home(agentId: string): Promise<string>
  readonly handOffs: { put(item: HandOff): Promise<void>; all(): readonly HandOff[] }
  /** Resolves once the agent there is done, its sub-agents back and its reply to them given. */
  settled?(sessionId: string, signal: AbortSignal): Promise<void>
  stopSubAgents?(sessionId: string): void
  /** The one desk the threads between agents are kept on (see below): the gateway only holds it. */
  handOffDesk?: unknown
}

/** dsh's tools that start a sub-agent: a turn that used one is not the end of the work. */
const SUB_AGENT_TOOLS: ReadonlySet<string> = new Set(['subagent', 'subagent_fork'])

/** How long the events of a settled agent get to arrive after it is known to be done. */
const QUIET_MS = 250

/** Role tasks reserve a child ID before admission, so skill focus and cancellation belong to that task. */
export function sessionConversations(sessions: Sessions, _cwd: () => string | undefined = () => undefined, focus?: (sessionId: string, focus: { scripts?: string[]; games?: string[] }) => Promise<unknown>, app?: () => AppSessions | undefined): Conversations & Required<Pick<Conversations, 'converse' | 'prepareTask'>> {
  const converse = async (sessionId: string, text: string, signal: AbortSignal, images: readonly Buffer[] = [], options: DeliveryOptions & { onWorkerReport?: (text: string) => void } = {}): Promise<Reply> => {
    signal.throwIfAborted()
    const controller = new AbortController()
    const observing = AbortSignal.any([signal, controller.signal])
    const requestId = `notify-${crypto.randomUUID()}`
    const turn = { started: false }
    // Called off (a stopped run, a timeout): the agent's turn stops too, not only our following it —
    // an agent left running would go on acting (e.g. launch the game again). Still waiting behind
    // other work in the agent's one conversation, the message is taken back instead: the turn
    // running then is someone else's.
    let parent = options.parentSessionId
    let childMessageId: string | undefined
    let iterator: AsyncIterator<SessionFollowFrame> | undefined
    const cancel = async () => {
      if (parent !== undefined) {
        if (turn.started || options.isolated) app?.()?.stopSubAgent(sessionId)
        else if (childMessageId !== undefined) {
          await sessions.updateQueue?.({ sessionId: sessionId as SessionId, itemId: childMessageId as never, action: { kind: 'remove' } })
        }
        return
      }
      if (turn.started || options.isolated) {
        try { await sessions.cancel?.({ sessionId: sessionId as SessionId }) }
        finally { app?.()?.stopSubAgents?.(sessionId) }
      }
      if (!turn.started) await unqueue(sessions, sessionId, requestId)
    }
    try {
      const summary = parent === undefined ? (await sessions.list({}, observing)).items.find(s => s.sessionId === sessionId) : undefined
      if (summary?.origin === 'subagent') {
        parent = summary.parentSessionId
        if (parent === undefined) throw new Error('子任务缺少所属会话，无法投递消息')
      }
      const id = sessionId as SessionId
      const address = parent === undefined ? { kind: 'session' as const, sessionId: id }
        : { kind: 'subagent' as const, parentSessionId: parent as SessionId, childSessionId: id, mode: 'unknown' as const }
      iterator = sessions.follow({ address, assistantStream: true, maxMessages: 1 }, observing)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done === true) throw new Error('会话没有打开')
      const prompt = {
        requestId: requestId as SessionRequestId,
        content: [{ type: 'text' as const, text }, ...images.map(image => ({ type: 'image' as const, mediaType: imageType(image), data: image.toString('base64') }))],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }
      if (parent !== undefined) {
        const receipt = await gateway().promptChild({ ...prompt, childSessionId: id, delivery: options.insert ? 'steer' : 'queue' }, observing)
        childMessageId = receipt.messageId
      } else {
        await sessions.prompt({ ...prompt, sessionId: id, mode: options.insert && summary?.running ? 'steer' : 'queue' }, observing)
      }
      signal.throwIfAborted()
      options.onAccepted?.()
      const settled = app?.()?.settled
      return await workReply(iterator, requestId, text, turn, settled === undefined ? undefined : () => settled.call(app!(), sessionId, observing), options.onWorkerReport, options.onSay === undefined && options.onTyping === undefined ? undefined : { say: options.onSay ?? (() => {}), ...(options.onTyping === undefined ? {} : { typing: options.onTyping }) })
    } finally {
      controller.abort()
      if (signal.aborted && iterator !== undefined) await cancel().catch(() => {})
      await iterator?.return?.()
    }
  }
  const gateway = (): AppSessions => {
    const found = app?.()
    if (found === undefined) throw new Error('agent 现在不可用（网关没有加载）')
    return found
  }
  const home = async (agent: string, options: { focus?: { scripts?: string[]; games?: string[] } } = {}): Promise<string> => {
    const sessionId = await gateway().home(agent)
    if (options.focus !== undefined) await focus?.(sessionId, options.focus)
    return sessionId
  }
  const prepareTask = async (role: string, title: string, scope?: { scripts?: string[]; games?: string[] }) => {
    const owner = await gateway().home(role)
    const id = crypto.randomUUID()
    if (scope) await focus?.(id, scope)
    return { owner, id, run: (instruction: string, signal: AbortSignal, images?: readonly Buffer[]) =>
      gateway().runChild(owner, id, title, instruction, signal, images) }
  }
  let own: HandOffDesk | undefined
  const desk = (): HandOffDesk => {
    const found = app?.()
    const make = () => createHandOffDesk({ home, converse,
      prepareWorker: input => prepareTask(input.to.id, input.title, input.focus),
      record: item => gateway().handOffs.put(item), threads: () => gateway().handOffs.all() })
    if (found === undefined) return own ??= make()
    return (found.handOffDesk ??= make()) as HandOffDesk
  }
  return {
    home,
    get desk() { return desk() },
    handOff: input => desk().handOff(input),
    handOffRefusal: (fromSession, to, fromAgent, toName) => desk().refusal(fromSession, to, fromAgent, toName),
    askRefusal: sessionId => desk().askRefusal(sessionId),
    prepareTask,
    async lastActive(sessionId) {
      const { items } = await sessions.list({}, AbortSignal.timeout(10_000))
      return items.find(s => s.sessionId === sessionId)?.updatedAt
    },
    async ask(sessionId, text, signal, images) {
      const reply = await converse(sessionId, text, signal, images)
      signal.throwIfAborted()
      if (reply.ended !== undefined) throw new Error(reply.ended)
      const answer = finalText(reply)
      if (!answer.trim()) throw new Error('任务结束时没有返回结论')
      return answer
    },
    converse,
  }
}

/** Take a message that has not been started yet back out of the conversation's queue. */
async function unqueue(sessions: Sessions, sessionId: string, requestId: string): Promise<void> {
  if (sessions.updateQueue === undefined) return
  const values = (await sessions.projections({ sessionId: sessionId as SessionId }, AbortSignal.timeout(10_000)))?.values as { inbox?: Record<string, unknown> } | undefined
  for (const list of Object.values(values?.inbox ?? {})) {
    if (!Array.isArray(list)) continue
    const queued = (list as { id?: unknown; source?: { rpcId?: unknown } }[]).find(m => m.source?.rpcId === requestId)
    if (typeof queued?.id === 'string') await sessions.updateQueue({ sessionId: sessionId as SessionId, itemId: queued.id as never, action: { kind: 'remove' } })
  }
}

/** Why a turn ended early, for people (dsh gives a kind, and for interruptions who caused it). */
export function endReason(reason: { kind: string; message?: string | undefined }): string {
  const BY: Readonly<Record<string, string>> = {
    user: '被打断了（用户发了新消息或点了停止）', 'user-rpc': '被打断了（另一个窗口发了新消息或点了停止）', timeout: '超时了', shutdown: '程序退出了',
  }
  const KIND: Readonly<Record<string, string>> = {
    aborted: '已停止', interrupted: '被打断了', blocked: '被拦下了', 'max-tokens': '回复太长，达到了输出上限', error: '出错了',
  }
  const message = reason.message?.trim()
  if (message !== undefined && /no API key/i.test(message)) return '模型还没有填 Key：在「设置 → 模型」里添加模型服务并填好 Key'
  if (message !== undefined && message !== '') return BY[message] ?? message
  return KIND[reason.kind] ?? reason.kind
}

/** One event of a conversation, as the gateway reads dsh's records. */
export type ConversationEvent = NonNullable<ReturnType<typeof convertRecord>>

/**
 * A turn's reply, built as its events come: what the agent said and the steps
 * it took, in order — consecutive tool calls form one group, like the app's
 * 「执行了 N 个步骤」.
 */
export class TurnReply {
  readonly #blocks: ReplyBlock[] = []
  /** Where each call's step is: its group in `blocks` and its place there. */
  readonly #where = new Map<string, { block: number; index: number }>()
  #outcome: Reply['outcome']
  #ended: string | undefined

  /** @returns true once the turn has ended. */
  add(event: ConversationEvent): boolean {
    const blocks = this.#blocks
    const steps = (i: number) => (blocks[i] as { kind: 'steps'; steps: ReplyStep[] }).steps
    if (event.type === 'assistant/message') {
      const said = event.content.map(p => (p.type === 'text' ? p.text : '')).join('').trim()
      if (said !== '') blocks.push({ kind: 'text', text: said, seq: event.seq })
    } else if (event.type === 'tool/call') {
      if (blocks.at(-1)?.kind !== 'steps') blocks.push({ kind: 'steps', steps: [] })
      const block = blocks.length - 1
      this.#where.set(event.callId, { block, index: steps(block).length })
      steps(block).push({ name: event.name, summary: summarizeToolArgs(event.arguments), status: 'running' })
    } else if (event.type === 'tool/result') {
      const at = this.#where.get(event.callId)
      if (at !== undefined) steps(at.block)[at.index] = { ...steps(at.block)[at.index]!, status: event.isError ? 'error' : 'ok' }
    } else if (event.type === 'turn/end') {
      if (event.reason.kind !== 'completed' && event.reason.kind !== 'stop') {
        this.#outcome = ['aborted', 'interrupted'].includes(event.reason.kind) ? 'cancelled' : 'failed'
        // Its last words are then not a summary: say so after them (or instead of them, for whoever only takes the words).
        const why = `（这一轮没有完成：${endReason(event.reason)}）`
        if (finalText({ blocks }) === '') blocks.push({ kind: 'text', text: why })
        this.#ended = why
      } else this.#outcome = 'completed'
      return true
    }
    return false
  }

  get reply(): Reply {
    return { blocks: [...this.#blocks], ...(this.#outcome === undefined ? {} : { outcome: this.#outcome }), ...(this.#ended === undefined ? {} : { ended: this.#ended }) }
  }
}

/** Where the agent's words go while its turn goes on (see {@link LiveWords}). */
export interface WordsSink {
  /** Words said, once the agent went on: not the words the work ends on (they are the reply). */
  say(said: Said): void
  /** Words while they are typed (from dsh's assistant stream), and what became of them. */
  typing?(typing: Typing): void
}

/** Events kept to match a typed attempt with the words it became, at most. */
const KEEP_TYPED = 32

/**
 * The agent's words while its turn goes on, for the people of 远程连接 to read
 * as they are said. Each is passed on once the agent goes on — a step, more
 * words — so the words a turn ends on stay for its reply, the round's summary.
 * With the assistant stream (`frame`), also while they are typed: the text
 * so far of each model step, then which said words it became (by key) or
 * that it came to nothing (a retried or failed step, words that say nothing).
 */
export class LiveWords {
  readonly #sink: WordsSink
  #held: Said | undefined
  /** Text typed per attempt, by content block. */
  readonly #typed = new Map<string, string[]>()
  /** Attempts committed before their event was seen: event seq → attempt. */
  readonly #committed = new Map<number, string>()
  /** Events seen before their attempt's end: seq → the words' key (null: no words to show). */
  readonly #events = new Map<number, string | null>()

  constructor(sink: WordsSink | ((said: Said) => void)) {
    this.#sink = typeof sink === 'function' ? { say: sink } : sink
  }

  add(event: ConversationEvent): void {
    if (event.type !== 'assistant/message' && event.type !== 'tool/call') return
    if (this.#held !== undefined) this.#sink.say(this.#held)
    this.#held = undefined
    if (event.type !== 'assistant/message') return
    const text = event.content.map(p => (p.type === 'text' ? p.text : '')).join('').trim()
    const shown = text !== '' && !isQuiet(text)
    if (shown) this.#held = { text, key: saidKey(event.seq, text) }
    if (this.#sink.typing === undefined) return
    const key = shown ? saidKey(event.seq, text) : null
    const attempt = this.#committed.get(event.seq)
    if (attempt === undefined) keep(this.#events, event.seq, key)
    else {
      this.#committed.delete(event.seq)
      this.#settle(attempt, key)
    }
  }

  /** A frame of dsh's assistant stream (the step being typed). */
  frame(frame: LiveFrame): void {
    const typing = this.#sink.typing
    if (typing === undefined) return
    if (frame.type === 'start') this.#typed.set(frame.attemptId, [])
    else if (frame.type === 'delta') {
      if (frame.kind !== 'text') return
      let parts = this.#typed.get(frame.attemptId)
      if (parts === undefined) this.#typed.set(frame.attemptId, parts = [])
      parts[frame.index] = (parts[frame.index] ?? '') + frame.text
      const text = parts.join('').trim()
      if (text !== '') typing({ kind: 'typing', id: frame.attemptId, text })
    } else {
      this.#typed.delete(frame.attemptId)
      if (frame.outcome !== 'committed' || frame.seq === undefined) return typing({ kind: 'dropped', id: frame.attemptId })
      const key = this.#events.get(frame.seq)
      if (key === undefined) keep(this.#committed, frame.seq, frame.attemptId)
      else {
        this.#events.delete(frame.seq)
        this.#settle(frame.attemptId, key)
      }
    }
  }

  #settle(attempt: string, key: string | null): void {
    this.#sink.typing?.(key === null ? { kind: 'dropped', id: attempt } : { kind: 'committed', id: attempt, key })
  }
}

function keep<V>(map: Map<number, V>, seq: number, value: V): void {
  map.set(seq, value)
  while (map.size > KEEP_TYPED) map.delete(map.keys().next().value!)
}

/**
 * Read events until the work our message started is over (see {@link TurnReply}):
 * the end of its turn, or, when that turn opened sub-agents, the end of the
 * turns they wake once the agent is done (`settled`). The reply is all of it,
 * so its last words are what the agent concluded. A message from someone else
 * taking a turn in between is that turn's, not this work's. A turn whose
 * model failed and was switched to a fallback model goes on in the next turn.
 */
export async function workReply(iterator: AsyncIterator<SessionFollowFrame>, requestId: string, text: string, turn: { started: boolean }, settled: (() => Promise<void>) | undefined, onWorkerReport?: (text: string) => void, words?: WordsSink | ((said: Said) => void)): Promise<Reply> {
  const live = words === undefined ? undefined : new LiveWords(words)
  const inbox: Record<string, (string | undefined)[]> = {}
  let cancelled = false
  let mine = false
  let other = false
  let opened = false
  let cut = false
  const turns: Reply[] = []
  let reply = new TurnReply()
  /** The event before was a model switch: the gateway's 备用模型 records it just before the failed turn's end (model-fallback.ts). */
  let switched = false
  const take = (frame: SessionFollowFrame): boolean => {
    if (frame.type === 'assistant-stream') {
      // The step being typed: ours once our message is in, and not someone else's turn.
      const typed = mine && !other && live !== undefined ? convertLiveFrame(frame.frame) : null
      if (typed !== null) live!.frame(typed)
      return false
    }
    if (frame.type !== 'event') return false
    if (!mine) {
      const record = frame.event as { type?: string; data?: { target?: string; start?: number; removedCount?: number; inserted?: { source?: { rpcId?: string } }[]; outcome?: string } }
      const splice = record.data
      if (record.type === 'agent/inbox/spliced' && splice?.target && typeof splice.start === 'number') {
        const items = inbox[splice.target] ??= []
        if (items.length < splice.start) items.length = splice.start
        const removed = items.splice(splice.start, splice.removedCount ?? 0, ...(splice.inserted ?? []).map(m => m.source?.rpcId))
        if (splice.outcome === 'canceled' && removed.includes(requestId)) { cancelled = true; return true }
      }
    }
    const event = convertRecord(frame)
    if (event === null) return false
    const afterSwitch = switched
    switched = event.type === 'unknown' && event.upstreamType === 'model/selection'
    if (event.type === 'user/message') {
      if (mine && !other && onWorkerReport) {
        const raw = frame.event as { data?: { source?: { kind?: string; stopReason?: string } } }
        const source = raw.data?.source
        if (source?.kind === 'subagent-settled' && source.stopReason === 'completed') {
          onWorkerReport(event.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'))
        }
      }
      const body = event.content.map(p => (p.type === 'text' ? p.text : '')).join('')
      if (event.requestId === requestId || (event.requestId === undefined && !mine && body.trim() === text.trim())) mine = turn.started = true
      else if (mine && turns.length > 0) other = event.requestId !== undefined
      return false
    }
    if (!mine || other) {
      if (event.type === 'turn/end') other = false
      return false
    }
    live?.add(event)
    if (event.type === 'tool/call' && SUB_AGENT_TOOLS.has(event.name)) opened = true
    if (event.type === 'turn/end' && event.reason.kind === 'error' && afterSwitch) {
      // The model failed and the agent goes on with a fallback model: the turn the card opens is this work's too.
      turns.push(reply.reply)
      reply = new TurnReply()
      return false
    }
    if (event.type === 'turn/end' && event.reason.kind !== 'completed' && event.reason.kind !== 'stop') cut = true
    if (!reply.add(event)) return false
    turns.push(reply.reply)
    reply = new TurnReply()
    return true
  }
  // Until our turn ends.
  for (;;) {
    const next = await iterator.next()
    if (next.done === true) return { ...joined(turns, reply), outcome: 'failed', ended: mine ? '会话在任务结束前断开' : '请求尚未运行，会话已结束' }
    if (take(next.value)) break
  }
  if (cancelled) return { blocks: [], outcome: 'cancelled', ended: '排队请求已取消' }
  if (!opened || settled === undefined || cut) return joined(turns, reply)
  // Then whatever its sub-agents wake, until the agent is done. Events may trail that a little.
  let done = false
  const finished = settled().then(() => { done = true })
  let pending: Promise<IteratorResult<SessionFollowFrame>> | undefined
  for (;;) {
    pending ??= iterator.next()
    const raced = await Promise.race(done
      ? [pending, new Promise<null>(resolve => setTimeout(() => resolve(null), QUIET_MS))]
      : [pending, finished.then(() => undefined)])
    if (raced === null) break
    if (raced === undefined) continue
    pending = undefined
    if (raced.done === true) break
    take(raced.value)
  }
  return joined(turns, reply)
}

/** Several turns as one reply; how the last of them ended is how the work ended. */
function joined(turns: readonly Reply[], unfinished: TurnReply): Reply {
  const open = unfinished.reply
  const all = open.blocks.length > 0 ? [...turns, open] : turns
  const outcome = all.at(-1)?.outcome
  const ended = all.at(-1)?.ended
  return { blocks: all.flatMap(r => r.blocks), ...(outcome === undefined ? {} : { outcome }), ...(ended === undefined ? {} : { ended }) }
}

/** A picture's media type from its first bytes (a screenshot is PNG; a photo from a phone often JPEG). */
export function imageType(image: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' {
  if (image[0] === 0xff && image[1] === 0xd8) return 'image/jpeg'
  if (image.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (image.subarray(0, 4).toString('latin1') === 'RIFF' && image.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return 'image/png'
}
