import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ApprovalRequested, ChannelStatus } from '@adg/protocol'
import { approvalText, channelNote, noticesNote, Notify, type Channel, type Conversations, type Notice } from '../src/notify.ts'
import { noticeActTool } from '../src/notices.ts'
import { sendImageTool } from '../src/send-image.ts'
import { replyMarkdown, replyPlain, type Reply } from '../src/reply.ts'

function fakeChannel(state: ChannelStatus['state'] = 'ready', options: { id?: string; others?: boolean } = {}) {
  const id = options.id ?? 'fake'
  const sent: Notice[] = []
  const asked: ApprovalRequested[] = []
  const owners: (string | undefined)[] = []
  const resolved: string[] = []
  const channel: Channel = {
    id, name: '假渠道',
    status: () => ({ id, name: '假渠道', state, recipients: 1, checks: [] }),
    send: async notice => { sent.push(notice) },
    approvals: {
      active: owner => state === 'ready' && (owner !== undefined || options.others !== false),
      ask: async (request, owner) => { asked.push(request); owners.push(owner) },
      resolved: async (approvalId, outcome) => { resolved.push(`${approvalId}:${outcome}`) },
    },
  }
  return { channel, sent, asked, owners, resolved }
}

/** Conversations where 助手's one conversation is `s-main`. */
function conversationsWith(over: Partial<Conversations>): Conversations {
  return {
    home: async () => 's-main',
    handOff: async () => { throw new Error('not used') },
    ask: async () => 'unused',
    ...over,
  }
}

function setup(conversations?: Conversations, now?: () => number) {
  const answered: string[] = []
  const sessions = new Map<string, string>()
  const notify = new Notify({
    conversations: () => conversations,
    respondApproval: (id, decision) => { answered.push(`${id}:${decision}`); return true },
    sessions: { get: key => sessions.get(key), set: async (key, id) => { sessions.set(key, id) }, keyOf: id => [...sessions].find(([, s]) => s === id)?.[0] },
    changed: () => {},
    log: { info() {}, warn() {} },
    ...(now === undefined ? {} : { now }),
  })
  return { notify, answered, sessions }
}

const actor = { channel: 'fake', userId: 'ou_1', name: '张三' }
const notice = (id: string): Notice => ({
  id, scope: 'monitor', title: 'MAA · 日常：出错', text: '重连失败', severity: 'error',
  actions: [{ id: 'stop', label: '停止' }, { id: 'retry', label: '重试' }, { id: 'resolve', label: '忽略' }],
})

test('notices go to ready channels; a reply naming a button acts on the notice', async () => {
  const { notify } = setup()
  const ready = fakeChannel()
  const off = fakeChannel('off')
  notify.registerChannel(ready.channel)
  notify.registerChannel({ ...off.channel, id: 'off' })
  const acted: string[] = []
  notify.onAction('monitor', async (id, action, who) => { acted.push(`${id}:${action}:${who.name}`); return '已停止' })

  assert.deepEqual(await notify.send(notice('inc-1')), ['假渠道'])
  assert.equal(off.sent.length, 0)
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '停止' })), '已停止', 'the only open notice with that button')
  assert.deepEqual(acted, ['inc-1:stop:张三'])

  await notify.send(notice('inc-2'))
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '重试！', replyTo: 'inc-1' })), '已停止', 'a reply names its notice')
  assert.deepEqual(acted.at(-1), 'inc-1:retry:张三')
})

test("with two open notices, a bare \"停止\" is a question for 助手, in its one conversation — the one the app shows", async () => {
  const asked: string[] = []
  const homes: string[] = []
  const conversations = conversationsWith({
    home: async agent => { homes.push(agent); return 's-main' },
    ask: async (sessionId, text) => { asked.push(`${sessionId}:${text}`); return '好的，已经停了 MAA' },
  })
  const { notify, sessions } = setup(conversations)
  notify.registerChannel(fakeChannel().channel)
  notify.onAction('monitor', async () => 'x')
  await notify.send(notice('a'))
  await notify.send(notice('b'))
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '停止' })), '好的，已经停了 MAA')
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '现在什么状态' })), '好的，已经停了 MAA')
  assert.deepEqual(homes, ['main', 'main'])
  assert.deepEqual(asked, [`s-main:${channelNote('fake')}\n停止`, `s-main:${channelNote('fake')}\n现在什么状态`])
  assert.equal(sessions.get('fake:ou_1'), 's-main', "the person's approvals and questions from it go to them")
  await notify.update('a', { done: '已忽略' })
  await notify.update('b', { done: '已忽略' })
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '停止' })), '好的，已经停了 MAA', 'handled notices take no replies')
})

test('approvals go to channels that can show them; the answer goes back to the gateway', () => {
  const { notify, answered } = setup()
  const ready = fakeChannel()
  notify.registerChannel(ready.channel)
  assert.equal(notify.approvalsActive(), true)
  const request: ApprovalRequested = { approvalId: 'ap-1', sessionId: 's', toolName: 'pwsh', reason: '安装依赖' }
  notify.askApproval(request)
  assert.deepEqual(ready.asked, [request])
  assert.equal(notify.respondApproval('ap-1', 'allow-once', actor), true)
  assert.deepEqual(answered, ['ap-1:allow-once'])
  notify.approvalResolved('ap-1', 'allowed-once')
  assert.deepEqual(ready.resolved, ['ap-1:allowed-once'])
})

test('a chat conversation’s approvals go to its person only; other sessions’ only where channels take them', async () => {
  const { notify, sessions } = setup()
  const feishu = fakeChannel('ready', { id: 'feishu', others: false })
  const other = fakeChannel('ready', { id: 'qq' })
  notify.registerChannel(feishu.channel)
  notify.registerChannel(other.channel)
  sessions.set('feishu:ou_1', 'chat-1')

  const fromChat: ApprovalRequested = { approvalId: 'ap-chat', sessionId: 'chat-1', toolName: 'pwsh' }
  assert.equal(notify.approvalsActive('chat-1'), true)
  notify.askApproval(fromChat)
  assert.deepEqual(feishu.asked, [fromChat])
  assert.deepEqual(feishu.owners, ['ou_1'], 'sent to the person whose conversation it is')
  assert.deepEqual(other.asked, [], 'and to no other channel')

  const fromUi: ApprovalRequested = { approvalId: 'ap-ui', sessionId: 'ui-1', toolName: 'pwsh' }
  notify.askApproval(fromUi)
  assert.deepEqual(feishu.asked, [fromChat], 'a channel that does not take other sessions’ questions gets none')
  assert.deepEqual(other.asked, [fromUi])
  assert.deepEqual(other.owners, [undefined])

  const lone = setup()
  lone.notify.registerChannel(fakeChannel('ready', { id: 'feishu', others: false }).channel)
  assert.equal(lone.notify.approvalsActive('ui-1'), false, 'nothing can answer a UI session’s question: the UI asks alone')
})

test('the agent’s questions: routed like approvals, answered by buttons or by a plain reply', async () => {
  const answered: string[] = []
  const sessions = new Map<string, string>([['feishu:ou_1', 'chat-1']])
  const prompts: string[] = []
  const notify = new Notify({
    conversations: () => conversationsWith({ home: async () => 'chat-1', ask: async (_s, text) => { prompts.push(text); return '好的' } }),
    respondApproval: () => true,
    respondQuestion: (id, answers) => { answered.push(`${id}:${JSON.stringify(answers)}`); return true },
    sessions: { get: key => sessions.get(key), set: async (key, id) => { sessions.set(key, id) }, keyOf: id => [...sessions].find(([, s]) => s === id)?.[0] },
    changed: () => {},
    log: { info() {}, warn() {} },
  })
  const asked: { id: string; owner: string | undefined }[] = []
  notify.registerChannel({
    id: 'feishu', name: '飞书',
    status: () => ({ id: 'feishu', name: '飞书', state: 'ready', recipients: 1, checks: [] }),
    send: async () => {},
    questions: { active: owner => owner !== undefined, ask: async (r, owner) => { asked.push({ id: r.questionId, owner }) }, resolved: async () => {} },
  })
  const feishuActor = { channel: 'feishu', userId: 'ou_1', name: '张三' }

  // a UI session's question stays in the UI here (the channel takes only its own conversations')
  assert.equal(notify.questionsActive('ui-1'), false)
  notify.askQuestion({ questionId: 'q-ui', sessionId: 'ui-1', questions: [{ id: 'a', question: '?' }] })
  assert.deepEqual(asked, [])
  assert.equal(replyMarkdown(await notify.inbound({ actor: feishuActor, text: '在吗' })), '好的', 'with nothing asked, a message goes to the agent')

  // the Feishu conversation's: two questions, the first answered by number, the second by text
  notify.askQuestion({
    questionId: 'q-1', sessionId: 'chat-1',
    questions: [
      { id: 'close', question: '要不要把游戏关掉？', options: [{ label: '关掉游戏 (Recommended)' }, { label: '先开着' }] },
      { id: 'when', question: '明天几点再看？' },
    ],
  })
  assert.deepEqual(asked, [{ id: 'q-1', owner: 'ou_1' }])
  assert.match(replyMarkdown(await notify.inbound({ actor: feishuActor, text: '1' })), /还有一个问题：明天几点再看？/)
  assert.deepEqual(answered, [], 'not sent until every question has an answer')
  assert.match(replyMarkdown(await notify.inbound({ actor: feishuActor, text: '早上九点' })), /已经告诉 agent：早上九点/)
  assert.deepEqual(answered, [`q-1:${JSON.stringify([{ id: 'close', selected: ['关掉游戏 (Recommended)'] }, { id: 'when', selected: [], custom: '早上九点' }])}`])
  assert.deepEqual(prompts, [`${channelNote('feishu')}\n在吗`], 'answers never become new prompts')
  assert.match(prompts[0]!, /^（这条消息来自飞书。只有你这一轮的最后一条消息会发给对方.*总结这一轮/, 'the agent is asked to close with a summary')
  notify.questionResolved('q-1', 'answered')

  // a label without "(Recommended)" picks it too; a button answers through answerQuestion
  notify.askQuestion({ questionId: 'q-2', sessionId: 'chat-1', questions: [{ id: 'close', question: '关掉吗？', options: [{ label: '关掉游戏 (Recommended)' }, { label: '先开着' }] }] })
  assert.match(replyMarkdown(await notify.inbound({ actor: feishuActor, text: '关掉游戏' })), /已经告诉 agent：关掉游戏 \(Recommended\)/)
  notify.questionResolved('q-2', 'answered')
  notify.askQuestion({ questionId: 'q-3', sessionId: 'chat-1', questions: [{ id: 'close', question: '关掉吗？', options: [{ label: '关掉' }, { label: '先开着' }] }] })
  assert.deepEqual(notify.answerQuestion('q-3', { id: 'close', selected: ['先开着'] }, feishuActor), { done: true })
  notify.questionResolved('q-3', 'answered')
  assert.equal(notify.answerQuestion('q-3', { id: 'close', selected: ['关掉'] }, feishuActor), undefined, 'answered already')
})

test('test notices report channels that are not ready', async () => {
  const { notify } = setup()
  notify.registerChannel(fakeChannel().channel)
  notify.registerChannel({ ...fakeChannel('error').channel, id: 'broken', name: '坏渠道', status: () => ({ id: 'broken', name: '坏渠道', state: 'error', detail: '凭证不对', recipients: 0, checks: [] }) })
  const result = await notify.test()
  assert.deepEqual(result, { sent: ['假渠道'], failed: [{ channel: '坏渠道', error: '凭证不对' }] })
})

test('after half a day of silence, the message says how long it has been: what was said before may be stale', async () => {
  const prompts: string[] = []
  const HOUR = 3_600_000
  const now = Date.parse('2026-10-29T08:00:00+08:00')
  let last = now - 30 * HOUR
  const conversations = conversationsWith({
    lastActive: async () => last,
    ask: async (_id, text) => { prompts.push(text); return '好的' },
  })
  const { notify } = setup(conversations, () => now)
  await notify.inbound({ actor, text: '今天的日常跑了吗' })
  assert.match(prompts[0]!, /^（这条消息来自fake。[^\n]*\n（距离这个对话的上一条消息已经过了 30 小时[^\n]*）\n今天的日常跑了吗$/)
  last = now - HOUR
  await notify.inbound({ actor, text: '好' })
  assert.equal(prompts[1], `${channelNote('fake')}\n好`, 'an hour is not long')
})

test("助手's conversation goes to every channel's people but the one whose message it is; who wrote a message is known once", async () => {
  const { notify } = setup(conversationsWith({ ask: async () => '好的' }))
  const a = fakeChannel('ready', { id: 'feishu' })
  const b = fakeChannel('ready', { id: 'qq' })
  const off = fakeChannel('off', { id: 'off' })
  const got: string[] = []
  notify.registerChannel({ ...a.channel, mirror: async (post, except) => { got.push(`feishu:${post.text}:${except ?? '-'}`) } })
  notify.registerChannel({ ...b.channel, mirror: async (post, except) => { got.push(`qq:${post.text}:${except ?? '-'}`) } })
  notify.registerChannel({ ...off.channel, mirror: async () => { got.push('off') } })
  notify.mirror({ text: '你（软件）：在吗' })
  notify.mirror({ text: '张三（飞书）：在吗' }, { channel: 'feishu', userId: 'ou_1' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(got, ['feishu:你（软件）：在吗:-', 'qq:你（软件）：在吗:-', 'feishu:张三（飞书）：在吗:ou_1', 'qq:张三（飞书）：在吗:-'])

  await notify.inbound({ actor: { channel: 'feishu', userId: 'ou_1', name: '张三' }, text: '看看日常' })
  const prompt = `${channelNote('feishu')}
看看日常`
  assert.deepEqual(notify.originOf(prompt), { channel: 'feishu', userId: 'ou_1', name: '张三' })
  assert.equal(notify.originOf(prompt), undefined, 'asked once')
  assert.equal(notify.channelName('feishu'), '假渠道')
})

test("a chat reply is the round's summary: the agent's last words and how many steps it took", () => {
  const steps = Array.from({ length: 9 }, (_, i) => ({ name: `tool_${i}`, summary: '', status: i === 8 ? 'error' as const : 'ok' as const }))
  const reply: Reply = {
    blocks: [
      { kind: 'text', text: '我先看看日志' }, { kind: 'steps', steps: steps.slice(0, 5) },
      { kind: 'text', text: '再截个图' }, { kind: 'steps', steps: steps.slice(5) },
      { kind: 'text', text: '**结论**：MAA 版本太旧，已更新并重跑' },
    ],
  }
  assert.equal(replyMarkdown(reply), '**结论**：MAA 版本太旧，已更新并重跑\n\n（执行了 9 个步骤，1 个失败；完整过程在软件的对话记录里）', 'what it said along the way stays in the app')
  assert.equal(replyPlain(reply), replyMarkdown(reply))
  assert.equal(replyMarkdown({ blocks: [{ kind: 'text', text: '好的' }] }), '好的', 'no steps, no tally')
  assert.equal(replyMarkdown({ blocks: [] }), '（agent 没有回复文字）')
  assert.equal(replyMarkdown({ blocks: [{ kind: 'text', text: '我先看看' }], ended: '（这一轮没有完成：超时了）' }), '我先看看\n\n（这一轮没有完成：超时了）', 'cut short: its last words are not a summary')
})

test('notices are part of 助手\'s conversation: kept for the app, told to 助手 once, and an action picked anywhere is told to the others', async () => {
  let now = 1_000_000
  const changed: string[] = []
  const saved: unknown[] = []
  const notify = new Notify({
    conversations: () => undefined,
    respondApproval: () => true,
    sessions: { get: () => undefined, set: async () => {} },
    changed: () => {},
    log: { info() {}, warn() {} },
    history: { load: async () => [], save: async items => { saved.push(items) } },
    noticeChanged: item => changed.push(`${item.id}:${item.acted?.label ?? item.done ?? 'sent'}`),
    now: () => now,
  })
  const posts: string[] = []
  const chat = fakeChannel()
  notify.registerChannel({ ...chat.channel, mirror: async (post, except) => { posts.push(`${except ?? '*'}:${post.text}`) } })
  notify.onAction('monitor', async (_id, action) => (action === 'stop' ? '已停止' : '好的'))

  await notify.send(notice('inc-1'))
  await notify.send({ id: 'report', scope: 'games', title: '日报', text: '今天没有活动结束', severity: 'info' })
  assert.deepEqual(notify.notices().map(n => [n.id, n.channels, n.actions.length]), [['inc-1', ['假渠道'], 3], ['report', ['假渠道'], 0]])
  assert.deepEqual(notify.untold().map(n => n.id), ['inc-1', 'report'], 'not told to 助手 yet')
  notify.markTold(['report'])
  assert.deepEqual(notify.untold(), [], 'told once, older ones with it')

  now += 60_000
  assert.equal(await notify.act('inc-1', 'stop', { channel: 'app', userId: 'app' }), '已停止')
  const acted = notify.notices().find(n => n.id === 'inc-1')!
  assert.deepEqual(acted.acted, { by: '你（软件）', label: '停止', result: '已停止', at: now })
  assert.deepEqual(posts, ['*:「MAA · 日常：出错」：你（软件）选了「停止」——已停止'], 'the chat apps learn what was picked in the app')
  assert.deepEqual(changed, ['inc-1:sent', 'report:sent', 'inc-1:停止'])
  assert.ok(saved.length > 0, 'kept between starts')
  assert.equal((saved.at(-1) as { told?: boolean }[]).every(n => n.told === true), true)
})

test('a notice for another agent (游戏助手\'s daily report) is kept with it and told to it, not to 助手', async () => {
  const { notify } = setup()
  notify.registerChannel(fakeChannel().channel)
  await notify.send(notice('inc-1'))
  await notify.send({ id: 'report', scope: 'games', agent: 'games', title: '日报', text: '今天没有活动结束', severity: 'info' })
  assert.deepEqual(notify.notices().map(n => [n.id, n.agent]), [['inc-1', undefined], ['report', 'games']])
  assert.deepEqual(notify.untold().map(n => n.id), ['inc-1'], '助手 is told only of its own')
  assert.deepEqual(notify.untold('games').map(n => n.id), ['report'])
  notify.markTold(['report'], 'games')
  assert.deepEqual(notify.untold('games'), [])
  assert.deepEqual(notify.untold().map(n => n.id), ['inc-1'], 'telling 游戏助手 tells 助手 nothing')
})

test('notice_act: 助手 picks a notice\'s action for the person who answered it in words', async () => {
  const { notify } = setup()
  const chat = fakeChannel()
  notify.registerChannel(chat.channel)
  const picked: string[] = []
  notify.onAction('pack-review', async (id, action, who) => { picked.push(`${id}:${action}:${who.channel}`); return '好的，agent 先读更新日志' })
  await notify.send({ id: 'pack-review:maa:6.21.4', scope: 'pack-review', title: 'MAA 更新了：脚本包要不要跟着改？', text: '…', severity: 'info', actions: [{ id: 'check', label: '让 agent 检查' }, { id: 'keep', label: '不用改' }] })
  const note = noticesNote(notify.untold(), 'Asia/Shanghai')
  assert.match(note, /「让 agent 检查」\(action=check\) 「不用改」\(action=keep\)，notice=pack-review:maa:6\.21\.4/)
  assert.match(note, /notice_act/)

  const tool = noticeActTool(notify, '助手')
  const run = (args: unknown) => tool.execute(args as never, {} as never) as Promise<{ result: string }>
  await assert.rejects(run({ notice: 'pack-review:maa:6.21.4', action: 'nope' }), /可选：check（让 agent 检查）、keep（不用改）/)
  assert.deepEqual(await run({ notice: 'pack-review:maa:6.21.4', action: 'check' }), { result: '好的，agent 先读更新日志' })
  assert.deepEqual(picked, ['pack-review:maa:6.21.4:check:agent'])
  await assert.rejects(run({ notice: 'pack-review:maa:6.21.4', action: 'keep' }), /已经处理过了：助手选了「让 agent 检查」/)
})

test('an approval asked of a chat person is answered by 「同意」 or 「拒绝」 in words, and lets that answer past their waiting message', async () => {
  const { notify, answered, sessions } = setup(conversationsWith({}))
  const chat = fakeChannel()
  notify.registerChannel(chat.channel)
  sessions.set('fake:ou_1', 's-main')
  notify.askApproval({ approvalId: 'ap-1', sessionId: 's-main', toolName: 'script_run', reason: '跑 MAA 日常' })
  assert.deepEqual(chat.owners, ['ou_1'])
  assert.equal(notify.waiting(actor), true)
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '嗯？' })), 'agent 在等你确认：回复「同意」允许这一次，或回复「拒绝」。')
  assert.equal(replyMarkdown(await notify.inbound({ actor, text: '同意' })), '已允许这一次。')
  assert.deepEqual(answered, ['ap-1:allow-once'])
  assert.equal(notify.waiting(actor), false)
  assert.match(approvalText({ approvalId: 'ap-2', sessionId: 's', toolName: 'script_run', reason: '跑 MAA 日常' }), /agent 想要执行：script_run\n原因：跑 MAA 日常\n回复「同意」/)
})

test("everyone shares 助手's conversation: its question goes to the person who wrote last, on their app, and their reply answers it", async () => {
  const asked: string[] = []
  const answered: string[] = []
  const conversations = conversationsWith({ ask: async () => '好的' })
  const sessions = new Map<string, string>()
  const notify = new Notify({
    conversations: () => conversations,
    respondApproval: () => true,
    respondQuestion: (id, answers) => { answered.push(`${id}:${JSON.stringify(answers)}`); return true },
    // As the service keeps it: the one who wrote last comes last.
    sessions: { get: key => sessions.get(key), set: async (key, id) => { sessions.delete(key); sessions.set(key, id) }, keyOf: id => [...sessions].findLast(([, s]) => s === id)?.[0] },
    changed: () => {},
    log: { info() {}, warn() {} },
  })
  const channel = (id: string): Channel => ({
    id, name: id, status: () => ({ id, name: id, state: 'ready', recipients: 1, checks: [] }), send: async () => {},
    questions: { active: owner => owner !== undefined, ask: async (_request, owner) => { asked.push(`${id}:${owner}`) }, resolved: async () => {} },
  })
  notify.registerChannel(channel('feishu'))
  notify.registerChannel(channel('qq'))
  const feishu = { channel: 'feishu', userId: 'ou_1' }
  const qq = { channel: 'qq', userId: 'Q1' }
  await notify.inbound({ actor: feishu, text: '你好' })
  await notify.inbound({ actor: qq, text: '给我两个选择' })
  const question = { questionId: 'q1', sessionId: 's-main', questions: [{ id: 'when', question: '几点？', options: [{ label: '早上' }, { label: '晚上' }] }] }
  notify.askQuestion(question as never)
  assert.deepEqual(asked, ['qq:Q1'], 'not the first person ever mapped to the conversation')
  assert.equal(notify.waiting(qq), true)
  assert.equal(notify.waiting(feishu), false)
  assert.equal(replyMarkdown(await notify.inbound({ actor: qq, text: '2' })), '收到，已经告诉 agent：晚上')
  assert.deepEqual(answered, ['q1:[{"id":"when","selected":["晚上"]}]'])
  await notify.inbound({ actor: feishu, text: '再问一次' })
  notify.askQuestion({ ...question, questionId: 'q2' } as never)
  assert.deepEqual(asked.at(-1), 'feishu:ou_1')
})

test('chat_send_image: a file or the desktop goes as a picture to every ready channel that takes pictures; the agent never sees the bot', async () => {
  const { notify } = setup()
  const pictures: { channel: string; bytes: number; caption: string | undefined }[] = []
  const withPictures = (id: string, name: string, state: ChannelStatus['state']): Channel => ({
    id, name,
    status: () => ({ id, name, state, recipients: 1, checks: [] }),
    send: async () => {},
    sendImage: async (image, caption) => { pictures.push({ channel: id, bytes: image.length, caption }) },
  })
  notify.registerChannel(withPictures('qq', 'QQ', 'ready'))
  notify.registerChannel(withPictures('feishu', '飞书', 'off'))
  notify.registerChannel(fakeChannel().channel)
  const tool = sendImageTool(notify)
  const run = (args: unknown) => tool.execute(args as never, {} as never) as Promise<{ result: string }>
  assert.match(tool.description, /用户自己的桌面.*不是后台桌面.*screen_capture（target=background/, 'whose desktop it captures, and how to show the background desktop')
  const dir = mkdtempSync(join(tmpdir(), 'adg-pic-'))
  const file = join(dir, 'shot.png')
  writeFileSync(file, Buffer.alloc(2048, 1))

  assert.match((await run({ path: file, caption: '当前桌面' })).result, /已把.*shot\.png（2 KB）发到了QQ/)
  assert.deepEqual(pictures, [{ channel: 'qq', bytes: 2048, caption: '当前桌面' }], 'only the ready channel that takes pictures')

  await assert.rejects(run({ desktop: true }), /截不了桌面/)
  notify.desktopCapture = async () => Buffer.alloc(4096, 2)
  assert.match((await run({ desktop: true })).result, /桌面截图（4 KB）/)
  await assert.rejects(run({ path: file, desktop: true }), /二选一/)
  await assert.rejects(run({ path: 'shot.png' }), /绝对路径/)
  await assert.rejects(run({ path: join(dir, 'notes.txt') }), /PNG 或 JPG/)
  await assert.rejects(run({ path: join(dir, 'gone.png') }), /没有这个文件/)

  const big = join(dir, 'big.png')
  writeFileSync(big, Buffer.alloc(11 * 1024 * 1024))
  await assert.rejects(run({ path: big }), /图片太大/)
})
