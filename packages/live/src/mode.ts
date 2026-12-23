/**
 * The live mode (实时模式): the person talks, one model hears them, sees the
 * window and plays it, for as long as the mode is on. The agents' control
 * (pilot.ts) has a goal and a time limit and asks for a look at a time; here
 * the model is on an open connection all the time (voice.ts) and calls `act`
 * when it wants something done.
 *
 * Who has the say:
 * - Speaking up stops what is being done, and lets go of every key.
 * - So does taking the mouse, or going to another window; the model then has
 *   to wait until it is spoken to again, and only then takes control back.
 * - The model may see a picture that is a second old: each has its number in
 *   the corner, a call says which one it means, and a click is followed from
 *   there to where the thing is now (hands.ts).
 */
import { hands, type Seen } from './hands.ts'
import type { Device, LiveHelper } from './helper.ts'
import { parseLine, type Command } from './lines.ts'
import { ACT, LEAVE, MODE_PROMPT } from './mode-prompt.ts'
import type { Look, LookKind, Tokens } from './model.ts'
import { SpeechGate } from './speech.ts'
import type { VoiceCall, VoiceEvents, VoiceLink, VoiceSetup, VoiceTool } from './voice.ts'
import type { LiveModeEntry, LiveModePhase } from '@adg/protocol'

export type ModeDevice = Device & Pick<LiveHelper, 'again'>

export interface LiveModeOptions {
  readonly device: ModeDevice
  /** Bring the window to the front and start recording it: once the model is there, so that a refusal is read where the mode was turned on. */
  readonly begin: () => Promise<void>
  readonly connect: (setup: VoiceSetup, events: VoiceEvents) => VoiceLink
  readonly speak: boolean
  /** Something in `snapshot()` is new. */
  readonly onChange: () => void
  /** A piece of the model's voice; null: stop playing what is left of it. */
  readonly onVoice: (pcm: string | null) => void
  /** What a model without a voice says: to be read out. */
  readonly onSay: (text: string) => void
  /** An answer of the model took this much. */
  readonly onTokens: (used: Tokens) => void
  /** It is over; `why` unless `stop` was called. Everything is let go of by then. */
  readonly onEnd: (why: string | undefined) => void
  /** Nobody spoke and nothing was done for this long: it turns itself off, as the microphone costs all the while. @default 600000 */
  readonly idleMs?: number
  /** @default 1000 */
  readonly pictureMs?: number
  /** After its commands the model gets a picture this much later, so that it sees what they did. @default 250 */
  readonly settleMs?: number
}

const MAX_LINES = 8
/** One call's commands may take this long; then the model looks again. */
const MAX_ACT_MS = 8000
/** Pictures go at full pace this long after anything happened, else only every few seconds. */
const LIVELY_MS = 10_000
const CALM_EVERY = 5
const STATE_EVERY_MS = 300
const KEEP_LOG = 60
/** It is said to be thinking for no longer than this: a sound that was not meant for it may get no answer at all. */
const THINK_MS = 30_000
/** The microphone comes as it is. A quiet voice is made this loud for the model (of 1), up to so many times: by how loud the person speaks, so that the noise in their pauses stays where it is. */
const VOICE = 0.1
const MAX_GAIN = 10
/** Said while nothing is being done: a key it keeps down is let go of at once, before the model has answered. */
const STOP = /停|别动|住手|松开|\bstop\b/i

const SPOKE = 'Stopped: somebody spoke. If the user told you something, do that now. If it was not meant for you, go on with what you were doing.'

const TOOLS: readonly VoiceTool[] = [
  {
    name: ACT,
    description: 'Send inputs to the window. The result says what became of each and brings a new picture.',
    parameters: {
      type: 'object',
      properties: {
        picture: { type: 'integer', description: 'The number in the corner of the picture the places are in' },
        commands: { type: 'array', items: { type: 'string' }, description: 'One command line each, in the order to run them, at most 5' },
      },
      required: ['picture', 'commands'],
    },
  },
  { name: LEAVE, description: 'Turn this mode off, when the user says that they want to leave it or turn it off.', parameters: { type: 'object', properties: {} } },
]

/** Names of the keys people would not know by their code. */
const KEY_NAMES: Readonly<Record<number, string>> = {
  0x10: 'Shift', 0x11: 'Ctrl', 0x12: 'Alt', 0x0D: '回车', 0x1B: 'Esc', 0x09: 'Tab', 0x08: '退格', 0x2E: 'Delete', 0x2D: 'Insert', 0x20: '空格', 0x26: '↑', 0x28: '↓', 0x25: '←', 0x27: '→',
  0x24: 'Home', 0x23: 'End', 0x21: 'PageUp', 0x22: 'PageDown', 0xBD: '-', 0xBB: '=', 0xDB: '[', 0xDD: ']', 0xBA: ';', 0xDE: "'", 0xBC: ',', 0xBE: '.', 0xBF: '/', 0xC0: '`',
}
const keysText = (keys: readonly number[]): string => keys.map(k => KEY_NAMES[k] ?? (k >= 0x70 && k <= 0x7B ? `F${k - 0x6F}` : String.fromCharCode(k))).join('+')
const placeText = (x: number, y: number): string => `（${Math.round(x / 10)}%，${Math.round(y / 10)}%）`

/** A command as people read it; undefined for one that does nothing. */
export function commandText(command: Command): string | undefined {
  switch (command.op) {
    case 'click': return `${command.right ? '右键点' : command.times > 1 ? '双击' : '点击'}${placeText(command.x, command.y)}`
    case 'drag': return `从${placeText(command.x1, command.y1)}拖到${placeText(command.x2, command.y2)}`
    case 'scroll': return command.amount > 0 ? '向下滚动' : '向上滚动'
    case 'key': return `按 ${keysText(command.keys)}`
    case 'hold': return `按住 ${keysText(command.keys)} ${Math.round(command.ms / 100) / 10} 秒`
    case 'down': return `按住 ${keysText(command.keys)} 不放`
    case 'up': return `松开 ${keysText(command.keys)}`
    case 'turn': return '转动视角'
    default: return undefined
  }
}

export interface ModeSnapshot {
  readonly phase: LiveModePhase
  readonly muted: boolean
  readonly tokens: { readonly input: number; readonly output: number }
  readonly log: LiveModeEntry[]
}

export class LiveMode {
  private readonly options: LiveModeOptions
  private readonly link: VoiceLink
  private readonly run: ReturnType<typeof hands>
  private readonly gate = new SpeechGate()
  private readonly timers: NodeJS.Timeout[] = []
  private readonly log: LiveModeEntry[] = []
  private readonly tokens = { input: 0, output: 0 }
  private entry = 0
  /** What each of the two is saying, while they are: more of it goes to the same entry. */
  private readonly saying: { heard?: LiveModeEntry | undefined; said?: LiveModeEntry | undefined } = {}

  private connected = false
  private reconnecting = false
  private isMuted = false
  private over = false
  private finished: Promise<void> | undefined

  private number = 0
  private readonly seen = new Map<number, Seen>()
  private picturing = false
  private ticks = 0
  /** Something was heard or done, a noise included; and: somebody spoke with the model, or it did something. */
  private livelyAt = Date.now()
  private usedAt = Date.now()

  /** The inputs being sent now. */
  private batch: { readonly stop: AbortController; readonly began: number } | undefined
  /** Calls wait for each other. */
  private queue: Promise<void> = Promise.resolve()
  /** Goes up when what was asked for no longer holds: calls from before are not run. */
  private epoch = 0
  private readonly cancelled = new Set<string>()
  /** Since the model was last spoken to: it has sent inputs, and the person has taken over since. */
  private acted = false
  private yielded = false
  /** Since when its answer is waited for. */
  private thinking: number | undefined
  private speechAt = 0
  private checking = false

  constructor(options: LiveModeOptions) {
    this.options = options
    this.run = hands(options.device, ms => this.sleep(ms))
    this.link = options.connect({ instructions: MODE_PROMPT, tools: TOOLS, speak: options.speak }, {
      picture: async () => (await this.look())?.still,
      look: kind => this.look(kind, false),
      voice: pcm => { this.think(false); this.used(); if (options.speak && !this.over) options.onVoice(pcm) },
      said: text => { this.think(false); this.write('said', text); if (options.speak && !this.link.speaks && !this.over) options.onSay(text) },
      heard: text => this.heard(text),
      interrupted: () => this.interrupted(),
      call: call => this.call(call),
      cancelled: ids => { for (const id of ids) this.cancelled.add(id); this.halt() },
      turnEnd: () => { this.think(false); this.saying.heard = this.saying.said = undefined; this.acted = this.yielded = false },
      tokens: used => { this.tokens.input += used.input; this.tokens.output += used.output; options.onTokens(used); this.changed() },
      trouble: text => { this.think(false); this.write('note', text) },
      connection: state => {
        this.reconnecting = state === 'reconnecting'
        if (this.reconnecting) this.interrupted()
        this.changed()
      },
      ended: error => void this.end(error.message),
    })
  }

  /** @throws Error in people's words; everything is let go of then. */
  async start(): Promise<void> {
    try {
      await this.link.open()
      if (!this.over) await this.options.begin()
    } catch (error) {
      this.over = true
      await this.letGo()
      throw error
    }
    if (this.over) throw new Error('已经关掉')
    this.connected = true
    this.used()
    this.timers.push(
      setInterval(() => void this.tick(), this.options.pictureMs ?? 1000),
      setInterval(() => this.check(), STATE_EVERY_MS),
    )
    this.changed()
  }

  stop(): Promise<void> { return this.end(undefined) }

  snapshot(): ModeSnapshot {
    const phase = this.over ? 'off' : !this.connected ? 'starting' : this.reconnecting ? 'reconnecting' : this.batch !== undefined ? 'acting' : this.gate.speaking ? 'hearing' : this.thinking !== undefined ? 'thinking' : 'listening'
    return { phase, muted: this.isMuted, tokens: { ...this.tokens }, log: this.log.map(entry => ({ ...entry })) }
  }

  /** A piece of the microphone: 16-bit PCM, 16 kHz, base64. */
  audio(data: string): void {
    if (this.over || this.isMuted) return
    const bytes = Buffer.from(data, 'base64')
    const pcm = new Int16Array(bytes.length >> 1)
    for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2)
    // While it connects, it learns what the room and the game sound like.
    const change = this.gate.push(pcm, !this.connected)
    if (!this.connected) return
    if (change === 'start') {
      this.speechAt = this.livelyAt = Date.now()
      this.saying.heard = undefined
      // So that it sees what they are talking about.
      void this.tick(true)
    }
    const gain = this.gate.voice === 0 ? 1 : Math.min(MAX_GAIN, VOICE / this.gate.voice)
    if (gain > 1.1) for (let i = 0; i < pcm.length; i++) bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i]! * gain))), i * 2)
    this.link.audio(gain > 1.1 ? bytes.toString('base64') : data, change)
    if (change !== undefined) this.think(change === 'end')
  }

  mute(muted: boolean): void {
    if (this.over || muted === this.isMuted) return
    this.isMuted = muted
    const cut = muted && this.gate.speaking
    this.gate.reset()
    this.link.muted(muted)
    this.think(cut)
  }

  private changed(): void { this.options.onChange() }
  private think(on: boolean): void { this.thinking = on ? Date.now() : undefined; this.changed() }
  private used(): void { this.livelyAt = this.usedAt = Date.now() }

  private write(kind: LiveModeEntry['kind'], text: string): void {
    if (this.over || text === '') return
    const open = kind === 'said' || kind === 'heard' ? this.saying[kind] : undefined
    if (open !== undefined) open.text += text
    else {
      const entry: LiveModeEntry = { id: ++this.entry, at: Date.now(), kind, text }
      this.log.push(entry)
      if (this.log.length > KEEP_LOG) this.log.shift()
      if (kind === 'said' || kind === 'heard') this.saying[kind] = entry
    }
    this.changed()
  }

  /** The newest picture, numbered; the number is written in it unless it is the only one the model is asked about, which is a sharp one then. */
  private async look(kind: LookKind = 'newest', written = true): Promise<(Look & { n: number }) | undefined> {
    if (this.over) return undefined
    const n = ++this.number
    try {
      const look = await this.options.device.look(kind, { ...(written ? { label: `#${n}` } : { sharp: true }), quality: 75 })
      this.seen.set(n, look)
      this.seen.delete(n - 30)
      return { ...look, n }
    } catch (error) {
      void this.end(message(error))
      return undefined
    }
  }

  /** The window as it is, once a second; now and then only while nothing happens. */
  private async tick(now = false): Promise<void> {
    if (this.thinking !== undefined && Date.now() - this.thinking > THINK_MS) this.think(false)
    if (this.over || this.reconnecting || this.picturing) return
    const idleMs = this.options.idleMs ?? 600_000
    if (Date.now() - this.usedAt > idleMs) return void this.end(`${Math.round(idleMs / 60_000)} 分钟没有人说话，也没有操作，自动关掉了`)
    if (!now && Date.now() - this.livelyAt > LIVELY_MS && ++this.ticks % CALM_EVERY !== 0) return
    this.picturing = true
    try {
      const look = await this.look()
      if (look !== undefined && !this.over) this.link.picture(look.still)
    } finally {
      this.picturing = false
    }
  }

  private check(): void {
    if (this.checking || this.over) return
    this.checking = true
    void this.options.device.state().then(state => {
      if (state.fault != null) return void this.end(state.fault)
      // Before its first input since it was spoken to, moving the mouse takes nothing away.
      if (state.taken != null && this.acted && !this.yielded) this.yieldTo(state.taken)
    }, error => void this.end(message(error))).finally(() => { this.checking = false })
  }

  /** The person has the window: nothing more is sent until they speak to the model again. */
  private yieldTo(by: string): void {
    if (this.yielded) return
    this.yielded = true
    this.halt()
    this.write('note', by === 'mouse' ? '你动了鼠标，先停下了。要它继续就说一声' : '你切到了别的窗口，先停下了。要它继续就说一声')
  }

  private heard(text: string): void {
    this.used()
    this.write('heard', text)
    // The words of the sentence that asked for this come late: only what was said since stops it.
    if (this.batch !== undefined) { if (this.speechAt > this.batch.began) this.halt() }
    else if (STOP.test(text)) void this.options.device.keyUp([]).catch(() => {})
  }

  private interrupted(): void {
    this.livelyAt = Date.now()
    this.options.onVoice(null)
    this.saying.said = undefined
    this.yielded = false
    this.thinking = undefined
    this.halt()
  }

  /** What was asked for no longer holds: stop sending, and let go of every key. */
  private halt(): void {
    this.epoch++
    this.acted = false
    this.batch?.stop.abort()
    void this.options.device.keyUp([]).catch(() => {})
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.batch?.stop.signal
    return new Promise(resolve => {
      if (signal?.aborted === true || this.over) return resolve()
      const timer = setTimeout(done, ms)
      function done(): void { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private call(call: VoiceCall): void {
    if (this.over) return
    this.think(false)
    this.used()
    // What it says after this is about what came of it.
    this.saying.said = undefined
    if (call.name === LEAVE) return void this.end('你说了要退出')
    const epoch = this.epoch
    this.queue = this.queue.then(async () => {
      if (this.over || this.cancelled.delete(call.id)) return
      if (call.name !== ACT) return this.link.result(call, `There is no tool ${call.name}.`, false)
      if (epoch !== this.epoch) return this.link.result(call, SPOKE, true)
      const { text, silent, done } = await this.act(call.args)
      if (!silent) this.think(true)
      if (!this.over && !this.cancelled.delete(call.id)) await this.link.result(call, text, silent, done === true ? this.reminder() : undefined)
    }).catch(error => void this.end(message(error)))
  }

  /** Run one call's commands. @returns what became of them, for the model; `done`: they were all run, so it may go on. */
  private async act(args: VoiceCall['args']): Promise<{ text: string; silent: boolean; done?: boolean }> {
    const { device } = this.options
    if (this.yielded) return { text: 'Not run: the user has taken the mouse or gone to another window. Stop here and wait until they speak to you again.', silent: false }
    const raw = args['commands']
    const lines = (Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : []).flatMap(line => line.split(/\r?\n/)).filter(line => line.trim() !== '')
    if (lines.length === 0) return { text: 'Nothing was run: commands was empty.', silent: false }
    const newest = [...this.seen.keys()].at(-1)
    const asked = Number(args['picture'])
    const seen = this.seen.get(asked) ?? (newest === undefined ? undefined : this.seen.get(newest))
    if (seen === undefined) return { text: 'Nothing was run: there is no picture yet.', silent: false }

    const batch = this.batch = { stop: new AbortController(), began: Date.now() }
    const stopped = () => batch.stop.signal.aborted
    const results: string[] = [], did: string[] = []
    this.changed()
    try {
      // They had the mouse, or another window, before they asked for this: it is asked for, so control is taken.
      if ((await device.state()).taken != null && !stopped()) await device.again()
      for (const line of lines) {
        const shown = line.trim().slice(0, 80)
        if (stopped()) { results.push(`${shown} → not run`); continue }
        if (results.length >= MAX_LINES || Date.now() - batch.began > MAX_ACT_MS) { results.push(`${shown} → not run: too much at once, look first`); continue }
        let command: Command | undefined
        try { command = parseLine(line) } catch (error) { results.push(`${shown} → ${message(error)}`); continue }
        if (command === undefined || command.op === 'done' || command.op === 'fail' || command.op === 'ask' || command.op === 'idle') { results.push(`${shown} → not a command; say it to the user instead`); continue }
        if (command.op === 'wait') { await this.sleep(command.ms); results.push(`${shown} → waited`); continue }
        this.acted = true
        if (await this.run(command, seen)) { results.push(`${shown} → sent`); did.push(commandText(command)!) }
        else results.push(`${shown} → not sent: what was there is gone or changed`)
      }
      if (!stopped()) await this.sleep(this.options.settleMs ?? 250)
    } catch (error) {
      const text = message(error)
      if (!text.startsWith('TAKEN ')) throw error
      this.yieldTo(text.slice(6))
    } finally {
      // Keys kept down go up with it: `down` ran after the stop was given.
      if (stopped()) await device.keyUp([]).catch(() => {})
      this.batch = undefined
      this.used()
      if (did.length > 0) this.write('did', did.join('，'))
      this.changed()
    }
    if (this.yielded) return { text: `${results.join('\n')}\nStopped: the user has taken the mouse or gone to another window. Say so in a few words, then wait until they speak to you again.`, silent: false }
    if (stopped()) return { text: `${results.join('\n')}\n${SPOKE}`, silent: true }
    return { text: results.join('\n'), silent: false, done: true }
  }

  /** What the person said last: what it heard is forgotten after a while, and this is what it is working on. */
  private reminder(): string {
    const said = this.log.filter(entry => entry.kind === 'heard').slice(-2).map(entry => `“${entry.text.trim().slice(-200)}”`)
    return `The picture with this result is the newest.${said.length === 0 ? '' : ` The user last said: ${said.join(' ')}`}`
  }

  private end(why: string | undefined): Promise<void> {
    return this.finished ??= (async () => {
      if (why !== undefined) this.write('note', why)
      this.over = true
      await this.letGo()
      this.options.onEnd(why)
    })()
  }

  private async letGo(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer)
    this.batch?.stop.abort()
    this.link.close()
    this.options.onVoice(null)
    await this.options.device.keyUp([]).catch(() => {})
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
