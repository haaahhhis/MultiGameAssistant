/**
 * 用量分析 (usage@1, 设置 → 用量): how many tokens each agent used, and when,
 * read from the conversations' trajectories — the model calls a session's log
 * holds, as the trajectory view shows them (@adg/trajectory): each reply with
 * its usage and the service and model that answered (the request's header
 * when the reply does not say), each failed attempt that still reported
 * usage, each compaction summary.
 *
 * A sub-agent's calls count for the agent whose conversation opened it (up
 * the chain of parents). Only the app's own conversations are read. What a
 * conversation holds is kept until it changes (its `updatedAt`), so a report
 * after the first reads only what moved. The first can be long: it answers
 * with what it has after a while and reads the rest on (`pending`).
 *
 * The live mode talks to its model without a conversation (@adg/live): what it
 * used is written down here as it happens, by the hour, numbers only
 * (`<dataDir>/usage-live-mode.json`).
 *
 * The prices per model are the person's own (`<dataDir>/usage-prices.json`):
 * costs are worked out where they are shown (protocol `costOf`).
 */
import { readFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { LIVE_MODE_USAGE, UsagePrices, UsageRow, type SessionEvent, type TokenUsage, type UsageReport } from '@adg/protocol'
import { z } from 'zod'
import { writeFileAtomic } from '@adg/protocol/node'

/** One model call: when it ended, who answered, what it used. */
export interface UsageCall {
  readonly at: number
  readonly provider: string
  readonly model: string
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
}

/** What a session's log says of its model calls; `missing`: when calls that reported no usage ended. */
export interface SessionCalls {
  readonly calls: readonly UsageCall[]
  readonly missing: readonly number[]
}

const UNKNOWN = '未知'

/** The model calls in a session's records, oldest first. */
export function callsIn(events: readonly SessionEvent[]): SessionCalls {
  const calls: UsageCall[] = []
  const missing: number[] = []
  let header: { provider?: string | undefined; model?: string | undefined } | undefined
  const add = (at: number, who: { provider?: string | undefined; model?: string | undefined } | undefined, usage: TokenUsage) => {
    calls.push({
      at, provider: who?.provider ?? UNKNOWN, model: who?.model ?? UNKNOWN,
      input: usage.inputTokens, output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0, reasoning: usage.reasoningTokens ?? 0,
    })
  }
  for (const event of events) {
    switch (event.type) {
      case 'request/header':
        header = { provider: event.provider, model: event.model }
        break
      case 'assistant/attempt':
        if (event.usage !== undefined) add(event.time, header, event.usage)
        break
      case 'assistant/message':
        if (event.usage !== undefined) add(event.time, { provider: event.provider ?? header?.provider, model: event.model ?? header?.model }, event.usage)
        else missing.push(event.time)
        break
      case 'compaction/summary':
        if (event.usage !== undefined) add(event.time, { provider: event.provider, model: event.model }, event.usage)
        break
      default:
        break
    }
  }
  return { calls, missing }
}

/** A conversation as the session list gives it. */
export interface LedgerSession {
  readonly id: string
  /** A sub-agent's, opened by `parentId`. */
  readonly sub: boolean
  readonly parentId?: string | undefined
  readonly updatedAt?: number | undefined
  readonly title: string | null
}

export interface LedgerDeps {
  list(signal: AbortSignal): Promise<readonly LedgerSession[]>
  /** A conversation's whole log, oldest first (a sub-agent's is read through its parent). */
  read(session: LedgerSession, signal: AbortSignal): Promise<readonly SessionEvent[]>
  /** The agent a conversation of the app's (not a sub-agent's) is; undefined: not the app's. */
  agentOf(sessionId: string, title: string | null): string | undefined
  /** Every agent, as the user calls it. */
  agents(): readonly { readonly id: string; readonly name: string }[]
  /** What the live mode used. */
  liveMode?(): Promise<readonly UsageRow[]>
  log?: { warn(message: string): void }
}

const HOUR = 3_600_000
/** Conversations read at once. */
const READERS = 4
/** How long a report waits for conversations not read yet before it answers with what it has. */
const WAIT_MS = 20_000
/** A conversation the list gives no `updatedAt` for is read again after this long. */
const UNDATED_MS = 60_000

export class UsageLedger {
  readonly #deps: LedgerDeps
  readonly #waitMs: number
  /** By session: its calls, as of its `updatedAt`. */
  readonly #cache = new Map<string, { readonly updatedAt: number | undefined; readonly readAt: number } & SessionCalls>()
  /** Sessions being read now. */
  readonly #reading = new Map<string, Promise<void>>()
  readonly #queue: { readonly session: LedgerSession; readonly done: () => void }[] = []
  #readers = 0

  constructor(deps: LedgerDeps, options: { waitMs?: number } = {}) {
    this.#deps = deps
    this.#waitMs = options.waitMs ?? WAIT_MS
  }

  async report(range: { since: number; until: number }, signal: AbortSignal): Promise<UsageReport> {
    const sessions = await this.#deps.list(signal)
    const byId = new Map(sessions.map(s => [s.id, s]))
    /** The conversation a sub-agent works for, up the chain; undefined when it cannot be found. */
    const rootOf = (session: LedgerSession): LedgerSession | undefined => {
      let at = session
      for (let depth = 0; at.sub; depth++) {
        const parent = at.parentId === undefined || depth > 32 ? undefined : byId.get(at.parentId)
        if (parent === undefined) return undefined
        at = parent
      }
      return at
    }
    const wanted: { session: LedgerSession; agent: string }[] = []
    for (const session of sessions) {
      // A conversation last changed before the stretch has nothing in it.
      if (session.updatedAt !== undefined && session.updatedAt < range.since) continue
      const root = rootOf(session)
      const agent = root === undefined ? undefined : this.#deps.agentOf(root.id, root.title)
      if (agent !== undefined) wanted.push({ session, agent })
    }
    const stale = wanted.filter(w => !this.#fresh(w.session)).map(w => w.session)
    // Newest first: the stretch people look at most is read first.
    stale.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const all = Promise.all(stale.map(s => this.#read(s)))
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([all, new Promise<void>(resolve => { timer = setTimeout(resolve, this.#waitMs) })])
    clearTimeout(timer)
    signal.throwIfAborted()

    const rows = new Map<string, { -readonly [K in keyof UsageRow]: UsageRow[K] }>()
    let missing = 0
    let pending = 0
    for (const { session, agent } of wanted) {
      const got = this.#cache.get(session.id)
      if (got === undefined || !this.#fresh(session)) pending++
      if (got === undefined) continue
      missing += got.missing.filter(at => at >= range.since && at < range.until).length
      for (const call of got.calls) {
        if (call.at < range.since || call.at >= range.until) continue
        const hour = Math.floor(call.at / HOUR) * HOUR
        const key = `${hour}|${agent}|${session.sub}|${call.provider}|${call.model}`
        let row = rows.get(key)
        if (row === undefined) rows.set(key, row = { hour, agent, sub: session.sub, provider: call.provider, model: call.model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
        row.calls++
        row.input += call.input
        row.output += call.output
        row.cacheRead += call.cacheRead
        row.cacheWrite += call.cacheWrite
        row.reasoning += call.reasoning
      }
    }
    // By the hour: one the stretch begins or ends in counts whole.
    const live = ((await this.#deps.liveMode?.()) ?? []).filter(row => row.hour + HOUR > range.since && row.hour < range.until)
    return {
      since: range.since,
      until: range.until,
      rows: [...rows.values(), ...live].sort((a, b) => a.hour - b.hour || a.agent.localeCompare(b.agent)),
      agents: [...this.#deps.agents().map(a => ({ id: a.id, name: a.name })), ...(live.length === 0 ? [] : [{ id: LIVE_MODE_USAGE, name: '实时模式' }])],
      sessions: wanted.length,
      pending,
      missing,
    }
  }

  #fresh(session: LedgerSession): boolean {
    const got = this.#cache.get(session.id)
    if (got === undefined) return false
    return session.updatedAt === undefined ? Date.now() - got.readAt < UNDATED_MS : got.updatedAt === session.updatedAt
  }

  /** Read a conversation (a few at once); one already being read is not read twice. Never rejects. */
  #read(session: LedgerSession): Promise<void> {
    const reading = this.#reading.get(session.id)
    if (reading !== undefined) return reading
    const done = new Promise<void>(resolve => { this.#queue.push({ session, done: resolve }) })
    this.#reading.set(session.id, done)
    this.#pump()
    return done
  }

  #pump(): void {
    while (this.#readers < READERS && this.#queue.length > 0) {
      const { session, done } = this.#queue.shift()!
      this.#readers++
      void this.#deps.read(session, AbortSignal.timeout(120_000))
        .then(events => { this.#cache.set(session.id, { updatedAt: session.updatedAt, readAt: Date.now(), ...callsIn(events) }) })
        .catch(error => this.#deps.log?.warn(`usage: could not read ${session.id}: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          this.#readers--
          this.#reading.delete(session.id)
          done()
          this.#pump()
        })
    }
  }
}

/** The page looks back 30 days; kept a little longer. */
const KEEP_MS = 100 * 24 * HOUR
const WRITE_MS = 1000

/** What the live mode used, by hour and model. */
export class LiveModeUsage {
  readonly #file: string | undefined
  readonly #writeMs: number
  #rows: UsageRow[] = []
  #writing: Promise<void> = Promise.resolve()
  #timer: ReturnType<typeof setTimeout> | undefined
  readonly #loaded: Promise<void>
  readonly #warn: (message: string) => void

  constructor(file: string | undefined, options: { warn?: (message: string) => void; writeMs?: number } = {}) {
    this.#file = file
    this.#warn = options.warn ?? (() => {})
    this.#writeMs = options.writeMs ?? WRITE_MS
    this.#loaded = this.#load()
  }

  async rows(): Promise<readonly UsageRow[]> {
    await this.#loaded
    return this.#rows.map(row => ({ ...row }))
  }

  async add(call: UsageCall): Promise<void> {
    await this.#loaded
    const hour = Math.floor(call.at / HOUR) * HOUR
    let row = this.#rows.find(r => r.hour === hour && r.provider === call.provider && r.model === call.model)
    if (row === undefined) this.#rows.push(row = { hour, agent: LIVE_MODE_USAGE, sub: false, provider: call.provider, model: call.model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
    row.calls++
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) row[key] += call[key]
    this.#timer ??= setTimeout(() => void this.flush(), this.#writeMs)
  }

  /** Write what is not written yet. */
  flush(): Promise<void> {
    if (this.#timer === undefined || this.#file === undefined) return this.#writing
    clearTimeout(this.#timer)
    this.#timer = undefined
    const file = this.#file
    this.#rows = this.#rows.filter(row => row.hour > Date.now() - KEEP_MS)
    const text = `${JSON.stringify({ rows: this.#rows })}\n`
    return this.#writing = this.#writing.then(async () => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFileAtomic(file, text)
    }).catch(error => this.#warn(`usage: could not write ${file}: ${error instanceof Error ? error.message : String(error)}`))
  }

  async #load(): Promise<void> {
    if (this.#file === undefined) return
    try {
      const parsed = z.object({ rows: z.array(UsageRow) }).safeParse(JSON.parse(await readFile(this.#file, 'utf8')))
      if (parsed.success) this.#rows = parsed.data.rows
    } catch {
      // not used yet
    }
  }
}

/** The prices the person set, per model: kept in `<dataDir>/usage-prices.json`. */
export class UsagePriceStore {
  readonly #file: string | undefined
  #prices: UsagePrices = { currency: '¥', models: {} }
  readonly loaded: Promise<void>

  constructor(file: string | undefined) {
    this.#file = file
    this.loaded = this.#load()
  }

  get current(): UsagePrices {
    return this.#prices
  }

  async set(prices: UsagePrices): Promise<UsagePrices> {
    this.#prices = UsagePrices.parse(prices)
    if (this.#file !== undefined) {
      mkdirSync(dirname(this.#file), { recursive: true })
      await writeFileAtomic(this.#file, `${JSON.stringify(this.#prices, null, 2)}\n`)
    }
    return this.#prices
  }

  async #load(): Promise<void> {
    if (this.#file === undefined) return
    try {
      const parsed = UsagePrices.safeParse(JSON.parse(await readFile(this.#file, 'utf8')))
      if (parsed.success) this.#prices = parsed.data
    } catch {
      // none set yet
    }
  }
}
