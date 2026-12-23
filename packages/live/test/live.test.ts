import { strict as assert } from 'node:assert'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { schemaProblems } from '@adg/test-kit'
import { ResourceLocks } from '@adg/runner'
import { checkModel, ChatModel, fly, keyCodes, LineSplitter, LiveModelRefused, liveTool, parseLine, serviceOf, testLabels, type ChatEndpoint, type Device, type Flight, type LiveModel, type LiveToolDeps, type Look, type LookKind } from '../src/index.ts'

const LOOK: Look = { at: 1000, from: 0, frames: 15, width: 768, height: 432, video: 'dmlkZW8=', earlier: [], still: 'c3RpbGw=' }
/** The same moments as pictures. */
const PICTURES: Look = { ...LOOK, at: 2500, video: '', earlier: [{ at: 1000, still: 'YQ==' }, { at: 1800, still: 'Yg==' }] }

/** A device that writes down what was done. */
function device(over: Partial<Device> = {}) {
  const log: string[] = []
  let taken: string | null = null
  const it: Device = {
    look: async () => LOOK,
    track: async (_at, x, y) => ({ found: true, x: x + 5, y }),
    state: async () => ({ now: 0, fault: null, taken }),
    click: async (x, y, right, times) => { log.push(`click ${x} ${y}${right ? ' right' : ''}${times === 2 ? ' double' : ''}`) },
    drag: async (x1, y1, x2, y2, ms) => { log.push(`drag ${x1} ${y1} ${x2} ${y2} ${ms}`) },
    scroll: async (x, y, n) => { log.push(`scroll ${x} ${y} ${n}`) },
    move: async (dx, dy) => { log.push(`move ${dx} ${dy}`) },
    keyDown: async keys => { log.push(`down ${keys.join('+')}`) },
    keyUp: async keys => { log.push(`up ${keys.join('+')}`) },
    ...over,
  }
  return { it, log, take: (by: string) => { taken = by } }
}

/** A model that answers with these texts, one per look, then idles. */
function script(answers: ReadonlyArray<string | Error>): LiveModel & { asked: Array<{ system: string; text: string }> } {
  const asked: Array<{ system: string; text: string }> = []
  return {
    asked, takes: 'video',
    ask: async ({ system, text, signal, onText }) => {
      const answer = answers[asked.length] ?? 'idle\n'
      asked.push({ system, text })
      await new Promise((resolve, reject) => { const t = setTimeout(resolve, 5); signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true }) })
      if (answer instanceof Error) throw answer
      // In pieces that do not fall on line ends, as a stream does.
      for (let i = 0; i < answer.length; i += 7) onText(answer.slice(i, i + 7))
      return { input: 100, output: 10 }
    },
  }
}
const run = (d: Device, model: LiveModel, over: Partial<Parameters<typeof fly>[0]> = {}) =>
  fly({ device: d, model, goal: '点红色的圆', seconds: 5, signal: new AbortController().signal, settleMs: 1, ...over })

test('command lines: written several ways, and refused when wrong or when they leave the game', () => {
  assert.deepEqual(parseLine('click 500 250'), { op: 'click', x: 500, y: 250, right: false, times: 1 })
  assert.deepEqual(parseLine('- click(500, 250, right)'), { op: 'click', x: 500, y: 250, right: true, times: 1 })
  // As 豆包 and 千问 like to write a place.
  assert.deepEqual(parseLine('click <point>500 250</point>'), { op: 'click', x: 500, y: 250, right: false, times: 1 })
  assert.deepEqual(parseLine('click [500, 250] right'), { op: 'click', x: 500, y: 250, right: true, times: 1 })
  assert.deepEqual(parseLine('drag (1, 2) (3, 4) 500'), { op: 'drag', x1: 1, y1: 2, x2: 3, y2: 4, ms: 500 })
  assert.deepEqual(parseLine('Click 1 2 double'), { op: 'click', x: 1, y: 2, right: false, times: 2 })
  assert.deepEqual(parseLine('hold shift+w 900ms'), { op: 'hold', keys: [0x10, 0x57], ms: 900 })
  assert.deepEqual(parseLine('hold w 60000'), { op: 'hold', keys: [0x57], ms: 5000 })
  assert.deepEqual(parseLine('key ,'), { op: 'key', keys: [0xBC] })
  assert.deepEqual(parseLine('turn -200 0'), { op: 'turn', dx: -200, dy: 0 })
  assert.deepEqual(parseLine('done 到了传送点'), { op: 'done', text: '到了传送点' })
  for (const none of ['', '```', '# note', 'I will click the circle', '点击 1 2']) assert.equal(parseLine(none), undefined, none)
  // A box around the thing, as some models point: its middle.
  assert.deepEqual(parseLine('click 100 200 300 260'), { op: 'click', x: 200, y: 230, right: false, times: 1 })
  assert.deepEqual(parseLine('click [100, 200, 300, 260] double'), { op: 'click', x: 200, y: 230, right: false, times: 2 })
  assert.throws(() => parseLine('click 1200 10'), /0–1000/)
  assert.throws(() => parseLine('click here'), /不是数字/)
  assert.throws(() => parseLine('click 5'), /不是数字/)
  assert.throws(() => keyCodes('hyper'), /不认识的按键/)
  assert.throws(() => keyCodes('win'), /不认识的按键/)
  for (const leaves of ['alt+f4', 'alt+tab', 'ctrl+esc', 'ctrl+shift+esc']) assert.throws(() => keyCodes(leaves), /离开游戏/, leaves)
  const lines = new LineSplitter()
  assert.deepEqual(lines.push('click 1'), [])
  assert.deepEqual(lines.push(' 2\r\nkey a\nwa'), ['click 1 2', 'key a'])
  assert.deepEqual(lines.end(), ['wa'])
})

test('a click follows the thing to where it is now; a thing that is gone is not clicked, and the model is told', async () => {
  let found = false
  const d = device({ track: async (_at, x, y) => (found ? { found: true, x: x + 5, y } : { found: false }) })
  const model = script(['click 500 500\n', 'click 500 500\n', 'done 点到了\n'])
  const ask = model.ask
  model.ask = async request => { if (model.asked.length === 1) found = true; return ask(request) }
  const flight = await run(d.it, model)
  assert.equal(flight.outcome, 'done')
  assert.equal(flight.text, '点到了')
  assert.deepEqual(d.log.filter(l => l.startsWith('click')), ['click 389 216'])
  assert.equal(flight.lost, 1)
  assert.equal(flight.actions, 1)
  assert.match(model.asked[1]!.text, /gone or changed/)
  assert.deepEqual(flight.tokens, { input: 300, output: 30 })
  assert.equal(flight.still, LOOK.still)
})

test('done in the same answer as an input does not count: the picture it was said for came before the input', async () => {
  const model = script(['click 10 10\ndone 完成\n', 'done 真的完成了\n'])
  const flight = await run(device().it, model)
  assert.equal(flight.looks, 2)
  assert.equal(flight.text, '真的完成了')
  assert.match(model.asked[1]!.text, /look at the result first/)
})

test('a model says first what it sees: that is no command, and what follows runs', async () => {
  const d = device()
  const model = script(['see 按钮还在 not yet\nclick 10 10\n', 'see Last clicked 已变 reached\ndone：完成了\n'])
  const flight = await run(d.it, model)
  assert.match(model.asked[0]!.system, /The first is always see:/)
  assert.deepEqual([flight.outcome, flight.text, flight.looks, flight.actions], ['done', '完成了', 2, 1])
  assert.deepEqual(flight.recent, ['click 10 10'])
  // Reached, and nothing after it: done. Not reached, and nothing after it: another look.
  const short = await run(device().it, script(['see 还没变 not yet\n', 'see 还没变, not reached\n', 'see Last clicked: OK reached']))
  assert.deepEqual([short.outcome, short.text, short.looks, short.actions], ['done', 'Last clicked: OK', 3, 0])
})

test('commands run in order, each before the next', async () => {
  const d = device({ click: async () => { await new Promise(r => setTimeout(r, 30)); d.log.push('clicked') } })
  await run(d.it, script(['click 1 1\nkey a\nscroll 500 500 3\ndrag 0 0 1000 1000 200\n', 'done\n']))
  assert.deepEqual(d.log.slice(0, 5), ['clicked', 'down 65', 'up 65', 'scroll 384 216 -3', 'drag 5 0 768 432 200'])
})

test('the person taking the mouse ends it at once, in the middle of a long hold, and every key is let go', async () => {
  const d = device()
  setTimeout(() => d.take('mouse'), 100)
  const began = Date.now()
  const flight = await run(d.it, script(['down w\nhold a 5000\nclick 5 5\n']), { seconds: 30 })
  assert.equal(flight.outcome, 'taken-over')
  assert.ok(Date.now() - began < 2000)
  assert.ok(!d.log.some(l => l.startsWith('click')))
  assert.equal(d.log.at(-1), 'up ')
})

test('an input the helper refuses because the person took over ends it the same way; any other refusal is an error', async () => {
  const taken = await run(device({ click: async () => { throw new Error('TAKEN window') } }).it, script(['click 5 5\n']))
  assert.equal(taken.outcome, 'taken-over')
  assert.match(taken.text, /别的窗口/)
  const refused = await run(device({ click: async () => { throw new Error('SendInput 被拒绝') } }).it, script(['click 5 5\n']))
  assert.equal(refused.outcome, 'error')
  assert.match(refused.text, /SendInput/)
})

test('time runs out, and being stopped from outside says why', async () => {
  const late = await run(device().it, script([]), { seconds: 0.2 })
  assert.equal(late.outcome, 'timeout')
  const stop = new AbortController()
  setTimeout(() => stop.abort(new Error('用户发来了新消息')), 50)
  const stopped = await run(device().it, script([]), { signal: stop.signal })
  assert.equal(stopped.outcome, 'stopped')
  assert.equal(stopped.text, '用户发来了新消息')
})

test('an answer that does not come is dropped for a fresh look with nothing held; three failures or a refusal end it', async () => {
  let asked = 0
  const d = device()
  const slow: LiveModel = {
    takes: 'video',
    ask: async ({ signal, onText }) => {
      if (++asked === 1) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      onText('done 好了\n')
      return { input: 1, output: 1 }
    },
  }
  const flight = await run(d.it, slow, { stallMs: 60 })
  assert.equal(flight.outcome, 'done')
  assert.equal(flight.looks, 2)
  assert.ok(flight.recent.some(l => l.includes('没有回应')))
  assert.equal(d.log[0], 'up ')

  const broken = script([new Error('502'), new Error('502'), new Error('502')])
  const failed = await run(device().it, broken)
  assert.equal(failed.outcome, 'error')
  assert.equal(broken.asked.length, 3)
  assert.match(failed.text, /连续 3 次.*502/)

  const refusing = script([new LiveModelRefused('不支持视频')])
  assert.deepEqual([(await run(device().it, refusing)).text, refusing.asked.length], ['不支持视频', 1])
})

test('a model that takes pictures is shown them with their times, and told of no video', async () => {
  const kinds: LookKind[] = []
  const model = { ...script(['click 500 500\n', 'done 好了\n']), takes: 'pictures' as const }
  const sharp: unknown[] = []
  const flight = await run(device({ look: async (kind, options) => { kinds.push(kind); sharp.push(options?.sharp); return PICTURES } }).it, model)
  // The one it goes by is large; the last look, for the agent, is not.
  assert.deepEqual([sharp[0], sharp.at(-1)], [true, undefined])
  assert.equal(flight.outcome, 'done')
  assert.deepEqual(kinds, ['pictures', 'pictures', 'newest'])
  assert.match(model.asked[0]!.text, /^Goal: 点红色的圆\nPictures taken, in seconds before the newest: 1\.5, 0\.7, 0\n/)
  assert.match(model.asked[0]!.system, /up to 5 pictures of the last 1\.5 seconds.*IN THE NEWEST PICTURE/s)
  assert.doesNotMatch(model.asked[0]!.system, /video/i)
})

test('what each service gets: a video or pictures, and as little thinking as it can do', async () => {
  const sent: any[] = []
  /** Refuses a request with this field, as models that can only think do. */
  let refuses: string | undefined
  const fetch = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    return refuses !== undefined && refuses in body ? new Response('{"error":{"message":"must be enabled"}}', { status: 400 }) : new Response('data: {"choices":[{"delta":{"content":"idle"}}]}\n\n')
  }) as unknown as typeof globalThis.fetch
  const ask = async (model: ChatModel, look: Look) => {
    sent.length = 0
    await model.ask({ system: 's', text: 't', look, signal: AbortSignal.timeout(5000), onText: () => {} })
    return sent.map(body => ({ parts: body.messages[1].content.map((p: any) => p.type), video: body.messages[1].content[0].video_url, extra: Object.fromEntries(Object.entries(body).filter(([k]) => !['model', 'stream', 'stream_options', 'max_tokens', 'messages'].includes(k))) }))
  }
  const model = (baseURL: string, over: Partial<ChatEndpoint> = {}) => new ChatModel({ baseURL, key: 'k', model: 'm', fetch, ...over })
  const video = ['video_url', 'image_url', 'text'], pictures = ['image_url', 'image_url', 'image_url', 'text']

  const cases: Array<[string, 'video' | 'pictures', object]> = [
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'video', { enable_thinking: false }],
    ['https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'video', { enable_thinking: false }],
    ['https://ark.cn-beijing.volces.com/api/v3', 'video', { thinking: { type: 'disabled' } }],
    ['https://api.siliconflow.cn/v1', 'video', { enable_thinking: false }],
    ['https://api.moonshot.cn/v1', 'video', { reasoning_effort: 'low' }],
    ['https://open.bigmodel.cn/api/paas/v4', 'pictures', { thinking: { type: 'disabled' } }],
    ['https://api.stepfun.com/v1', 'pictures', {}],
    ['https://relay.example/v1', 'video', {}],
    // Not theirs, only named like it.
    ['https://volces.com.example/v1', 'video', {}],
  ]
  for (const [baseURL, takes, extra] of cases) {
    const m = model(baseURL)
    assert.equal(m.takes, takes, baseURL)
    const [request, ...more] = await ask(m, takes === 'video' ? LOOK : PICTURES)
    assert.deepEqual([request!.parts, request!.extra, more.length], [takes === 'video' ? video : pictures, extra, 0], baseURL)
  }
  assert.deepEqual((await ask(model('https://api.siliconflow.cn/v1'), LOOK))[0]!.video, { url: `data:video/mp4;base64,${LOOK.video}`, detail: 'high', fps: 1, max_frames: 16 })
  assert.equal(serviceOf('https://relay.example/v1').least, undefined)

  // What the person chose goes before what the service is known for.
  const ali = cases[0]![0], relay = 'https://relay.example/v1'
  assert.deepEqual((await ask(model(ali, { send: 'pictures' }), PICTURES))[0]!.parts, pictures)
  assert.deepEqual((await ask(model(cases[5]![0], { send: 'video' }), LOOK))[0]!.parts, video)
  assert.deepEqual((await ask(model(ali, { effort: 'low' }), LOOK))[0]!.extra, { reasoning_effort: 'low' })
  assert.deepEqual((await ask(model(ali, { off: true }), LOOK))[0]!.extra, { enable_thinking: false })
  assert.deepEqual((await ask(model(relay, { off: true }), LOOK))[0]!.extra, { reasoning_effort: 'none' })

  // One that cannot stop thinking: asked again without the field nobody chose, and not bothered with it any more.
  refuses = 'enable_thinking'
  const always = model(ali)
  assert.deepEqual((await ask(always, LOOK)).map(r => r.extra), [{ enable_thinking: false }, {}])
  assert.deepEqual((await ask(always, LOOK)).map(r => r.extra), [{}])
  await assert.rejects(ask(model(ali, { off: true }), LOOK), /must be enabled/)
  assert.equal(sent.length, 1)
})

const body = async (request: IncomingMessage) => { let text = ''; for await (const chunk of request) text += chunk; return JSON.parse(text) }

test('the model request carries the video and the picture; its stream, usage and errors are read', async () => {
  const seen: Array<{ url: string | undefined; auth: string | undefined; body: any }> = []
  let answer: { status: number; text: string } = { status: 200, text: '' }
  const server = createServer(async (request, response) => {
    seen.push({ url: request.url, auth: request.headers.authorization, body: await body(request) })
    response.writeHead(answer.status, { 'content-type': 'text/event-stream' })
    // Cut in the middle of a line and of a character.
    const bytes = Buffer.from(answer.text)
    response.write(bytes.subarray(0, 70)); await new Promise(r => setTimeout(r, 10)); response.end(bytes.subarray(70))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`
    const ask = async (off = false) => {
      let text = ''
      const tokens = await new ChatModel({ baseURL: url, key: 'k', model: 'm', off }).ask({ system: 's', text: 't', look: LOOK, signal: AbortSignal.timeout(5000), onText: t => { text += t } })
      return { text, tokens }
    }
    const chunk = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
    answer = { status: 200, text: `${chunk('done 圆已经点到了')}${chunk('\n')}data: {"choices":[],"usage":{"prompt_tokens":2300,"completion_tokens":9}}\n\ndata: [DONE]\n\n` }
    assert.deepEqual(await ask(true), { text: 'done 圆已经点到了\n', tokens: { input: 2300, output: 9 } })
    assert.equal(seen[0]!.url, '/v1/chat/completions')
    assert.equal(seen[0]!.auth, 'Bearer k')
    assert.equal(seen[0]!.body.reasoning_effort, 'none')
    assert.deepEqual(seen[0]!.body.messages[1].content.map((p: { type: string }) => p.type), ['video_url', 'image_url', 'text'])
    assert.equal(seen[0]!.body.messages[1].content[0].video_url.url, `data:video/mp4;base64,${LOOK.video}`)
    await ask()
    assert.ok(!('reasoning_effort' in seen[1]!.body))

    answer = { status: 400, text: JSON.stringify({ error: { message: 'video_url is not supported' } }) }
    await assert.rejects(ask(), (e: Error) => e instanceof LiveModelRefused && /400：video_url is not supported/.test(e.message))
    answer = { status: 429, text: '<html>slow down</html>' }
    await assert.rejects(ask(), (e: Error) => !(e instanceof LiveModelRefused) && /429：slow down/.test(e.message))
    answer = { status: 200, text: 'data: {"error":{"message":"overloaded"}}\n\n' }
    await assert.rejects(ask(), /overloaded/)
  } finally {
    server.close()
  }
})

test('the model check: reads every frame, some of them, or only the picture', async () => {
  const labels = testLabels()
  assert.equal(new Set(labels).size, 12)
  const check = (answer: string | Error, takes: 'video' | 'pictures' = 'video') => checkModel(
    { takes, ask: async ({ onText }) => { if (answer instanceof Error) throw answer; onText(answer); return { input: 1, output: 1 } } },
    async (shown, kind) => { assert.deepEqual([shown.length, kind], [takes === 'video' ? 12 : 5, takes]); return LOOK }, AbortSignal.timeout(5000), labels)
  assert.deepEqual([(await check(labels.join(' '))).ok, (await check(labels.join(' '))).seen], [true, 12])
  assert.equal((await check(labels.slice(1).join(', '))).ok, true)
  const half = await check(labels.slice(0, 6).join(' '))
  assert.equal(half.ok, false)
  assert.match(half.text, /12 帧只看到了 6 帧/)
  assert.match((await check(labels.at(-1)!)).text, /没有看视频.*连续图片/)
  // A refusal may be about the video; a wrong key is not.
  await assert.rejects(check(new LiveModelRefused('返回 400：bad content', 400)), /bad content。.*连续图片/)
  await assert.rejects(check(new LiveModelRefused('返回 401：bad key', 401)), (e: Error) => !e.message.includes('连续图片'))

  const five = await check(labels.slice(0, 5).join(' '), 'pictures')
  assert.deepEqual([five.ok, five.seen, five.total], [true, 5, 5])
  assert.match(five.text, /5 张连续图片看到了 5 张/)
  assert.match((await check(labels[4]!, 'pictures')).text, /一次只看了一张图片/)
  await assert.rejects(check(new LiveModelRefused('返回 400：bad content', 400), 'pictures'), (e: Error) => !e.message.includes('连续图片'))
})

function tool(over: Partial<LiveToolDeps> = {}) {
  const locks = new ResourceLocks()
  const asked: string[] = []
  const flown: Array<{ hwnd: number; goal: string; seconds: number; held: string[] }> = []
  const input = new AbortController()
  const flight: Flight = { outcome: 'done', text: '到了', seconds: 12, looks: 4, actions: 3, lost: 1, delayMs: 3456, recent: ['click 1 2'], tokens: { input: 9, output: 1 }, still: Buffer.from('jpg').toString('base64') }
  const it = liveTool({
    findWindow: async () => ({ hwnd: 7, title: '原神', pid: 1, process: 'YuanShen', x: 0, y: 0, width: 1280, height: 720, minimized: false }),
    emulator: async () => '127.0.0.1:16384',
    intervention: () => undefined,
    locks,
    approve: async (_exec, reason) => { asked.push(reason); return true },
    watchInput: () => ({ signal: input.signal, dispose: () => {} }),
    modelName: async () => 'gemini-4-argon',
    fly: async o => { flown.push({ hwnd: o.hwnd, goal: o.goal, seconds: o.seconds, held: [...locks.held().keys()] }); return flight },
    saveImage: async () => ({ id: 'img' }),
    ...over,
  })
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's1' } } } as unknown as ToolRunContext
  return { it, locks, asked, flown, input, call: (args: unknown) => it.execute(args as never, exec) as Promise<any> }
}

test('screen_live: asks once per conversation, holds the desktop while it flies, and hands back the result with the last picture', async () => {
  const t = tool()
  assert.deepEqual(schemaProblems(t.it.parameters), [])
  const result = await t.call({ goal: '走到传送点', window: '原神', seconds: 9999 })
  await t.call({ goal: '再走一段', pid: 1, window: null, seconds: null })
  assert.equal(t.asked.length, 1)
  assert.match(t.asked[0]!, /「原神」.*gemini-4-argon.*300 秒/)
  assert.deepEqual(t.flown, [{ hwnd: 7, goal: '走到传送点', seconds: 300, held: ['desktop'] }, { hwnd: 7, goal: '再走一段', seconds: 60, held: ['desktop'] }])
  assert.equal(t.locks.held().size, 0)
  assert.equal(result.outcome, 'done')
  assert.equal(result.delay_seconds, 3.5)
  const blocks = t.it.output.render({}, result) as Array<{ type: string; text?: string }>
  assert.deepEqual(blocks.map(b => b.type), ['text', 'image'])
  assert.ok(!blocks[0]!.text!.includes('img'))
})

test('screen_live for an agent whose model takes no pictures: no picture, and it is told to go by the message instead of taking screenshots', async () => {
  const result = await tool({ saveImage: async () => undefined }).call({ goal: '点到 4 次，报告 hits', window: '原神' })
  assert.equal(result.image, undefined)
  assert.match(result.next, /不能看图片.*以 message 为准/)
  assert.doesNotMatch(result.next, /screen_capture/)
  assert.match((await tool().call({ goal: 'x', window: '原神' })).next, /看最后的画面/)
})

test('screen_live refuses: no window named, not allowed, no model, a diagnosis, a desktop or emulator in use', async () => {
  await assert.rejects(tool().call({ goal: 'x' }), /window_list/)
  await assert.rejects(tool({ approve: async () => false }).call({ goal: 'x', pid: 1 }), /没有同意/)
  await assert.rejects(tool({ modelName: async () => { throw new Error('还没有选') } }).call({ goal: 'x', pid: 1 }), /还没有选/)
  await assert.rejects(tool({ intervention: () => ({ mode: 'diagnose', allowedKeys: new Set() }) }).call({ goal: 'x', pid: 1 }), /只做诊断/)
  const desk = tool()
  desk.locks.acquire(['desktop'], { runId: 'r', label: '三月七 · 日常' })
  await assert.rejects(desk.call({ goal: 'x', pid: 1 }), /桌面正被「三月七 · 日常」使用/)
  assert.equal(desk.asked.length, 0)
  const emulator = tool({ findWindow: async () => ({ hwnd: 7, title: 'MuMu', pid: 1, process: 'MuMuNxDevice', x: 0, y: 0, width: 1280, height: 720, minimized: false }) })
  emulator.locks.acquire(['adb:127.0.0.1:16384'], { runId: 'r', label: 'MAA · 日常' })
  await assert.rejects(emulator.call({ goal: 'x', pid: 1 }), /模拟器正被「MAA · 日常」使用/)
})

test('screen_live in an intervention acts on what the paused run holds, without asking; a new message from the user stops it', async () => {
  const t = tool({ intervention: () => ({ mode: 'act', allowedKeys: new Set(['desktop']) }) })
  t.locks.acquire(['desktop'], { runId: 'r', label: '三月七 · 日常' })
  await t.call({ goal: 'x', pid: 1 })
  assert.equal(t.asked.length, 0)
  assert.deepEqual([...t.locks.held().values()].map(h => h.runId), ['r'])
  let reason: unknown
  const waiting = tool({ fly: async o => { await new Promise<void>(resolve => o.signal.addEventListener('abort', () => { reason = o.signal.reason; resolve() }, { once: true })); return { outcome: 'stopped', text: (reason as Error).message, seconds: 1, looks: 1, actions: 0, lost: 0, delayMs: undefined, recent: [], tokens: { input: 0, output: 0 }, still: undefined } } })
  setTimeout(() => waiting.input.abort(), 20)
  const result = await waiting.call({ goal: 'x', pid: 1 })
  assert.match(result.message, /新消息/)
  assert.ok(!('image' in result))
  assert.equal(waiting.locks.held().size, 0)
})
