/**
 * When somebody speaks into the microphone, from its loudness alone: for a
 * service that is told when the person has finished (qwen-voice.ts), and to
 * tell words said now from the end of an earlier sentence (mode.ts). The page
 * has already taken out echo and steady noise. What was said is the model's
 * business; a loud noise counts as speech here.
 */
export type SpeechChange = 'start' | 'end' | undefined

export interface SpeechGateOptions {
  /** Loud for this long: somebody speaks. @default 160 */
  readonly startMs?: number
  /** Quiet for this long: they have finished. @default 600 */
  readonly endMs?: number
  /** Longer than this is no sentence but a noise that stays: it ends, and counts as background from then on. @default 20000 */
  readonly maxMs?: number
}

/** Quieter than this is never speech (of 1). */
const LEAST = 0.01
const RATE = 16_000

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
  /** What the background sounds like: follows quiet down at once, louder only over seconds. */
  private floor = 0.004
  private loud = 0
  private quiet = 0
  private length = 0
  private on = false

  constructor(options: SpeechGateOptions = {}) {
    this.startMs = options.startMs ?? 160
    this.endMs = options.endMs ?? 600
    this.maxMs = options.maxMs ?? 20_000
  }

  get speaking(): boolean { return this.on }

  /** The next piece of sound, 16 kHz. */
  push(pcm: Int16Array): SpeechChange {
    const ms = pcm.length / RATE * 1000
    const level = loudness(pcm)
    const threshold = Math.max(LEAST, this.floor * 3.5)
    if (!this.on) {
      this.floor = level < this.floor ? this.floor * 0.7 + level * 0.3 : this.floor + (level - this.floor) * Math.min(1, ms / 5000)
      this.loud = level > threshold ? this.loud + ms : 0
      if (this.loud < this.startMs) return undefined
      this.on = true
      this.quiet = 0
      this.length = this.loud
      return 'start'
    }
    this.length += ms
    // A sentence fades: it takes less to go on than to begin.
    this.quiet = level > threshold * 0.6 ? 0 : this.quiet + ms
    const stays = this.length > this.maxMs
    if (this.quiet < this.endMs && !stays) return undefined
    if (stays) this.floor = level
    this.reset()
    return 'end'
  }

  reset(): void {
    this.on = false
    this.loud = this.quiet = this.length = 0
  }
}
