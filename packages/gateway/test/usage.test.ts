import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { costOf, LIVE_MODE_USAGE, type SessionEvent } from '@adg/protocol'
import { callsIn, LiveModeUsage, UsageLedger, UsagePriceStore, type LedgerSession } from '../src/usage.ts'

const HOUR = 3_600_000
const T0 = Date.UTC(2026, 11, 20, 2)

let seq = 0
const header = (time: number, provider: string, model: string) => ({ type: 'request/header', seq: ++seq, time, provider, model, toolNames: [], reason: 'step' }) as unknown as SessionEvent
const reply = (time: number, usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; reasoningTokens?: number }, who: { provider?: string; model?: string } = {}) =>
  ({ type: 'assistant/message', seq: ++seq, time, turn: 1, step: 1, messageId: `m${seq}`, content: [], timing: {}, ...(usage === undefined ? {} : { usage }), ...who }) as unknown as SessionEvent
const attempt = (time: number, usage: { inputTokens: number; outputTokens: number }) => ({ type: 'assistant/attempt', seq: ++seq, time, turn: 1, step: 1, timing: {}, usage }) as unknown as SessionEvent
const summary = (time: number) => ({ type: 'compaction/summary', seq: ++seq, time, compactionId: 'c1', shadowedTokenCount: 9, provider: 'deepseek', model: 'deepseek-chat', usage: { inputTokens: 5000, outputTokens: 300 } }) as unknown as SessionEvent

test('the model calls of a log: replies (the header names the model when they do not), billed failed attempts, compaction summaries', () => {
  const { calls, missing } = callsIn([
    header(T0, 'engy-ai', 'deepseek-v4.1-flash'),
    attempt(T0 + 1, { inputTokens: 100, outputTokens: 0 }),
    reply(T0 + 2, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000, reasoningTokens: 50 }),
    reply(T0 + 3, undefined),
    summary(T0 + 4),
    reply(T0 + 5, { inputTokens: 1, outputTokens: 1 }, { provider: 'kimi', model: 'kimi-k2' }),
  ])
  assert.deepEqual(calls.map(c => [c.provider, c.model, c.input, c.output, c.cacheRead, c.reasoning]), [
    ['engy-ai', 'deepseek-v4.1-flash', 100, 0, 0, 0],
    ['engy-ai', 'deepseek-v4.1-flash', 1000, 200, 4000, 50],
    ['deepseek', 'deepseek-chat', 5000, 300, 0, 0],
    ['kimi', 'kimi-k2', 1, 1, 0, 0],
  ])
  assert.deepEqual(missing, [T0 + 3])
})

test('a report: each agent by hour and model, sub-agents for the agent that opened them; read once until a conversation changes', async () => {
  const sessions: LedgerSession[] = [
    { id: 'main', sub: false, updatedAt: T0 + 2 * HOUR, title: '助手' },
    { id: 'child', sub: true, parentId: 'main', updatedAt: T0 + HOUR, title: null },
    { id: 'grandchild', sub: true, parentId: 'child', updatedAt: T0 + HOUR, title: null },
    { id: 'games', sub: false, updatedAt: T0 + HOUR, title: '游戏' },
    { id: 'old', sub: false, updatedAt: T0 - 10 * HOUR, title: '助手' },
    { id: 'not-ours', sub: false, updatedAt: T0, title: 'dsh' },
  ]
  const logs: Record<string, SessionEvent[]> = {
    main: [header(T0, 'p', 'big'), reply(T0 + 10, { inputTokens: 10, outputTokens: 1 }), reply(T0 + 2 * HOUR + 5, { inputTokens: 20, outputTokens: 2 }), reply(T0 + 2 * HOUR + 6)],
    child: [header(T0, 'p', 'small'), reply(T0 + HOUR + 1, { inputTokens: 100, outputTokens: 10 })],
    grandchild: [header(T0, 'p', 'small'), reply(T0 + HOUR + 2, { inputTokens: 1000, outputTokens: 100 })],
    games: [header(T0, 'p', 'big'), reply(T0 + 30, { inputTokens: 7, outputTokens: 7 })],
    old: [header(T0, 'p', 'big'), reply(T0 - 10 * HOUR, { inputTokens: 1, outputTokens: 1 })],
    'not-ours': [header(T0, 'p', 'big'), reply(T0, { inputTokens: 1, outputTokens: 1 })],
  }
  const reads: string[] = []
  const ledger = new UsageLedger({
    list: async () => sessions,
    read: async ({ id }) => { reads.push(id); return logs[id]! },
    agentOf: (id, title) => (id === 'not-ours' ? undefined : title === '游戏' ? 'games' : 'main'),
    agents: () => [{ id: 'main', name: '助手' }, { id: 'games', name: '游戏' }],
  })
  const report = await ledger.report({ since: T0, until: T0 + 3 * HOUR }, AbortSignal.timeout(5000))
  assert.deepEqual(report.rows.map(r => [r.hour - T0, r.agent, r.sub, r.model, r.calls, r.input, r.output]), [
    [0, 'games', false, 'big', 1, 7, 7],
    [0, 'main', false, 'big', 1, 10, 1],
    [HOUR, 'main', true, 'small', 2, 1100, 110],
    [2 * HOUR, 'main', false, 'big', 1, 20, 2],
  ])
  assert.deepEqual([report.sessions, report.pending, report.missing], [4, 0, 1])
  assert.deepEqual(reads.sort(), ['child', 'games', 'grandchild', 'main'], 'not the old one, nor one that is not the app\'s')

  reads.length = 0
  sessions[0] = { ...sessions[0]!, updatedAt: T0 + 2 * HOUR + 100 }
  await ledger.report({ since: T0, until: T0 + 3 * HOUR }, AbortSignal.timeout(5000))
  assert.deepEqual(reads, ['main'], 'only what changed is read again')
})

test('a first report that takes long answers with what it has and reads on', async () => {
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const ledger = new UsageLedger({
    list: async () => [{ id: 'a', sub: false, updatedAt: T0, title: null }],
    read: async () => { await slow; return [header(T0, 'p', 'm'), reply(T0, { inputTokens: 3, outputTokens: 3 })] },
    agentOf: () => 'main',
    agents: () => [{ id: 'main', name: '助手' }],
  }, { waitMs: 30 })
  const first = await ledger.report({ since: T0, until: T0 + HOUR }, AbortSignal.timeout(5000))
  assert.deepEqual([first.pending, first.rows.length], [1, 0])
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  const second = await ledger.report({ since: T0, until: T0 + HOUR }, AbortSignal.timeout(5000))
  assert.deepEqual([second.pending, second.rows.length], [0, 1])
})

test('prices are kept per model; cache reads cost the input price unless set', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-usage-')), 'usage-prices.json')
  const store = new UsagePriceStore(file)
  await store.loaded
  assert.deepEqual(store.current, { currency: '¥', models: {} })
  await store.set({ currency: '$', models: { 'p/m': { input: 2, output: 8, cacheRead: 0.5 } } })
  const again = new UsagePriceStore(file)
  await again.loaded
  assert.deepEqual(again.current, JSON.parse(readFileSync(file, 'utf8')))
  const tokens = { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0 }
  assert.equal(costOf(tokens, { input: 2, output: 8, cacheRead: 0.5 }), 2 + 4 + 1)
  assert.equal(costOf(tokens, { input: 2, output: 8 }), 2 + 4 + 4)
})

test('the live mode has no conversation: its calls are written down by hour and model, kept over a restart, and stand in the report on their own', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-usage-')), 'data', 'usage-live-mode.json')
  const now = Math.floor(Date.now() / HOUR) * HOUR
  const call = (at: number, model: string, input: number, output: number, cacheRead = 0) => ({ at, provider: 'g', model, input, output, cacheRead, cacheWrite: 0, reasoning: 0 })
  const usage = new LiveModeUsage(file, { writeMs: 5 })
  assert.deepEqual(await usage.rows(), [])
  await Promise.all([usage.add(call(now + 1, 'flash', 100, 10, 50)), usage.add(call(now + 2, 'flash', 200, 20)), usage.add(call(now - HOUR, 'flash', 1, 1)), usage.add(call(now + 3, 'live', 5, 5)), usage.add(call(now - 200 * 24 * HOUR, 'flash', 9, 9))])
  await usage.flush()
  // The oldest is let go of; what is on disk has nothing but numbers.
  const again = new LiveModeUsage(file)
  assert.deepEqual((await again.rows()).map(r => [r.hour - now, r.model, r.calls, r.input, r.output, r.cacheRead]), [[0, 'flash', 2, 300, 30, 50], [-HOUR, 'flash', 1, 1, 1, 0], [0, 'live', 1, 5, 5, 0]])
  const ledger = new UsageLedger({ list: async () => [], read: async () => [], agentOf: () => undefined, agents: () => [{ id: 'main', name: '助手' }], liveMode: () => again.rows() })
  const report = await ledger.report({ since: now, until: now + 1000 }, AbortSignal.timeout(1000))
  assert.deepEqual([report.rows.map(r => [r.agent, r.model, r.input]), report.agents, report.sessions], [[[LIVE_MODE_USAGE, 'flash', 300], [LIVE_MODE_USAGE, 'live', 5]], [{ id: 'main', name: '助手' }, { id: LIVE_MODE_USAGE, name: '实时模式' }], 0])
  // Not used in the stretch: not named either.
  assert.equal((await ledger.report({ since: now - 9 * HOUR, until: now - 5 * HOUR }, AbortSignal.timeout(1000))).agents.length, 1)
})
