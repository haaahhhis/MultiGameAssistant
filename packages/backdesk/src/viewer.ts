/**
 * The helper's `-viewer` process, seen from Node: requests and their answers
 * as JSON lines, and the events it sends on its own (the Remote Desktop
 * connection, the agent's program output). Requests for the agent inside the
 * child session go through it as `call`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

/** Something the viewer (or the agent through it) reported on its own. */
export type ViewerEvent =
  | { event: 'rdp'; state: 'connecting' | 'connected' | 'login' | 'disconnected'; reason?: number; extended?: number; text?: string; signIn?: string; passwordForgotten?: boolean; childSession?: number }
  | { event: 'state'; connected: number }
  | { event: 'window'; visible: boolean }
  | { event: 'agent'; state: 'lost' }
  | { event: 'hello'; hello: { build: string; session: number; pid: number; exe: string; elevated: boolean } }
  | { event: 'out'; pid: number; stream: 'stdout' | 'stderr'; data: string }
  | { event: 'exit'; pid: number; code: number }

export interface ViewerStatus {
  /** The Remote Desktop control: 0 not connected, 1 connected, 2 connecting. */
  readonly connected: number
  readonly childSession: number | null
  readonly visible: boolean
  readonly agent: boolean
  readonly savedPassword: boolean
}

export class Viewer extends EventEmitter<{ event: [ViewerEvent]; exit: [number | null] }> {
  readonly #exe: string
  readonly #log: (line: string) => void
  #child: ChildProcessWithoutNullStreams | undefined
  #ready: Promise<void> | undefined
  #seq = 0
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; op: string }>()

  constructor(exe: string, log: (line: string) => void) {
    super()
    this.#exe = exe
    this.#log = log
  }

  get running(): boolean {
    return this.#child !== undefined && this.#child.exitCode === null
  }

  start(): Promise<void> {
    this.#ready ??= new Promise<void>((resolve, reject) => {
      const child = spawn(this.#exe, ['-viewer'], { cwd: dirname(this.#exe), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
      this.#child = child
      let stderr = ''
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
      const timer = setTimeout(() => reject(new Error('后台桌面的窗口程序 20 秒内没有启动')), 20_000)
      createInterface({ input: child.stdout }).on('line', line => {
        let message: Record<string, unknown>
        try { message = JSON.parse(line) as Record<string, unknown> } catch { return }
        if (message['ready'] === true) {
          clearTimeout(timer)
          this.#log(`viewer started (build ${String(message['build'])}, session ${String(message['session'])})`)
          resolve()
          return
        }
        if (typeof message['event'] === 'string') {
          this.emit('event', message as unknown as ViewerEvent)
          return
        }
        const id = typeof message['id'] === 'number' ? message['id'] : undefined
        const pending = id === undefined ? undefined : this.#pending.get(id)
        if (pending === undefined) return
        this.#pending.delete(id!)
        if (message['ok'] === true) pending.resolve(message['result'])
        else pending.reject(new Error(typeof message['error'] === 'string' ? message['error'] : `${pending.op} 失败`))
      })
      child.once('error', error => { clearTimeout(timer); reject(new Error(`后台桌面的窗口程序没能启动：${error.message}`)) })
      child.once('exit', code => {
        clearTimeout(timer)
        reject(new Error(`后台桌面的窗口程序退出了（退出码 ${code}）${stderr.trim() === '' ? '' : `：${stderr.trim().slice(-400)}`}`))
        this.#child = undefined
        this.#ready = undefined
        for (const p of this.#pending.values()) p.reject(new Error('后台桌面的窗口程序退出了'))
        this.#pending.clear()
        this.#log(`viewer exited (${code})`)
        this.emit('exit', code)
      })
    })
    return this.#ready
  }

  /** One of the viewer's own operations (`connect`, `status`, `show`…). */
  async request<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    await this.start()
    return this.#send<T>(op, { op, ...args }, timeoutMs)
  }

  /** An operation of the agent inside the child session (`windows`, `capture`, `spawn`…). */
  async agent<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    await this.start()
    return this.#send<T>(op, { op: 'call', request: { op, ...args } }, timeoutMs)
  }

  status(): Promise<ViewerStatus> {
    return this.request<ViewerStatus>('status')
  }

  #send<T>(op: string, message: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const child = this.#child
    if (child === undefined) return Promise.reject(new Error('后台桌面的窗口程序没有在运行'))
    const id = ++this.#seq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`后台桌面的操作超时（${op}）`)) }, timeoutMs)
      this.#pending.set(id, { op, resolve: v => { clearTimeout(timer); resolve(v as T) }, reject: e => { clearTimeout(timer); reject(e) } })
      child.stdin.write(`${JSON.stringify({ id, ...message })}\n`)
    })
  }

  /** Close it: the background desktop is left signed in (and disconnected). */
  dispose(): void {
    const child = this.#child
    if (child === undefined) return
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 5000)
    timer.unref()
  }
}
