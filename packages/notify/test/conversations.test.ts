import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AdgGateway } from '@adg/gateway'
import { parseRelay, type HandOff } from '@adg/protocol'
import { sessionConversations } from '../src/conversations.ts'
import { finalText } from '../src/reply.ts'

test('each app instruction runs in a native child of the stable role home with its own focus', async () => {
  const calls: string[][] = []
  const gateway = {
    promptChild: async () => assert.fail('no follow-up expected'),
    stopSubAgent: () => {},
    home: async (role: string) => role + '-home',
    handOffs: { put: async () => {}, all: () => [] },
    runChild: async (owner: string, id: string, title: string, instruction: string) => {
      calls.push([owner, id, title, instruction])
      return '完成'
    },
  }
  const focused: string[] = []
  const conversations = sessionConversations({} as never, undefined, async id => focused.push(id), () => gateway)
  const a = await conversations.prepareTask('games', '查活动', { games: ['a'] })
  const b = await conversations.prepareTask('games', '查公告', { games: ['b'] })
  assert.deepEqual(focused, [a.id, b.id])
  assert.notEqual(a.id, b.id)
  await b.run('读官网', new AbortController().signal)
  assert.deepEqual(calls, [['games-home', b.id, '查公告', '读官网']])
})

test("the app's own work runs in a role worker that receives updates at its durable address and refuses failed deliveries without losing its task", { timeout: 5000 }, async () => {
  const work = Promise.withResolvers<string>()
  const started = Promise.withResolvers<string>()
  const attempted = Promise.withResolvers<void>()
  const admit = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const relayed = Promise.withResolvers<string>()
  const records: HandOff[] = []
  const prompts: Parameters<AdgGateway['promptChild']>[0][] = []
  let worker: string
  let closed = 0
  let listed = 0
  const gateway = {
    home: async (agent: string) => (agent === 'main' ? 'main-home' : 'scripts-home'),
    handOffs: { put: async (item: HandOff) => { records.push(item) }, all: () => records.slice(-1) },
    runChild: async (_owner: string, id: string) => { worker = id; started.resolve(id); return work.promise },
    stopSubAgent: () => assert.fail('the original work must continue'),
    promptChild: async (prompt: Parameters<AdgGateway['promptChild']>[0]) => {
      prompts.push(prompt)
      assert.equal(prompt.childSessionId, worker)
      assert.equal(prompt.delivery, 'steer')
      if (prompts.length === 1) throw new Error('child input closed')
      attempted.resolve()
      await admit.promise
      return { messageId: 'admitted' }
    },
  }
  const sessions = {
    list: async () => { listed++; return { items: [] } },
    prompt: async ({ sessionId, content }: { sessionId: string; content: { text: string }[] }) => {
      assert.equal(sessionId, 'main-home', 'a worker requires native delivery')
      relayed.resolve(content[0]!.text)
    },
    async *follow({ address }: { address: { kind: string } }) {
      // 助手's conversation, taking the conclusion back: not followed further here.
      if (address.kind === 'session') { yield { type: 'snapshot' }; return }
      assert.deepEqual(address, { kind: 'subagent', parentSessionId: 'scripts-home', childSessionId: worker, mode: 'unknown' })
      try {
        yield { type: 'snapshot' }
        await finish.promise
        const prompt = prompts.at(-1)!
        const frame = (seq: number, type: string, data: object) => ({ type: 'event', event: { type, seq, time: 0, data: { turn: 1, step: 1, ...data } } })
        yield frame(1, 'user/message', { id: 'u', source: { kind: 'user', rpcId: prompt.requestId }, content: prompt.content })
        yield frame(2, 'assistant/message', { message: { id: 'a', content: [{ type: 'text', text: '已按补充要求完成' }] } })
        yield frame(3, 'turn/end', { reason: { kind: 'completed' } })
      } finally { closed++ }
    },
  }
  const desk = sessionConversations(sessions as never, undefined, undefined, () => gateway).desk!
  // The monitor's: no conversation asked, so it reports to 助手's.
  const task = desk.handOff({
    to: { id: 'scripts', name: '脚本' }, by: '监控', title: '读日志', task: '分析报错', signal: new AbortController().signal, relay: true,
  })
  await started.promise
  const thread = records[0]!.id
  assert.equal(records[0]!.fromSession, 'main-home')
  const update = (text: string) => desk.message({ thread, fromSession: 'main-home', from: '助手', kind: 'update', text })
  await assert.rejects(update('第一次'), /child input closed/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(records.at(-1)?.state, 'running')
  assert.equal(records.at(-1)?.messages, undefined)
  assert.equal(closed, 1)

  let acknowledged = false
  const sent = update('再查一次').then(receipt => { acknowledged = true; return receipt })
  await attempted.promise
  assert.equal(acknowledged, false)
  admit.resolve()
  assert.match(await sent, /已经告诉它了/)
  assert.deepEqual(records.at(-1)?.messages?.map(m => m.text), ['再查一次'])
  assert.equal(records.at(-1)?.state, 'running')
  assert.equal(listed, 0, 'the hand-off already knows the durable parent')
  work.resolve('初步结果')
  finish.resolve()
  await task
  assert.equal(records.at(-1)?.state, 'done')
  assert.equal(records.at(-1)?.reply, '已按补充要求完成')
  assert.equal(closed, 2)
  assert.equal(parseRelay(await relayed.promise)?.reply, '已按补充要求完成')
})

test("an agent's hand-off goes into the other agent's own conversation, not a sub-agent of it", { timeout: 5000 }, async () => {
  const records: HandOff[] = []
  const prompted: string[] = []
  const gateway = {
    home: async (agent: string) => `${agent}-home`,
    handOffs: { put: async (item: HandOff) => { records.push(item) }, all: () => records },
    runChild: async () => assert.fail('agent_delegate must not start a sub-agent of the other agent'),
    promptChild: async () => assert.fail('the other agent is no sub-agent'),
    stopSubAgent: () => {},
  }
  const answers: Record<string, string> = { 'scripts-home': '日志里是登录超时', 'main-home': '脚本助手查到了：登录超时' }
  const asked = new Map<string, PromiseWithResolvers<{ requestId: string; content: unknown }>>()
  const askedIn = (sessionId: string) => { let found = asked.get(sessionId); if (!found) asked.set(sessionId, found = Promise.withResolvers()); return found }
  const sessions = {
    list: async () => ({ items: [] }),
    prompt: async (prompt: { sessionId: string; requestId: string; content: unknown }) => {
      prompted.push(prompt.sessionId)
      askedIn(prompt.sessionId).resolve(prompt)
    },
    async *follow({ address }: { address: { kind: string; sessionId: string } }) {
      assert.equal(address.kind, 'session')
      yield { type: 'snapshot' }
      const prompt = await askedIn(address.sessionId).promise
      const frame = (seq: number, type: string, data: object) => ({ type: 'event', event: { type, seq, time: 0, data: { turn: 1, step: 1, ...data } } })
      yield frame(1, 'user/message', { id: 'u', source: { kind: 'user', rpcId: prompt.requestId }, content: prompt.content })
      yield frame(2, 'assistant/message', { message: { id: 'a', content: [{ type: 'text', text: answers[address.sessionId] }] } })
      yield frame(3, 'turn/end', { reason: { kind: 'completed' } })
    },
  }
  const desk = sessionConversations(sessions as never, undefined, undefined, () => gateway).desk!
  const back = Promise.withResolvers<void>()
  const reply = await desk.handOff({
    to: { id: 'scripts', name: '脚本助手' }, by: '助手', title: '读日志', task: '分析报错', signal: new AbortController().signal, relay: true,
    from: { sessionId: 'main-home', agent: 'main', callId: 'call-1', asker: '助手' }, relayed: () => back.resolve(),
  })
  assert.equal(finalText(reply), '日志里是登录超时')
  await back.promise
  assert.deepEqual(prompted, ['scripts-home', 'main-home'], "into 脚本助手's conversation, then its conclusion back to 助手's")
  const kept = records.at(-1)!
  assert.deepEqual({ to: kept.toSession, isolated: kept.isolated, owner: kept.ownerSession, state: kept.state }, { to: 'scripts-home', isolated: undefined, owner: undefined, state: 'done' })
})
