import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { liveModeKind } from '@adg/protocol'
import { fakeQuiet, fakeSpeech, startFakeChatVoice, type FakeChatVoiceOptions, type FakeTurn } from '@adg/test-kit'
import { ChatModel, ChatVoice, senseLabels, SpeechGate, type Look, type LookKind, type VoiceCall, type VoiceEvents } from '../src/index.ts'

const MODEL = 'gemini-3.8-flash'
const samples = (piece: string): Int16Array => { const b = Buffer.from(piece, 'base64'); return Int16Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2)) }

async function until(what: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) throw new Error('did not happen in time')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const look = (n: number): Look => ({ n, at: n, from: 0, frames: 15, width: 10, height: 10, video: 'AAAA', earlier: [], still: Buffer.from([0xFF, 0xD8, n]).toString('base64') })
const sample = async () => look(0)

/** A fake model and a link to it, with everything it said. */
async function talking(respond: FakeChatVoiceOptions['respond'], options: { deaf?: boolean; sees?: FakeChatVoiceOptions['sees']; answerMs?: number } = {}) {
  const turns: FakeTurn[] = [], events: string[] = [], calls: VoiceCall[] = [], kinds: LookKind[] = []
  const fake = await startFakeChatVoice({ model: MODEL, deaf: options.deaf ?? false, sees: 'sees' in options ? options.sees : senseLabels, respond: turn => { turns.push(turn); return respond(turn) } })
  let n = 0
  const handlers: VoiceEvents = {
    picture: async () => undefined,
    look: async kind => { kinds.push(kind); return look(++n) },
    voice: () => { events.push('voice') },
    said: text => { events.push(`said ${text}`) },
    heard: text => { events.push(`heard ${text}`) },
    interrupted: () => { events.push('interrupted') },
    call: call => { events.push(`call ${call.name}`); calls.push(call) },
    cancelled: () => { events.push('cancelled') },
    turnEnd: () => { events.push('turnEnd') },
    tokens: used => { events.push(`tokens ${used.input}/${used.output}`) },
    trouble: text => { events.push(`trouble ${text}`) },
    connection: state => { events.push(state) },
    ended: error => { events.push(`ended ${error.message}`) },
  }
  const link = new ChatVoice(new ChatModel({ baseURL: fake.baseURL, key: 'k', model: MODEL }), handlers, { sample, retryMs: [5, 5], ...(options.answerMs === undefined ? {} : { answerMs: options.answerMs }) })
  const gate = new SpeechGate()
  const hear = (pieces: readonly string[]): void => { for (const piece of pieces) link.audio(piece, gate.push(samples(piece))) }
  return { fake, link, turns, events, calls, kinds, hear, speak: (ms = 800) => hear([...fakeQuiet(400), ...fakeSpeech(ms), ...fakeQuiet(800)]), close: async () => { link.close(); await fake.close() } }
}

/** Milliseconds of a WAV file of 16 kHz. */
const long = (wav: Buffer | undefined): number => (wav === undefined ? 0 : (wav.length - 44) / 32)

test('which models are talked to, and how, is told from the name', () => {
  const kinds = (...names: string[]) => names.map(liveModeKind)
  assert.deepEqual(kinds('gemini-live-1', 'gemini-3.1-flash-live-preview', 'qwen3.8-omni-flash-realtime'), ['live', 'live', 'live'])
  assert.deepEqual(kinds('gemini-3.8-flash', 'google/gemini-3.8-flash', 'qwen3.8-omni-flash', 'Qwen/Qwen3-Omni-30B-A3B-Instruct'), ['turns', 'turns', 'turns', 'turns'])
  assert.deepEqual(kinds('gpt-6.1-terra', 'gemini-3.5-live-translate', 'gemini-3-flash-image', 'gemini-2.5-flash-preview-tts', 'omni-moderation-latest', 'gemini-embedding-001', 'olive-7b'), Array(7).fill(undefined))
})

test('what was said goes to it as a recording with the window as it is; what it writes is said and run; then it is told what came of it', async () => {
  const { fake, link, turns, events, calls, kinds, speak, close } = await talking(({ n }) => [{ heard: '打开背包', say: '好', call: { name: 'act', args: { commands: ['key b', 'click 500 500'] } } }, { say: '打开了' }][n] ?? {})
  try {
    await link.open()
    assert.equal(link.speaks, false)
    speak()
    await until(() => calls.length === 1)
    assert.deepEqual(calls[0], { id: calls[0]!.id, name: 'act', args: { picture: 1, commands: ['key b', 'click 500 500'] } })
    // The first tokens are those of the check whether it hears and sees.
    assert.deepEqual(events, ['tokens 100/20', 'interrupted', 'heard 打开背包', 'said 好', 'tokens 100/20', 'call act'])
    // From before the first sound to the end of the sentence.
    assert.ok(long(fake.recordings[0]) >= 800 + 80 * 4 && long(fake.recordings[0]) <= 800 + 480 + 700, String(long(fake.recordings[0])))
    await link.result(calls[0]!, 'key b → sent', false)
    await until(() => events.includes('turnEnd'))
    assert.deepEqual(turns.map(t => t.by), ['speech', 'result'])
    assert.match(turns[1]!.text, /User: 打开背包\nYou said: 好\nYou did:\nkey b → sent/)
    assert.equal(turns[1]!.picture![2], 2)
    assert.deepEqual(kinds, ['video', 'video'])
    assert.ok(JSON.stringify(fake.requests[0]).includes('data:video/mp4;base64,AAAA'))
    // Nobody speaks: nothing is sent.
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual([fake.requests.length, fake.problems], [2, []])
  } finally { await close() }
})

test('a model or relay that does not take both sound and video is refused when it is turned on, as is a wrong key', async () => {
  const refused = async (options: Parameters<typeof talking>[1], why: RegExp) => {
    const { link, close } = await talking(() => ({}), options)
    try { await assert.rejects(link.open(), why) } finally { await close() }
  }
  await refused({ deaf: true }, /gemini-3\.8-flash 听不到声音：/)
  await refused({ sees: undefined }, /gemini-3\.8-flash 看不到视频：/)
  await refused({ deaf: true, sees: undefined }, /听不到声音，也看不到视频/)
  // Only the last picture reached it, or one frame of the video beside it.
  await refused({ sees: check => senseLabels(check).slice(-1) }, /看不到视频/)
  await refused({ sees: check => senseLabels(check).slice(2) }, /看不到视频/)
  // One number misread is no reason.
  const near = await talking(() => ({}), { sees: check => ['00', ...senseLabels(check).slice(1)] })
  await near.link.open()
  assert.deepEqual(near.fake.problems, [])
  await near.close()
  const answers = async (status: number) => new ChatVoice(new ChatModel({ baseURL: 'http://x/v1', key: 'k', model: MODEL, fetch: async () => new Response('{"error":{"message":"bad key"}}', { status }) }), {} as VoiceEvents, { sample }).open()
  await assert.rejects(answers(401), /401：bad key$/)
  await assert.rejects(answers(400), /不收声音或视频/)
})

test('speaking up while it thinks: that answer is dropped, and it hears both sentences', async () => {
  const { fake, link, events, calls, hear, speak, close } = await talking(({ n }) => (n === 0 ? { reply: { text: 'heard 打开\nkey b', delayMs: 150 } } : { heard: '打开地图', call: { name: 'act', args: { commands: ['key m'] } } }))
  try {
    await link.open()
    speak(400)
    await until(() => fake.requests.length === 1)
    speak(400)
    await until(() => calls.length === 1)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(calls.map(c => c.args['commands']), [['key m']])
    assert.deepEqual(events.filter(e => e.startsWith('heard')), ['heard 打开地图'])
    assert.ok(long(fake.recordings[1]) > long(fake.recordings[0]) + 400)
    // Spoken to while its commands run: their result brings no request of its own, but the next one tells of it.
    hear([...fakeQuiet(80), ...fakeSpeech(400)])
    await link.result(calls[0]!, 'key m → sent\nStopped: somebody spoke.', true)
    assert.equal(fake.requests.length, 2)
    hear(fakeQuiet(800))
    await until(() => fake.requests.length === 3)
    assert.ok(JSON.stringify(fake.requests[2]).includes('Stopped: somebody spoke.'))
    // What it has heard is not sent again.
    assert.ok(long(fake.recordings[2]) < 1700, String(long(fake.recordings[2])))
  } finally { await close() }
})

test('a sound without words is no order: it goes on with what it was doing', async () => {
  const { link, turns, events, calls, speak, close } = await talking(({ n }) => (n < 2 ? { heard: ['往前走', '-'][n]!, call: { name: 'act', args: { commands: ['hold w 2000'] } } } : {}))
  try {
    await link.open()
    speak()
    await until(() => calls.length === 1)
    speak()
    await until(() => calls.length === 2)
    assert.deepEqual(events.filter(e => e.startsWith('heard')), ['heard 往前走'])
    await link.result(calls[0]!, 'too late', false)
    await link.result(calls[1]!, 'hold w 2000 → sent', false)
    await until(() => events.includes('turnEnd'))
    assert.match(turns[2]!.text, /User: 往前走[^]*A sound, no words[^]*hold w 2000 → sent/)
    assert.ok(!turns[2]!.text.includes('too late'))
  } finally { await close() }
})

test('told to leave it leaves; words without the word before them are said; a command written wrong is run, so that it hears why', async () => {
  const { link, events, calls, speak, close } = await talking(({ n }) => ({ reply: { text: ['heard 看看\n这是背包\n```\nclick 5000 1\n```', 'heard 退出\nsay 再见\nleave'][n] ?? '' } }))
  try {
    await link.open()
    speak()
    await until(() => calls.length === 1)
    assert.ok(events.includes('said 这是背包'))
    assert.deepEqual(calls[0]!.args['commands'], ['click 5000 1'])
    speak()
    await until(() => calls.length === 2)
    assert.equal(calls[1]!.name, 'leave_live_mode')
  } finally { await close() }
})

test('a passing error is tried again, one that stays is said, and one for good ends it; it always gets the video', async () => {
  const error = (status: number, message: string) => ({ reply: { error: { status, message } } })
  const plan = [error(503, 'busy'), { heard: '好', say: '在' }, error(503, 'busy'), error(503, 'busy'), error(503, 'still busy'), error(402, '余额不足')]
  const { fake, link, events, kinds, speak, close } = await talking(({ n }) => plan[n]!)
  try {
    await link.open()
    speak()
    await until(() => events.includes('turnEnd'))
    assert.deepEqual(kinds, ['video', 'video'])
    assert.ok(events.includes('said 在') && JSON.stringify(fake.requests[1]).includes('video_url'))
    speak()
    await until(() => events.some(e => e.startsWith('trouble')))
    assert.match(events.find(e => e.startsWith('trouble'))!, /still busy。请再说一遍/)
    speak()
    await until(() => events.some(e => e.startsWith('ended')))
    assert.match(events.at(-1)!, /^ended .*余额不足/)
    speak()
    assert.equal(fake.requests.length, 6)
  } finally { await close() }
})

test('no answer in time is said; closing the microphone sends what was said so far; closed, nothing comes any more', async () => {
  const { fake, link, events, hear, speak, close } = await talking(() => ({ reply: { text: 'say late', delayMs: 300 } }), { answerMs: 60 })
  try {
    await link.open()
    hear([...fakeQuiet(400), ...fakeSpeech(400)])
    link.muted(true)
    await until(() => events.some(e => e.startsWith('trouble')))
    assert.match(events.find(e => e.startsWith('trouble'))!, /没有回应/)
    assert.equal(fake.requests.length, 3)
    speak()
    link.close()
    const count = events.length
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(events.length, count)
  } finally { await close() }
})
