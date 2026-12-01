import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { workReply } from '../src/conversations.ts'
import { finalKey, finalText } from '../src/reply.ts'

/** dsh's session records, as `follow` gives them. */
const event = (type: string, data: Record<string, unknown>) => ({ type: 'event', event: { type, seq: 1, time: 0, data: { turn: 1, step: 1, ...data } } })
const user = (text: string, requestId?: string) => event('user/message', { id: `u-${text}`, content: [{ type: 'text', text }], source: requestId === undefined ? { kind: 'subagent-settled' } : { kind: 'user', rpcId: requestId } })
const says = (text: string) => event('assistant/message', { message: { id: `a-${text}`, content: [{ type: 'text', text }] } })
const uses = (name: string) => event('tool/call', { callId: `c-${name}`, name, arguments: '{}' })
const ends = (kind = 'completed') => event('turn/end', { reason: { kind } })

/** Frames in order; a function runs when reached (the agent going idle); then the follow stays open. */
function follow(script: readonly (Record<string, unknown> | (() => void))[]) {
  let at = 0
  return {
    async next() {
      for (;;) {
        const item = script[at++]
        if (item === undefined) return new Promise<never>(() => {})
        if (typeof item === 'function') { item(); continue }
        return { done: false, value: item }
      }
    },
  } as never
}

const R = 'req-1'
/** A `settled` that resolves when the script reaches `done`. */
function idle() {
  let done = () => {}
  return { settled: () => new Promise<void>(resolve => { done = resolve }), done: () => done() }
}

test('a turn that opened no sub-agent ends the work: nothing waits, whatever is queued behind it', async () => {
  let asked = 0
  const reply = await workReply(follow([
    user('查一下', R), says('查完了'), ends(),
    user('别人排队的', 'req-2'), says('别人的回答'), ends(),
  ]), R, '查一下', { started: false }, async () => { asked++ })
  assert.equal(finalText(reply), '查完了')
  assert.equal(asked, 0)
})

test('a turn that opened a sub-agent is not the end: the conclusion is what comes after it is back', async () => {
  const agent = idle()
  const reply = await workReply(follow([
    user('看看 MAA', R), uses('subagent'), says('我开了一个子任务，等它回来'), ends(),
    user('子任务结果：第 212 行'), says('结论：配置格式变了'), ends(),
    () => agent.done(),
  ]), R, '看看 MAA', { started: false }, agent.settled)
  assert.equal(finalText(reply), '结论：配置格式变了')
})

test('someone else taking a turn in between is not part of the work', async () => {
  const agent = idle()
  const reply = await workReply(follow([
    user('看看 MAA', R), uses('subagent'), says('等它回来'), ends(),
    user('用户插了一句', 'req-2'), says('回答用户的话'), ends(),
    user('子任务结果'), says('结论：好了'), ends(),
    () => agent.done(),
  ]), R, '看看 MAA', { started: false }, agent.settled)
  assert.equal(finalText(reply), '结论：好了')
  assert.ok(!JSON.stringify(reply).includes('回答用户的话'))
})

test('a turn cut short does not wait for the sub-agents it opened', async () => {
  let asked = 0
  const reply = await workReply(follow([user('看看', R), uses('subagent'), ends('aborted')]), R, '看看', { started: false }, async () => { asked++ })
  assert.equal(asked, 0)
  assert.match(finalText(reply), /没有完成/)
})

test('with no way to know when it is done (a client without the gateway), the turn is all there is', async () => {
  const reply = await workReply(follow([user('看看', R), uses('subagent'), says('等它回来'), ends()]), R, '看看', { started: false }, undefined)
  assert.equal(finalText(reply), '等它回来')
})

test('a turn whose model failed and was switched to a fallback model goes on in the turn the card opens', async () => {
  const fallbackCard = event('user/message', { id: 'u-fallback', content: [{ type: 'text', text: '（软件通知：…已经自动换成备用模型…）' }], source: { kind: 'adg-model-fallback', form: 'notice', summary: '换了模型' } })
  const reply = await workReply(follow([
    user('查一下', R), uses('shell'), event('model/selection', { provider: 'b', model: 'm2' }), event('turn/end', { reason: { kind: 'error', error: { message: 'Insufficient Balance', code: 'QUOTA' } } }),
    fallbackCard, says('换了模型，查完了'), ends(),
    user('别人排队的', 'req-2'), says('别人的回答'), ends(),
  ]), R, '查一下', { started: false }, undefined)
  assert.equal(finalText(reply), '换了模型，查完了')
  assert.equal(reply.ended, undefined, 'the work ended as the fallback turn did')
})

test('a queued request removed before its turn returns immediately with its own cancellation', async () => {
  const splice = (removedCount: number, inserted: unknown[], outcome?: string) =>
    event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount, inserted, outcome })
  const turn = { started: false }
  const reply = await workReply(follow([splice(0, [{ source: { rpcId: R } }]), splice(1, [], 'canceled'), user('别人', 'another'), says('别人完成了'), ends()]), R, '排队', turn, undefined)
  assert.equal(turn.started, false)
  assert.equal(reply.outcome, 'cancelled')
})

test('an input stream that closes after a progress message has no successful outcome', async () => {
  async function* stream() { yield user('调查', R); yield says('我会调查') }
  const reply = await workReply(stream() as never, R, '调查', { started: false }, undefined)
  assert.equal(reply.outcome, 'failed')
  assert.match(reply.ended ?? '', /断开/)
})

test('a failed turn with no switch before its end still ends the work', async () => {
  const reply = await workReply(follow([
    user('查一下', R), says('开始查'), event('turn/end', { reason: { kind: 'error', error: { message: 'boom', code: 'TRANSPORT' } } }),
    says('不该读到这里'), ends(),
  ]), R, '查一下', { started: false }, undefined)
  assert.match(reply.ended ?? '', /没有完成/)
})

test('what the agent says while it works is passed on as it is said; the words it ends on stay for the reply', async () => {
  let seq = 0
  const numbered = (frame: ReturnType<typeof event>) => ({ ...frame, event: { ...frame.event, seq: ++seq } })
  const said: string[] = []
  const reply = await workReply(follow([user('看看日常', R), says('我先看一下日志'), uses('game_read'), says('还差一项'), says('我去补跑'), uses('run_script'), says('补完了'), ends()].map(numbered)), R, '看看日常', { started: false }, undefined, undefined, s => said.push(s.text))
  assert.deepEqual(said, ['我先看一下日志', '还差一项', '我去补跑'])
  assert.equal(finalText(reply), '补完了')
  assert.equal(finalKey(reply), '7:补完了', 'the reply knows which event its last words are')
})

test('with the assistant stream, the words are passed on while they are typed, then matched with the words they became, or dropped', async () => {
  const at = (frame: ReturnType<typeof event>, seq: number) => ({ ...frame, event: { ...frame.event, seq } })
  const stream = (frame: Record<string, unknown>) => ({ type: 'assistant-stream', frame })
  const start = (attemptId: string) => stream({ type: 'start', attemptId, turn: 1, step: 1, startedAfterSeq: 0 })
  const delta = (attemptId: string, text: string) => stream({ type: 'chunk', attemptId, chunk: { type: 'text-delta', index: 0, text } })
  const end = (attemptId: string, seq?: number) => stream({ type: 'end', attemptId, outcome: seq === undefined ? { kind: 'abandoned' } : { kind: 'committed', seq } })
  const typed: string[] = []
  const said: string[] = []
  const reply = await workReply(follow([
    // Before our message is in: someone else's turn being typed.
    start('a0'), delta('a0', '别人的'), end('a0', 1),
    at(user('看看日常', R), 2),
    start('a1'), delta('a1', '我先'), delta('a1', '看一下'), end('a1', 3), at(says('我先看一下'), 3), at(uses('game_read'), 4),
    // A model call that failed and was tried again; its event comes before its stream's end.
    start('a2'), delta('a2', '补完'), end('a2'),
    start('a3'), delta('a3', '补完了'), at(says('补完了'), 5), end('a3', 5), at(ends(), 6),
  ]), R, '看看日常', { started: false }, undefined, undefined, {
    say: s => said.push(s.text),
    typing: t => typed.push(t.kind === 'typing' ? `${t.id} ${t.text}` : t.kind === 'committed' ? `${t.id} = ${t.key}` : `${t.id} dropped`),
  })
  assert.deepEqual(typed, ['a1 我先', 'a1 我先看一下', 'a1 = 3:我先看一下', 'a2 补完', 'a2 dropped', 'a3 补完了', 'a3 = 5:补完了'])
  assert.deepEqual(said, ['我先看一下'])
  assert.equal(finalKey(reply), '5:补完了')
})
