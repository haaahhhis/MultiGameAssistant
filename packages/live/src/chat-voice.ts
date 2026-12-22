/**
 * Talking to a model that hears and sees but is asked one request at a time
 * (gemini-3.8-flash, qwen3.8-omni-flash…), over the usual Chat Completions,
 * so relays do as well. Nothing is sent while nobody speaks: what the person
 * said goes to it as a recording once they have finished, with how the window
 * looks then; what it writes is run, and it is asked again with what came of
 * it, until it asks for nothing more.
 *
 * Slower than a model on an open connection by the time of a request, and it
 * has no voice: it writes what it says. It writes down what it heard, too,
 * and that is what the next requests tell it, not the recordings.
 */
import { LineSplitter, parseLine } from './lines.ts'
import { ACT, LEAVE, linesPrompt } from './mode-prompt.ts'
import { type ChatModel, LiveModelRefused, type LookKind, notUnderstood } from './model.ts'
import type { SpeechChange } from './speech.ts'
import type { VoiceCall, VoiceEvents, VoiceLink } from './voice.ts'

const RATE = 16_000
/** Pieces (of 80 ms) of the microphone kept back, so that a sentence's first sound is there when it is noticed. */
const BEFORE = 6
/** As much of what happened as it is told each time. */
const MAX_TALK = 40
/** A recording gets no longer than this: the end is what counts. */
const MAX_SOUND_MS = 60_000
const RETRY_MS = [800, 2500]

export interface ChatVoiceOptions {
  /** No answer for this long: asked again. @default 30000 */
  readonly answerMs?: number
  readonly retryMs?: readonly number[]
}

export class ChatVoice implements VoiceLink {
  readonly speaks = false
  private readonly model: ChatModel
  private readonly events: VoiceEvents
  private readonly answerMs: number
  private readonly retryMs: readonly number[]
  private readonly before: Buffer[] = []
  /** Said and not yet heard by the model: a sentence that goes on after a pause belongs together. */
  private sound: Buffer[] = []
  private speaking = false
  private readonly talk: string[] = []
  private asking: AbortController | undefined
  private waiting: string | undefined
  private calls = 0
  private takes: LookKind
  /** From the picture to its answer, seconds. */
  private delay = 4
  private over = false

  constructor(model: ChatModel, events: VoiceEvents, options: ChatVoiceOptions = {}) {
    this.model = model
    this.events = events
    this.answerMs = options.answerMs ?? 30_000
    this.retryMs = options.retryMs ?? RETRY_MS
    this.takes = model.takes
  }

  /** Whether it hears at all: many relays take a recording and leave it out without a word. */
  async open(): Promise<void> {
    let answer = ''
    const tokens = await this.model.ask({
      system: 'You check whether a recording arrives.', text: 'How many beeps are in the recording? Answer with the number only. If there is no recording, or you cannot hear it, answer: none',
      sound: wav([beeps(3)]), signal: AbortSignal.timeout(this.answerMs), onText: text => { answer += text },
    }).catch(error => { throw timedOut(error) ? new Error(`模型 ${this.model.name} ${this.answerMs / 1000} 秒没有回应`) : error })
    this.events.tokens(tokens)
    if (!/[1-9]/.test(answer)) throw new LiveModelRefused(`模型 ${this.model.name} 听不到声音：它自己不支持，或中转服务没有把声音传给它`)
  }

  audio(pcm: string, change: SpeechChange): void {
    if (this.over) return
    const piece = Buffer.from(pcm, 'base64')
    if (change === 'start') {
      this.speaking = true
      this.asking?.abort()
      this.events.interrupted()
      this.sound.push(...this.before.splice(0))
    }
    if (this.speaking) this.sound.push(piece)
    else { this.before.push(piece); if (this.before.length > BEFORE) this.before.shift() }
    if (change === 'end') this.spoken()
  }

  muted(muted: boolean): void {
    if (!muted) return
    this.before.length = 0
    this.spoken()
  }

  /** It is shown the window when it is asked. */
  picture(): void {}

  async result(call: VoiceCall, text: string, silent: boolean): Promise<void> {
    if (call.id !== this.waiting) return
    this.waiting = undefined
    this.tell(`You did:\n${text}`)
    if (!silent && !this.speaking) void this.ask()
  }

  close(): void {
    this.over = true
    this.asking?.abort()
  }

  private spoken(): void {
    if (!this.speaking) return
    this.speaking = false
    for (let ms = length(this.sound); ms > MAX_SOUND_MS; ms = length(this.sound)) this.sound.shift()
    void this.ask()
  }

  private tell(line: string): void {
    this.talk.push(line)
    if (this.talk.length > MAX_TALK) this.talk.shift()
  }

  private async ask(): Promise<void> {
    this.asking?.abort()
    const mine = this.asking = new AbortController()
    const current = (): boolean => !this.over && !mine.signal.aborted
    for (let tries = 0; ;) {
      const at = performance.now()
      const look = await this.events.look(this.takes)
      if (look === undefined || !current()) return
      const sound = this.sound
      const commands: string[] = []
      let leaves = false, said = false
      const line = (raw: string): void => {
        if (!current()) return
        const text = raw.trim()
        const [, word = '', rest = ''] = /^(heard|say|ask|fail|done|idle|leave)\b[:：]?\s*(.*)$/i.exec(text) ?? []
        switch (word.toLowerCase()) {
          case 'heard':
            if (this.sound === sound) this.sound = []
            if (/^[-–—.\s]*$/.test(rest)) this.tell('(A sound, no words for you.)')
            else { this.tell(`User: ${rest}`); this.events.heard(rest) }
            return
          case 'leave': leaves = true; return
          case 'idle': return
          case 'say': case 'ask': case 'done': case 'fail': speak(rest); return
          default:
        }
        let command = true
        try { command = parseLine(text) !== undefined } catch { /* one written wrong: running it says how */ }
        if (command) commands.push(text)
        // Words without the word before them are meant to be said.
        else if (/\p{L}/u.test(text) && !text.startsWith('```')) speak(text)
      }
      const speak = (text: string): void => {
        if (text === '') return
        this.tell(`You said: ${text}`)
        this.events.said(said ? ` ${text}` : text)
        said = true
      }
      const lines = new LineSplitter()
      try {
        const tokens = await this.model.ask({
          system: linesPrompt(this.delay), text: this.text(look.n, sound.length > 0), look, takes: this.takes, ...(sound.length === 0 ? {} : { sound: wav(sound) }),
          signal: AbortSignal.any([mine.signal, AbortSignal.timeout(this.answerMs)]), onText: text => lines.push(text).forEach(line),
        })
        lines.end().forEach(line)
        this.events.tokens(tokens)
        if (!current()) return
      } catch (error) {
        if (!current()) return
        // Some take pictures and sound but no video.
        if (this.takes !== 'newest' && notUnderstood(error)) { this.takes = 'newest'; continue }
        if (error instanceof LiveModelRefused) { this.over = true; this.events.ended(error); return }
        // What it has said and heard already is not to come twice.
        const wait = said || commands.length > 0 ? undefined : this.retryMs[tries++]
        if (wait === undefined) {
          this.sound = []
          this.events.trouble(timedOut(error) ? `模型 ${this.answerMs / 1000} 秒没有回应，请再说一遍` : `${error instanceof Error ? error.message : String(error)}。请再说一遍`)
          this.events.turnEnd()
          return
        }
        await new Promise(resolve => setTimeout(resolve, wait))
        if (!current()) return
        continue
      }
      this.delay = this.delay * 0.7 + (performance.now() - at) / 1000 * 0.3
      // It did not write down what it heard: heard all the same.
      if (this.sound === sound) this.sound = []
      if (leaves) { this.events.call({ id: this.next(), name: LEAVE, args: {} }); return }
      if (commands.length === 0) { this.events.turnEnd(); return }
      this.events.call({ id: this.waiting = this.next(), name: ACT, args: { picture: look.n, commands } })
      return
    }
  }

  private next(): string { return `line-${++this.calls}` }

  private text(n: number, recorded: boolean): string {
    return [
      this.talk.length === 0 ? 'Nothing has happened so far.' : `What happened so far, oldest first:\n${this.talk.join('\n')}`,
      recorded ? 'The recording is what was said just now: begin with heard.' : 'Nobody has spoken since. This is how the window looks after your last commands.',
      `The newest picture is #${n}.`,
    ].join('\n\n')
  }
}

const timedOut = (error: unknown): boolean => error instanceof Error && error.name === 'TimeoutError'
const length = (pieces: readonly Buffer[]): number => pieces.reduce((sum, piece) => sum + piece.length, 0) / 2 / RATE * 1000

/** 16-bit samples, 16 kHz, as a WAV file in base64. */
function wav(pieces: readonly Buffer[]): string {
  const pcm = Buffer.concat(pieces)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8, 'latin1')
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22)
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34)
  head.write('data', 36, 'latin1'); head.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([head, pcm]).toString('base64')
}

/** So many tones, 250 ms each with as much quiet between them. */
function beeps(count: number): Buffer {
  const step = RATE / 4
  const pcm = Buffer.alloc((count * 2 + 1) * step * 2)
  for (let beep = 0; beep < count; beep++) for (let i = 0; i < step; i++) pcm.writeInt16LE(Math.round(Math.sin(i / RATE * 2 * Math.PI * 660) * 9000), ((beep * 2 + 1) * step + i) * 2)
  return pcm
}
