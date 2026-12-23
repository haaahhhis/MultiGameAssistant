import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { LiveModeState } from '@adg/protocol'
import type { WinWindow } from '@adg/intervene'
import { fakeQuiet, fakeSpeech } from '@adg/test-kit'
import { LiveMode, ModeHost, type ModeHostDeps, type ModePeer, type VoiceCall, type VoiceEvents, type VoiceLink, type VoiceSetup } from '../src/index.ts'

/** A window that writes down what is sent to it. `gone`: what was at a place has left it. */
function device() {
  const sent: string[] = []
  const box = { taken: null as string | null, fault: null as string | null, gone: false, looks: 0, labels: [] as string[], onSend: (_: string) => {}, refuse: undefined as string | undefined }
  const send = async (what: string) => {
    if (box.refuse !== undefined) throw new Error(box.refuse)
    sent.push(what)
    box.onSend(what)
  }
  return {
    sent, box,
    look: async (_kind: string, options?: { label?: string; sharp?: boolean }) => { box.looks++; box.labels.push(options?.label ?? (options?.sharp === true ? 'sharp' : '')); return { at: box.looks * 100, width: 1000, height: 500, frames: 1, video: '', earlier: [], still: Buffer.from(`picture ${options?.label}`).toString('base64') } },
    track: async (at: number, x: number, y: number) => (box.gone ? { found: false } : { found: true, x: x + at / 100, y }),
    state: async () => ({ now: 0, fault: box.fault, taken: box.taken }),
    click: (x: number, y: number) => send(`click ${x},${y}`),
    drag: (a: number, b: number, c: number, d: number) => send(`drag ${a},${b} ${c},${d}`),
    scroll: (x: number, y: number, n: number) => send(`scroll ${n} at ${x},${y}`),
    move: (x: number, y: number) => send(`move ${x},${y}`),
    keyDown: (keys: readonly number[]) => send(`down ${keys.join('+')}`),
    keyUp: async (keys: readonly number[]) => { sent.push(keys.length === 0 ? 'let go' : `up ${keys.join('+')}`) },
    again: async () => { box.taken = null; sent.push('again') },
    start: async (hwnd: number) => { sent.push(`start ${hwnd}`) },
    close: async () => { sent.push('close') },
    sample: async () => { throw new Error('not here') },
  }
}

/** The service's side, driven by the test. */
function service() {
  const box = { events: undefined as unknown as VoiceEvents, setup: undefined as unknown as VoiceSetup, speaks: true, refuse: undefined as string | undefined, results: [] as Array<{ id: string; text: string; silent: boolean }>, pictures: 0, audio: [] as Array<string | undefined>, sound: [] as string[], muted: [] as boolean[], closed: false, calls: 0 }
  const link: VoiceLink = {
    get speaks() { return box.speaks },
    open: async () => { if (box.refuse !== undefined) throw new Error(box.refuse) },
    audio: (pcm, change) => { box.audio.push(change); box.sound.push(pcm) },
    muted: m => { box.muted.push(m) },
    picture: () => { box.pictures++ },
    result: async (call, text, silent, reminder) => { await box.events.picture(); box.results.push({ id: call.id, text: reminder === undefined ? text : `${text}\n${reminder}`, silent }) },
    close: () => { box.closed = true },
  }
  return {
    box,
    connect: (setup: VoiceSetup, events: VoiceEvents) => { box.setup = setup; box.events = events; return link },
    act: (commands: unknown, picture?: number): VoiceCall => { const call = { id: `c${++box.calls}`, name: 'act', args: { commands, ...(picture === undefined ? {} : { picture }) } }; box.events.call(call); return call },
  }
}

async function until(what: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) throw new Error('did not happen in time')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function started(options: { speak?: boolean; idleMs?: number; pictureMs?: number } = {}) {
  const window = device(), model = service()
  const voice: Array<string | null> = [], read: string[] = [], ends: Array<string | undefined> = []
  const mode = new LiveMode({ device: window as never, begin: async () => { window.sent.push('begin') }, connect: model.connect, speak: options.speak ?? true, onChange: () => {}, onVoice: v => { voice.push(v) }, onSay: text => { read.push(text) }, onTokens: () => {}, onEnd: why => { ends.push(why) }, settleMs: 5, pictureMs: options.pictureMs ?? 20, ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }) })
  await mode.start()
  await until(() => model.box.pictures > 0)
  return { window, model, voice, read, ends, mode, log: () => mode.snapshot().log.map(e => `${e.kind}: ${e.text}`), speak: (ms = 400) => { for (const p of fakeSpeech(ms)) mode.audio(p) } }
}

test('what it is asked for is done in the window: a click follows from the picture it names, and each command\'s fate goes back', async () => {
  const { window, model, mode, log } = await started()
  model.box.events.heard('打开')
  model.box.events.heard('背包')
  model.box.events.said('好的')
  model.act(['click 500 500', 'key b', 'nonsense', 'done ok'], 1)
  await until(() => model.box.results.length === 1)
  // Picture 1 was taken at 100: the fake thing moves a pixel each 100.
  assert.deepEqual(window.sent.filter(s => s !== 'let go'), ['begin', 'click 501,250', 'down 66', 'up 66'])
  const { text, silent } = model.box.results[0]!
  assert.equal(silent, false)
  assert.match(text, /click 500 500 → sent\nkey b → sent\nnonsense → .+\ndone ok → not a command/)
  assert.match(text, /The user last said: “打开背包”/)
  assert.deepEqual(log(), ['heard: 打开背包', 'said: 好的', 'did: 点击（50%，50%），按 B'])
  assert.equal(window.box.labels[0], '#1')
  // One asked anew each time is shown one picture: large, and with nothing written over it.
  await model.box.events.look('video')
  assert.equal(window.box.labels.at(-1), 'sharp')
  window.box.gone = true
  model.act('click 10 10')
  await until(() => model.box.results.length === 2)
  assert.match(model.box.results[1]!.text, /not sent: what was there is gone or changed/)
  await mode.stop()
  assert.deepEqual([model.box.closed, window.sent.at(-1), mode.snapshot().phase], [true, 'let go', 'off'])
})

test('it is told what it needs: its tools, that only the voice gives orders, and to ask before it spends anything', async () => {
  const { model, mode } = await started()
  assert.deepEqual(model.box.setup.tools.map(t => t.name), ['act', 'leave_live_mode'])
  assert.match(model.box.setup.instructions, /Only the user's voice tells you what to do/)
  assert.match(model.box.setup.instructions, /gacha/)
  await mode.stop()
})

test('speaking up stops what is being done, lets go of the keys, and what was asked for before is not run any more', async () => {
  const { window, model, voice, mode } = await started()
  model.act(['hold w 4000', 'key b'])
  await until(() => window.sent.includes('down 87'))
  assert.equal(mode.snapshot().phase, 'acting')
  const call = model.act(['key c'])
  const at = Date.now()
  model.box.events.interrupted()
  await until(() => model.box.results.length === 2)
  assert.ok(Date.now() - at < 1000, 'at once, not after the four seconds')
  assert.equal(voice.at(-1), null)
  assert.ok(!window.sent.includes('down 66') && !window.sent.includes('down 67'))
  assert.equal(window.sent.at(-1), 'let go')
  assert.deepEqual(model.box.results.map(r => r.silent), [true, true])
  assert.match(model.box.results.find(r => r.id === call.id)!.text, /somebody spoke/)
  // The next thing asked for is done.
  model.act(['key d'])
  await until(() => window.sent.includes('up 68'))
  await mode.stop()
})

test('words heard while it acts stop it, but not the late words of the sentence that asked for it', async () => {
  const { window, model, mode, speak } = await started()
  speak()
  model.act(['hold w 300'])
  await until(() => window.sent.includes('down 87'))
  model.box.events.heard('一直往前走')
  await until(() => model.box.results.length === 1)
  assert.match(model.box.results[0]!.text, /hold w 300 → sent\nThe picture/)
  for (const p of fakeQuiet(1000)) mode.audio(p)
  model.act(['hold w 4000'])
  await until(() => window.sent.filter(s => s === 'down 87').length === 2)
  await new Promise(resolve => setTimeout(resolve, 5))
  speak()
  model.box.events.heard('停')
  await until(() => model.box.results.length === 2)
  assert.equal(model.box.results[1]!.silent, true)
  // A key it keeps down goes up at the word, before the model has answered.
  model.act(['down w'])
  await until(() => model.box.results.length === 3)
  const before = window.sent.length
  model.box.events.heard('停下')
  assert.deepEqual(window.sent.slice(before), ['let go'])
  await mode.stop()
})

test('the person takes the mouse: it stops, says so once, and takes control back only when spoken to again', async () => {
  const { window, model, mode, log } = await started()
  model.act(['hold w 5000'])
  await until(() => window.sent.includes('down 87'))
  window.box.taken = 'mouse'
  await until(() => model.box.results.length === 1)
  assert.match(model.box.results[0]!.text, /taken the mouse/)
  model.act(['key b'])
  await until(() => model.box.results.length === 2)
  assert.match(model.box.results[1]!.text, /^Not run: the user has taken the mouse/)
  assert.ok(!window.sent.includes('down 66') && !window.sent.includes('again'))
  assert.equal(log().filter(l => l.startsWith('note: 你动了鼠标')).length, 1)
  // Its turn is over, the person speaks again.
  model.box.events.turnEnd()
  model.box.events.heard('继续')
  model.act(['key b'])
  await until(() => window.sent.includes('up 66'))
  assert.ok(window.sent.indexOf('again') < window.sent.indexOf('down 66'))
  // Noticed only by the input itself: the same.
  window.box.refuse = 'TAKEN window'
  model.act(['key c'])
  await until(() => model.box.results.length === 4)
  assert.match(model.box.results[3]!.text, /gone to another window/)
  assert.equal(mode.snapshot().phase, 'thinking')
  await mode.stop()
})

test('its voice is played, or kept back when it is to be silent; its microphone can be closed', async () => {
  const loud = await started()
  loud.model.box.events.voice('AAAA')
  assert.deepEqual(loud.voice, ['AAAA'])
  // One with a voice says it itself; what one without writes is read out.
  loud.model.box.events.said('好')
  loud.model.box.speaks = false
  loud.model.box.events.said('的')
  assert.deepEqual([loud.read, loud.log()], [['的'], ['said: 好的']])
  loud.mode.mute(true)
  loud.speak()
  assert.deepEqual([loud.model.box.muted, loud.model.box.audio, loud.mode.snapshot().muted], [[true], [], true])
  loud.mode.mute(false)
  loud.speak()
  assert.ok(loud.model.box.audio.includes('start'))
  await loud.mode.stop()
  const quiet = await started({ speak: false })
  quiet.model.box.events.voice('AAAA')
  quiet.model.box.speaks = false
  quiet.model.box.events.said('好')
  assert.deepEqual([quiet.voice, quiet.read], [[], []])
  await quiet.mode.stop()
})

test('it shows that it hears somebody, that it thinks about it, and that it is done; a quiet voice is made louder, noise is not', async () => {
  const { model, mode, speak } = await started()
  const phase = () => mode.snapshot().phase
  assert.equal(phase(), 'listening')
  speak()
  assert.equal(phase(), 'hearing')
  for (const p of fakeQuiet(800)) mode.audio(p)
  assert.equal(phase(), 'thinking')
  model.act(['key b'])
  await until(() => phase() === 'acting')
  await until(() => phase() === 'thinking')
  model.box.events.said('好了')
  assert.equal(phase(), 'listening')
  // The microphone is closed in the middle of a sentence: what was said is answered.
  speak()
  mode.mute(true)
  assert.equal(phase(), 'thinking')
  model.box.events.turnEnd()
  mode.mute(false)
  assert.equal(phase(), 'listening')
  await mode.stop()

  const loudest = (pcm: string): number => { const b = Buffer.from(pcm, 'base64'); let most = 0; for (let i = 0; i < b.length; i += 2) most = Math.max(most, Math.abs(b.readInt16LE(i))); return most }
  const quieter = (pcm: string): string => { const b = Buffer.from(pcm, 'base64'); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(Math.round(b.readInt16LE(i) / 12), i); return b.toString('base64') }
  const quiet = await started()
  for (const p of [...fakeQuiet(400), ...fakeSpeech(800)]) quiet.mode.audio(quieter(p))
  assert.ok(quiet.model.box.audio.includes('start'))
  assert.ok(loudest(quiet.model.box.sound[0]!) < 10 && loudest(quiet.model.box.sound.at(-1)!) > 3000, String(quiet.model.box.sound.map(loudest)))
  await quiet.mode.stop()
})

test('it ends when told to by voice, when nobody uses it, when the window closes and when the service is gone', async () => {
  const asked = await started()
  asked.model.box.events.call({ id: 'x', name: 'leave_live_mode', args: {} })
  await until(() => asked.ends.length === 1)
  assert.deepEqual([asked.ends, asked.model.box.closed], [['你说了要退出'], true])
  const idle = await started({ idleMs: 150 })
  await until(() => idle.ends.length === 1)
  assert.match(idle.ends[0]!, /自动关掉/)
  const closed = await started()
  closed.window.box.fault = '窗口已经关掉了'
  await until(() => closed.ends.length === 1)
  assert.deepEqual(closed.ends, ['窗口已经关掉了'])
  const gone = await started()
  gone.model.box.events.ended(new Error('余额不足'))
  await until(() => gone.ends.length === 1)
  assert.deepEqual([gone.ends, gone.log().at(-1)], [['余额不足'], 'note: 余额不足'])
  await gone.mode.stop()
  assert.equal(gone.ends.length, 1)
})

test('while the connection is made again nothing is done, and it goes on afterwards', async () => {
  const { window, model, mode } = await started()
  model.act(['hold w 4000'])
  await until(() => window.sent.includes('down 87'))
  model.box.events.connection('reconnecting')
  assert.equal(mode.snapshot().phase === 'reconnecting', true)
  await until(() => window.sent.at(-1) === 'let go')
  model.box.events.connection('open')
  await until(() => mode.snapshot().phase === 'listening')
  await mode.stop()
})

// ---- the host -----------------------------------------------------------

const WINDOWS: WinWindow[] = [
  { hwnd: 7, title: '原神', process: 'YuanShen', className: 'UnityWndClass', pid: 1, x: 0, y: 0, width: 1920, height: 1080, minimized: false } as WinWindow,
  { hwnd: 8, title: 'MuMu模拟器', process: 'MuMuNxDevice', className: 'Qt', pid: 2, x: 0, y: 0, width: 160, height: 28, minimized: true } as WinWindow,
  { hwnd: 9, title: 'MultiGameAssistant', process: 'MultiGameAssistant', className: 'Chrome', pid: 3, x: 0, y: 0, width: 1200, height: 800, minimized: false } as WinWindow,
  { hwnd: 10, title: 'tip', process: 'x', className: 'y', pid: 4, x: 0, y: 0, width: 90, height: 20, minimized: false } as WinWindow,
]

function page(id: string) {
  const gone = new AbortController()
  const voice: Array<string | null> = []
  const peer: ModePeer = { id, notify: (_method, params) => { const { data, text } = params as { data?: string; text?: string }; voice.push(data ?? text ?? null) }, openSubscription: prefix => ({ id: `${prefix}:${id}`, signal: gone.signal }), closeSubscription: () => true }
  return { peer, voice, leave: () => gone.abort() }
}

async function host(change: Partial<ModeHostDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adg-live-mode-'))
  const window = device(), model = service()
  const held: string[][] = [], states: LiveModeState[] = [], used: Array<[string, number, number]> = []
  const deps: ModeHostDeps = {
    file: join(dir, 'live-mode.json'), windows: async () => WINDOWS, openDevice: async () => window as never,
    connector: async pick => { if (pick.model === 'deaf') throw new Error('deaf 不能用于实时模式'); return model.connect },
    used: (model, tokens) => { used.push([model.model, tokens.input, tokens.output]) },
    permit: async () => {}, emulator: async () => '127.0.0.1:16384',
    locks: { acquire: keys => { held.push([...keys]); return () => { held.pop() } } },
    broadcast: state => { states.push(state) }, log: { warn: () => {} }, ...change,
  }
  const made = new ModeHost(deps)
  const call = <T>(method: string, params: object, peer: ModePeer) => (made.registration().methods as Record<string, (p: unknown, c: { peer: ModePeer }) => Promise<unknown>>)[method]!(params, { peer }) as Promise<T>
  return { made, deps, window, model, held, states, used, call, done: () => rm(dir, { recursive: true, force: true }) }
}

const MODEL = { provider: 'g', model: 'gemini-live-1' }

test('turned on for a window: the desktop is taken for as long, only the page that did it is heard and hears', async () => {
  const { made, deps, window, model, held, used, call, done } = await host()
  const mine = page('a'), other = page('b')
  await assert.rejects(call('liveMode/start', { hwnd: 7 }, mine.peer), /还没有选实时模式的模型/)
  await assert.rejects(call('liveMode/set', { model: { provider: 'g', model: 'deaf' }, speak: true }, mine.peer), /不能用于实时模式/)
  await call('liveMode/set', { model: MODEL, speak: true }, mine.peer)
  assert.deepEqual(JSON.parse(await readFile(deps.file, 'utf8')), { model: MODEL, speak: true })
  assert.deepEqual(new ModeHost(deps).state().settings, { model: MODEL, speak: true })
  assert.deepEqual((await call<{ windows: Array<{ title: string }> }>('liveMode/windows', {}, mine.peer)).windows.map(w => w.title), ['原神', 'MuMu模拟器'])
  await assert.rejects(call('liveMode/start', { hwnd: 99 }, mine.peer), /已经关掉了，请重新选/)
  assert.deepEqual([held, made.state().phase], [[], 'off'])

  const on = await call<LiveModeState>('liveMode/start', { hwnd: 7 }, mine.peer)
  assert.deepEqual([on.phase, on.window, on.model, held], ['listening', '原神', 'gemini-live-1', [['desktop']]])
  assert.ok(window.sent.includes('start 7'))
  await assert.rejects(call('liveMode/start', { hwnd: 7 }, other.peer), /已经开着了/)
  assert.equal(held.length, 1)
  for (const data of fakeSpeech(400)) { await call('liveMode/audio', { data }, other.peer) }
  assert.equal(model.box.audio.length, 0)
  for (const data of fakeSpeech(400)) { await call('liveMode/audio', { data }, mine.peer) }
  assert.equal(model.box.audio.length, 5)
  model.box.events.voice('AAAA')
  assert.deepEqual([mine.voice, other.voice], [['AAAA'], []])
  // For 设置 → 用量.
  model.box.events.tokens({ input: 100, output: 20 })
  assert.deepEqual(used, [['gemini-live-1', 100, 20]])
  // Another page may end it.
  const off = await call<LiveModeState>('liveMode/stop', {}, other.peer)
  await until(() => held.length === 0)
  assert.deepEqual([off.phase, off.ended, window.sent.at(-1)], ['off', undefined, 'close'])
  await done()
})

test('the chosen model is tried out: whether it can be reached, and what stands in the way', async () => {
  const { model, call, done, held } = await host()
  const mine = page('a')
  await assert.rejects(call('liveMode/test', {}, mine.peer), /还没有选实时模式的模型/)
  await call('liveMode/set', { model: MODEL, speak: true }, mine.peer)
  const fine = await call<{ ok: boolean; text: string }>('liveMode/test', {}, mine.peer)
  assert.ok(fine.ok && /秒连上了/.test(fine.text) && model.box.closed)
  model.box.speaks = false
  assert.match((await call<{ text: string }>('liveMode/test', {}, mine.peer)).text, /声音和视频它都收到了/)
  model.box.refuse = '余额不足'
  assert.deepEqual([await call('liveMode/test', {}, mine.peer), held], [{ ok: false, text: '不能用：余额不足' }, []])
  await done()
})

test('an emulator\'s window takes its ADB too; the page is closed: it ends', async () => {
  const { made, held, window, call, done } = await host()
  const mine = page('a')
  await call('liveMode/set', { model: MODEL, speak: false }, mine.peer)
  await call('liveMode/start', { hwnd: 8 }, mine.peer)
  assert.deepEqual(held, [['desktop', 'adb:127.0.0.1:16384']])
  mine.leave()
  await until(() => made.state().phase === 'off')
  await until(() => held.length === 0)
  assert.equal(window.sent.at(-1), 'close')
  await done()
})

test('what stands in the way is said, and nothing stays taken: not allowed, the desktop in use, the model refused', async () => {
  const cases: Array<[Partial<ModeHostDeps>, RegExp]> = [
    [{ permit: async () => { throw new Error('设成了不允许') } }, /不允许/],
    [{ locks: { acquire: () => { throw new Error('桌面正在被使用') } } }, /正在被使用/],
  ]
  for (const [change, why] of cases) {
    const { made, call, done } = await host(change)
    const mine = page('a')
    await call('liveMode/set', { model: MODEL, speak: true }, mine.peer)
    await assert.rejects(call('liveMode/start', { hwnd: 7 }, mine.peer), why)
    assert.equal(made.state().phase, 'off')
    await done()
  }
  const { made, model, window, held, call, done } = await host()
  const mine = page('a')
  await call('liveMode/set', { model: MODEL, speak: true }, mine.peer)
  model.box.refuse = '模型 gemini-live-1 不能用'
  await assert.rejects(call('liveMode/start', { hwnd: 7 }, mine.peer), /不能用/)
  assert.deepEqual([made.state().phase, made.state().ended, held, window.sent.includes('start 7'), window.sent.at(-1)], ['off', '模型 gemini-live-1 不能用', [], false, 'close'])
  // And it can be turned on after that.
  model.box.refuse = undefined
  assert.equal((await call<LiveModeState>('liveMode/start', { hwnd: 7 }, mine.peer)).phase, 'listening')
  await made.stop()
  await done()
})
