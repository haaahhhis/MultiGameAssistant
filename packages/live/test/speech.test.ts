import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { SpeechGate } from '../src/index.ts'

const RATE = 16_000, PIECE = 1280
type Sound = (i: number) => number

/** Like a voice: a pitch that glides, with its overtones, in syllables. As loud as `level` (of 1). */
const voice = (level: number): Sound => {
  let phase = 0
  return i => {
    phase += 2 * Math.PI * (150 + 30 * Math.sin(i / RATE * 5)) / RATE
    const syllable = Math.max(0, Math.sin(i / RATE * 2 * Math.PI * 2.2)) ** 0.5
    let v = 0
    for (let k = 1; k <= 12; k++) v += Math.sin(phase * k) / k
    return v * syllable * level * 1.2
  }
}
const hiss = (level: number): Sound => { let seed = 7; return () => { seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF; return (seed / 0x7FFFFFFF * 2 - 1) * level * 1.73 } }
const hum = (level: number): Sound => i => Math.sin(i / RATE * 2 * Math.PI * 50) * level * 1.41
/** Notes, four a second. */
const music = (level: number): Sound => i => { const n = Math.floor(i / 4000); return Math.sin(i / RATE * 2 * Math.PI * (200 + (n * 97 % 7) * 60)) * Math.exp(-(i % 4000) / 6000) * level * 1.8 }
const nothing: Sound = () => 0

/** Two seconds in which it is not on yet, then two sentences of two seconds, each with three seconds after it. */
function talk(speech: Sound, behind: Sound, options: { late?: number; from?: number } = {}): Array<[string, number]> {
  const gate = new SpeechGate(), events: Array<[string, number]> = []
  for (let at = 0; at < RATE * 12; at += PIECE) {
    const pcm = Int16Array.from({ length: PIECE }, (_, k) => {
      const i = at + k, t = i / RATE
      const speaks = (t >= 2 && t < 4) || (t >= 7 && t < 9)
      const v = (speaks ? speech(i) : 0) + (t < (options.late ?? 0) || t < (options.from ?? 0) ? 0 : behind(i))
      return Math.max(-1, Math.min(1, v)) * 32767
    })
    const change = gate.push(pcm, at < RATE * 1.6)
    if (change !== undefined) events.push([change, (at + PIECE) / RATE])
  }
  return events
}

/** Each sentence is heard from its beginning, and is over within a second and a half after it. */
function assertHeard(events: ReadonlyArray<[string, number]>, what: string): void {
  assert.deepEqual(events.map(([change]) => change), ['start', 'end', 'start', 'end'], `${what}: ${JSON.stringify(events)}`)
  for (const [k, [from, to]] of [[2, 4], [7, 9]].entries()) {
    assert.ok(events[k * 2]![1] - from! < 0.6, `${what}: begins late, ${JSON.stringify(events)}`)
    assert.ok(events[k * 2 + 1]![1] - to! < 1.5 && events[k * 2 + 1]![1] > to! - 0.3, `${what}: ends wrong, ${JSON.stringify(events)}`)
  }
}

test('a sentence ends when the person stops, whatever the microphone and the room sound like', () => {
  for (const level of [0.006, 0.03, 0.12]) {
    assertHeard(talk(voice(level), nothing), `voice ${level}, silence`)
    for (const part of [0.05, 0.15, 0.3]) {
      assertHeard(talk(voice(level), hiss(level * part)), `voice ${level}, hiss ${part}`)
      assertHeard(talk(voice(level), hum(level * part * 2)), `voice ${level}, hum ${part}`)
      assertHeard(talk(voice(level), hiss(level * part), { late: 0.7 }), `voice ${level}, hiss ${part}, a microphone that starts with nothing`)
    }
    for (const part of [0.05, 0.15]) assertHeard(talk(voice(level), music(level * part)), `voice ${level}, music ${part}`)
  }
})

test('what is no voice is nobody speaking, and music that sets in is background after a while', () => {
  assert.deepEqual(talk(nothing, hiss(0.03)), [])
  assert.deepEqual(talk(nothing, hum(0.05)), [])
  // It was quiet when it was turned on; the noise comes later.
  assert.deepEqual(talk(nothing, hiss(0.03), { from: 5 }), [])
  const gate = new SpeechGate({ maxMs: 5000 }), events: string[] = []
  const sound = music(0.05), speech = voice(0.3)
  const push = (from: number, to: number, what: Sound): void => {
    for (let at = from * RATE; at < to * RATE; at += PIECE) {
      const change = gate.push(Int16Array.from({ length: PIECE }, (_, k) => Math.max(-1, Math.min(1, what(at + k))) * 32767))
      if (change !== undefined) events.push(change)
    }
  }
  push(0, 20, sound)
  assert.deepEqual(events, ['start', 'end'])
  // Somebody louder than it is still heard, and their end too.
  push(20, 22, i => sound(i) + speech(i))
  push(22, 25, sound)
  assert.deepEqual(events, ['start', 'end', 'start', 'end'])
})

test('it knows how loud somebody speaks, not how loud their pauses are', () => {
  const gate = new SpeechGate()
  assert.equal(gate.voice, 0)
  const speech = voice(0.02), noise = hiss(0.002)
  for (let at = 0; at < RATE * 6; at += PIECE) gate.push(Int16Array.from({ length: PIECE }, (_, k) => ((at < RATE * 2 ? speech(at + k) : 0) + noise(at + k)) * 32767))
  assert.ok(!gate.speaking && gate.voice > 0.012 && gate.voice < 0.05, String(gate.voice))
})
