/**
 * The live mode as this page has it: what the server says, and, when it was
 * turned on here, the microphone and the voice. Kept outside the views, so
 * going to another page of the app does not end it.
 */
import { useEffect } from 'react'
import { Store, type AdgClient } from '@adg/client-core'
import type { LiveModeSettings, LiveModeState } from '@adg/protocol'
import { errorText } from '../scripts/data.ts'
import { openMicrophone, Voice, type Microphone } from './sound.ts'

export interface LiveModeView {
  /** Undefined until the server has said. */
  readonly state: LiveModeState | undefined
  /** This page has the microphone (another window of the app may have it instead). */
  readonly here: boolean
  readonly busy: boolean
  readonly error: string | null
}

/** Pieces of the microphone still on their way; more: the connection does not keep up, and old sound is of no use. */
const MAX_WAITING = 25

class LiveModePage {
  readonly view = new Store<LiveModeView>({ state: undefined, here: false, busy: false, error: null })
  /** How loud the microphone is, 0–1. */
  readonly level = new Store(0)
  private readonly client: AdgClient
  private microphone: Microphone | undefined
  private voice: Voice | undefined
  private waiting = 0
  /** 取消 while the microphone's permission is asked for: the server knows of nothing yet. */
  private calledOff = false

  constructor(client: AdgClient) {
    this.client = client
    const { connection } = client
    connection.on('liveMode/changed', state => this.take(state))
    connection.on('liveMode/voice', ({ data, text }) => {
      if (data !== undefined) this.voice?.play(data)
      else if (text !== undefined) this.voice?.read(text)
      else this.voice?.clear()
    })
    connection.onReady(() => {
      // A new connection: the server turned it off with the old one.
      this.hush()
      if (client.capabilities.get().has('live-mode')) connection.call('liveMode/get', {}).then(state => this.take(state), () => {})
    })
  }

  async start(hwnd: number): Promise<void> {
    if (this.view.get().busy) return
    this.set({ busy: true, error: null })
    this.calledOff = false
    try {
      // Made on the click, before anything is waited for: later the page might not be allowed to make a sound.
      this.voice = new Voice()
      this.microphone = await openMicrophone((pcm, level) => this.hear(pcm, level), () => { this.set({ error: '麦克风断开了' }); void this.stop() })
      if (this.calledOff) return this.hush()
      this.set({ here: true })
      this.take(await this.client.connection.call('liveMode/start', { hwnd }))
    } catch (error) {
      this.hush()
      if (!this.calledOff) this.set({ error: errorText(error) })
    } finally {
      this.set({ busy: false })
    }
  }

  async stop(): Promise<void> {
    this.calledOff = true
    await this.run(() => this.client.connection.call('liveMode/stop', {}))
  }

  async mute(muted: boolean): Promise<void> {
    this.microphone?.mute(muted)
    if (muted) this.level.set(0)
    await this.run(() => this.client.connection.call('liveMode/mute', { muted }))
  }

  async save(settings: LiveModeSettings): Promise<void> {
    await this.run(() => this.client.connection.call('liveMode/set', settings))
  }

  private async run(work: () => Promise<LiveModeState>): Promise<void> {
    this.set({ error: null })
    try { this.take(await work()) } catch (error) { this.set({ error: errorText(error) }) }
  }

  private hear(pcm: string, level: number): void {
    const { state, here } = this.view.get()
    if (!here || state === undefined || state.phase === 'off' || state.phase === 'starting' || state.muted) return
    // The computer's own voice is not taken out of the microphone as the model's is: it would answer itself.
    const deaf = this.voice?.reading === true
    this.level.set(deaf ? 0 : level)
    if (deaf || this.waiting >= MAX_WAITING) return
    this.waiting++
    this.client.connection.call('liveMode/audio', { data: pcm }).catch(() => {}).finally(() => { this.waiting-- })
  }

  /** The server's newest word. */
  take(state: LiveModeState): void {
    const before = this.view.get()
    this.set({ state })
    // `off` before it was ever on is the state from before the click.
    if (state.phase === 'off' && before.here && !before.busy) this.hush()
  }

  /** Let go of the microphone. */
  private hush(): void {
    this.microphone?.close()
    this.voice?.close()
    this.microphone = this.voice = undefined
    this.level.set(0)
    this.set({ here: false })
  }

  private set(change: Partial<LiveModeView>): void { this.view.set(view => ({ ...view, ...change })) }
}

const pages = new WeakMap<AdgClient, LiveModePage>()

export function liveMode(client: AdgClient): LiveModePage {
  let page = pages.get(client)
  if (page === undefined) pages.set(client, page = new LiveModePage(client))
  return page
}

/** Once the server offers it: what it is doing, also when the app connected before this was first shown. */
export function useLiveModeState(client: AdgClient, available: boolean): void {
  useEffect(() => {
    if (available && liveMode(client).view.get().state === undefined) void client.connection.call('liveMode/get', {}).then(state => liveMode(client).take(state), () => {})
  }, [client, available])
}
