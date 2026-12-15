/**
 * Running Script Pack tasks.
 *
 * A run: lock its resources → (for `adb` tasks) make sure an emulator is up →
 * render the task → apply config patches (originals backed up) → start the
 * program → follow stdout and log files through the pack's log rules → on
 * exit (or after `done` for GUIs that stay open) restore the configs, release
 * the locks, and judge the outcome from the script's own output: a `done`
 * rule, else the exit code. The runner never decides success on its own
 * signals (the black-box rule).
 */
import { spawn, execFile } from 'node:child_process'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { launchCommand, renderTask, type LaunchCommand, type LogRule, type ScriptManifest } from '@adg/pack-schema'
import type { AndroidAppCandidate, LaunchSettings, RunInfo, RunLogLine, ScriptInfo, TaskInfo, BackdeskStatus } from '@adg/protocol'
import { listWithNew, readChoices } from './choices.ts'
import { closeGame, describeSelfLaunch, ensureGame, LaunchStore, type GameStart } from './game.ts'
import { BusyError, ResourceLocks } from './locks.ts'
import { backupDirFor, inside } from './patch.ts'
import { ConfigProfiles, type ProfileEntry, type ProfileSource } from './profiles.ts'
import { lineSplitter, LogTail } from './tail.ts'
import { sweepTree } from './sweep.ts'
import { gameKeywords, locateGame, type GameCandidate } from './locate.ts'
import { clipLine, KEEP_DAYS, LIVE_LOG_MAX, LOG_FILE, PREV_LOG_FILE, readRunLog, runLogFile, SCRIPT_LOG_BUDGET, tidyRuns, type TidyResult } from './retention.ts'

/** What the runner needs from the script library. */
export interface LibraryView {
  get(id: string): ScriptInfo
  packOf(id: string): { manifest: ScriptManifest } | undefined
}

/** What the runner needs from the emulator plugin. */
export interface EmulatorBridge {
  /**
   * Make sure an emulator instance is running and reachable over ADB.
   * @returns its ADB address (`host:port`) and a label for people.
   */
  prepare(options: { prefer?: string | undefined; signal: AbortSignal; onStatus: (text: string) => void }): Promise<{ address: string; label: string; managed?: boolean }>
  /** `adb shell` on the device (screen input). */
  shell?(address: string, args: readonly string[], timeoutMs?: number): Promise<string>
  /** Whether an Android app is running on the device. */
  appRunning?(address: string, pkg: string): Promise<boolean>
  /** Start an Android app's launcher activity. */
  launchApp?(address: string, pkg: string): Promise<void>
  /** Close an Android app (`am force-stop`). */
  stopApp?(address: string, pkg: string): Promise<void>
  /**
   * Reconnect an ADB address (starting the emulator again if it went down).
   * @returns what was done, for people. @throws Error when it is still unreachable.
   */
  reconnect?(address: string, signal: AbortSignal): Promise<string>
  /** The ADB address a task would get, without starting anything (so its lock can be taken first). */
  expectedAddress?(): Promise<string | undefined>
  /** A PNG screenshot of the device at this address. */
  screencap?(address: string, signal: AbortSignal): Promise<Buffer>
  /**
   * The installed apps that are a game (its known packages, other builds of
   * them, apps named like it), best first; starts the emulator when needed,
   * unless `start: false` (then it throws when the emulator is not up).
   */
  findApps?(hints: { packages: ReadonlyArray<{ package: string; client?: string | undefined; source?: string | undefined }>; names: readonly string[] }, signal: AbortSignal, onStatus?: (text: string) => void, options?: { start?: boolean }): Promise<{ device: string; installed: number; candidates: AndroidAppCandidate[] }>
  /** An app's name and icon as last read; `live`: read it now when none was kept and the emulator is up. */
  appInfo?(pkg: string, live?: boolean): Promise<{ label?: string | undefined; icon?: { mediaType: string; data: string } | undefined } | undefined>
}

/** A program a run follows: a Node child process, or one in the background desktop (@adg/backdesk). */
export interface RunChild {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  once(event: 'exit', listener: (code: number | null) => void): unknown
  once(event: 'spawn', listener: () => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}

/**
 * What the runner needs from the background desktop plugin (@adg/backdesk):
 * a Windows child session where a script's desktop tasks run without taking
 * the person's mouse and keyboard.
 */
export interface BackdeskBridge {
  /**
   * Make sure it is signed in and its helper answers (signing in when needed).
   * @returns its session number. @throws Error saying what to do (set it up, save the password…).
   */
  prepare(options: { signal: AbortSignal; onStatus: (text: string) => void; resolution?: { width: number; height: number } | undefined }): Promise<{ session: number }>
  /** Start a program there with its output followed, like spawn. */
  spawn(file: string, args: readonly string[], options: { cwd: string; verbatim?: boolean }): RunChild
  /** Start a program there on its own (a game, a script's window): it outlives the run. @returns its pid. */
  startProgram(exe: string, options?: { args?: string; cwd?: string }): Promise<number>
  /** What people see on 设置 → 后台桌面: set up, signed in, the session, the size. */
  status(): Promise<BackdeskStatus>
  /** Is a program with this image name (StarRail.exe) running there? */
  processRunning(name: string): Promise<boolean>
  /** Run a program there to its end. */
  exec(file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined }): Promise<{ code: number | null; stdout: string; stderr: string }>
  /**
   * One operation of the desktop helper inside it (`windows`, `capture`, `click`… as the main desktop's).
   * @throws Error when it is not running.
   */
  call<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  /** It is signed in and its helper answers. */
  readonly ready: boolean
  /** A run uses it until the returned release: it is not signed out under the run. */
  hold(runId: string): () => void
  /**
   * Sign it out: what runs there ends.
   * @throws Error while runs use it (unless `force`).
   */
  logoff(force?: boolean): Promise<void>
}

/** Live feed of runs for other plugins (the monitor). Listener errors are ignored. */
export interface RunListener {
  state?(run: RunInfo): void
  /** Every line as it arrives (unbatched), with the matching rule's level and tag. */
  line?(run: RunInfo, line: RunLogLine): void
}

export interface RunnerOptions {
  readonly library: LibraryView
  /** Where run records, logs and config backups go (`<dataDir>/runs/<id>/`). */
  readonly dataDir: string
  readonly emulators?: () => EmulatorBridge | undefined
  /** The background desktop, for scripts set to run there. */
  readonly backdesk?: () => BackdeskBridge | undefined
  readonly onState: (run: RunInfo) => void
  readonly onLog: (runId: string, lines: RunLogLine[]) => void
  /** Map the pack's program to what is actually spawned (tests run fake scripts through Node). Default: launchCommand (a .bat through cmd.exe). */
  readonly command?: (exe: string, args: readonly string[]) => { file: string; args: readonly string[]; verbatim?: boolean }
  readonly now?: () => number
  readonly log: { info(message: string): void; warn(message: string): void }
  /** Log file poll interval. @default 500 */
  readonly pollMs?: number
  /**
   * Bring the script up to date before a task runs (the script library's
   * `updateBeforeRun`, which follows the user's setting). Never throws: a failed
   * update is reported on the run, which goes on with the version it has.
   */
  readonly updateFirst?: (scriptId: string, signal: AbortSignal) => Promise<
    | { readonly state: 'skipped' | 'current' }
    | { readonly state: 'updated'; readonly version: string }
    | { readonly state: 'available'; readonly version: string; readonly policy: 'ask' | 'off' }
    | { readonly state: 'failed'; readonly error: string }
  >
  /** Game start hooks, injected in tests. */
  readonly game?: Pick<GameStart, 'processRunning' | 'startProgram' | 'stopProgram' | 'launchMaaEnd' | 'sleep'>
  /** Smaller log limits for tests. @default LIVE_LOG_MAX, SCRIPT_LOG_BUDGET (retention.ts) */
  readonly logLimits?: { readonly live?: number; readonly perScript?: number }
}

interface ActiveRun {
  info: RunInfo
  mode: 'task' | 'settings'
  child?: RunChild
  stopRequested: boolean
  /** Why it was stopped, when not by a plain user request. */
  stopReason?: string
  /** Stopped on purpose, not to be restarted (`RunInfo.halted`). */
  halted?: boolean
  /** A settings session the person finished (「我已手动改好」): what the script wrote is kept. */
  keepEdits?: boolean
  doneSeen: boolean
  errorLine?: string
  controller: AbortController
  lines: RunLogLine[]
  pendingLines: RunLogLine[]
  /** Lines (as JSON lines) not yet in the log file: written with each flush. */
  logText: string[]
  /** The log writes, in order; a run is over only once they are done. */
  writing: Promise<void>
  /** What the current log file holds, roughly (it starts over past LIVE_LOG_MAX). */
  logBytes: number
  flushTimer?: ReturnType<typeof setTimeout> | undefined
  release: Array<() => void | Promise<void>>
  finished: Promise<RunInfo>
  resolveFinished: (run: RunInfo) => void
  /** Loaded from disk after a restart: its lines are only in the log file. */
  archived?: boolean
}

const KEEP_RUNS = 50
const KEEP_LINES = 2000

/** What to pick out of a run's saved log. */
export interface LogQuery {
  /** Text or /regex/ to look for (case-insensitive). */
  readonly search?: string | undefined
  /** Only lines a log rule marked at these levels. */
  readonly levels?: readonly NonNullable<RunLogLine['level']>[] | undefined
  /** At most this many lines (the last ones, unless `fromLine` is given). @default 200 */
  readonly limit?: number | undefined
  /** Start at this line number (1-based) instead of taking the last ones. */
  readonly fromLine?: number | undefined
}

export class Runner {
  readonly locks = new ResourceLocks()
  /** The local config copies runs use. */
  readonly profiles: ConfigProfiles
  /** Who starts the game before runs, per script. */
  readonly launch: LaunchStore
  readonly #options: RunnerOptions
  readonly #runs = new Map<string, ActiveRun>()
  readonly #listeners = new Set<RunListener>()
  /** Runs being restarted → the restart (resolves undefined when it did not start). */
  readonly #successors = new Map<string, Promise<RunInfo | undefined>>()
  /** Cancels the start of a run's restart (stopping the run it replaces stops that too). */
  readonly #successorAborts = new Map<string, AbortController>()
  /** Runs someone is still deciding about (the monitor handling an incident) → how many, and who waits. */
  readonly #holds = new Map<string, { count: number; waiters: (() => void)[] }>()
  /** The retention pass going on (tidy). */
  #tidying: Promise<unknown> = Promise.resolve()
  readonly #now: () => number

  constructor(options: RunnerOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.profiles = new ConfigProfiles(options.dataDir)
    this.launch = new LaunchStore(options.dataDir)
  }

  /** Tasks of a library script, from its pack; parameter choices are read from the profile's local config copy (the current one by default). */
  async tasks(scriptId: string, profileRef?: string): Promise<{ tasks: TaskInfo[]; runnable: boolean; problem?: string }> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) return { tasks: [], runnable: false, problem: `${script.name} 没有脚本包，还不知道怎么运行它；可以让 agent 分析这个脚本生成脚本包` }
    const profile = (await this.profiles.resolve(scriptId, profileRef)).id
    const tasks: TaskInfo[] = []
    for (const t of pack.manifest.tasks) {
      const params: TaskInfo['params'] = {}
      for (const [name, spec] of Object.entries(t.params)) {
        const { choices: from, ...rest } = spec
        params[name] = from === undefined ? rest : { ...rest, choices: readChoices(from, await this.#localText(scriptId, pack.manifest, from.file, profile)), ...(from.create === undefined ? {} : { canCreate: true }) }
      }
      tasks.push({
        id: t.id,
        title: t.title,
        utterances: t.utterances,
        params,
        input: t.resources.input,
        ...(t.description === undefined ? {} : { description: t.description }),
        ...(t.resources.account === undefined ? {} : { account: t.resources.account }),
        ...(t.expectedDuration === undefined ? {} : { expectedDuration: t.expectedDuration }),
      })
    }
    if (tasks.length === 0) return { tasks, runnable: false, problem: `${pack.manifest.name} 的脚本包还没有任务` }
    if (script.dir === undefined) return { tasks, runnable: false, problem: `${script.name} 还没有安装` }
    return { tasks, runnable: true }
  }

  /**
   * Add a choice to a parameter's list in the local config copy (a copy of an existing item).
   * @returns the new value. @throws Error when the parameter has no creatable choices or the name is taken.
   */
  async createChoice(scriptId: string, taskId: string, param: string, name: string, profileRef?: string): Promise<string> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    const spec = pack?.manifest.tasks.find(t => t.id === taskId)?.params[param]?.choices
    if (pack === undefined || script.dir === undefined || spec?.create === undefined) throw new Error(`任务 ${taskId} 的参数 ${param} 不能新建`)
    const profile = (await this.profiles.resolve(scriptId, profileRef)).id
    const text = await this.#localText(scriptId, pack.manifest, spec.file, profile)
    if (text === undefined) throw new Error(`本地配置里还没有 ${spec.file}：先「打开脚本修改设置」，在脚本里建一个，之后就可以在这里复制`)
    const { list, value } = listWithNew(spec, text, name.trim())
    const historyDir = join(this.#options.dataDir, 'config-history', scriptId, new Date(this.#now()).toISOString().replace(/[:.]/g, '-'))
    await this.profiles.write(scriptId, script.dir, pack.manifest, spec.file, spec.list, list, historyDir, profile)
    return value
  }

  async #localText(scriptId: string, manifest: ScriptManifest, file: string, profile: string): Promise<string | undefined> {
    const dir = this.#options.library.get(scriptId).dir
    if (dir === undefined) return undefined
    return this.profiles.read(scriptId, dir, manifest, file, profile).catch(() => undefined)
  }

  /** Save a new config profile for a script with a pack. */
  async createProfile(scriptId: string, name: string, source: ProfileSource): Promise<{ profile: ProfileEntry; files: string[] }> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) throw new Error(`${script.name} 没有脚本包，不知道哪些是它的配置文件`)
    if (script.dir === undefined) throw new Error(`${script.name} 还没有安装`)
    return this.profiles.create(scriptId, script.dir, pack.manifest, name, source, this.#now())
  }

  /** @throws Error while a run or settings session of the script uses that profile. */
  async removeProfile(scriptId: string, ref: string): Promise<void> {
    const target = await this.profiles.resolve(scriptId, ref)
    const busy = this.list(scriptId).find(r => r.endedAt === undefined && r.profile === target.id)
    if (busy !== undefined) throw new Error(`「${target.name}」正在被${busy.kind === 'settings' ? '设置界面' : `任务「${busy.taskTitle}」`}使用，结束后再删`)
    await this.profiles.remove(scriptId, target.id)
  }

  /** Who starts the game before this script's runs, and what its pack says. */
  async launchView(scriptId: string): Promise<{ settings: LaunchSettings; game: { name?: string; androidPackage?: string; pcProcess?: string; selfLaunch: string }; uses: { adb: boolean; desktop: boolean }; background?: { support: 'yes' | 'no'; resolution?: string; note?: string } }> {
    const manifest = this.#options.library.packOf(scriptId)?.manifest
    const game = manifest?.game
    return {
      settings: await this.launch.get(scriptId),
      game: {
        ...(game?.name === undefined ? {} : { name: game.name }),
        ...(game?.android?.package === undefined ? {} : { androidPackage: game.android.package }),
        ...(game?.pc?.process === undefined ? {} : { pcProcess: game.pc.process }),
        selfLaunch: describeSelfLaunch(game),
      },
      uses: {
        adb: manifest?.tasks.some(t => t.resources.input === 'adb') ?? false,
        desktop: manifest?.tasks.some(t => t.resources.input === 'desktop' || t.resources.input === 'window') ?? false,
      },
      ...(manifest?.background === undefined ? {} : {
        background: {
          support: manifest.background.support,
          ...(manifest.background.resolution === undefined ? {} : { resolution: manifest.background.resolution }),
          ...(manifest.background.note === undefined ? {} : { note: manifest.background.note }),
        },
      }),
    }
  }

  /** Look for this script's PC game. */
  async locateGame(scriptId: string, signal?: AbortSignal): Promise<{ exe?: string; candidates: GameCandidate[] }> {
    const game = this.#options.library.packOf(scriptId)?.manifest.game
    const settings = await this.launch.get(scriptId)
    const exe = settings.pcProcess ?? game?.pc?.process
    if (exe === undefined) return { candidates: [] }
    const name = exe.toLowerCase().endsWith('.exe') ? exe : `${exe}.exe`
    return { exe: name, candidates: await locateGame({ exe: name, keywords: gameKeywords(game ?? {}), ...(signal === undefined ? {} : { signal }) }) }
  }

  /**
   * Where a PC game is, from what a pack says about it (its process and the
   * names to look for), installed or not: for the game's icon, before any
   * script that plays it is set up. @returns the best candidate's path.
   */
  async findGameProgram(game: { name?: string | undefined; pc?: { process?: string | undefined; keywords?: readonly string[] | undefined } | undefined }, extraKeywords: readonly string[] = [], signal?: AbortSignal): Promise<string | undefined> {
    const exe = game.pc?.process
    if (exe === undefined) return undefined
    const name = exe.toLowerCase().endsWith('.exe') ? exe : `${exe}.exe`
    const keywords = [...new Set([...gameKeywords(game), ...extraKeywords.filter(k => k.length >= 2)])]
    const candidates = await locateGame({ exe: name, keywords, ...(signal === undefined ? {} : { signal }) })
    return candidates[0]?.path
  }

  /** Follow every run's state and lines. @returns a disposer. */
  watch(listener: RunListener): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  list(scriptId?: string): RunInfo[] {
    return [...this.#runs.values()].map(r => r.info).filter(r => scriptId === undefined || r.scriptId === scriptId).sort((a, b) => b.startedAt - a.startedAt)
  }

  get(runId: string): RunInfo {
    return this.#run(runId).info
  }

  logs(runId: string, limit = 200): RunLogLine[] {
    return this.#run(runId).lines.slice(-limit)
  }

  /**
   * A run's whole saved log (every line, not just the last ones kept in
   * memory), also for runs from before a restart, searched and paged.
   */
  async readLog(runId: string, query: LogQuery = {}): Promise<{ file: string; total: number; matched: number; lines: (RunLogLine & { n: number })[] }> {
    const dir = join(this.#options.dataDir, 'runs', runId)
    const all = await this.allLines(runId)
    const file = await runLogFile(dir)
    const pattern = query.search === undefined || query.search === '' ? undefined : toPattern(query.search)
    const numbered = all.map((line, i) => ({ ...line, n: i + 1 }))
      .filter(l => (query.levels === undefined || query.levels.length === 0 || (l.level !== undefined && query.levels.includes(l.level))) && (pattern === undefined || pattern.test(l.text)))
    const limit = Math.max(1, Math.min(query.limit ?? 200, 2000))
    const lines = query.fromLine === undefined ? numbered.slice(-limit) : numbered.filter(l => l.n >= query.fromLine!).slice(0, limit)
    return { file, total: all.length, matched: numbered.length, lines }
  }

  /** Every line of a run's log: the saved one, or what is in memory for a run not saved yet. */
  async allLines(runId: string): Promise<readonly RunLogLine[]> {
    const dir = join(this.#options.dataDir, 'runs', runId)
    const saved = await readRunLog(dir)
    if (saved !== undefined) return saved
    // Nothing saved yet (a run just starting), or from before logs were saved as JSON lines.
    const memory = this.#runs.get(runId)
    if (memory !== undefined && (memory.archived !== true || memory.lines.length > 0)) return memory.lines
    if (await stat(join(dir, 'run.json')).then(() => true, () => false)) throw new Error(`${runId} 的日志已按保留规则清理（每个脚本只留最近约 ${SCRIPT_LOG_BUDGET / 1024 / 1024} MiB 的运行日志）`)
    throw new Error(`没有运行记录 ${runId}`)
  }

  /**
   * Runs from before a restart, from their saved records; a run cut off by
   * the restart is marked failed. Old run folders are removed.
   */
  async loadHistory(): Promise<void> {
    const root = join(this.#options.dataDir, 'runs')
    let names: string[]
    try { names = await readdir(root) } catch { return }
    const infos: RunInfo[] = []
    for (const name of names) {
      try {
        const info = JSON.parse(await readFile(join(root, name, 'run.json'), 'utf8')) as RunInfo
        if (info.endedAt === undefined) {
          Object.assign(info, { state: 'failed', outcome: '程序退出时中断', endedAt: info.startedAt })
          await writeFile(join(root, name, 'run.json'), JSON.stringify(info, null, 2)).catch(() => {})
        }
        if (this.#now() - info.endedAt! > KEEP_DAYS * 86_400_000) { await rm(join(root, name), { recursive: true, force: true }).catch(() => {}); continue }
        infos.push(info)
      } catch { /* not a run folder */ }
    }
    for (const info of infos.sort((a, b) => b.startedAt - a.startedAt).slice(0, KEEP_RUNS)) {
      if (this.#runs.has(info.id)) continue
      this.#runs.set(info.id, {
        info, mode: info.kind === 'settings' ? 'settings' : 'task', stopRequested: false, doneSeen: false, controller: new AbortController(),
        lines: [], pendingLines: [], logText: [], writing: Promise.resolve(), logBytes: 0, release: [], finished: Promise.resolve(info), resolveFinished: () => {}, archived: true,
      })
    }
  }

  /**
   * Apply the retention rules (retention.ts) to the saved runs: logs gzipped,
   * each script's within its budget, old run folders deleted. Runs still going
   * or still being handled are left alone. One pass at a time.
   */
  tidy(): Promise<TidyResult> {
    const pass = this.#tidying.catch(() => undefined).then(() => tidyRuns(join(this.#options.dataDir, 'runs'), {
      now: this.#now(),
      ...(this.#options.logLimits?.perScript === undefined ? {} : { budget: this.#options.logLimits.perScript }),
      busy: id => {
        const run = this.#runs.get(id)
        return (run !== undefined && run.info.endedAt === undefined) || this.#holds.has(id)
      },
    }))
    this.#tidying = pass
    return pass.then(result => {
      if (result.expired + result.packed + result.trimmed > 0) {
        this.#options.log.info(`run logs tidied: ${result.packed} gzipped, ${result.trimmed} trimmed to the per-script budget, ${result.expired} old run folder(s) deleted; ${(result.freed / 1024 / 1024).toFixed(1)} MiB freed`)
      }
      return result
    })
  }

  /** Settles when the run ends. */
  finished(runId: string): Promise<RunInfo> {
    return this.#run(runId).finished
  }

  /**
   * The resources a task would take, and the first one held by another run.
   * @throws Error for an unknown script or task.
   */
  async check(scriptId: string, taskId: string): Promise<{ keys: string[]; busy?: BusyError }> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    const task = pack?.manifest.tasks.find(t => t.id === taskId)
    if (pack === undefined || task === undefined) throw new Error(`${script.name} 没有任务 ${taskId}`)
    const keys = await this.#keys(scriptId, task.resources)
    const conflict = this.locks.conflict(keys)
    return conflict === undefined ? { keys } : { keys, busy: new BusyError(conflict.key, conflict.holder) }
  }

  /** Whether a script is in the library and has a pack (so its game can be started). */
  hasPack(scriptId: string): boolean {
    try {
      this.#options.library.get(scriptId)
      return this.#options.library.packOf(scriptId) !== undefined
    } catch {
      return false
    }
  }

  /**
   * Start a script's game on its own (no task), as a run would: in the emulator
   * (started first if needed) or the PC program from the 「启动游戏」 setting.
   * Refused while a run uses that emulator or the desktop.
   * @returns what was done, line by line ("已经在运行" when it was).
   * @throws Error when it cannot be started (no program set, busy, no emulator).
   */
  async startGame(scriptId: string, where: 'emulator' | 'pc', signal: AbortSignal): Promise<string[]> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) throw new Error(`${script.name} 没有脚本包`)
    const manifest = pack.manifest
    const name = manifest.game?.name ?? '游戏'
    const settings = await this.launch.get(scriptId)
    const lines: string[] = []
    const holder = { runId: `game-start-${this.#now()}`, label: `启动${name}` }
    let release: () => void = () => {}
    let address: string | undefined
    try {
      if (where === 'emulator') {
        const bridge = this.#options.emulators?.()
        if (bridge === undefined) throw new Error('需要安卓模拟器，但模拟器插件没有加载')
        if ((settings.androidPackage ?? manifest.game?.android?.package) === undefined) throw new Error(`不知道${name}在模拟器里的包名：在脚本页「启动游戏」里填写`)
        const expected = await bridge.expectedAddress?.().catch(() => undefined)
        if (expected !== undefined) release = this.locks.acquire([`adb:${expected}`], holder)
        const emulator = await bridge.prepare({ signal, onStatus: text => lines.push(text) })
        if (expected !== emulator.address) {
          release()
          release = this.locks.acquire([`adb:${emulator.address}`], holder)
        }
        address = emulator.address
        lines.push(`使用模拟器 ${emulator.label}（${emulator.address}）`)
      } else {
        if (settings.pcExe === undefined && settings.pcLaunch !== 'maaend') throw new Error(`还没有设置${name}的程序位置：在脚本页「启动游戏」里点「自动查找」或「选择文件」`)
        release = this.locks.acquire([settings.background === true ? 'backdesk' : 'desktop'], holder)
      }
      const desk = where === 'pc' && settings.background === true ? await this.#prepareDesk(signal, text => lines.push(text), manifest) : undefined
      await ensureGame({
        manifest, settings: { ...settings, mode: 'platform' }, input: where === 'emulator' ? 'adb' : 'desktop', scriptDir: script.dir ?? '', address,
        android: this.#options.emulators?.(), signal, line: text => lines.push(text),
        ...(desk === undefined ? {} : deskGame(desk, text => lines.push(text))), ...this.#options.game,
      })
      return lines
    } finally {
      release()
    }
  }

  /**
   * Close a script's game (the app in the emulator, or the PC game), never the
   * emulator itself and never under a running script: refused while a run
   * uses that emulator or the desktop.
   * @returns what was done ("没有在运行" when it was not).
   * @throws Error when it is not known how to find the game, or it is busy.
   */
  async closeGame(scriptId: string, where: 'emulator' | 'pc', signal: AbortSignal): Promise<string[]> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) throw new Error(`${script.name} 没有脚本包`)
    const manifest = pack.manifest
    const settings = await this.launch.get(scriptId)
    const lines: string[] = []
    const holder = { runId: `game-close-${this.#now()}`, label: `关闭${manifest.game?.name ?? '游戏'}` }
    let release: () => void = () => {}
    try {
      let address: string | undefined
      if (where === 'emulator') {
        // Only the emulator a task would use, and only if it is up: closing never starts it.
        address = await this.#options.emulators?.()?.expectedAddress?.().catch(() => undefined)
        if (address === undefined) return ['模拟器没有在运行，游戏也就没开着']
        release = this.locks.acquire([`adb:${address}`], holder)
      } else {
        release = this.locks.acquire([settings.background === true ? 'backdesk' : 'desktop'], holder)
      }
      await closeGame({
        manifest, settings, input: where === 'emulator' ? 'adb' : 'desktop', address,
        android: this.#options.emulators?.(), signal, line: text => lines.push(text), ...this.#options.game,
      })
      return lines
    } finally {
      release()
    }
  }

  /** A desktop or window task of a script set to run in the background desktop. */
  async #inBackground(scriptId: string, input: string): Promise<boolean> {
    if (input !== 'desktop' && input !== 'window') return false
    return (await this.launch.get(scriptId)).background === true
  }

  /** The background desktop signed in and its helper answering. @throws Error when it is not loaded or cannot start. */
  /** The background desktop's state (设置 → 后台桌面); undefined when it is not loaded (not Windows). */
  async backdeskStatus(): Promise<BackdeskStatus | undefined> {
    const desk = this.#options.backdesk?.()
    return desk === undefined ? undefined : desk.status()
  }

  async #prepareDesk(signal: AbortSignal, onStatus: (text: string) => void, manifest: ScriptManifest): Promise<BackdeskBridge> {
    const desk = this.#options.backdesk?.()
    if (desk === undefined) throw new Error('这个脚本设成在后台桌面运行，但后台桌面没有加载（Windows 才有）；在脚本页「启动游戏」里关掉「在后台桌面运行」')
    // What its pack says: it does not work there, or the screen size its game needs.
    const spec = manifest.background
    if (spec?.support === 'no') throw new Error(`脚本包说明它在后台桌面不能用${spec.note === undefined ? '' : `：${spec.note}`}；在脚本页「启动游戏」里关掉「在后台桌面运行」`)
    const [width, height] = (spec?.resolution ?? '').split('x').map(Number)
    onStatus('准备后台桌面…')
    const { session } = await desk.prepare({ signal, onStatus, ...(width !== undefined && height !== undefined && width > 0 && height > 0 ? { resolution: { width, height } } : {}) })
    onStatus(`后台桌面已就绪（子会话 ${session}）`)
    return desk
  }

  async #keys(scriptId: string, resources: { input: string; account?: string | undefined }): Promise<string[]> {
    // Most telling first: a busy desktop says more than "the same script" (both are true).
    const keys: string[] = []
    if (resources.input === 'desktop') keys.push(await this.#inBackground(scriptId, resources.input) ? 'backdesk' : 'desktop')
    if (resources.input === 'adb') {
      const expected = await this.#options.emulators?.()?.expectedAddress?.().catch(() => undefined)
      if (expected !== undefined) keys.push(`adb:${expected}`)
    }
    if (resources.account !== undefined) keys.push(`account:${resources.account}`)
    keys.push(`script:${scriptId}`)
    return keys
  }

  /**
   * Start a task. Resolves once the program has started (or the run failed to start).
   * @throws Error before anything ran: unknown script or task, bad parameters; BusyError for busy resources.
   */
  /**
   * @param options.signal - stops the run when it aborts, also while it is still starting (preparing the
   *   emulator, launching the game): whoever started it (a pipeline) can call it off before it has an id.
   */
  async start(scriptId: string, taskId: string, params: Readonly<Record<string, unknown>> = {}, options: { manifest?: ScriptManifest; mode?: 'task' | 'settings'; retryOf?: string; profile?: string | undefined; signal?: AbortSignal | undefined } = {}): Promise<RunInfo> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) throw new Error(`${script.name} 没有脚本包，还不知道怎么运行它`)
    if (script.dir === undefined) throw new Error(`${script.name} 还没有安装`)
    // Which config copy: the one named (a pipeline step, the agent), else the script's current one.
    const profile = await this.profiles.resolve(scriptId, options.profile)
    const manifest = options.manifest ?? pack.manifest
    const mode = options.mode ?? 'task'
    const task = manifest.tasks.find(t => t.id === taskId)
    // Validate parameters early (with a placeholder address) so mistakes fail before any lock or emulator start.
    renderTask(manifest, taskId, params, { dir: script.dir, adb: '0.0.0.0:0' })

    const runId = `run-${new Date(this.#now()).toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`
    // The same task run again while an earlier run of it is still held (its problem being handled: the agent
    // logged in and reran it, or the user did): this is that run's next attempt, so a pipeline waiting on it follows this one.
    const adopted = mode === 'task' && options.retryOf === undefined ? this.#heldAttempt(scriptId, taskId) : undefined
    const retryOf = options.retryOf ?? adopted
    let resolveFinished!: (run: RunInfo) => void
    const finished = new Promise<RunInfo>(resolve => { resolveFinished = resolve })
    const run: ActiveRun = {
      info: {
        id: runId, scriptId, scriptName: script.name, taskId, taskTitle: task?.title ?? taskId, params: {}, state: 'starting',
        startedAt: this.#now(), command: [], resources: [], tags: [], warnings: [], kind: mode, profile: profile.id, profileName: profile.name,
        ...(retryOf === undefined ? {} : { retryOf }),
      },
      mode,
      stopRequested: false, doneSeen: false, controller: new AbortController(), lines: [], pendingLines: [], logText: [], writing: Promise.resolve(), logBytes: 0,
      release: [], finished, resolveFinished,
    }

    const resources = task?.resources ?? { input: 'none' as const }
    // The emulator's lock is taken now when its address is known, so a busy emulator refuses before anything starts.
    const keys = await this.#keys(scriptId, resources)
    run.release.push(this.locks.acquire(keys, { runId, label: `${script.name} · ${run.info.taskTitle}` }))
    run.info.resources = keys.filter(k => !k.startsWith('script:'))
    const background = await this.#inBackground(scriptId, resources.input)
    if (background) run.info.background = true
    this.#runs.set(runId, run)
    if (adopted !== undefined) {
      this.#successors.set(adopted, Promise.resolve(run.info))
      this.#line(run, 'adg', `接着 ${adopted} 运行（那次的问题正在处理）`)
    }
    this.#prune()
    const signal = options.signal
    if (signal !== undefined) {
      const callOff = () => void this.stop(runId, signal.reason instanceof Error ? signal.reason.message : '已停止').catch(() => {})
      if (signal.aborted) callOff()
      else {
        signal.addEventListener('abort', callOff, { once: true })
        run.release.push(() => signal.removeEventListener('abort', callOff))
      }
    }
    const runDir = join(this.#options.dataDir, 'runs', runId)
    await mkdir(runDir, { recursive: true })
    // Saved now too, so a run cut off by a crash still has a record (marked on the next start).
    await writeFile(join(runDir, 'run.json'), JSON.stringify(run.info, null, 2)).catch(() => {})
    this.#publish(run)

    /** Where this run started the game itself (see the catch below). */
    let launchedGame: 'emulator' | 'pc' | undefined
    let dir = script.dir
    try {
      // A newer version first (the script's own lock is held: none of its runs is using the files).
      if (mode === 'task' && options.retryOf === undefined && this.#options.updateFirst !== undefined) dir = await this.#updateFirst(run, scriptId)
      const vars: Record<string, string> = { dir }
      let emulatorManaged = false
      // Desktop tasks of a script set so: in the background desktop, its game and the script both.
      let desk: BackdeskBridge | undefined
      if (background) {
        desk = await this.#prepareDesk(run.controller.signal, text => this.#line(run, 'adg', text), manifest)
        run.release.push(desk.hold(runId))
        this.#line(run, 'adg', '这次在后台桌面运行，不占用鼠标键盘')
      }
      if (resources.input === 'adb') {
        const bridge = this.#options.emulators?.()
        if (bridge === undefined) throw new Error('这个任务需要安卓模拟器，但模拟器插件没有加载')
        this.#line(run, 'adg', '准备模拟器…')
        const emulator = await bridge.prepare({ prefer: resources.emulator, signal: run.controller.signal, onStatus: text => this.#line(run, 'adg', text) })
        const key = `adb:${emulator.address}`
        if (!keys.includes(key)) {
          run.release.push(this.locks.acquire([key], { runId, label: `${script.name} · ${run.info.taskTitle}` }))
          run.info.resources.push(key)
        }
        vars['adb'] = emulator.address
        emulatorManaged = emulator.managed === true
        this.#line(run, 'adg', `使用模拟器 ${emulator.label}（${emulator.address}）`)
      }
      run.controller.signal.throwIfAborted()
      const rendered = renderTask(manifest, taskId, params, vars)
      run.info.params = { ...rendered.params }

      // The local config copy (plus this task's temporary edits) goes in for the run; the original comes back after.
      // Patches for a managed emulator only (e.g. turn the script's own emulator start off) apply when we started it.
      const patches = rendered.patches.filter(p => p.when !== 'emulator-managed' || emulatorManaged)
      const injection = await this.profiles.inject(scriptId, dir, manifest, patches, backupDirFor(this.#options.dataDir, runId), profile.id)
      run.release.push(() => injection.restore())
      if (mode === 'settings') {
        // Runs before the restore above (releases run in reverse).
        run.release.push(async () => {
          if (run.stopRequested && run.keepEdits !== true) {
            this.#line(run, 'adg', '设置会话被停止：这次的修改没有保存到本地配置')
            return
          }
          const saved = await injection.saveBack()
          this.#line(run, 'adg', saved.length > 0 ? `已保存到本地配置「${profile.name}」：${saved.join('、')}` : '脚本没有写出配置文件，本地配置未变')
        })
      }
      for (const file of injection.skipped) run.info.warnings.push(`没有找到配置文件 ${file}，这项临时修改跳过`)
      if (injection.drift.length > 0) run.info.warnings.push(`原项目的配置（${injection.drift.join('、')}）在导入本地配置后改过；本次按本地配置运行。需要的话在脚本页「导入原项目设置」`)
      if (injection.files.length > 0) this.#line(run, 'adg', `已放入本地配置「${profile.name}」：${injection.files.join('、')}（结束后还原原项目配置）`)

      // The game, for scripts that do not start it themselves (judged on the config now in place).
      if (mode === 'task') {
        await ensureGame({
          manifest, settings: await this.launch.get(scriptId), input: resources.input, scriptDir: dir, params: rendered.params, address: vars['adb'],
          android: this.#options.emulators?.(), signal: run.controller.signal, line: text => this.#line(run, 'adg', text),
          launched: where => { launchedGame = where },
          ...(desk === undefined ? {} : deskGame(desk, text => this.#line(run, 'adg', text))),
          ...this.#options.game,
        })
        run.controller.signal.throwIfAborted()
      }

      const exe = inside(dir, rendered.exe)
      const cwd = rendered.cwd === undefined ? dir : inside(dir, rendered.cwd)
      const command = (this.#options.command ?? ((file, args): LaunchCommand => launchCommand(file, args, process.platform, process.env['ComSpec'])))(exe, rendered.args)
      run.info.command = [exe, ...rendered.args]
      const child: RunChild = desk === undefined
        ? spawn(command.file, [...command.args], { cwd, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: command.verbatim === true })
        : desk.spawn(command.file, command.args, { cwd, verbatim: command.verbatim === true })
      run.child = child
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve())
        child.once('error', error => reject(new Error(`无法启动 ${rendered.exe}：${error.message}`)))
      })
      this.#follow(run, manifest, dir)
      run.info.state = 'running'
      this.#line(run, 'adg', `已启动：${run.info.command.map(quote).join(' ')}`)
      this.#publish(run)
      void writeFile(join(runDir, 'run.json'), JSON.stringify(run.info, null, 2)).catch(() => {})
      return run.info
    } catch (error) {
      await this.#finish(run, run.stopRequested ? 'cancelled' : 'failed', run.stopRequested ? run.stopReason ?? '已停止' : error instanceof Error ? error.message : String(error))
      // Stopped while the game it just started was still loading: the game was only for this run, close it again.
      if (run.halted === true && launchedGame !== undefined) {
        const where = launchedGame
        await this.closeGame(scriptId, where, AbortSignal.timeout(60_000)).then(
          () => this.#options.log.info(`run ${runId}: stopped while starting; closed the game it had started`),
          closing => this.#options.log.warn(`run ${runId}: closing the game it had started failed: ${closing instanceof Error ? closing.message : String(closing)}`),
        )
      }
      return run.info
    }
  }

  /** Update first; whatever happens, the directory the run uses. */
  async #updateFirst(run: ActiveRun, scriptId: string): Promise<string> {
    this.#line(run, 'adg', '检查脚本更新…')
    const result = await this.#options.updateFirst!(scriptId, run.controller.signal)
    run.controller.signal.throwIfAborted()
    const script = this.#options.library.get(scriptId)
    if (result.state === 'updated') this.#line(run, 'adg', `已更新到 ${result.version}`)
    else if (result.state === 'current') this.#line(run, 'adg', '已是最新版本')
    else if (result.state === 'available') {
      this.#line(run, 'adg', result.policy === 'ask'
        ? `有新版本 ${result.version}：设置为先问你再更新，这次用现有版本运行`
        : `有新版本 ${result.version}：设置为不自动更新，这次用现有版本运行`)
    }
    else if (result.state === 'failed') {
      const text = `更新失败，先用现有版本${script.current === undefined ? '' : ` ${script.current} `}运行：${result.error}`
      run.info.warnings.push(text)
      this.#line(run, 'adg', text)
    }
    if (script.dir === undefined) throw new Error(`${script.name} 还没有安装`)
    return script.dir
  }

  /**
   * Open the script's own settings window with the local config in place.
   * When the user closes it, what the script saved is kept in the local copy
   * and the original project config is restored. Without a declared
   * `launch.settings` the main program is opened as it is (most GUIs are
   * their own settings window).
   * @throws Error when the pack declares no program at all.
   */
  async settings(scriptId: string, profile?: string): Promise<RunInfo> {
    const script = this.#options.library.get(scriptId)
    const pack = this.#options.library.packOf(scriptId)
    if (pack === undefined) throw new Error(`${script.name} 没有脚本包，不知道该打开哪个程序`)
    const launch = pack.manifest.launch
    if (launch === undefined) throw new Error(`${pack.manifest.name} 的脚本包没有声明启动程序；可以让 agent 用 script_config_set 修改本地配置`)
    const settings = launch.settings ?? { exe: launch.exe, args: launch.args }
    const manifest: ScriptManifest = {
      ...pack.manifest,
      launch: { exe: settings.exe, args: [], ...(launch.settings === undefined && launch.cwd !== undefined ? { cwd: launch.cwd } : {}), stopAfterDone: false, stopGraceSeconds: 0 },
      tasks: [{
        id: '__settings', title: '修改设置', utterances: [], params: {}, args: settings.args, patches: [],
        resources: { input: 'none' }, success: 'exit-code',
      }],
      logs: { sources: [{ stdout: true, encoding: 'auto' }], rules: [] },
    }
    return this.start(scriptId, '__settings', {}, { manifest, mode: 'settings', profile })
  }

  /**
   * The person is done changing settings in the script's own window
   * (「我已手动改好」): the window is asked to close, so a script that saves on
   * exit gets to; what is still open after a moment is ended; what the script
   * wrote is kept in the local copy (unlike a plain stop).
   * @throws Error when the run is not a settings session still open.
   */
  async finishSettings(runId: string, graceMs = 8_000): Promise<void> {
    const run = this.#run(runId)
    if (run.mode !== 'settings') throw new Error('这不是修改设置的会话')
    if (run.info.endedAt !== undefined) return
    run.keepEdits = true
    run.stopReason ??= '已手动改好，修改已保存'
    this.#line(run, 'adg', '已手动改好：关闭脚本窗口并保存修改…')
    const child = run.child
    if (child !== undefined && child.exitCode === null && child.pid !== undefined) {
      // Closing the window (not ending the process) lets a GUI that saves on exit do so.
      if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T'], { windowsHide: true }, () => {})
      else child.kill('SIGTERM')
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, graceMs)
        timer.unref?.()
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    if (run.info.endedAt === undefined) await this.stop(runId, run.stopReason)
  }

  /**
   * Ask a run to stop: the program's process tree is ended and configs restored.
   * @param reason shown as the outcome instead of "stopped as requested".
   */
  async stop(runId: string, reason?: string, options: { restarting?: boolean } = {}): Promise<void> {
    const run = this.#run(runId)
    // Stopped on purpose: not restarted, also not by a restart already on its way (which is called off).
    if (options.restarting !== true) {
      run.halted = true
      run.info.halted = true
      this.#successorAborts.get(runId)?.abort(new Error(reason ?? '已停止'))
    }
    if (run.info.endedAt !== undefined) {
      this.#publish(run)
      return
    }
    run.stopRequested = true
    if (reason !== undefined) run.stopReason ??= reason
    run.controller.abort(new Error('stopped by user'))
    if (run.child !== undefined && run.child.exitCode === null) {
      run.info.state = 'stopping'
      this.#publish(run)
      // Windows: everything the script started, also what a launcher that already exited left behind (sweep.ts).
      if (process.platform === 'win32' && run.child.pid !== undefined) {
        const swept = await sweepTree(run.child.pid, run.info.startedAt, await this.gameProcesses(run.info.scriptId)).catch(() => undefined)
        if (swept !== undefined && swept.failed.length > 0) this.warn(runId, `有 ${swept.failed.length} 个进程没能结束：${swept.failed.join('；')}`)
        else if (swept !== undefined && swept.ended.length > 1) this.note(runId, `已结束脚本的 ${swept.ended.length} 个进程${swept.kept.length > 0 ? `（游戏和模拟器留着：${swept.kept.join('、')}）` : ''}`)
      }
      await killTree(run.child)
    }
  }

  /** The script's game executable(s): a stop leaves the game running (closing it is game_close / 关闭游戏). */
  async gameProcesses(scriptId: string): Promise<string[]> {
    try {
      const settings = await this.launch.get(scriptId)
      const game = this.#options.library.packOf(scriptId)?.manifest.game
      const names = [settings.pcProcess, game?.pc?.process, settings.pcExe === undefined ? undefined : basename(settings.pcExe)]
      return names.filter((n): n is string => n !== undefined && n !== '').map(n => (/\.exe$/i.test(n) ? n : `${n}.exe`))
    } catch {
      return []
    }
  }

  /**
   * Stop a run (if it is still going) and start its task again with the same
   * parameters; the new run records `retryOf`. A run stopped on purpose is
   * not restarted unless a person asks for it (`byUser`).
   * @throws Error when the task cannot start again (e.g. its resources are busy).
   */
  async repair(runId: string, scriptId: string, taskId: string): Promise<RunInfo> {
    const original = this.#run(runId)
    if (original.info.scriptId !== scriptId || original.info.taskId !== taskId) throw new Error('补偿目标与原运行的脚本或任务不一致')
    if (original.info.endedAt === undefined || original.info.state === 'succeeded') throw new Error('只能补偿已结束且未成功的运行')
    const pending = this.#successors.get(runId)
    if (pending) {
      const successor = await pending
      if (successor) return successor
      throw new Error('先前的补偿未能启动，请检查运行记录后重试')
    }
    return this.restart(runId, '针对原运行的补偿')
  }

  async restart(runId: string, reason: string, options: { byUser?: boolean } = {}): Promise<RunInfo> {
    const run = this.#run(runId)
    if (run.mode !== 'task') throw new Error('设置会话不能重启')
    if (run.halted === true && options.byUser !== true) throw new Error('这次运行已经被停止了，不再重新运行')
    const abort = new AbortController()
    this.#successorAborts.set(runId, abort)
    const next = (async () => {
      if (run.info.endedAt === undefined) {
        this.#line(run, 'adg', `重启：${reason}`)
        await this.stop(runId, `已重启：${reason}`, { restarting: true })
      }
      await run.finished
      // Stopped for good while it was ending (the user, a pipeline): no new run.
      if (abort.signal.aborted || (run.halted === true && options.byUser !== true)) throw new Error('这次运行已经被停止了，不再重新运行')
      return this.start(run.info.scriptId, run.info.taskId, run.info.params, { retryOf: runId, profile: run.info.profile, signal: abort.signal })
    })()
    const successor = next.catch(() => {
      if (this.#successors.get(runId) === successor) this.#successors.delete(runId)
      return undefined
    })
    this.#successors.set(runId, successor)
    return next
  }

  /**
   * The run that directly replaced this one when it was restarted (L0
   * recovery, a retry); undefined when it was not. Who waits on a run (the
   * orchestrator) asks after it ends, and keeps following.
   */
  async successor(runId: string): Promise<RunInfo | undefined> {
    const hold = this.#holds.get(runId)
    if (hold !== undefined) await new Promise<void>(resolve => hold.waiters.push(resolve))
    return this.#successors.get(runId)
  }

  /**
   * Someone is deciding what happens after this run (the monitor recovering,
   * the agent handling an incident, the user's 重试): `successor()` waits
   * until every hold is released, so whoever follows the run sees a restart
   * that comes after the run ended. @returns the release (idempotent).
   */
  hold(runId: string): () => void {
    const entry = this.#holds.get(runId) ?? { count: 0, waiters: [] }
    entry.count++
    this.#holds.set(runId, entry)
    let released = false
    return () => {
      if (released) return
      released = true
      if (--entry.count > 0) return
      this.#holds.delete(runId)
      for (const resolve of entry.waiters.splice(0)) resolve()
    }
  }

  /** The latest ended run of this task that someone is still deciding about and nothing has replaced yet. */
  #heldAttempt(scriptId: string, taskId: string): string | undefined {
    let found: ActiveRun | undefined
    for (const id of this.#holds.keys()) {
      const held = this.#runs.get(id)
      if (held === undefined || held.mode !== 'task' || held.info.endedAt === undefined || held.info.scriptId !== scriptId || held.info.taskId !== taskId || this.#successors.has(id)) continue
      if (found === undefined || held.info.startedAt > found.info.startedAt) found = held
    }
    return found?.info.id
  }

  /** Is someone still deciding about this run? */
  held(runId: string): boolean {
    return this.#holds.has(runId)
  }

  /** The script's process id while it runs (to pause it). */
  processId(runId: string): number | undefined {
    const run = this.#run(runId)
    return run.info.endedAt === undefined ? run.child?.pid : undefined
  }

  /** Add a line to a run's log from outside (the intervention says what it is doing). */
  note(runId: string, text: string): void {
    this.#line(this.#run(runId), 'adg', text)
  }

  /** Add a warning to a run (shown with it), e.g. from the monitor. */
  warn(runId: string, text: string): void {
    const run = this.#run(runId)
    if (run.info.warnings.includes(text)) return
    run.info.warnings.push(text)
    this.#publish(run)
  }

  /** Stop everything (plugin unload). */
  async dispose(): Promise<void> {
    await Promise.all([...this.#runs.values()].filter(r => r.info.endedAt === undefined).map(r => this.stop(r.info.id).catch(() => {})))
    await this.#tidying.catch(() => {})
  }

  #follow(run: ActiveRun, manifest: ScriptManifest, dir: string): void {
    const rules = manifest.logs.rules.map(rule => ({ rule, pattern: new RegExp(rule.match) }))
    const onLine = (source: string) => (text: string) => this.#scriptLine(run, source, text, rules, manifest)
    const tails: LogTail[] = []
    let stdoutEncoding = 'auto'
    for (const source of manifest.logs.sources) {
      if ('stdout' in source) stdoutEncoding = source.encoding
      else {
        const tail = new LogTail(inside(dir, source.path), source.encoding, onLine(source.path), this.#options.pollMs ?? 500)
        void tail.start()
        tails.push(tail)
      }
    }
    const child = run.child!
    const stdout = lineSplitter(stdoutEncoding, onLine('stdout'))
    const stderr = lineSplitter(stdoutEncoding, onLine('stderr'))
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.once('exit', code => {
      void (async () => {
        // 'exit' can come before the last output is read: give the pipes a moment to drain (not 'close', which a
        // program the script started and that kept its handles would hold up).
        const drained = (s: NodeJS.ReadableStream | null) => s === null || (s as { readableEnded?: boolean }).readableEnded === true
          ? Promise.resolve()
          : new Promise<void>(resolve => { s.once('end', () => resolve()); s.once('close', () => resolve()) })
        await Promise.race([Promise.all([drained(child.stdout), drained(child.stderr)]), new Promise(resolve => setTimeout(resolve, 2000))])
        stdout.end()
        stderr.end()
        for (const tail of tails) await tail.stop().catch(() => {})
        if (code !== null) run.info.exitCode = code
        const outcome = run.mode === 'settings'
          ? (run.keepEdits === true ? { state: 'succeeded' as const, reason: '已手动改好，修改已保存' }
            : run.stopRequested ? { state: 'cancelled' as const, reason: '设置会话已停止' } : { state: 'succeeded' as const, reason: '设置窗口已关闭' })
          : judge(run, manifest.tasks.find(t => t.id === run.info.taskId)?.success ?? 'exit-code', code)
        await this.#finish(run, outcome.state, outcome.reason)
      })()
    })
  }

  #scriptLine(run: ActiveRun, source: string, text: string, rules: readonly { rule: LogRule; pattern: RegExp }[], manifest: ScriptManifest): void {
    // The pack's rules see the whole line; the log keeps its head and tail.
    const hit = rules.find(r => r.pattern.test(text))
    const tag = hit === undefined ? undefined : hit.rule.tag ?? hit.rule.level
    text = clipLine(text)
    this.#push(run, { at: this.#now(), source, text, ...(hit === undefined ? {} : { level: hit.rule.level, tag }) })
    if (hit === undefined || tag === undefined) return
    if (!run.info.tags.includes(tag)) {
      run.info.tags.push(tag)
      this.#publish(run)
    }
    if (hit.rule.level === 'error' && run.errorLine === undefined) run.errorLine = text
    if (hit.rule.level === 'done' && !run.doneSeen) {
      run.doneSeen = true
      if (manifest.launch?.stopAfterDone === true) {
        const grace = (manifest.launch.stopGraceSeconds ?? 10) * 1000
        this.#line(run, 'adg', `脚本已报告完成，${grace / 1000} 秒后关闭它`)
        setTimeout(() => { if (run.child?.exitCode === null) void killTree(run.child) }, grace).unref?.()
      }
    }
  }

  async #finish(run: ActiveRun, state: 'succeeded' | 'failed' | 'cancelled', reason: string): Promise<void> {
    if (run.info.endedAt !== undefined) return
    for (const release of run.release.splice(0).reverse()) {
      try {
        await release()
      } catch (error) {
        run.info.warnings.push(`还原配置失败：${error instanceof Error ? error.message : String(error)}；备份在 ${backupDirFor(this.#options.dataDir, run.info.id)}`)
      }
    }
    run.info.state = state
    run.info.outcome = reason
    run.info.endedAt = this.#now()
    this.#line(run, 'adg', `${state === 'succeeded' ? '完成' : state === 'cancelled' ? '已停止' : '失败'}：${reason}`)
    this.#flush(run)
    this.#publish(run)
    const runDir = join(this.#options.dataDir, 'runs', run.info.id)
    await mkdir(runDir, { recursive: true }).catch(() => {})
    await writeFile(join(runDir, 'run.json'), JSON.stringify(run.info, null, 2)).catch(() => {})
    // Whoever waits for the end reads the whole log.
    await run.writing
    this.#options.log.info(`run ${run.info.id} ${state}: ${reason}`)
    run.resolveFinished(run.info)
    void this.tidy().catch(error => this.#options.log.warn(`tidying run logs failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  #line(run: ActiveRun, source: string, text: string): void {
    this.#push(run, { at: this.#now(), source, text })
  }

  #push(run: ActiveRun, line: RunLogLine): void {
    run.lines.push(line)
    if (run.lines.length > KEEP_LINES) run.lines.splice(0, run.lines.length - KEEP_LINES)
    run.pendingLines.push(line)
    // The whole log, kept with the run (one file: log.jsonl, for the agent and the UI); written with the flush.
    run.logText.push(`${JSON.stringify(line)}\n`)
    for (const listener of this.#listeners) {
      try { listener.line?.(run.info, line) } catch { /* a listener's problem, not the run's */ }
    }
    if (run.flushTimer === undefined) run.flushTimer = setTimeout(() => this.#flush(run), 100)
  }

  #flush(run: ActiveRun): void {
    clearTimeout(run.flushTimer)
    run.flushTimer = undefined
    if (run.logText.length > 0) {
      const text = run.logText.splice(0).join('')
      run.writing = run.writing.then(() => this.#writeLog(run, text)).catch(error => {
        this.#options.log.warn(`run ${run.info.id}: writing its log failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    if (run.pendingLines.length === 0) return
    this.#options.onLog(run.info.id, run.pendingLines.splice(0))
  }

  /** Append to the run's log; past LIVE_LOG_MAX it starts over, the part before kept as log.prev.jsonl (as MAA keeps asst.bak.log). */
  async #writeLog(run: ActiveRun, text: string): Promise<void> {
    const dir = join(this.#options.dataDir, 'runs', run.info.id)
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, LOG_FILE), text)
    run.logBytes += Buffer.byteLength(text)
    if (run.logBytes < (this.#options.logLimits?.live ?? LIVE_LOG_MAX)) return
    await rename(join(dir, LOG_FILE), join(dir, PREV_LOG_FILE))
    run.logBytes = 0
  }

  #publish(run: ActiveRun): void {
    const snapshot = { ...run.info, resources: [...run.info.resources], tags: [...run.info.tags], warnings: [...run.info.warnings] }
    this.#options.onState(snapshot)
    for (const listener of this.#listeners) {
      try { listener.state?.(snapshot) } catch { /* a listener's problem, not the run's */ }
    }
  }

  #run(runId: string): ActiveRun {
    const run = this.#runs.get(runId)
    if (run === undefined) throw new Error(`没有运行记录 ${runId}`)
    return run
  }

  #prune(): void {
    const ended = [...this.#runs.values()].filter(r => r.info.endedAt !== undefined).sort((a, b) => b.info.startedAt - a.info.startedAt)
    for (const run of ended.slice(KEEP_RUNS)) this.#runs.delete(run.info.id)
  }
}

function toPattern(search: string): RegExp {
  const slashed = /^\/(.+)\/$/.exec(search)
  if (slashed !== null) {
    try { return new RegExp(slashed[1]!, 'i') } catch { /* not a regex: plain text */ }
  }
  return new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
}

/** Decide the outcome from the script's own signals. */
function judge(run: ActiveRun, success: 'exit-code' | 'done-log', code: number | null): { state: 'succeeded' | 'failed' | 'cancelled'; reason: string } {
  if (run.stopRequested) return { state: 'cancelled', reason: run.stopReason ?? '已按要求停止' }
  if (run.doneSeen) return { state: 'succeeded', reason: run.errorLine === undefined ? '脚本报告已完成' : `脚本报告已完成（期间出现过错误：${run.errorLine}）` }
  if (run.errorLine !== undefined) return { state: 'failed', reason: `脚本报告错误：${run.errorLine}` }
  if (success === 'done-log') return { state: 'failed', reason: `脚本已退出（${exitText(code)}），但没有看到完成标志` }
  return code === 0 ? { state: 'succeeded', reason: '脚本正常退出' } : { state: 'failed', reason: `脚本退出：${exitText(code)}` }
}

/** Windows crash codes people meet with scripts, in words (the rest as they are). */
const NTSTATUS: Readonly<Record<number, string>> = {
  0xC0000142: '程序没能初始化（DLL 初始化失败，常见于权限受限、被沙箱拦下或运行库损坏）',
  0xC0000135: '缺少运行需要的 DLL（可能没装 VC++ 运行库或 .NET）',
  0xC0000005: '程序崩溃了（访问冲突）',
  0xC0000409: '程序崩溃了（栈溢出保护）',
  0xC000013A: '程序被关掉了（关闭窗口或 Ctrl+C）',
  0xE0434352: '程序崩溃了（.NET 未处理的异常）',
}

export function exitText(code: number | null): string {
  if (code === null) return '没有退出代码'
  const unsigned = code < 0 ? code >>> 0 : code
  const known = NTSTATUS[unsigned]
  return known === undefined ? `代码 ${code}` : `代码 0x${unsigned.toString(16).toUpperCase()}：${known}`
}

export function parseDuration(value: string | undefined): number | undefined {
  const match = /^(\d+)(s|m|h)$/.exec(value ?? '')
  if (match === null) return undefined
  return Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 } as const)[match[2] as 's' | 'm' | 'h']
}

/** The game start hooks for the background desktop: the game is started, looked for and launched there. */
function deskGame(desk: BackdeskBridge, line: (text: string) => void): Pick<GameStart, 'processRunning' | 'startProgram' | 'exec'> {
  return {
    processRunning: name => desk.processRunning(name),
    startProgram: exe => { void desk.startProgram(exe).catch(error => line(`在后台桌面启动 ${exe} 失败：${error instanceof Error ? error.message : String(error)}`)) },
    exec: (file, args, options) => desk.exec(file, args, options),
  }
}

/** End a process and everything it started (also one in the background desktop: the same user's). */
export function killTree(child: RunChild): Promise<void> {
  return new Promise(resolve => {
    if (child.pid === undefined || child.exitCode !== null) return resolve()
    child.once('exit', () => resolve())
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    else child.kill('SIGTERM')
    setTimeout(resolve, 10_000).unref?.()
  })
}

function quote(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value
}
