/**
 * The native helper (native.ts) as a process: compiled once into the plugin's
 * data folder, started when a live control or a model test begins and ended
 * with it, so nothing records or runs while it is not used.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { compileCSharp, WIN_CSHARP } from '@adg/intervene'
import type { Look, LookKind } from './model.ts'
import { LIVE_CSHARP, LIVE_REFERENCES } from './native.ts'

export interface LookOptions { readonly label?: string; readonly quality?: number; readonly sharp?: boolean }

/** What the pilot looks at and acts through; coordinates in the small picture's pixels. */
export interface Device {
  /** The newest frame, with the last moments as this kind of model takes them. `label` is written at its top; `sharp`: the newest frame large, for a model that has to find small things in it. */
  look(kind: LookKind, options?: LookOptions): Promise<Look>
  /** Where the thing at (x, y) of the frame taken at `at` is now. */
  track(at: number, x: number, y: number): Promise<{ found: boolean; x?: number; y?: number }>
  /** What stops the control: the window gone (`fault`), or the person taking over (`taken`). */
  state(): Promise<{ now: number; fault?: string | null; taken?: string | null }>
  click(x: number, y: number, right: boolean, times: number): Promise<void>
  drag(x1: number, y1: number, x2: number, y2: number, ms: number): Promise<void>
  scroll(x: number, y: number, notches: number): Promise<void>
  move(dx: number, dy: number): Promise<void>
  keyDown(keys: readonly number[]): Promise<void>
  /** Without `keys`: everything held. */
  keyUp(keys: readonly number[]): Promise<void>
}

/** Frames a second recorded; the clip plays them one a second, which is how often video models sample. */
export const FPS = 10
/** The clip's length in real time. */
export const CLIP_MS = 1500
/** For a model that takes no video, the same moments as this many pictures, the newest included. */
export const PICTURES = 5
const MAX_EDGE = 768
/** A sharp look. Measured with 21 small buttons on a 1920 × 1080 screen: deepseek-v4.1-flash places half of them right in a picture 768 wide and nearly all at this size, for 750 tokens more; gemini-3.8-flash all of them either way, for the same price. JPEG quality makes no difference. */
const SHARP_EDGE = 1920
/** Frames are kept this long, so a place in a look can still be followed after a slow answer. */
const KEEP_SECONDS = 15

/** The helper's arguments: a bitrate of 0 makes no MP4 (it takes a moment), `earlier` is how many pictures before the newest. */
const packed = (kind: LookKind) => (kind === 'video' ? {} : { bitrate: 0, earlier: kind === 'pictures' ? PICTURES - 1 : 0 })

export class LiveHelper implements Device {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private next = 0
  private ended: Error | undefined

  /** @throws Error when it cannot be built (no .NET Framework compiler). */
  static async open(dir: string): Promise<LiveHelper> {
    return new LiveHelper(await compileCSharp({ sources: [WIN_CSHARP, LIVE_CSHARP], target: 'exe', references: LIVE_REFERENCES, dir, name: 'AdgLive' }))
  }

  private constructor(file: string) {
    this.child = spawn(file, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    this.child.stderr.on('data', (d: Buffer) => { stderr = `${stderr}${d.toString('utf8')}`.slice(-2000) })
    this.child.stdin.on('error', () => {})
    createInterface({ input: this.child.stdout }).on('line', line => {
      let message: { id: number; result: unknown; error: string | null }
      try { message = JSON.parse(line) } catch { return }
      const call = this.waiting.get(message.id)
      if (call === undefined) return
      this.waiting.delete(message.id)
      clearTimeout(call.timer)
      if (message.error === null) call.resolve(message.result as never)
      else call.reject(new Error(message.error))
    })
    const end = (why: string) => {
      this.ended ??= new Error(why)
      for (const call of this.waiting.values()) { clearTimeout(call.timer); call.reject(this.ended) }
      this.waiting.clear()
    }
    this.child.on('error', error => end(`实时操作的助手没能启动：${error.message}`))
    this.child.on('exit', code => end(`实时操作的助手退出了（${code ?? '被结束'}）${stderr.trim() === '' ? '' : `：${stderr.trim().split(/\r?\n/)[0]}`}`))
  }

  call<T>(op: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (this.ended !== undefined) return Promise.reject(this.ended)
    const id = ++this.next
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`实时操作的助手没有回应（${op}）`)) }, timeoutMs)
      this.waiting.set(id, { resolve: resolve as (value: never) => void, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`)
    })
  }

  /** Bring a window to the front and start recording it (`front: false`: leave it where it is; `minimized`: it may be minimized, and is opened). Resolves once there is enough to look at. */
  async start(hwnd: number, options: { front?: boolean; minimized?: boolean } = {}): Promise<void> {
    await this.call('start', { hwnd, fps: FPS, maxEdge: MAX_EDGE, bigEdge: SHARP_EDGE, seconds: KEEP_SECONDS, minimized: options.minimized === true })
    if (options.front !== false) await this.call('front')
    const deadline = Date.now() + 8000
    for (;;) {
      const state = await this.call<{ frames: number; fault: string | null }>('state')
      if (state.fault !== null) throw new Error(state.fault)
      if (state.frames >= 5) return
      if (Date.now() > deadline) throw new Error('录不到这个窗口的画面（可能最小化了，或屏幕锁定了）')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  look(kind: LookKind, options: LookOptions = {}): Promise<Look> { return this.call<Look>('look', { ms: CLIP_MS, fps: FPS, slow: FPS, ...packed(kind), ...options }) }
  /** Take control again after the person took over: the window comes to the front. */
  async again(): Promise<void> { await this.call('again') }
  /** These words one after another, a frame each. */
  sample(words: readonly string[], kind: LookKind): Promise<Look> { return this.call<Look>('sample', { words, ...packed(kind) }) }
  track(at: number, x: number, y: number): Promise<{ found: boolean; x?: number; y?: number }> { return this.call('track', { at, x, y }) }
  state(): Promise<{ now: number; fault: string | null; taken: string | null }> { return this.call('state') }
  async click(x: number, y: number, right: boolean, times: number): Promise<void> { await this.call('click', { x, y, right, times }) }
  async drag(x1: number, y1: number, x2: number, y2: number, ms: number): Promise<void> { await this.call('drag', { x1, y1, x2, y2, ms }) }
  async scroll(x: number, y: number, notches: number): Promise<void> { await this.call('scroll', { x, y, notches }) }
  async move(dx: number, dy: number): Promise<void> { await this.call('move', { dx, dy }) }
  async keyDown(keys: readonly number[]): Promise<void> { await this.call('keyDown', { vks: keys }) }
  async keyUp(keys: readonly number[]): Promise<void> { await this.call('keyUp', { vks: keys }) }

  /** Its stdin closing makes it let go of every key and exit; killed if it does not. */
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.child.kill(); resolve() }, 3000)
      this.child.once('exit', () => { clearTimeout(timer); resolve() })
      this.child.stdin.end()
    })
  }
}
