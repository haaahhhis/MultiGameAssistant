import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Requests, type QQSettings } from '@adg/protocol'
import { textReply } from '@adg/notify'
import { startFakeQQ } from '../../test-kit/src/fake-qqbot.ts'
import { httpApi } from '../src/api.ts'
import { DEFAULT_QQ, noticeText, plainText, QQBot, type NotifyPort, type QQState } from '../src/bot.ts'

const APP_ID = '102000001'
const log = { info() {}, warn() {} }

async function setup(settings: Partial<QQSettings> = {}, options: { secret?: string; notify?: NotifyPort; download?: (url: string) => Promise<Buffer> } = {}) {
  const fake = await startFakeQQ({ appId: APP_ID, secret: 'secret-ok' })
  let saved: QQState | undefined
  const inbound: { text: string; userId: string; name: string | undefined }[] = []
  const bot = new QQBot({
    createApi: ({ appId, secret }) => httpApi({ appId, secret, base: fake.base, log }),
    secret: async () => options.secret ?? 'secret-ok',
    load: async () => ({ settings: { ...DEFAULT_QQ, enabled: true, appId: APP_ID, allowedUsers: [{ openId: 'AAAA1111BBBB2222', name: '我', addedAt: 0 }], ...settings }, pending: [] }),
    save: async state => { saved = state },
    notify: () => options.notify ?? ({ inbound: async m => { inbound.push({ text: m.text, userId: m.actor.userId, name: m.actor.name }); return textReply(`**收到**：${m.text}`) } }),
    changed: () => {},
    log,
    retryDelaysMs: [],
    streamEveryMs: 20,
    ...(options.download === undefined ? {} : { download: options.download }),
  })
  return { fake, bot, inbound, saved: () => saved }
}

async function until(what: string, ok: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await delay(20)
  }
}

test('connects over the gateway with direct-message intents and passes the self-check', async () => {
  const { fake, bot } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    assert.deepEqual(fake.identified, [{ intents: 1 << 25 }])
    assert.deepEqual(bot.status().checks.map(c => [c.id, c.ok]), [['config', true], ['token', true], ['ws', true], ['users', true]])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('an allowed person\'s message goes to 助手 once (QQ may send it twice); the answer is a reply to it, in markdown', async () => {
  const { fake, bot, inbound } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    const id = fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '现在什么状态', repeat: true })
    const answer = await fake.waitForMessage(m => m.text.startsWith('**收到**'))
    assert.deepEqual(answer, { openId: 'AAAA1111BBBB2222', text: '**收到**：现在什么状态', markdown: true, msgId: id, seq: 1 })
    assert.deepEqual(inbound, [{ text: '现在什么状态', userId: 'AAAA1111BBBB2222', name: '我' }])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('strangers are told their user_openid and wait to be allowed; allowing them says hello', async () => {
  const { fake, bot, inbound, saved } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.sendMessage({ openId: 'CCCC3333DDDD4444', text: '你好' })
    await fake.waitForMessage(m => m.text.includes('user_openid：CCCC3333DDDD4444'))
    await until('pending', () => bot.state.pending.length === 1)
    assert.equal(inbound.length, 0)
    await bot.allow('CCCC3333DDDD4444', '朋友')
    assert.deepEqual(saved()?.settings.allowedUsers.map(u => u.openId), ['AAAA1111BBBB2222', 'CCCC3333DDDD4444'])
    assert.deepEqual(saved()?.pending, [])
    await fake.waitForMessage(m => m.openId === 'CCCC3333DDDD4444' && m.text.includes('你已被允许'))
  } finally {
    bot.stop()
    await fake.close()
  }
})

test("notices and 助手's conversation go to each allowed person in markdown, a notice's actions as buttons, not back to whoever it came from", async () => {
  const { fake, bot } = await setup({ allowedUsers: [{ openId: 'AAAA1111BBBB2222', addedAt: 0 }, { openId: 'EEEE5555FFFF6666', addedAt: 0 }] })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    await bot.send({ id: 'inc-1', scope: 'monitor', title: 'MAA · 日常：出错', text: '重连失败', severity: 'error', actions: [{ id: 'stop', label: '停止' }, { id: 'retry', label: '重试' }] })
    await bot.mirror({ text: '**跑完了**', markdown: true }, 'AAAA1111BBBB2222')
    const buttons = [[{ label: '停止', data: '停止' }, { label: '重试', data: '重试' }]]
    assert.deepEqual(fake.sent.map(m => [m.openId, m.text, m.markdown, m.buttons]), [
      ['AAAA1111BBBB2222', '**MAA · 日常：出错**\n重连失败', true, buttons],
      ['EEEE5555FFFF6666', '**MAA · 日常：出错**\n重连失败', true, buttons],
      ['EEEE5555FFFF6666', '**跑完了**', true, undefined],
    ])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('after the gateway drops the connection, it resumes the session', async () => {
  const { fake, bot } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.drop(4009)
    await until('resumed', () => fake.resumed.length === 1, 8000)
    assert.deepEqual(fake.resumed, ['sess-1'])
    await until('ready again', () => bot.status().state === 'ready')
  } finally {
    bot.stop()
    await fake.close()
  }
})

/** The gateway alone, on a fake QQ: its states as they come, and a clock that can jump ahead. */
async function gateway(options: { heartbeatMs?: number; watchEveryMs?: number; reconnectDelaysMs?: number[] } = {}) {
  const fake = await startFakeQQ({ appId: APP_ID, secret: 'secret-ok', ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }) })
  let skew = 0
  const states: { state: string; error?: string | undefined }[] = []
  const api = httpApi({
    appId: APP_ID, secret: 'secret-ok', base: fake.base, log, now: () => Date.now() + skew,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [20], watchEveryMs: options.watchEveryMs ?? 0,
  })
  await api.connect({ message() {} }, (state, error) => states.push({ state, error }))
  await until('connected', () => api.connectionState() === 'connected')
  return { fake, api, states, jump: (ms: number) => { skew += ms } }
}

test('a connection that goes quiet without closing (heartbeats unanswered) is dropped and resumed', async () => {
  const { fake, api } = await gateway({ heartbeatMs: 40 })
  try {
    fake.silence()
    await until('resumed', () => fake.resumed.length === 1, 4000)
    assert.deepEqual(fake.resumed, ['sess-1'])
    assert.equal(fake.connections(), 2)
    await until('connected again', () => api.connectionState() === 'connected')
  } finally {
    api.close()
    await fake.close()
  }
})

test('connecting again keeps trying while the network is not back, then resumes', async () => {
  const { fake, api, states } = await gateway()
  try {
    fake.outage.gateway = 3
    fake.drop(4009)
    await until('resumed', () => fake.resumed.length === 1, 4000)
    await until('connected again', () => api.connectionState() === 'connected')
    assert.equal(fake.outage.gateway, 0)
    assert.ok(states.some(s => s.state === 'connecting' && s.error !== undefined && s.error.includes('获取连接地址失败')), JSON.stringify(states))
    assert.ok(!states.some(s => s.state === 'failed'), JSON.stringify(states))
  } finally {
    api.close()
    await fake.close()
  }
})

test('the clock jumping ahead (the computer slept) connects again at once', async () => {
  const { fake, api, jump } = await gateway({ watchEveryMs: 30 })
  try {
    await delay(80)
    assert.equal(fake.connections(), 1)
    jump(10 * 60_000)
    await until('resumed', () => fake.resumed.length === 1, 4000)
    assert.equal(fake.connections(), 2)
    await until('connected again', () => api.connectionState() === 'connected')
  } finally {
    api.close()
    await fake.close()
  }
})

test('buttons or markdown QQ refuses are dropped — the text then says what to reply — and not tried again', async () => {
  const { fake, bot } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.refuse.keyboard = true
    const notice = { id: 'inc-1', scope: 'monitor', title: '出错', text: '重连失败', severity: 'error' as const, actions: [{ id: 'stop', label: '停止' }, { id: 'retry', label: '重试' }] }
    await bot.send(notice)
    await bot.send({ ...notice, id: 'inc-2' })
    assert.deepEqual(fake.sent.map(m => [m.text, m.markdown, m.buttons]), [
      ['**出错**\n重连失败\n\n回复「停止」「重试」', true, undefined],
      ['**出错**\n重连失败\n\n回复「停止」「重试」', true, undefined],
    ])
    fake.refuse.markdown = true
    await bot.mirror({ text: '**跑完了**', markdown: true }, undefined)
    await bot.send({ ...notice, id: 'inc-3' })
    assert.deepEqual(fake.sent.slice(2).map(m => [m.text, m.markdown]), [['跑完了', undefined], ['【出错】\n重连失败\n回复「停止」「重试」', undefined]])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('a wrong AppSecret is reported, not thrown', async () => {
  const { fake, bot } = await setup({}, { secret: 'wrong' })
  try {
    await bot.start()
    assert.equal(bot.status().state, 'error')
    assert.match(bot.status().detail ?? '', /AppID 或 AppSecret 不对（100016）/)
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('text for QQ: notices list what to reply; markdown loses its marks but keeps link addresses', () => {
  assert.equal(noticeText({ id: 'n', scope: 's', title: '日报', text: '没有新活动', severity: 'info', image: Buffer.from('x') }), '【日报】\n没有新活动', 'the picture goes as a picture of its own')
  assert.equal(plainText('## 结论\n**MAA** 已更新，见 [日志](https://x.y/log) 和 [编排页](#/p/pipelines)，`v5.1`'), '结论\nMAA 已更新，见 日志（https://x.y/log） 和 编排页，v5.1')
})

test('the settings take a numeric AppID and a user_openid as QQ gives them', () => {
  assert.equal(Requests['qqbot/settings/set'].params.parse({ appId: ' 102000001 ' }).appId, '102000001')
  assert.throws(() => Requests['qqbot/settings/set'].params.parse({ appId: 'cli_abc' }), /AppID 是一串数字/)
  assert.equal(Requests['qqbot/users/allow'].params.parse({ openId: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4' }).openId, 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4')
})

test("助手's question reaches the person whose conversation asks, as text; their answer goes past the message waiting for it", async () => {
  let waiting = false
  let answered: (() => void) | undefined
  let bot!: QQBot
  const notify: NotifyPort = {
    inbound: async m => {
      if (m.text === '2') { waiting = false; answered?.(); return textReply('收到，已经告诉 agent：明天') }
      waiting = true
      await bot.questions.ask({ questionId: 'q1', sessionId: 's-main', questions: [{ id: 'when', question: '什么时候提醒？', options: [{ label: '今天' }, { label: '明天' }] }] } as never, m.actor.userId)
      await new Promise<void>(resolve => { answered = resolve })
      return textReply('好的，明天提醒你')
    },
    waiting: () => waiting,
  }
  const ready = await setup({}, { notify })
  bot = ready.bot
  const { fake } = ready
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    assert.equal(bot.questions.active('AAAA1111BBBB2222'), true)
    assert.equal(bot.questions.active(undefined), false, "other sessions' questions stay in the app")
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '提醒我换赤金' })
    const asked = await fake.waitForMessage(m => m.text.startsWith('**MultiGameAssistant 问你**'))
    assert.match(asked.text, /什么时候提醒？\n1\. 今天\n2\. 明天\n回复选项的数字/)
    assert.deepEqual(asked.buttons, [[{ label: '1. 今天', data: '1' }, { label: '2. 明天', data: '2' }]], 'a button sends its number, answered like a typed one')
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '2' })
    await fake.waitForMessage(m => m.text === '收到，已经告诉 agent：明天')
    await fake.waitForMessage(m => m.text === '好的，明天提醒你')
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('a message while 助手 works goes in at once; what it says reaches the person as it is said, each thing once, as replies to their latest message', async () => {
  const texts: string[] = []
  let release!: () => void
  const turnEnds = new Promise<void>(resolve => { release = resolve })
  const notify: NotifyPort = {
    inbound: async m => {
      texts.push(m.text)
      if (m.text === '看看日常') m.onSay?.({ text: '我先看一下日志', key: '1:我先看一下日志' })
      await turnEnds
      // Both messages follow the one turn: each hears the rest of it.
      m.onSay?.({ text: '**还差一项**，不补了', key: '2:**还差一项**，不补了' })
      return { blocks: [{ kind: 'text', text: '好的，没有补跑', seq: 3 }] }
    },
  }
  const { fake, bot } = await setup({}, { notify })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    const first = fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '看看日常' })
    await fake.waitForMessage(m => m.text === '我先看一下日志')
    const second = fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '先别补跑' })
    await until('the second message went in while the first is going', () => texts.length === 2)
    release()
    await fake.waitForMessage(m => m.text === '好的，没有补跑')
    await bot.mirror({ text: '**还差一项**，不补了', markdown: true, key: '2:**还差一项**，不补了' }, undefined)
    await delay(100)
    assert.deepEqual(fake.sent.map(m => [m.text, m.msgId, m.seq]), [
      ['我先看一下日志', first, 1],
      ['**还差一项**，不补了', second, 1],
      ['好的，没有补跑', second, 2],
    ])
  } finally {
    bot.stop()
    await fake.close()
  }
})

/** 助手 typing two pieces: one it goes on from (said), and the words it ends on (the summary). */
function typingNotify(): NotifyPort {
  let round = 0
  return {
    inbound: async m => {
      // Each round its own events.
      const n = round++ * 10
      m.onTyping?.({ kind: 'typing', id: `a${n + 1}`, text: '我先' })
      await delay(80)
      m.onTyping?.({ kind: 'typing', id: `a${n + 1}`, text: '我先看一下日志' })
      m.onTyping?.({ kind: 'committed', id: `a${n + 1}`, key: `${n + 1}:我先看一下日志` })
      await delay(80)
      m.onSay?.({ text: '我先看一下日志', key: `${n + 1}:我先看一下日志` })
      m.onTyping?.({ kind: 'typing', id: `a${n + 2}`, text: '好了' })
      await delay(80)
      m.onTyping?.({ kind: 'committed', id: `a${n + 2}`, key: `${n + 3}:好了` })
      return { blocks: [{ kind: 'text', text: '我先看一下日志', seq: n + 1 }, { kind: 'steps', steps: [{ name: 'game_read', summary: '', status: 'ok' }] }, { kind: 'text', text: '好了', seq: n + 3 }] }
    },
  }
}

test("助手's words show in QQ while it types them: each piece one streamed message that fills in and closes once said; the reply adds nothing", async () => {
  const { fake, bot } = await setup({}, { notify: typingNotify() })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    const id = fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '看看日常' })
    await fake.waitForMessage(m => m.stream?.id === 'stream-2' && m.stream.done)
    await delay(150)
    assert.deepEqual(fake.sent.map(m => [m.text, m.msgId, m.seq, m.stream?.pieces, m.stream?.done]), [
      ['我先看一下日志', id, 1, ['我先', '我先看一下日志'], true],
      ['好了', id, 2, ['好了', '好了'], true],
    ])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('a streamed piece is closed before anything after it goes, and the same words coming again (the mirror, the reply) are not sent again', async () => {
  let bot!: QQBot
  const key = '3:子任务开出去了'
  const notify: NotifyPort = {
    inbound: async m => {
      m.onTyping?.({ kind: 'typing', id: 'a1', text: '子任务' })
      await delay(60)
      m.onTyping?.({ kind: 'typing', id: 'a1', text: '子任务开出去了' })
      m.onTyping?.({ kind: 'committed', id: 'a1', key })
      // The conclusion comes in a turn of its own (a sub-agent back): the mirror has it for everyone, this person too.
      await bot.mirror({ text: '子任务开出去了', markdown: true, key }, undefined)
      await bot.mirror({ text: '张三（飞书）：在吗' }, undefined)
      m.onSay?.({ text: '子任务开出去了', key })
      return { blocks: [{ kind: 'text', text: '子任务开出去了', seq: 3 }, { kind: 'steps', steps: [{ name: 'subagent', summary: '', status: 'ok' }] }] }
    },
  }
  const started = await setup({}, { notify })
  const { fake } = started
  bot = started.bot
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '测一下' })
    await fake.waitForMessage(m => m.text === '张三（飞书）：在吗')
    assert.equal(fake.sent[0]!.stream?.done, true, 'closed before the next message went')
    await delay(150)
    assert.deepEqual(fake.sent.map(m => m.text), ['子任务开出去了', '张三（飞书）：在吗'])
  } finally {
    bot.stop()
    await fake.close()
  }
})

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex')

test("a notice's screenshot goes as a picture after its text, uploaded and sent in one request; if QQ refuses it, the text says where to see it", async () => {
  const { fake, bot } = await setup()
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    await bot.send({ id: 'inc-1', scope: 'monitor', title: 'MAA · 日常：卡住了', text: '已经 4 分钟没有新的日志', severity: 'error', image: PNG })
    await fake.waitForMessage(m => m.image !== undefined)
    assert.deepEqual(fake.sent.map(m => [m.text.split('\n')[0], m.image?.bytes.equals(PNG) ?? false, /\.png$/.test(m.image?.name ?? '')]), [['**MAA · 日常：卡住了**', false, false], ['', true, true]])
    assert.ok(!fake.sent[0]!.text.includes('截图在软件里'))

    fake.refuse.image = true
    await bot.send({ id: 'inc-2', scope: 'monitor', title: '又卡住了', text: '…', severity: 'error', image: PNG })
    await fake.waitForMessage(m => m.text.startsWith('（截图没发出去'))
    assert.match(fake.sent.at(-1)!.text, /富媒体信息转存失败.*在软件里能看到/)
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('chat_send_image reaches each allowed person on QQ: the caption, then the picture', async () => {
  const { fake, bot } = await setup({ allowedUsers: [{ openId: 'AAAA1111BBBB2222', addedAt: 0 }, { openId: 'CCCC3333DDDD4444', addedAt: 0 }] })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    await bot.sendImage(JPEG, '当前桌面')
    assert.deepEqual(fake.sent.map(m => [m.openId, m.text, m.image === undefined ? undefined : /\.jpg$/.test(m.image.name)]),
      [['AAAA1111BBBB2222', '当前桌面', undefined], ['AAAA1111BBBB2222', '', true], ['CCCC3333DDDD4444', '当前桌面', undefined], ['CCCC3333DDDD4444', '', true]])
    fake.refuse.image = true
    await assert.rejects(bot.sendImage(PNG, undefined), /富媒体信息转存失败/)
  } finally {
    bot.stop()
    await fake.close()
  }
})

test("pictures a person sends go to 助手 with their message (an address without https:// too); one that cannot be downloaded is said", async () => {
  const got: { text: string; images: number }[] = []
  const fetched: string[] = []
  const notify: NotifyPort = { inbound: async m => { got.push({ text: m.text, images: m.images?.length ?? 0 }); return textReply('看到了') } }
  const download = async (url: string) => {
    fetched.push(url)
    if (url.includes('broken')) throw new Error('HTTP 404')
    return JPEG
  }
  const { fake, bot } = await setup({}, { notify, download })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '', images: [{ url: 'multimedia.nt.qq.com.cn/download?id=1' }] })
    await until('the answer', () => got.length === 1)
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '这两张', images: [{ url: 'https://multimedia.nt.qq.com.cn/download?id=2' }, { url: 'https://x/broken' }] })
    await until('the second answer', () => got.length === 2)
    assert.deepEqual(fetched, ['https://multimedia.nt.qq.com.cn/download?id=1', 'https://multimedia.nt.qq.com.cn/download?id=2', 'https://x/broken'])
    assert.deepEqual(got, [{ text: '', images: 1 }, { text: '这两张\n（还有 1 张图片没能下载下来）', images: 1 }])
    assert.ok(!fake.sent.some(m => m.text.includes('只看得懂')))
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('a piece QQ finds too soon after the last is skipped: the stream goes on and closes with all the words', async () => {
  const notify: NotifyPort = {
    inbound: async m => {
      for (const text of ['一', '一二', '一二三']) {
        m.onTyping?.({ kind: 'typing', id: 'a1', text })
        await delay(60)
      }
      m.onTyping?.({ kind: 'committed', id: 'a1', key: '2:一二三' })
      return { blocks: [{ kind: 'text', text: '一二三', seq: 2 }] }
    },
  }
  const { fake, bot } = await setup({}, { notify })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.refuse.tooFast = 1
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '数一下' })
    await fake.waitForMessage(m => m.stream?.done === true)
    await delay(150)
    assert.equal(fake.refuse.tooFast, 0, 'one piece was refused')
    assert.deepEqual(fake.sent.map(m => [m.text, m.stream?.done]), [['一二三', true]])
  } finally {
    bot.stop()
    await fake.close()
  }
})

test('when QQ refuses streamed messages, each piece goes as a message once it is said, and streams are not tried again', async () => {
  const { fake, bot } = await setup({}, { notify: typingNotify() })
  try {
    await bot.start()
    await until('ready', () => bot.status().state === 'ready')
    fake.refuse.stream = true
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '看看日常' })
    await fake.waitForMessage(m => m.text.startsWith('好了'))
    // QQ would take them now, but the bot does not try again until it reconnects.
    fake.refuse.stream = false
    fake.sendMessage({ openId: 'AAAA1111BBBB2222', text: '再看一次' })
    await until('the second answer', () => fake.sent.length === 4)
    const summary = '好了\n\n（执行了 1 个步骤；完整过程在软件的对话记录里）'
    assert.deepEqual(fake.sent.map(m => [m.text, m.stream === undefined]), [['我先看一下日志', true], [summary, true], ['我先看一下日志', true], [summary, true]])
  } finally {
    bot.stop()
    await fake.close()
  }
})
