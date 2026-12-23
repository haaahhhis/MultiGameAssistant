/**
 * The live mode for the pages: its settings (`live-mode.json`), one mode at a
 * time, and what the page that turned it on sends and gets (`live-mode@1`).
 * The desktop's lock is held for as long as it is on, so no script and no
 * agent uses the mouse meanwhile.
 */
import { readFileSync } from 'node:fs'
import { LIVE_MODE_CAPABILITY, LiveModeSettings, type LiveModeState, type LiveModeWindow, type NotificationMethod, type NotificationParams, type RequestParams } from '@adg/protocol'
import { writeFileAtomic } from '@adg/protocol/node'
import type { WinWindow } from '@adg/intervene'
import type { Holder } from '@adg/runner'
import type { LiveHelper } from './helper.ts'
import { LiveMode, type LiveModeOptions, type ModeDevice } from './mode.ts'
import type { Tokens } from './model.ts'
import { EMULATOR } from './tools.ts'
import type { VoiceEvents, VoiceLink } from './voice.ts'

/** The connection of a page (@adg/gateway's Peer). */
export interface ModePeer {
  readonly id: string
  notify<M extends NotificationMethod>(method: M, params: NotificationParams<M>): void
  openSubscription(prefix: string): { id: string; signal: AbortSignal }
  closeSubscription(id: string): boolean
}

export interface ModeHostDeps {
  /** Where the settings are kept. */
  readonly file: string
  readonly windows: () => Promise<WinWindow[]>
  readonly openDevice: () => Promise<ModeDevice & Pick<LiveHelper, 'start' | 'close'>>
  /** @throws Error saying what is wrong with the model, or what to set where. */
  readonly connector: (model: NonNullable<LiveModeSettings['model']>) => Promise<LiveModeOptions['connect']>
  /** The model answered, which took this much. */
  readonly used: (model: NonNullable<LiveModeSettings['model']>, tokens: Tokens) => void
  /** @throws Error when the user does not allow working the screen. */
  readonly permit: () => Promise<void>
  /** The emulator in use, while one is set up (its ADB address). */
  readonly emulator: () => Promise<string | undefined>
  readonly locks: { acquire(keys: readonly string[], holder: Holder): () => void }
  readonly broadcast: (state: LiveModeState) => void
  readonly log: { warn(message: string): void }
}

const OFF: Pick<LiveModeState, 'phase' | 'muted' | 'tokens' | 'log'> = { phase: 'off', muted: false, tokens: { input: 0, output: 0 }, log: [] }
/** Pages are told at most this often. */
const TELL_MS = 120
const RUN_ID = 'live-mode'
const WHERE = '「设置 → 模型 → 实时模式」'

/** For a connection that is only tried out. */
const NOBODY: VoiceEvents = { picture: async () => undefined, look: async () => undefined, voice: () => {}, said: () => {}, heard: () => {}, interrupted: () => {}, call: () => {}, cancelled: () => {}, turnEnd: () => {}, tokens: () => {}, trouble: () => {}, connection: () => {}, ended: () => {} }

interface Running {
  readonly peer: ModePeer
  readonly window: string
  readonly model: string
  readonly since: number
  mode: LiveMode | undefined
  /** Turned off before it was on. */
  called: boolean
  release: (() => Promise<void>) | undefined
}

export class ModeHost {
  private readonly deps: ModeHostDeps
  private settings: LiveModeSettings
  private running: Running | undefined
  private last: Pick<LiveModeState, 'phase' | 'muted' | 'tokens' | 'log' | 'ended'> = OFF
  private telling: NodeJS.Timeout | undefined

  constructor(deps: ModeHostDeps) {
    this.deps = deps
    this.settings = readSettings(deps.file)
  }

  state(): LiveModeState {
    const { running, settings } = this
    if (running === undefined) return { settings, ...this.last }
    return { settings, ...(running.mode?.snapshot() ?? { ...OFF, phase: 'starting' as const }), window: running.window, model: running.model, since: running.since }
  }

  /** The capability's methods. */
  registration() {
    return {
      id: LIVE_MODE_CAPABILITY,
      version: 1,
      methods: {
        'liveMode/get': async () => this.state(),
        'liveMode/set': async (params: unknown) => {
          const next = LiveModeSettings.parse(params as RequestParams<'liveMode/set'>)
          // Said when it is chosen, not when it is turned on.
          if (next.model !== null) await this.deps.connector(next.model)
          await writeFileAtomic(this.deps.file, `${JSON.stringify(next, null, 2)}\n`)
          this.settings = next
          this.tell()
          return this.state()
        },
        // Connecting is the test: each kind of connection finds out there whether it is wanted (voice.ts, chat-voice.ts).
        'liveMode/test': async () => {
          const { model } = this.settings
          if (model === null) throw new Error(`还没有选实时模式的模型：在${WHERE}里选一个`)
          const began = performance.now()
          let link: VoiceLink | undefined
          try {
            link = (await this.deps.connector(model))({ instructions: 'Say nothing.', tools: [], speak: false }, { ...NOBODY, tokens: used => this.deps.used(model, used) })
            await link.open()
            const seconds = ((performance.now() - began) / 1000).toFixed(1)
            return { ok: true, text: link.speaks ? `能用：${seconds} 秒连上了。` : `能用：声音和视频它都收到了，回答用了 ${seconds} 秒。操作时每一步大约也要这么久，再加上看画面的时间。` }
          } catch (error) {
            return { ok: false, text: `不能用：${error instanceof Error ? error.message : String(error)}` }
          } finally {
            link?.close()
          }
        },
        'liveMode/windows': async () => ({ windows: await this.windows() }),
        'liveMode/start': async (params: unknown, call: { readonly peer: ModePeer }) => this.start((params as RequestParams<'liveMode/start'>).hwnd, call.peer),
        'liveMode/stop': async () => { await this.stop(); return this.state() },
        'liveMode/mute': async (params: unknown) => {
          this.running?.mode?.mute((params as RequestParams<'liveMode/mute'>).muted)
          return this.state()
        },
        'liveMode/audio': async (params: unknown, call: { readonly peer: ModePeer }) => {
          if (this.running?.peer.id === call.peer.id) this.running.mode?.audio((params as RequestParams<'liveMode/audio'>).data)
          return {}
        },
      },
    }
  }

  /** Turn it off, if it is on. */
  async stop(): Promise<void> {
    const { running } = this
    if (running === undefined) return
    running.called = true
    await running.mode?.stop()
  }

  private async windows(): Promise<LiveModeWindow[]> {
    return (await this.deps.windows())
      // Not this app, overlays, and what is too small to be a game.
      .filter(w => w.title.trim() !== '' && w.transparent !== true && !/^MultiGameAssistant$/i.test(w.process ?? '') && w.className !== 'Progman' && (w.minimized || (w.width >= 200 && w.height >= 150)))
      .map(w => ({ hwnd: w.hwnd, title: w.title, ...(w.process === undefined ? {} : { process: w.process }), minimized: w.minimized }))
  }

  private async start(hwnd: number, peer: ModePeer): Promise<LiveModeState> {
    const { deps, settings } = this
    if (this.running !== undefined) throw new Error('实时模式已经开着了')
    if (settings.model === null) throw new Error(`还没有选实时模式的模型：在${WHERE}里选一个`)
    const model = settings.model
    const running: Running = { peer, window: '', model: model.model, since: Date.now(), mode: undefined, called: false, release: undefined }
    this.running = running
    const undo: Array<() => unknown> = []
    running.release = async () => { for (const step of undo.splice(0).reverse()) await step() }
    const still = (): void => { if (running.called) throw new Error('已经关掉') }
    try {
      await deps.permit()
      const connect = await deps.connector(model)
      const window = (await deps.windows()).find(w => w.hwnd === hwnd)
      if (window === undefined) throw new Error('这个窗口已经关掉了，请重新选一个')
      Object.assign(running, { window: window.title })
      const address = EMULATOR.test(window.process ?? '') ? await deps.emulator() : undefined
      undo.push(deps.locks.acquire(['desktop', ...(address === undefined ? [] : [`adb:${address}`])], { runId: RUN_ID, label: '实时模式' }))
      // The page is closed or loads again: nobody is listening any more.
      const { id, signal } = peer.openSubscription(RUN_ID)
      undo.push(() => peer.closeSubscription(id))
      signal.addEventListener('abort', () => { if (this.running === running) void this.stop() }, { once: true })
      this.tell()
      still()
      const device = await deps.openDevice()
      undo.push(() => device.close())
      still()
      const mode = running.mode = new LiveMode({
        device, connect, speak: settings.speak,
        // A game in exclusive full screen is minimized while this app is in front.
        begin: () => device.start(hwnd, { minimized: true }),
        onChange: () => this.tell(),
        onTokens: used => deps.used(model, used),
        onVoice: data => peer.notify('liveMode/voice', data === null ? {} : { data }),
        onSay: text => peer.notify('liveMode/voice', { text }),
        onEnd: why => void this.finish(running, why),
      })
      await mode.start()
      this.tell()
      return this.state()
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      await this.finish(running, running.called ? undefined : why)
      throw error
    }
  }

  private async finish(running: Running, why: string | undefined): Promise<void> {
    if (this.running !== running) return
    this.last = { ...(running.mode?.snapshot() ?? OFF), phase: 'off', ...(why === undefined ? {} : { ended: why }) }
    try {
      await running.release?.()
    } catch (error) {
      this.deps.log.warn(`adg-live: ending the live mode: ${String(error)}`)
    }
    this.running = undefined
    this.tell()
  }

  private tell(): void {
    this.telling ??= setTimeout(() => { this.telling = undefined; this.deps.broadcast(this.state()) }, TELL_MS)
    this.telling.unref()
  }
}

function readSettings(file: string): LiveModeSettings {
  try {
    return LiveModeSettings.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    // Not chosen yet, or a file that cannot be read: nothing chosen.
    return { model: null, speak: true }
  }
}
