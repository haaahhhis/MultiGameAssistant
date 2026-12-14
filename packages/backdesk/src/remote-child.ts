/**
 * A program started in the background desktop, as the runner sees a child
 * process: its pid, its output as streams, `spawn` / `error` / `exit`. The
 * helper there sends the output and the exit as events; they may come before
 * the answer with the pid (a quick program), so they wait here until then.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

export class RemoteChild extends EventEmitter {
  pid: number | undefined
  exitCode: number | null = null
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly #kill: (pid: number) => Promise<unknown>
  #ended = false

  constructor(kill: (pid: number) => Promise<unknown>) {
    super()
    this.#kill = kill
  }

  /** The helper started it. */
  started(pid: number): void {
    this.pid = pid
    this.emit('spawn')
  }

  /** It could not be started. */
  failed(error: Error): void {
    this.#ended = true
    this.stdout.end()
    this.stderr.end()
    this.emit('error', error)
  }

  output(stream: 'stdout' | 'stderr', data: Buffer): void {
    if (!this.#ended) this[stream].write(data)
  }

  /** It ended (`null`: nothing more will be known of it, e.g. the helper went away). */
  exited(code: number | null): void {
    if (this.#ended) return
    this.#ended = true
    this.exitCode = code ?? -1
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, null)
  }

  /** Ask the helper to end it and everything it started. */
  kill(): boolean {
    if (this.pid === undefined || this.#ended) return false
    void this.#kill(this.pid).catch(() => {})
    return true
  }
}
