import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { fakeQuiet, fakeSpeech, startFakeGeminiVoice, startFakeQwenVoice, type FakeTurn, type FakeTurnAnswer, type FakeVoice } from '@adg/test-kit'
import { GeminiVoice, isGeminiVoice, isQwenRealtime, loudness, qwenHasTools, QwenVoice, SpeechGate, type SpeechChange, type VoiceCall, type VoiceEvents, type VoiceLink, type VoiceSetup } from '../src/index.ts'

const SETUP: VoiceSetup = { instructions: 'play', speak: true, tools: [{ name: 'act', description: 'inputs', parameters: { type: 'object', properties: { commands: { type: 'array', items: { type: 'string' } } } } }] }
const JPEG = Buffer.from([0xFF, 0xD8, 1, 2, 3]).toString('base64')

const samples = (piece: string): Int16Array => { const b = Buffer.from(piece, 'base64'); return Int16Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2)) }

/** Events as a list of words, and the calls. */
function recorder() {
  const events: string[] = [], calls: VoiceCall[] = []
  const handlers: VoiceEvents = {
    picture: async () => JPEG,
    look: async () => undefined,
    voice: pcm => { events.push(`voice ${Buffer.from(pcm, 'base64').length}`) },
    said: text => { events.push(`said ${text}`) },
    heard: text => { events.push(`heard ${text}`) },
    interrupted: () => { events.push('interrupted') },
    call: call => { events.push(`call ${call.name}`); calls.push(call) },
    cancelled: ids => { events.push(`cancelled ${ids.length}`) },
    turnEnd: () => { events.push('turnEnd') },
    tokens: used => { events.push(`tokens ${used.input}/${used.output}`) },
    trouble: text => { events.push(`trouble ${text}`) },
    connection: state => { events.push(state) },
    ended: error => { events.push(`ended ${error.message}`) },
  }
  return { events, calls, handlers }
}

async function until(what: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) throw new Error('did not happen in time')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Speak, then be quiet: the pieces as the mode sends them. */
function speak(link: VoiceLink, gate = new SpeechGate()): void {
  for (const piece of [...fakeQuiet(400), ...fakeSpeech(800), ...fakeQuiet(800)]) link.audio(piece, gate.push(samples(piece)))
}

test('somebody speaking is told from the background by loudness, also in a noisy room', () => {
  const run = (pieces: readonly string[], gate = new SpeechGate()): SpeechChange[] => pieces.map(p => gate.push(samples(p))).filter(c => c !== undefined)
  assert.ok(loudness(samples(fakeSpeech(80)[0]!)) > 0.1)
  assert.deepEqual(run(fakeQuiet(2000)), [])
  assert.deepEqual(run([...fakeQuiet(400), ...fakeSpeech(800), ...fakeQuiet(800)]), ['start', 'end'])
  // A click of the mouse is no speech, and a short pause does not end a sentence.
  assert.deepEqual(run([...fakeQuiet(400), ...fakeSpeech(80), ...fakeQuiet(800)]), [])
  assert.deepEqual(run([...fakeSpeech(400), ...fakeQuiet(320), ...fakeSpeech(400), ...fakeQuiet(800)]), ['start', 'end'])
  // A noise that stays ends, and is background from then on.
  assert.deepEqual(run([...fakeSpeech(30_000)]), ['start', 'end'])
})

test('which models can be talked to is told from the address and the name', () => {
  const google = 'https://generativelanguage.googleapis.com/v1beta/openai', aliyun = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  assert.ok(isGeminiVoice(google, 'gemini-live-1') && isGeminiVoice(google, 'gemini-3.1-flash-live-preview'))
  assert.ok(!isGeminiVoice(google, 'gemini-3.8-flash') && !isGeminiVoice(google, 'gemini-3.5-live-translate') && !isGeminiVoice('https://relay.example/v1', 'gemini-live-1'))
  assert.ok(isQwenRealtime(aliyun, 'qwen3.8-omni-flash-realtime') && !isQwenRealtime(aliyun, 'qwen3.8-omni-flash') && !isQwenRealtime(google, 'qwen3.8-omni-flash-realtime'))
  assert.deepEqual(['qwen3.8-omni-flash-realtime', 'qwen3.5-omni-plus-realtime', 'qwen3-omni-flash-realtime', 'qwen-omni-turbo-realtime'].map(qwenHasTools), [true, true, false, false])
})

/** Both services are to look the same from the mode. */
const services: ReadonlyArray<{ name: string; model: string; start: typeof startFakeGeminiVoice; link: (fake: FakeVoice, key: string, model: string, events: VoiceEvents) => VoiceLink }> = [
  { name: 'Gemini', model: 'gemini-live-1', start: startFakeGeminiVoice, link: (fake, key, model, events) => new GeminiVoice({ baseURL: fake.baseURL, key, model }, SETUP, events) },
  { name: 'Qwen', model: 'qwen3.8-omni-flash-realtime', start: startFakeQwenVoice, link: (fake, key, model, events) => new QwenVoice({ baseURL: fake.baseURL, key, model }, SETUP, events) },
]

for (const { name, model, start, link: connect } of services) {
  test(`${name}: speech is answered with words and a call, and the call's result brings a picture and the next answer`, async () => {
    const turns: FakeTurn[] = []
    const answers: FakeTurnAnswer[] = [{ heard: '打开背包', say: '好', call: { name: 'act', args: { commands: ['key b'] } } }, { say: '打开了' }]
    const fake = await start({ key: 'k', model, respond: turn => { turns.push(turn); return answers[turn.n] ?? {} } })
    const seen = recorder()
    const link = connect(fake, 'k', model, seen.handlers)
    try {
      await link.open()
      speak(link)
      await until(() => seen.calls.length === 1)
      assert.deepEqual(seen.calls[0]!.args, { commands: ['key b'] })
      assert.ok(!seen.events.includes('turnEnd'), 'it waits for the result, so its turn is not over')
      await link.result(seen.calls[0]!, 'key b → sent', false)
      await until(() => seen.events.includes('turnEnd'))
      assert.deepEqual(turns.map(t => [t.by, t.text]), [['speech', ''], ['result', 'key b → sent']])
      assert.deepEqual([...turns[1]!.picture!.subarray(0, 2)], [0xFF, 0xD8])
      assert.deepEqual(seen.events.filter(e => /^(heard|said|voice)/.test(e)).sort(), ['heard 打开背包', 'said 好', 'said 打开了', 'voice 4800', 'voice 4800'].sort())
      assert.ok(seen.events.some(e => e.startsWith('tokens ')))
      assert.equal(JSON.stringify(fake.setups[0]).includes('play'), true)
      assert.deepEqual(fake.problems, [])
    } finally { link.close(); await fake.close() }
  })

  test(`${name}: a wrong key or model is refused in words, and nothing is tried again`, async () => {
    const fake = await start({ key: 'k', model, respond: () => ({}) })
    try {
      await assert.rejects(connect(fake, 'wrong', model, recorder().handlers).open(), /不能用：.*key/i)
      await assert.rejects(connect(fake, 'k', model.replace(/\d/, '9'), recorder().handlers).open(), /不能用：/)
    } finally { await fake.close() }
  })

  test(`${name}: a connection that breaks is made again, and the talk goes on`, async () => {
    const fake = await start({ key: 'k', model, respond: () => ({ say: '在' }) })
    const seen = recorder()
    const link = connect(fake, 'k', model, seen.handlers)
    try {
      await link.open()
      fake.drop(1011, 'internal error')
      await until(() => seen.events.includes('open'))
      assert.deepEqual(seen.events, ['reconnecting', 'open'])
      speak(link)
      await until(() => seen.events.includes('turnEnd'))
      assert.ok(seen.events.includes('said 在'))
      assert.deepEqual([fake.setups.length, fake.problems], [2, []])
    } finally { link.close(); await fake.close() }
  })

  test(`${name}: closed while it connects again, it stays closed`, async () => {
    const fake = await start({ key: 'k', model, respond: () => ({}) })
    const seen = recorder()
    const link = connect(fake, 'k', model, seen.handlers)
    await link.open()
    fake.drop(1011)
    await until(() => seen.events.includes('reconnecting'))
    link.close()
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.deepEqual([seen.events, fake.setups.length], [['reconnecting'], 1])
    await fake.close()
  })
}

test('Gemini: speaking up calls off what it asked for, and the late result is not sent; a new connection goes on with the same talk', async () => {
  const fake = await startFakeGeminiVoice({ key: 'k', model: 'gemini-live-1', respond: turn => (turn.n === 0 ? { call: { name: 'act', args: {} } } : { say: '好' }) })
  const seen = recorder()
  const link = new GeminiVoice({ baseURL: fake.baseURL, key: 'k', model: 'gemini-live-1' }, SETUP, seen.handlers)
  try {
    await link.open()
    speak(link)
    await until(() => seen.calls.length === 1)
    speak(link)
    await until(() => seen.events.includes('cancelled 1'))
    await link.result(seen.calls[0]!, 'too late', false)
    await until(() => seen.events.includes('said 好'))
    assert.ok(!JSON.stringify(fake.received).includes('too late'))
    // The microphone goes to it as it is, silence included.
    assert.equal(fake.sound(), 4000)
    link.muted(true)
    link.picture(JPEG)
    await until(() => fake.received.some(m => m['realtimeInput']?.audioStreamEnd === true) && fake.received.some(m => m['realtimeInput']?.video !== undefined))
    // It says that it is about to end the connection: made anew at once, with the handle that goes on with the talk.
    fake.push({ goAway: { timeLeft: '10s' } })
    await until(() => seen.events.includes('open'))
    assert.deepEqual(fake.setups[1]!['sessionResumption'], { handle: 'handle-0' })
    assert.deepEqual(fake.problems, [])
  } finally { link.close(); await fake.close() }
})

test('Qwen: only speech is sent, with its beginning; speaking up ends its answer; a complaint of the service is told and not the end', async () => {
  let release: () => void = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  const fake = await startFakeQwenVoice({ key: 'k', model: 'qwen3.8-omni-flash-realtime', respond: async turn => { if (turn.n === 0) { await held; return { say: '第一句', call: { name: 'act', args: {} } } } return { say: '第二句' } } })
  const seen = recorder()
  const link = new QwenVoice({ baseURL: fake.baseURL, key: 'k', model: 'qwen3.8-omni-flash-realtime' }, SETUP, seen.handlers)
  try {
    await link.open()
    assert.equal(fake.setups[0]!['turn_detection'], null)
    for (const piece of fakeQuiet(8000)) link.audio(piece, undefined)
    link.picture(JPEG)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual([fake.sound(), fake.received.length], [0, 1], 'nobody speaks: nothing is sent')
    speak(link)
    await until(() => fake.received.some(m => m['type'] === 'response.create'))
    assert.ok(fake.sound() >= 1500 && fake.sound() <= 2000, `the sentence, a bit before and after it: ${fake.sound()} ms`)
    speak(link)
    await until(() => fake.received.some(m => m['type'] === 'response.cancel'))
    release()
    await until(() => seen.events.includes('said 第二句'))
    assert.ok(!seen.events.includes('said 第一句') && seen.calls.length === 0)
    fake.push({ type: 'error', error: { message: 'busy' } })
    await until(() => seen.events.includes('trouble 模型的服务报错：busy'))
    speak(link)
    await until(() => seen.events.filter(e => e === 'said 第二句').length === 2)
    assert.deepEqual(fake.problems, [])
  } finally { link.close(); await fake.close() }
})

test('Qwen: with its voice off it answers in text alone', async () => {
  const fake = await startFakeQwenVoice({ key: 'k', model: 'qwen3.8-omni-flash-realtime', respond: () => ({ say: '好' }) })
  const seen = recorder()
  const link = new QwenVoice({ baseURL: fake.baseURL, key: 'k', model: 'qwen3.8-omni-flash-realtime' }, { ...SETUP, speak: false }, seen.handlers)
  try {
    await link.open()
    speak(link)
    await until(() => seen.events.includes('turnEnd'))
    assert.deepEqual([fake.setups[0]!['modalities'], seen.events.filter(e => /^(voice|said)/.test(e))], [['text'], ['said 好']])
  } finally { link.close(); await fake.close() }
})
