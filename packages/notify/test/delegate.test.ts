import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { MAIN_AGENT_NAME } from '@adg/protocol'
import { delegateTool, HANDED, MAX_OUT } from '../src/delegate.ts'
import type { Conversations, HandOffInput } from '../src/notify.ts'
import type { Reply } from '../src/reply.ts'

const AGENTS = [{ id: 'games', name: '游戏' }, { id: 'scripts', name: '脚本' }]

/** Conversations that record the work handed off; it finishes when `release` is called. */
function fakeConversations() {
  const handed: HandOffInput[] = []
  const pending: (() => void)[] = []
  const conversations = {
    handOff: (input: HandOffInput) => {
      handed.push(input)
      return new Promise<Reply>(resolve => pending.push(() => resolve({ blocks: [{ kind: 'text', text: '好了' }] })))
    },
  } as unknown as Conversations
  return { conversations, handed, release: () => { for (const done of pending.splice(0)) done() } }
}

const exec = (sessionId: string, callId: string) => ({ callId, agent: { session: { id: sessionId } }, signal: new AbortController().signal }) as never

test("work handed on goes to the agent as 助手's, returns at once, and tells 助手 to end its turn", async () => {
  const fake = fakeConversations()
  const relayed = (_reply: Reply) => {}
  const tool = delegateTool({ agents: () => AGENTS, conversations: () => fake.conversations, relayed: sessionId => (sessionId === 'main-1' ? relayed : undefined) })
  const value = await tool.execute({ agent: '游戏', task: '读明日方舟今天的活动\n只看国服', limits: '只读不记', done_when: '列出今天结束的活动，没有就说没有', expecting: '今天结束的活动' }, exec('main-1', 'call-7'))
  assert.deepEqual(value, { agent: '游戏', id: 'call-7' }, 'before the work is done')
  const handed = fake.handed[0]!
  assert.deepEqual(handed.to, { id: 'games', name: '游戏' })
  assert.equal(handed.by, MAIN_AGENT_NAME)
  assert.equal(handed.title, '读明日方舟今天的活动')
  assert.equal(handed.task, '读明日方舟今天的活动\n只看国服\n\n边界：只读不记\n完成标准：列出今天结束的活动，没有就说没有', 'the goal first, then its limits and when it is done')
  assert.equal(handed.expecting, '今天结束的活动')
  assert.deepEqual(handed.from, { sessionId: 'main-1', callId: 'call-7', asker: MAIN_AGENT_NAME })
  assert.equal(handed.relay, true, 'its reply comes back as a message')
  assert.equal(handed.relayed, relayed, 'and to the chat person 助手 was answering')
  assert.deepEqual(tool.output!.render!({}, value as never), [{ type: 'text', text: HANDED('游戏') }])
  assert.match(HANDED('游戏'), /结束这一轮.*不要替它回答/)
  fake.release()
})

test('a hand-off says when it is done; steps are the doer\'s', async () => {
  const fake = fakeConversations()
  const tool = delegateTool({ agents: () => AGENTS, conversations: () => fake.conversations })
  await assert.rejects(tool.execute({ agent: '游戏', task: '读活动' }, exec('m', 'c')), /参数无效：done_when/)
  assert.match(tool.description, /不写一步步怎么做/)
  assert.deepEqual((tool.parameters as { required: string[] }).required, ['agent', 'task', 'done_when'])
  await tool.execute({ agent: '游戏', task: '读活动', done_when: '列出来' }, exec('m', 'c2'))
  assert.equal(fake.handed[0]!.task, '读活动\n\n完成标准：列出来', 'no limits line when there are none')
  fake.release()
})

test('an agent that does not exist is refused, naming the ones that do', async () => {
  const fake = fakeConversations()
  const tool = delegateTool({ agents: () => AGENTS, conversations: () => fake.conversations })
  await assert.rejects(tool.execute({ agent: '编排', task: 'x', done_when: 'y' }, exec('m', 'c')), /没有叫「编排」的 agent。可以交给：游戏、脚本/)
  assert.equal(fake.handed.length, 0)
})

test(`one conversation has at most ${MAX_OUT} pieces of work out at once, counted until each comes back`, async () => {
  const fake = fakeConversations()
  const tool = delegateTool({ agents: () => AGENTS, conversations: () => fake.conversations })
  for (let i = 0; i < MAX_OUT; i++) await tool.execute({ agent: '游戏', task: `第 ${i} 件`, done_when: '做完' }, exec('m', `c${i}`))
  await assert.rejects(tool.execute({ agent: '游戏', task: '再一件', done_when: '做完' }, exec('m', 'cx')), new RegExp(`已经有 ${MAX_OUT} 件事`))
  await tool.execute({ agent: '游戏', task: '别的对话', done_when: '做完' }, exec('other', 'c'))
  fake.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await tool.execute({ agent: '游戏', task: '回来以后', done_when: '做完' }, exec('m', 'cy')), { agent: '游戏', id: 'cy' })
})

test('the asker can let the doer make some lasting changes itself; other kinds wait for a decision', async () => {
  const fake = fakeConversations()
  const tool = delegateTool({ agents: () => AGENTS, conversations: () => fake.conversations })
  await tool.execute({ agent: '脚本', task: '装 MAA', allow: ['scripts-install'], done_when: 'MAA 装好能跑' }, exec('m', 'c1'))
  assert.equal(fake.handed[0]!.task, '装 MAA\n\n允许直接做的改动：安装、更新、删除脚本，写脚本包（scripts-install）\n完成标准：MAA 装好能跑')
  await assert.rejects(tool.execute({ agent: '脚本', task: 'x', allow: ['everything'], done_when: 'y' }, exec('m', 'c2')), /allow 里没有这些类别：everything/)
  assert.match(tool.description, /由接手的 agent 决定/)
  fake.release()
})

test('an agent cannot hand work to itself: its own work it does, or gives a sub-agent (11-30: 助手 → 助手)', async () => {
  const fake = fakeConversations()
  const agents = [{ id: 'main', name: MAIN_AGENT_NAME }, ...AGENTS]
  const tool = delegateTool({ agents: () => agents, conversations: () => fake.conversations, agentOf: sessionId => (sessionId === 'scripts-1' ? AGENTS[1] : sessionId === 'main-1' ? agents[0] : undefined) })
  await assert.rejects(tool.execute({ agent: MAIN_AGENT_NAME, task: '写一个文件', done_when: '写好' }, exec('main-1', 'c1')), /不能交给自己.*subagent/)
  await assert.rejects(tool.execute({ agent: '助手', task: '写一个文件', done_when: '写好' }, exec('main-1', 'c1b')), /不能交给自己/, 'by its former name too')
  await assert.rejects(tool.execute({ agent: 'scripts', task: '查脚本', done_when: '查完' }, exec('scripts-1', 'c2')), /不能交给自己（你就是「脚本」）/)
  await assert.rejects(tool.execute({ agent: '助手', task: 'x', done_when: 'y' }, exec('unknown', 'c3')), /不能交给自己/, 'a conversation of no role is 助手\'s')
  assert.equal(fake.handed.length, 0)
  await tool.execute({ agent: '助手', task: '帮我看看', done_when: '看完' }, exec('scripts-1', 'c4'))
  assert.equal(fake.handed[0]!.relay, true, 'to another role it goes as before')
  fake.release()
})

test('agents are found by their name, their id, or what they were called before (助手 → MultiGameAssistant, 脚本 → 脚本助手)', async () => {
  const fake = fakeConversations()
  const renamed = [{ id: 'main', name: MAIN_AGENT_NAME }, { id: 'games', name: '游戏助手' }, { id: 'scripts', name: '脚本助手' }]
  const tool = delegateTool({ agents: () => renamed, conversations: () => fake.conversations, agentOf: sessionId => (sessionId === 'games-1' ? renamed[1] : undefined) })
  for (const [i, wanted] of ['脚本助手', 'scripts', '脚本'].entries()) {
    assert.deepEqual(await tool.execute({ agent: wanted, task: '查脚本', done_when: '查完' }, exec('main-1', `s${i}`)), { agent: '脚本助手', id: `s${i}` })
  }
  assert.deepEqual(await tool.execute({ agent: '助手', task: '汇报', done_when: '说完' }, exec('games-1', 'g1')), { agent: MAIN_AGENT_NAME, id: 'g1' })
  await assert.rejects(tool.execute({ agent: '编排', task: 'x', done_when: 'y' }, exec('main-1', 'x')), /没有叫「编排」的 agent。可以交给：MultiGameAssistant、游戏助手、脚本助手/)
  fake.release()
})
