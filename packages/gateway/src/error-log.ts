/**
 * The error log behind 「设置 → 关于 → 导出报错日志」: what went wrong in the agent service, kept in
 * `<dataDir>/logs/errors.log` so it is still there after a crash and a restart.
 *
 * - Every warning and error logged by dsh and the app's plugins (an exporter on dsh's own logger).
 * - An error nobody caught, written before the process goes down with it.
 * - A turn that failed (the model refused, the network was down), with whose it was.
 *
 * Keys, tokens and the account name in paths are taken out before anything is written (maskLog). The file
 * is small: at 1 MB it becomes `errors.old.log`, in place of the one before.
 *
 * `text()` is what the page puts in the exported file, after its own errors: the computer and the build, this
 * log, and the end of the service's full output where that goes to a file (`ADG_LOG_FILE`: the desktop
 * app's dsh.log, scripts/dev-open.mjs's dev-host.log). Conversations are not in it.
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'node:fs'
import { arch, release, version as osVersion } from 'node:os'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { maskLog } from '@adg/protocol'

const MAX_FILE = 1_000_000
/** One entry: a stack is a few thousand characters, a page of HTML a service answered with is not worth more. */
const MAX_ENTRY = 6000
/** How much of each file goes into an export, from its end. */
const ERRORS_TAIL = 300_000
const OUTPUT_TAIL = 200_000
/** The same entry again within this time is only counted: a connection that keeps failing, a warning each time an agent opens. */
const REPEAT_MS = 10 * 60_000
/** How many different entries are remembered for that. */
const MAX_SEEN = 300

/** dsh's log message (cordis logger.ts), the parts read here. */
export interface LogMessage {
  readonly ts: number
  readonly type: string
  readonly name: string
  readonly args: readonly unknown[]
}

export interface ErrorLogOptions {
  /** The app's data folder; none: kept in memory only. */
  readonly dataDir?: string | undefined
  /** The file the service's whole output goes to, when there is one. */
  readonly outputFile?: string | undefined
  /** The build, for the export's head. */
  readonly version?: string | undefined
}

export class ErrorLog {
  readonly #options: ErrorLogOptions
  readonly #file: string | undefined
  /** Without a data folder, or when the file cannot be written. */
  #kept = ''
  /** Entries written lately: when, and how many of the same were left out since. */
  readonly #seen = new Map<string, { at: number; skipped: number }>()
  #failed = false

  constructor(options: ErrorLogOptions) {
    this.#options = options
    this.#file = options.dataDir === undefined ? undefined : join(options.dataDir, 'logs', 'errors.log')
  }

  /** For dsh's logger: warnings and errors only. */
  readonly exporter = {
    levels: { default: 1 },
    export: (message: LogMessage): void => { this.record(message.type, message.name, format(...message.args), message.ts) },
  }

  /** Write one entry. Never throws: the log is a help, not a requirement. */
  record(kind: string, from: string, text: string, at = Date.now()): void {
    const words = maskLog(text.length > MAX_ENTRY ? `${text.slice(0, MAX_ENTRY)}…（后面省略 ${text.length - MAX_ENTRY} 字）` : text).trimEnd()
    const same = `${kind} ${from} ${words}`
    const seen = this.#seen.get(same)
    if (seen !== undefined && at - seen.at < REPEAT_MS) { seen.skipped += 1; return }
    this.#append(`${stamp(at)} [${kind}] ${from}: ${words}${seen !== undefined && seen.skipped > 0 ? `（之前又出现过 ${seen.skipped} 次）` : ''}\n`)
    this.#seen.delete(same)
    this.#seen.set(same, { at, skipped: 0 })
    if (this.#seen.size > MAX_SEEN) this.#seen.delete(this.#seen.keys().next().value!)
  }

  /** Note an error nobody caught, before it ends the process; what happens then stays as it was. @returns stops noting. */
  watchProcess(): () => void {
    const note = (error: unknown, origin: string) => { this.record('fatal', origin, error instanceof Error ? format(error) : `${String(error)}`) }
    process.on('uncaughtExceptionMonitor', note)
    return () => { process.off('uncaughtExceptionMonitor', note) }
  }

  text(now = Date.now()): string {
    this.#countRepeats()
    const { outputFile, version } = this.#options
    const errors = this.#file === undefined || this.#failed ? this.#kept : tail(this.#file, ERRORS_TAIL) ?? ''
    const output = outputFile === undefined ? undefined : tail(outputFile, OUTPUT_TAIL)
    return maskLog([
      '== agent 服务 ==',
      `版本：${version ?? '从源码运行'}`,
      `系统：${osVersion()} ${release()} ${arch()}，Node ${process.version}`,
      `已运行：${Math.round(process.uptime() / 60)} 分钟（${stamp(now - process.uptime() * 1000)} 启动）`,
      '',
      '== agent 服务的警告和报错 ==',
      errors.trim() === '' ? '（没有记录到）' : errors.trimEnd(),
      ...(output === undefined ? [] : ['', '== agent 服务的完整日志（最后一段） ==', output.trimEnd()]),
      '',
    ].join('\n'))
  }

  /** What was left out so far, before an export. */
  #countRepeats(): void {
    for (const [entry, seen] of this.#seen) {
      if (seen.skipped === 0) continue
      this.#append(`（同样的又出现了 ${seen.skipped} 次：${entry.split('\n')[0]!.slice(0, 120)}）\n`)
      seen.skipped = 0
    }
  }

  #append(line: string): void {
    if (this.#file !== undefined && !this.#failed) {
      try {
        mkdirSync(dirname(this.#file), { recursive: true })
        if ((statSync(this.#file, { throwIfNoEntry: false })?.size ?? 0) > MAX_FILE) renameSync(this.#file, this.#file.replace(/\.log$/, '.old.log'))
        // At once, not queued: the next thing may be the process ending.
        appendFileSync(this.#file, line)
        return
      } catch { this.#failed = true }
    }
    this.#kept = (this.#kept + line).slice(-ERRORS_TAIL)
  }
}

/** `2026-12-23 00:45:03`, in this computer's time, as the page's part has it. */
function stamp(at: number): string {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

/** The end of a file, from the start of a line; undefined when it cannot be read. */
function tail(file: string, bytes: number): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    const read = readSync(fd, buffer, 0, buffer.length, start)
    const text = buffer.toString('utf8', 0, read)
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
