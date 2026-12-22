/**
 * When somebody speaks into the microphone: for a model that is told when the
 * person has finished (qwen-voice.ts, chat-voice.ts), and to tell words said
 * now from the end of an earlier sentence (mode.ts). What was said is the
 * model's business.
 *
 * Loudness alone cannot tell: a microphone hisses, and some turn the hiss up
 * as soon as somebody pauses, so "quiet" never comes. What counts is a voice: sound
 * that repeats itself 80 to 400 times a second, above the background. Two things are learned of that: its quietest moments,
 * all the time (somebody who speaks leaves gaps), and how loud it gets while
 * nobody speaks, for a game's music repeats itself too. Once somebody speaks,
 * only sound about as loud as they are goes on with it.
 */
export type SpeechChange = 'start' | 'end' | undefined

export interface SpeechGateOptions {
  /** This much voice within a moment: somebody speaks. @default 160 */
  readonly startMs?: number
  /** None for this long: they have finished. @default 600 */
  readonly endMs?: number
  /** Longer than this is music or a game's voices: it ends, and as loud as this is background from then on. @default 15000 */
  readonly maxMs?: number
}

const RATE = 16_000
/** Looked at in steps of 20 ms. */
const STEP = RATE / 50
const STEP_MS = 20
/** The start is looked for in this many steps. */
const NEAR = 16
/** Quieter than this is never speech (of 1). */
const LEAST = 0.0015
/** Exact silence comes from a microphone that is not running yet: it says nothing about the room. */
const NOTHING = 0.0002
/** The background is the quietest moment of the last two seconds, kept in blocks of 400 ms. */
const BLOCK_STEPS = 20
const BLOCKS = 5
/** Until something was heard of the room: a quiet one. */
const ROOM = 0.002
/** A voice is this much above the background; sound without pitch (a whisper) much more. */
const ABOVE = 1.6
const FAR_ABOVE = 8
/** And this much above what the background gets up to: to begin, and to go on. */
const OVER = 1.5
const STILL_OVER = 1.15
/** What it gets up to in a second, of the last five the quietest: a noise now and then is not the background. */
const SECOND_STEPS = 50
const SECONDS = 5
/** Once somebody speaks: no less than this part of how loud they get. */
const PART = 0.18
/** How much a sound has to repeat itself to be a voice (of 1). */
const REPEATS = 0.6

/** For the pitch, every fourth sample is enough. */
const EVERY = 4
const LOW = RATE / EVERY / 400
const HIGH = RATE / EVERY / 80
const WINDOW = 160
const KEPT = WINDOW + HIGH + 1

/** Loudness of 16-bit samples, 0–1 (root mean square). */
export function loudness(pcm: Int16Array): number {
  let sum = 0
  for (const sample of pcm) sum += sample * sample
  return pcm.length === 0 ? 0 : Math.sqrt(sum / pcm.length) / 32768
}

export class SpeechGate {
  private readonly startMs: number
  private readonly endMs: number
  private readonly maxMs: number

  /** Two high-pass filters after each other, at 120 Hz: hum and rumble are not heard. */
  private readonly pass = [{ x: 0, y: 0 }, { x: 0, y: 0 }]
  /** The last 50 ms at 4 kHz, oldest first. */
  private readonly wave = new Float64Array(KEPT)
  /** The loudness of the last four steps: single ones jump. */
  private readonly levels = [0, 0, 0, 0]
  private readonly blocks: number[] = Array<number>(BLOCKS).fill(ROOM)
  private block = Infinity
  private steps = 0
  /** How loud each of the last seconds got: while nobody spoke, and since somebody does. */
  private tops: number[] = []
  private since: number[] = []
  private top = 0
  private topSteps = 0

  private near: boolean[] = []
  private on = false
  private peak = 0
  private loudest = 0
  private quiet = 0
  private length = 0

  constructor(options: SpeechGateOptions = {}) {
    this.startMs = options.startMs ?? 160
    this.endMs = options.endMs ?? 600
    this.maxMs = options.maxMs ?? 15_000
  }

  get speaking(): boolean { return this.on }
  /** How loud the person speaks (0–1), as far as they have been heard. */
  get voice(): number { return this.loudest }

  /** The next piece of sound, 16 kHz. `listen`: nobody is to be heard yet, only the background. */
  push(pcm: Int16Array, listen = false): SpeechChange {
    let change: SpeechChange
    for (let from = 0; from < pcm.length; from += STEP) change = this.step(pcm.subarray(from, from + STEP), listen) ?? change
    return change
  }

  reset(): void {
    this.on = false
    this.near = []
    this.since = []
    this.peak = this.quiet = this.length = this.top = this.topSteps = 0
  }

  private step(pcm: Int16Array, listen: boolean): SpeechChange {
    this.levels.shift()
    this.levels.push(this.take(pcm))
    const level = Math.sqrt(this.levels.reduce((sum, l) => sum + l * l, 0) / this.levels.length)
    const repeats = level > LEAST && this.repeats()
    const room = this.learn(level, repeats)
    if (listen) return undefined
    const behind = this.tops.length === 0 ? 0 : Math.min(...this.tops)
    const above = level > LEAST && level > behind * (this.on ? STILL_OVER : OVER)
    const voice = above && (level > room * FAR_ABOVE && this.steps > BLOCK_STEPS * BLOCKS || (level > room * ABOVE && repeats))

    if (!this.on) {
      this.near.push(voice)
      if (this.near.length > NEAR) this.near.shift()
      if (!voice || this.near.filter(v => v).length * STEP_MS < this.startMs) return undefined
      this.reset()
      this.on = true
      this.peak = level
      // Not from the first sound alone, which is quieter than what follows.
      this.loudest = Math.max(level, this.loudest * 0.5)
      return 'start'
    }
    this.length += STEP_MS
    this.peak = Math.max(level, this.peak * 0.999)
    this.loudest = Math.max(level, this.loudest)
    this.quiet = voice && level > this.peak * PART ? 0 : this.quiet + STEP_MS
    const stays = this.length >= this.maxMs
    if (this.quiet < this.endMs && !stays) return undefined
    if (stays) this.tops = this.since
    this.reset()
    return 'end'
  }

  /** The filtered sound goes into `wave`. @returns its loudness. */
  private take(pcm: Int16Array): number {
    const kept = Math.floor(pcm.length / EVERY)
    this.wave.copyWithin(0, kept)
    let sum = 0, part = 0
    for (let i = 0; i < pcm.length; i++) {
      let v = pcm[i]! / 32768
      for (const filter of this.pass) {
        const y = 0.955 * (filter.y + v - filter.x)
        filter.x = v
        v = filter.y = y
      }
      sum += v * v
      part += v
      if (i % EVERY === EVERY - 1) { this.wave[KEPT - kept + (i - EVERY + 1) / EVERY] = part / EVERY; part = 0 }
    }
    return pcm.length === 0 ? 0 : Math.sqrt(sum / pcm.length)
  }

  /** @returns how loud the background is at its quietest. */
  private learn(level: number, repeats: boolean): number {
    if (level > NOTHING) {
      this.block = Math.min(this.block, level)
      if (++this.steps % BLOCK_STEPS === 0) {
        this.blocks.shift()
        this.blocks.push(this.block)
        this.block = Infinity
      }
      // Only what could be taken for a voice: hiss never is.
      if (repeats) this.top = Math.max(this.top, level)
      if (++this.topSteps === SECOND_STEPS) {
        const seconds = this.on ? this.since : this.tops
        seconds.push(this.top)
        if (seconds.length > SECONDS) seconds.shift()
        this.top = this.topSteps = 0
      }
    }
    return Math.min(this.block, ...this.blocks)
  }

  /** Whether the sound repeats itself as a voice does. */
  private repeats(): boolean {
    const { wave } = this
    const at = (lag: number): number => {
      let both = 0, now = 0, then = 0
      for (let i = KEPT - WINDOW; i < KEPT; i++) {
        const a = wave[i]!, b = wave[i - lag]!
        both += a * b
        now += a * a
        then += b * b
      }
      return both / Math.sqrt(now * then || 1)
    }
    // A top between two lower ones: slow sounds are much like themselves a moment ago, but do not come back.
    let before = at(LOW - 1), here = at(LOW)
    for (let lag = LOW; lag < HIGH; lag++) {
      const after = at(lag + 1)
      if (here > REPEATS && here >= before && here >= after) return true
      before = here
      here = after
    }
    return false
  }
}
