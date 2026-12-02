/**
 * One agent handing work to another (docs/design/agent-roles.md §10, §14.3):
 * the work goes into the other agent's one conversation as a message saying
 * who asked, and its conclusion, or why it did not finish, goes back into the
 * conversation that asked. Only the messages cross: each side's steps stay in
 * its own conversation, so neither carries the other's tool calls in its context.
 *
 * A hand-off is a thread, not one question and one answer. While the work goes
 * on, either side can ask or tell the other (`message`), any number of times,
 * and it arrives as it is said; the agent doing it can hand part of it on to a
 * colleague. The thread closes when nobody owes anybody anything: no answer
 * outstanding, no thread opened from inside it still open, and the agent has
 * concluded, by saying `done` or else by its last words.
 *
 * Closed means the work was handed back, not that the two have finished talking:
 * what is said on it later still reaches the other side (`late`). A reply does
 * not, since a later turn of the agent may have nothing to do with this.
 *
 * Handing on makes chains, so a chain does not come back on itself (ask in the
 * thread instead), goes only so deep, and has a budget for what is said along it.
 *
 * Work the app hands out itself (the monitor, a timed task: no conversation
 * asked) runs in a native sub-agent of the agent's conversation (`prepareWorker`).
 * Work an agent hands on (agent_delegate) goes into the other agent's
 * conversation itself: that agent decides how to do it, sub-agents included.
 */
import { randomUUID } from 'node:crypto'
import { isQuiet, relayMessage, taskMessage, threadMessage, threadReminder, threadsBetween, type HandOff, type ThreadMessage, type ThreadReader } from '@adg/protocol'
import type { HandOffInput } from './notify.ts'
import { finalText, type Reply, type Said, type Typing } from './reply.ts'

/** 助手's id among the agents (the gateway's MAIN_AGENT). */
export const MAIN = 'main'

/** How long the conversation that asked gets to take in the reply. */
const RELAY_TIMEOUT_MS = 20 * 60_000

/** Earlier exchanges a new one is handed with; the rest is a look-up away. */
const PAST_SHOWN = 5
const PAST_CHARS = 120

/**
 * The exchanges between these two agents before this one, as lines, oldest
 * first. Between agents only: work the app handed on has no other agent to
 * remember, and sub-agents are not threads.
 */
export function pastBetween(all: readonly HandOff[], a: string, b: string, name: (agentId: string) => string): string[] {
  const between = threadsBetween(all, a, b).filter(h => h.state !== 'running' && h.state !== 'waiting')
  return between.slice(-PAST_SHOWN).map(h => {
    const when = new Date(h.endedAt ?? h.startedAt)
    const said = (h.reply ?? '').replace(/\s+/g, ' ').trim()
    const end = said === '' ? '' : `：${said.length > PAST_CHARS ? `${said.slice(0, PAST_CHARS)}…` : said}`
    return `- ${when.getMonth() + 1}-${when.getDate()} ${h.by}交给${name(h.to)}「${h.title}」${h.state === 'failed' ? '（没做成）' : ''}${end}（线索 ${h.id}）`
  })
}

/** Messages one thread may carry; then it is time to conclude. */
export const MAX_THREAD_MESSAGES = 10
/** Agents a piece of work may pass through below whoever first asked. */
export const MAX_HOPS = 3
/** What may be said in all along one chain: each costs a turn. */
export const MAX_CHAIN_MESSAGES = 30

function failedReply(error: unknown): Reply {
  return { blocks: [], outcome: 'failed', ended: error instanceof Error ? error.message : String(error) }
}

export interface DeliveryOptions {
  insert?: boolean
  isolated?: boolean
  parentSessionId?: string | undefined
  onAccepted?: () => void
  /** Each thing the agent says while the work goes on, but its last words (they are the reply). */
  onSay?: (said: Said) => void
  /** The agent's words while it types them. */
  onTyping?: (typing: Typing) => void
}

export interface HandOffDeps {
  /** A native sub-agent of the agent's conversation, for work the app hands out itself (no `from`). */
  prepareWorker?(input: HandOffInput): Promise<import('./notify.ts').PreparedTask>
  /** The agent's one conversation (the gateway's \`home\`), its focus set. */
  home(agent: string, options?: { focus?: { scripts?: string[]; games?: string[] } }): Promise<string>
  /** A message in a conversation, resolving with the turn it starts (see conversations.ts). */
  converse(sessionId: string, text: string, signal: AbortSignal, images?: readonly Buffer[], options?: DeliveryOptions): Promise<Reply>
  /** Keep it (the gateway's \`handOffs\`), as it starts and as it ends. */
  record(item: HandOff): Promise<void>
  /** All that are kept, oldest first: what agents said to each other before survives their conversations. */
  threads?(): readonly HandOff[]
  readonly now?: () => number
}

/** A thread still going. */
interface Live {
  item: HandOff
  readonly input: HandOffInput
  readonly signal: AbortSignal
  readonly root: Live | undefined
  /** Turns of the agent doing the work that belong to this thread, not yet taken in. */
  readonly turns: Promise<Reply>[]
  /** It asked the side that handed it the work, and waits. */
  awaiting: boolean
  /** That side said it needs time (the person has to decide). */
  deferred: boolean
  conclusion: string | undefined
  /** Threads opened from inside this one, still going. */
  open: number
  readonly consulted: Set<string>
  /** Said along the chain this thread is on: kept on the first thread of it. */
  said: number
  wake: () => void
}

export interface ThreadInput {
  readonly thread: string
  /** The conversation it is said from: one of the thread's two. */
  readonly fromSession: string
  /** Its speaker's name. */
  readonly from: string
  readonly kind: ThreadMessage['kind']
  readonly text: string
}

export interface HandOffDesk {
  /** @throws what the turn threw (called off, timed out), after recording it and sending the reply back. */
  handOff(input: HandOffInput): Promise<Reply>
  /** @returns why this work may not be handed on, in words for the agent asking; undefined when it may. */
  refusal(fromSession: string, to: string, fromAgent: string, toName?: string): string | undefined
  /** Say something in a thread. @returns what the speaker is told. @throws why it could not be said. */
  message(input: ThreadInput): Promise<string>
  /** @returns why this conversation's agent may not ask the person itself, in words for it; undefined when it may. */
  askRefusal(sessionId: string): string | undefined
  /** A reminder this conversation's agent is setting, saying where its words go when it comes; undefined when it is not on a thread. */
  reminderNote(sessionId: string, prompt: string): string | undefined
  /** Has this conversation handed work on that has not come back yet? */
  waitingOn(sessionId: string): boolean
}

export function createHandOffDesk(deps: HandOffDeps): HandOffDesk {
  const now = deps.now ?? Date.now
  const live = new Map<string, Live>()

  /** The thread a conversation's agent is working on now: the latest handed to it. */
  const workingOn = (sessionId: string): Live | undefined => [...live.values()].filter(t => t.item.toSession === sessionId && t.conclusion === undefined).at(-1)
  const chainTop = (thread: Live): Live => thread.root ?? thread

  const save = async (thread: Live, patch: Partial<HandOff>): Promise<void> => {
    thread.item = { ...thread.item, ...patch }
    await deps.record(thread.item)
  }

  const say = async (thread: Live, from: string, kind: ThreadMessage['kind'], text: string, patch: Partial<HandOff> = {}): Promise<void> => {
    chainTop(thread).said++
    await save(thread, { ...patch, messages: [...(thread.item.messages ?? []), { from, kind, text, at: now() }] })
  }

  // A tool call needs the admission receipt now. The recipient's reply may come many turns later.
  const deliver = (session: string, message: string, signal: AbortSignal, parentSessionId?: string) => {
    const receipt = Promise.withResolvers<void>()
    const reply = deps.converse(session, message, signal, [], { insert: true, parentSessionId, onAccepted: receipt.resolve })
    void reply.then(() => receipt.resolve(), receipt.reject)
    return { accepted: receipt.promise, reply }
  }

  /** Register the turn before waking the worker. A refused message leaves its original work running. */
  const toWorker = (thread: Live, message: string, record: () => Promise<void>): Promise<void> => {
    const { accepted, reply } = deliver(thread.item.toSession, message, thread.signal, thread.item.ownerSession)
    const recorded = accepted.then(record)
    thread.turns.push(recorded.then(() => reply, () => ({ blocks: [] })).catch(failedReply))
    thread.wake()
    return recorded
  }

  /** Who reads what the agent doing the work says: 助手 tells the person, a lead goes on with its own. */
  const askerKind = (agent: string | undefined): ThreadReader => (agent === undefined || agent === MAIN ? 'main' : 'lead')

  /**
   * Something said on a thread already handed back: it goes to the other side's
   * conversation, the one it has now, and that is all: no turn belongs to the thread.
   */
  const late = async ({ thread: id, fromSession, from, kind, text }: ThreadInput): Promise<string> => {
    const item = deps.threads?.().find(h => h.id === id)
    if (item === undefined) throw new Error(`没有线索 ${id}（可能太久以前，已经清掉了）。还有事就重新交一次`)
    if ((item.messages ?? []).length >= MAX_THREAD_MESSAGES) throw new Error(`这条线索的来回已经够多了（${MAX_THREAD_MESSAGES} 条）：还有事就重新交一次`)
    const askerAgent = item.chain?.at(-2)
    const keepAsker = workingOn(item.fromSession) !== undefined || (item.isolated && !item.ownerSession)
    const askerNow = keepAsker || askerAgent === undefined ? item.fromSession : await deps.home(askerAgent)
    const workerNow = item.ownerSession ?? (item.isolated ? item.toSession : await deps.home(item.to))
    const worker = fromSession === item.toSession || fromSession === workerNow
    if (!worker && fromSession !== item.fromSession && fromSession !== askerNow) throw new Error(`线索 ${id} 不是你和对方之间的`)
    if (worker && askerNow === '') throw new Error(`这件事是${item.by}交的，没有人在等消息：要告诉谁就重新交给它`)
    const said = kind === 'done' && (!worker || item.state !== 'failed') ? 'update' : kind
    const message = threadMessage({ from, kind: said === 'done' ? 'update' : said, thread: id, title: item.title, text: said === 'done' ? `补交结论：${text}` : text, reader: worker ? askerKind(askerAgent) : 'worker', closed: true })
    const recipient = worker ? askerNow : workerNow
    await deliver(recipient, message, AbortSignal.timeout(RELAY_TIMEOUT_MS), workingOn(recipient)?.item.ownerSession).accepted
    const latest = deps.threads?.().find(h => h.id === id) ?? item
    await deps.record({ ...latest, messages: [...(latest.messages ?? []), { from, kind: said, text, at: now() }] })
    return '已经送到对方那里了。'
  }

  /** The asking side's turn on a question: into what it is doing, since someone waits. Its words are the answer unless it answered or said it needs time. */
  const toAsker = (thread: Live, message: string, asked: boolean): Promise<void> => {
    const session = thread.item.fromSession
    const { reply, accepted } = deliver(session, message, AbortSignal.any([thread.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]), workingOn(session)?.item.ownerSession)
    void reply.then(answer => {
      if (!asked || !thread.awaiting || thread.deferred || !live.has(thread.item.id)) return
      const said = finalText(answer).trim()
      return answered(thread, thread.item.by, said === '' || isQuiet(said) ? '（它没有回答：按你自己的判断接着做。）' : said)
    }, () => {
      if (asked && thread.awaiting && live.has(thread.item.id)) return answered(thread, thread.item.by, '（没有等到回答：按你自己的判断接着做。）')
    }).catch((error: unknown) => {
      // A refused automatic answer has no tool caller to retry it.
      if (!thread.awaiting || !live.has(thread.item.id)) return
      thread.awaiting = false
      thread.turns.push(Promise.resolve(failedReply(error)))
      thread.wake()
    })
    return accepted
  }

  const answered = async (thread: Live, from: string, text: string): Promise<void> => {
    await toWorker(thread, threadMessage({ from, kind: 'answer', thread: thread.item.id, title: thread.item.title, text }), () => {
      thread.awaiting = false
      thread.deferred = false
      return say(thread, from, 'answer', text, { state: 'running' })
    })
  }

  return {
    refusal(fromSession, to, fromAgent, toName = to) {
      const parent = workingOn(fromSession)
      if (parent === undefined) return to === fromAgent ? '不能交给自己' : undefined
      const chain = parent.item.chain ?? []
      if (to === fromAgent) return '不能交给自己'
      if (chain.includes(to)) return `「${toName}」正在等你这条线的结果，再交给它就绕回去了：在线索 ${parent.item.id} 里用 agent_message 直接问它`
      if (chain.length > MAX_HOPS) return `这件事已经转了 ${MAX_HOPS} 手，不能再往下交了：用你手上的信息做完，在结论里说清楚缺什么`
      if (chainTop(parent).said >= MAX_CHAIN_MESSAGES) return `这件事的来回已经够多了（${MAX_CHAIN_MESSAGES} 条）：用你手上的信息做完，在结论里说清楚缺什么`
      return undefined
    },

    waitingOn(sessionId) {
      return [...live.values()].some(t => t.item.fromSession === sessionId && t.conclusion === undefined)
    },

    askRefusal(sessionId) {
      // Work the app handed on has nobody to ask but the person; an agent's has that agent, who talks to the person if it needs to.
      const thread = workingOn(sessionId)
      if (thread?.item.callId === undefined || thread.item.fromSession === '') return undefined
      return `这件事是${thread.item.by}交给你的：要问清楚的用 agent_message 问它（thread 填 ${thread.item.id}，kind 填 question），要不要去问用户由它决定。不要猜，也不要自己问用户。`
    },

    reminderNote(sessionId, prompt) {
      const thread = workingOn(sessionId)
      return thread === undefined || thread.item.fromSession === '' ? undefined : threadReminder(prompt, thread.item.id, thread.item.by)
    },

    async message(input) {
      const { thread: id, fromSession, from, kind, text } = input
      const thread = live.get(id)
      if (thread === undefined) return late(input)
      const worker = fromSession === thread.item.toSession
      if (!worker && fromSession !== thread.item.fromSession) throw new Error(`线索 ${id} 不是你和对方之间的`)
      if (kind !== 'done') {
        if ((thread.item.messages ?? []).length >= MAX_THREAD_MESSAGES) throw new Error(`这条线索的来回已经够多了（${MAX_THREAD_MESSAGES} 条）：用手上的信息做个结论`)
        if (chainTop(thread).said >= MAX_CHAIN_MESSAGES) throw new Error(`这件事的来回已经够多了（${MAX_CHAIN_MESSAGES} 条）：用手上的信息做个结论`)
      }
      const asker = thread.item.by
      switch (kind) {
        case 'done':
          if (!worker) throw new Error('只有做这件事的一方能下结论')
          thread.conclusion = text
          await say(thread, from, 'done', text)
          thread.wake()
          return '结论已经交回去了。这一轮可以结束了。'
        case 'update':
          if (!worker) {
            await toWorker(thread, threadMessage({ from, kind, thread: id, title: thread.item.title, text }), () => {
              thread.deferred = true
              return say(thread, from, 'update', text)
            })
            return '已经告诉它了。有结果要回答它的话，用 kind: answer。'
          }
          await say(thread, from, 'update', text)
          // Work the app handed on has nobody waiting to be told.
          if (thread.item.fromSession === '') return '记下了。接着做。'
          await toAsker(thread, threadMessage({ from, kind, thread: id, title: thread.item.title, text, reader: askerKind(thread.input.from?.agent) }), false)
          return '已经送到对方那里了。接着做。'
        case 'question':
          if (worker) {
            if (thread.item.fromSession === '') throw new Error(`这件事是${asker}交的，没有人等着回答：按你自己的判断做，把要问的写进结论`)
            thread.awaiting = true
            await say(thread, from, 'question', text, { state: 'waiting' })
            await toAsker(thread, threadMessage({ from, kind, thread: id, title: thread.item.title, text }), true)
            return `已经问了${asker}。它回答后会作为一条新消息发到这里：现在结束这一轮，不要替它回答。`
          }
          await toWorker(thread, threadMessage({ from, kind, thread: id, title: thread.item.title, text }), () => say(thread, from, 'question', text))
          return `已经问了「${thread.item.to}」。它回答后会作为一条新消息发到这里：现在结束这一轮。`
        case 'answer':
          if (!worker) {
            await answered(thread, from, text)
            return '已经回答了。现在结束这一轮。'
          }
          await say(thread, from, 'answer', text)
          await toAsker(thread, threadMessage({ from, kind, thread: id, title: thread.item.title, text, reader: askerKind(thread.input.from?.agent) }), false)
          return '已经回答了。接着做。'
      }
    },

    async handOff(input) {
      // Before anything is waited for: the thread it is opened from must not close meanwhile.
      const parent = input.from === undefined ? undefined : workingOn(input.from.sessionId)
      if (parent !== undefined) {
        parent.open++
        parent.consulted.add(input.to.name)
      }
      const relay = input.relay === true
      let work: import('./notify.ts').PreparedTask | undefined
      let toSession: string
      let fromSession: string
      try {
        // An agent's hand-off goes to the other agent itself, not to a sub-agent of it.
        work = input.from === undefined ? await deps.prepareWorker?.(input) : undefined
        toSession = work?.id ?? await deps.home(input.to.id, input.focus === undefined ? {} : { focus: input.focus })
        input.onWorker?.(toSession)
        fromSession = input.from?.sessionId ?? (relay ? await deps.home(MAIN) : '')
      } catch (error) {
        if (parent) { parent.open--; parent.wake() }
        throw error
      }
      const id = input.from?.callId ?? `h-${randomUUID().slice(0, 8)}`
      const chain = [...(parent?.item.chain ?? (input.from?.agent === undefined ? [] : [input.from.agent])), input.to.id]
      const item: HandOff = {
        id, fromSession,
        ...(input.from?.callId === undefined ? {} : { callId: input.from.callId }),
        ...(work ? { isolated: true, ownerSession: work.owner } : {}),
        by: input.by, to: input.to.id, toSession, title: input.title, task: input.task,
        ...(input.expecting === undefined ? {} : { expecting: input.expecting }),
        chain,
        ...(parent === undefined ? {} : { parent: parent.item.id }),
        state: 'running', startedAt: now(),
      }
      const body = input.expecting === undefined ? input.task : `${input.task}\n\n要交回的：${input.expecting}`
      // A thread opened from inside another ends when that one is called off: its time counts against the first asker's.
      const signal = parent === undefined ? input.signal : AbortSignal.any([input.signal, parent.signal])
      let wake = () => {}
      const thread: Live = {
        item, input, signal, root: parent === undefined ? undefined : chainTop(parent),
        turns: [], awaiting: false, deferred: false, conclusion: undefined, open: 0, consulted: new Set(), said: 1,
        wake: () => wake(),
      }
      if (parent !== undefined) chainTop(parent).said++
      live.set(id, thread)
      const stopped = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      stopped.catch(() => {})
      try {
        await deps.record(item)
        const asker = input.from?.agent
        const past = asker === undefined || deps.threads === undefined ? [] : pastBetween(deps.threads(), asker, input.to.id, agent => (agent === input.to.id ? input.to.name : input.by))
        const instruction = taskMessage(input.by, input.title, body, relay, id, { who: `「${input.by}」`, lines: past })
        thread.turns.push(work ? work.run(instruction, signal, input.images).then(text => ({ blocks: [{ kind: 'text', text }], outcome: 'completed' }))
          : deps.converse(toSession, instruction, signal, input.images))

        let reply: Reply | undefined
        let failure: string | undefined
        let thrown: unknown
        try {
          for (;;) {
            while (thread.turns.length > 0) {
              const turn = await thread.turns.shift()!
              // A turn with nothing to say does not take away what was concluded before it.
              if (reply === undefined || finalText(turn) !== '' || turn.ended !== undefined) reply = turn
            }
            if (thread.conclusion !== undefined && thread.open === 0) break
            if (!thread.awaiting && thread.open === 0) break
            await Promise.race([new Promise<void>(resolve => { wake = resolve }), stopped])
          }
          const said = finalText(reply!)
          if (thread.conclusion === undefined) {
            if (reply!.ended !== undefined) failure = `${reply!.ended.replace(/^（|）$/g, '')}${said === '' ? '' : `。它最后说：${said}`}`
            else if (said === '') failure = '它没有留下回复'
          }
        } catch (error) {
          thrown = error
          failure = error instanceof Error ? error.message : String(error)
        }
        live.delete(id)
        const text = failure ?? thread.conclusion ?? finalText(reply!)
        await save(thread, { state: failure === undefined ? 'done' : 'failed', reply: text, endedAt: now() })
        if (relay && fromSession !== '') {
          const message = relayMessage({
            agent: input.to.name, asker: input.by === input.from?.asker ? '你' : input.by, title: input.title, ok: failure === undefined, reply: text,
            ...(thread.consulted.size === 0 ? {} : { consulted: [...thread.consulted] }),
            ...(input.from?.agent === undefined || input.from.agent === MAIN ? {} : { toLead: true }),
          })
          // Not waited for: the asking conversation may be busy, and whoever handed the work on is done with it.
          // Unless the asker is itself working on something: this goes into that.
          const back = deps.converse(fromSession, message, AbortSignal.timeout(RELAY_TIMEOUT_MS), [], { parentSessionId: parent?.item.ownerSession })
          if (parent !== undefined && live.has(parent.item.id)) parent.turns.push(back.catch(() => ({ blocks: [] })))
          void back.then(answer => input.relayed?.(answer), () => {})
        }
        if (thrown !== undefined) throw thrown
        return reply!
      } finally {
        live.delete(id)
        if (parent !== undefined) {
          parent.open--
          parent.wake()
        }
      }
    },
  }
}

/** One hand-off on a desk of its own. @see HandOffDesk.handOff */
export function handOff(deps: HandOffDeps, input: HandOffInput): Promise<Reply> {
  return createHandOffDesk(deps).handOff(input)
}
