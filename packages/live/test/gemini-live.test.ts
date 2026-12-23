import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { startFakeGeminiLive, type FakeLiveAnswer, type FakeLivePicture } from '@adg/test-kit'
import { checkModel, fly, GeminiLiveModel, isGeminiLive, LiveModelRefused, type Device, type Look, type LookKind } from '../src/index.ts'

const look = (still: string, at = 1000): Look => ({ at, from: 0, frames: 1, width: 768, height: 432, video: '', earlier: [], still: Buffer.from(still).toString('base64') })

/** A device whose pictures are numbered, a second apart. */
function device() {
  const log: string[] = []
  const kinds: LookKind[] = []
  let n = 0
  const it: Device = {
    look: async kind => { kinds.push(kind); return look(`picture ${n}`, 5000 + 1000 * n++) },
    track: async (_at, x, y) => ({ found: true, x, y }),
    state: async () => ({ now: 0, fault: null, taken: null }),
    click: async (x, y) => { log.push(`click ${x} ${y}`) },
    drag: async () => {}, scroll: async () => {}, move: async () => {},
    keyDown: async keys => { log.push(`down ${keys.join('+')}`) }, keyUp: async () => {},
  }
  return { it, log, kinds }
}

async function fake(t: TestContext, respond: (picture: FakeLivePicture) => FakeLiveAnswer) {
  const server = await startFakeGeminiLive({ key: 'k&1', model: 'gemini-live-1', respond })
  const models: GeminiLiveModel[] = []
  t.after(async () => { for (const m of models) m.close(); await server.close() })
  return { server, model: (over: { key?: string; model?: string; connectMs?: number } = {}) => { const m = new GeminiLiveModel({ baseURL: server.baseURL, key: 'k&1', model: 'gemini-live-1', ...over }); models.push(m); return m } }
}
const run = (d: Device, model: GeminiLiveModel, over: Partial<Parameters<typeof fly>[0]> = {}) =>
  fly({ device: d, model, goal: '点红色的圆', seconds: 5, signal: new AbortController().signal, settleMs: 1, ...over })

test('which models go over a Live connection: those named live on Google’s own address', () => {
  const google = 'https://generativelanguage.googleapis.com/v1beta/openai'
  for (const model of ['gemini-live-1', 'gemini-4-live', 'models/gemini-3.8-live', 'gemini-3.1-flash-live-preview']) assert.ok(isGeminiLive(`${google}/`, model), model)
  for (const model of ['gemini-3.8-flash', 'gemini-4-argon', 'olive-1', 'gemini-alive']) assert.ok(!isGeminiLive(google, model), model)
  // A relay's Chat Completions address has no Live API beside it.
  assert.ok(!isGeminiLive('https://relay.example/v1', 'gemini-live-1'))
})

test('a control on one open connection: each next picture comes in the result of the call before', async t => {
  const answers: FakeLiveAnswer[] = [['click 500 500', 'key a'], ['idle'], ['done 点到了']]
  const { server, model } = await fake(t, p => answers[p.n]!)
  const d = device()
  const flight = await run(d.it, model({ model: 'models/gemini-live-1' }))
  assert.equal(flight.outcome, 'done')
  assert.equal(flight.text, '点到了')
  assert.deepEqual(d.log, ['click 384 216', 'down 65'])
  assert.deepEqual([flight.looks, flight.actions, flight.tokens], [3, 2, { input: 900, output: 30 }])
  assert.deepEqual(server.problems, [])
  assert.deepEqual(server.pictures.map(p => [p.by, p.connection, p.jpeg.toString()]), [['turn', 0, 'picture 0'], ['result', 0, 'picture 1'], ['result', 0, 'picture 2']])
  assert.match(server.pictures[0]!.text, /taken at 0\.0 s.*1\.5 s later\.\nYour last commands, oldest first: none yet/s)
  assert.match(server.pictures[1]!.text, /taken at 1\.0 s.*click 500 500 \| key a/s)
  // The goal is said once, and no video is made that nobody looks at.
  assert.equal(server.setups.length, 1)
  assert.match(server.setups[0]!.systemInstruction.parts[0].text, /点红色的圆$/)
  assert.doesNotMatch(server.pictures[1]!.text, /点红色的圆/)
  assert.ok(d.kinds.every(kind => kind === 'newest'))
  const [tool] = server.setups[0]!.tools[0].functionDeclarations
  assert.deepEqual([tool.name, tool.behavior], ['act', 'BLOCKING'])
  assert.ok(server.setups[0]!.contextWindowCompression.slidingWindow)
})

test('closing it closes the connection', async t => {
  const { server, model } = await fake(t, () => ['idle'])
  const m = model()
  await m.ask({ system: 's', text: 't', look: look('x'), signal: AbortSignal.timeout(5000), onText: () => {} })
  assert.equal(server.open(), 1)
  m.close()
  for (let i = 0; server.open() > 0 && i < 100; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(server.open(), 0)
})

test('an answer that does not come, a turn without a call and a lost connection each start a new one, and the control goes on', async t => {
  const answers: FakeLiveAnswer[] = ['silent', ['click 0 0'], 'speak', ['click 1000 1000'], { close: 1011, reason: 'Internal error encountered.' }, ['done 好了']]
  const { server, model } = await fake(t, p => answers[p.n]!)
  const d = device()
  const flight = await run(d.it, model(), { stallMs: 200 })
  assert.equal(flight.outcome, 'done')
  assert.deepEqual(d.log, ['click 0 0', 'click 768 432'])
  assert.deepEqual(server.pictures.map(p => p.connection), [0, 1, 1, 2, 2, 3])
  assert.deepEqual(server.problems, [])
  const recent = flight.recent.join('\n')
  assert.match(recent, /没有回应/)
  assert.match(recent, /没有返回操作/)
  assert.match(recent, /断了（1011）：Internal error/)
  // The new connection is told what was done on the old one.
  assert.match(server.pictures[3]!.text, /click 0 0/)
})

test('a wrong key or model ends it at once with the reason, never with the key', async t => {
  const { server, model } = await fake(t, () => ['idle'])
  for (const [over, why] of [[{ key: 'SECRET' }, /API key not valid/], [{ model: 'gemini-9-live' }, /gemini-9-live is not found/]] as const) {
    const flight = await run(device().it, model(over))
    assert.equal(flight.outcome, 'error')
    assert.equal(flight.looks, 1)
    assert.match(flight.text, why)
    assert.doesNotMatch(JSON.stringify(flight), /SECRET/)
  }
  assert.equal(server.setups.length, 0)
})

test('no way to the service: said after the time to connect, or tried three times when it is refused', async t => {
  const { createServer } = await import('node:net')
  const mute = createServer(() => {})
  await new Promise<void>(resolve => mute.listen(0, '127.0.0.1', resolve))
  t.after(() => mute.close())
  const port = (mute.address() as { port: number }).port
  const slow = new GeminiLiveModel({ baseURL: `http://127.0.0.1:${port}/v1beta/openai`, key: 'k', model: 'gemini-live-1', connectMs: 100 })
  await assert.rejects(slow.ask({ system: 's', text: 't', look: look('x'), signal: AbortSignal.timeout(5000), onText: () => {} }), (e: Error) => e instanceof LiveModelRefused && /没有连上.*检查网络或代理/.test(e.message))
  const gone = new GeminiLiveModel({ baseURL: 'http://127.0.0.1:1/v1beta/openai', key: 'k', model: 'gemini-live-1' })
  const flight = await run(device().it, gone)
  assert.match(flight.text, /连续 3 次.*连不上 127\.0\.0\.1:1/)
})

test('the model check on a connection: every new picture is read, or only the first', async t => {
  const { server, model } = await fake(t, p => [`done ${p.jpeg.toString()}`])
  const sample = async (labels: readonly string[], kind: LookKind) => { assert.deepEqual([labels.length, kind], [1, 'newest']); return look(labels[0]!) }
  const good = await checkModel(model(), sample, AbortSignal.timeout(5000))
  assert.deepEqual([good.ok, good.seen, good.total], [true, 3, 3])
  assert.match(good.text, /3 张测试图都看对了/)
  assert.deepEqual(server.pictures.map(p => p.by), ['turn', 'result', 'result'])
  const stuck = await fake(t, () => ['done 11'])
  const bad = await checkModel(stuck.model(), sample, AbortSignal.timeout(5000), ['11', '22', '33'])
  assert.deepEqual([bad.ok, bad.seen], [false, 1])
  assert.match(bad.text, /只看对了 1 张/)
})
