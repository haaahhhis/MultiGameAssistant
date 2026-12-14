/**
 * Starting the game before a run, for scripts that do not start it
 * themselves, without fighting those that do:
 *
 * - `off`: never; `auto` (default): only when the pack says the script will
 *   not start it in this run (`game.selfLaunch`, checked against the config
 *   the run actually uses, e.g. the chosen instance has a 「启动游戏」 task
 *   ticked); `platform`: whenever it is not running.
 * - Never when it is already running (a process for PC games, `pidof` in the
 *   emulator for Android games).
 * - Android games start in the emulator the task uses (after the emulator
 *   itself is up); PC games from the program path the user set.
 *
 * Settings per script: `<dataDir>/configs/<script>/launch.json`.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Game, PathSegment, ScriptManifest, SelfLaunchCondition } from '@adg/pack-schema'
import type { LaunchSettings } from '@adg/protocol'
import { parseConfig } from './choices.ts'
import { inside } from './patch.ts'

export const DEFAULT_LAUNCH: LaunchSettings = { mode: 'auto' }

export class LaunchStore {
  readonly #root: string
  /** The settings as last read or written, for callers that cannot wait (the pipeline check). */
  readonly #seen = new Map<string, LaunchSettings>()
  constructor(dataDir: string) {
    this.#root = join(dataDir, 'configs')
  }

  async get(scriptId: string): Promise<LaunchSettings> {
    let settings: LaunchSettings
    try {
      settings = { ...DEFAULT_LAUNCH, ...JSON.parse(await readFile(join(this.#root, scriptId, 'launch.json'), 'utf8')) as Partial<LaunchSettings> }
    } catch {
      settings = DEFAULT_LAUNCH
    }
    this.#seen.set(scriptId, settings)
    return settings
  }

  /** The settings as last read or written here; undefined before the first read. */
  peek(scriptId: string): LaunchSettings | undefined {
    return this.#seen.get(scriptId)
  }

  async set(scriptId: string, patch: { [K in keyof LaunchSettings]?: LaunchSettings[K] | null | undefined }): Promise<LaunchSettings> {
    const next: Record<string, unknown> = { ...(await this.get(scriptId)) }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      if (value === null || value === '') delete next[key]
      else next[key] = value
    }
    const dir = join(this.#root, scriptId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'launch.json.tmp'), `${JSON.stringify(next, null, 2)}\n`)
    await rename(join(dir, 'launch.json.tmp'), join(dir, 'launch.json'))
    this.#seen.set(scriptId, next as LaunchSettings)
    return next as LaunchSettings
  }
}

/** A condition in words: its note, or the last key of its path. */
function conditionText(condition: SelfLaunchCondition): string {
  if (condition.note !== undefined) return condition.note
  const key = condition.path.findLast(seg => typeof seg === 'string')
  return `脚本设置里打开了 ${key ?? condition.file}`
}

/** "脚本自己会启动游戏" in words, for the settings page. */
export function describeSelfLaunch(game: Game | undefined): string {
  if (game === undefined || game.selfLaunch === 'never') return '脚本不会自己启动游戏'
  if (game.selfLaunch === 'always') return '脚本自己会启动游戏'
  return `${[...new Set(game.selfLaunch.map(conditionText))].join('，或')}时，脚本自己会启动游戏`
}

/**
 * Whether the script starts the game itself in this run, judged from the
 * config files now in its directory; `params` (the run's parameters) fill
 * `{placeholders}` in `where` segments.
 * @returns why it does (the condition in words), or undefined when it does not.
 */
export async function scriptLaunchesGame(game: Game | undefined, scriptDir: string, params: Readonly<Record<string, string | number | boolean>> = {}): Promise<string | undefined> {
  if (game === undefined || game.selfLaunch === 'never') return undefined
  if (game.selfLaunch === 'always') return '脚本自己会启动游戏'
  for (const condition of game.selfLaunch) {
    try {
      const node = valueAt(parseConfig(condition.file, await readFile(inside(scriptDir, condition.file), 'utf8')), condition.path, params)
      if (node === undefined) continue
      if (condition.equals !== undefined ? same(node, condition.equals) : someMatches(node, condition.some ?? {})) return conditionText(condition)
    } catch { /* missing or unreadable: does not say so */ }
  }
  return undefined
}

/** The value at `path`; undefined when anything along it is missing (or a placeholder has no value). */
function valueAt(data: unknown, path: readonly PathSegment[], params: Readonly<Record<string, string | number | boolean>>): unknown {
  let node = data
  for (const seg of path) {
    if (node === null || typeof node !== 'object') return undefined
    if (typeof seg === 'object') {
      if (!Array.isArray(node)) return undefined
      const wanted = seg.where.equals.replace(/\{([A-Za-z][A-Za-z0-9_.]*)\}/g, (whole, name: string) => params[name] === undefined ? whole : String(params[name]))
      if (/\{[A-Za-z][A-Za-z0-9_.]*\}/.test(wanted)) return undefined
      node = node.find(item => item !== null && typeof item === 'object' && String((item as Record<string, unknown>)[seg.where.field]) === wanted)
    } else {
      node = (node as Record<string | number, unknown>)[seg]
    }
  }
  return node
}

function same(value: unknown, expected: string | number | boolean): boolean {
  return value !== null && typeof value !== 'object' && String(value).toLowerCase() === String(expected).toLowerCase()
}

/** Some item of the list (or the one object) has every field as given. */
function someMatches(node: unknown, fields: NonNullable<SelfLaunchCondition['some']>): boolean {
  const items = Array.isArray(node) ? node : node !== null && typeof node === 'object' ? [node] : []
  return items.some(item => item !== null && typeof item === 'object' && Object.entries(fields).every(([field, want]) => {
    const value = (item as Record<string, unknown>)[field]
    return typeof want === 'object' ? value !== null && typeof value !== 'object' && value !== undefined && new RegExp(want.match, 'i').test(String(value)) : same(value, want)
  }))
}

/** What the runner needs to start (and close) an Android game. */
export interface AndroidPort {
  appRunning?(address: string, pkg: string): Promise<boolean>
  launchApp?(address: string, pkg: string): Promise<void>
  stopApp?(address: string, pkg: string): Promise<void>
}

export interface GameStart {
  readonly manifest: ScriptManifest
  readonly settings: LaunchSettings
  readonly input: 'desktop' | 'window' | 'adb' | 'none'
  readonly scriptDir: string
  /** The run's task parameters, for `selfLaunch` conditions (e.g. the chosen instance). */
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined
  readonly address?: string | undefined
  readonly android: AndroidPort | undefined
  readonly signal: AbortSignal
  readonly line: (text: string) => void
  /** The game was started here (not found running): a run stopped before its script starts closes it again. */
  readonly launched?: (where: 'emulator' | 'pc') => void
  /** Injected for tests. */
  readonly processRunning?: (name: string) => Promise<boolean>
  readonly startProgram?: (exe: string) => void
  readonly stopProgram?: (name: string, force: boolean) => Promise<void>
  readonly launchMaaEnd?: (start: GameStart) => Promise<void>
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Run a program to its end somewhere else (the background desktop); execFile here otherwise. */
  readonly exec?: (file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined }) => Promise<{ code: number | null; stdout: string; stderr: string }>
}

/** How long a PC game may take to close after being asked before it is ended. */
const CLOSE_GRACE_MS = 15_000

/**
 * Close the game (the user said so once the agent was done with it): the app
 * in the emulator, or the PC game's process — asked to close first, ended if
 * it is still there after a while. The emulator itself stays up.
 * @returns false when it was not running. @throws Error when it is not known how to find it.
 */
export async function closeGame(stop: Omit<GameStart, 'scriptDir'>): Promise<boolean> {
  const { manifest, settings, line } = stop
  const game = manifest.game
  const name = game?.name ?? '游戏'
  const sleep = stop.sleep ?? delay
  if (stop.input === 'adb') {
    const pkg = settings.androidPackage ?? game?.android?.package
    if (pkg === undefined) throw new Error(`不知道${name}在模拟器里的包名：在脚本页「启动游戏」里填写`)
    if (stop.address === undefined || stop.android?.stopApp === undefined) throw new Error('模拟器插件没有加载，不能关闭游戏')
    if (!(await stop.android.appRunning?.(stop.address, pkg).catch(() => false) ?? true)) {
      line(`${name}（${pkg}）没有在模拟器里运行`)
      return false
    }
    await stop.android.stopApp(stop.address, pkg)
    line(`已关闭模拟器里的${name}（${pkg}），模拟器还开着`)
    return true
  }
  const processName = settings.pcProcess ?? game?.pc?.process ?? (settings.pcExe === undefined ? undefined : basename(settings.pcExe))
  if (processName === undefined) throw new Error(`不知道${name}的进程名：在脚本页「启动游戏」里设置程序位置`)
  const running = stop.processRunning ?? processRunning
  const end = stop.stopProgram ?? stopProgram
  if (!(await running(processName))) {
    line(`${name}（${processName}）没有在运行`)
    return false
  }
  await end(processName, false)
  for (let waited = 0; waited < CLOSE_GRACE_MS && await running(processName); waited += 1000) await sleep(1000, stop.signal)
  if (await running(processName)) {
    await end(processName, true)
    line(`${name}（${processName}）没有自己退出，已强制结束`)
  } else {
    line(`已关闭${name}（${processName}）`)
  }
  return true
}

/**
 * Start the game when it is needed and nobody else will.
 * @throws Error when it was needed but could not be started.
 */
export async function ensureGame(start: GameStart): Promise<void> {
  const { manifest, settings, line } = start
  if (settings.mode === 'off') return
  const game = manifest.game
  const sleep = start.sleep ?? delay
  const startupMs = (game?.startupSeconds ?? 30) * 1000
  const name = game?.name ?? '游戏'
  if (settings.mode === 'auto') {
    const why = await scriptLaunchesGame(game, start.scriptDir, start.params)
    if (why !== undefined) {
      line(`${name}由脚本自己启动（${why}），本应用不再启动`)
      return
    }
  }

  if (start.input === 'adb') {
    const pkg = settings.androidPackage ?? game?.android?.package
    if (pkg === undefined || start.address === undefined || start.android?.launchApp === undefined) return
    if (await start.android.appRunning?.(start.address, pkg).catch(() => false)) {
      line(`${name}（${pkg}）已经在模拟器里运行`)
      return
    }
    line(`在模拟器里启动${name}（${pkg}）`)
    await start.android.launchApp(start.address, pkg)
    start.launched?.('emulator')
    if (startupMs > 0) {
      line(`等${name}启动 ${startupMs / 1000} 秒`)
      await sleep(startupMs, start.signal)
    }
    return
  }

  if (start.input === 'desktop' || start.input === 'window') {
    const exe = settings.pcExe
    const processName = settings.pcProcess ?? game?.pc?.process ?? (exe === undefined ? undefined : basename(exe))
    const maaend = settings.pcLaunch === 'maaend'
    if (exe === undefined && !maaend) return
    const running = start.processRunning ?? processRunning
    if (processName !== undefined && await running(processName)) {
      line(`${name}（${processName}）已经在运行`)
      return
    }
    if (maaend) {
      line(`通过 MaaEnd LaunchGamePC 启动${name}（官方启动器）`)
      start.launched?.('pc')
      await (start.launchMaaEnd ?? launchMaaEnd)(start)
      return
    }
    if (exe === undefined) return
    line(`启动${name}：${exe}`)
    ;(start.startProgram ?? startProgram)(exe)
    start.launched?.('pc')
    // Wait for it to show up (launchers may take a while), then give it time to load.
    for (let waited = 0; processName !== undefined && waited < 90_000 && !(await running(processName)); waited += 2000) await sleep(2000, start.signal)
    if (startupMs > 0) {
      line(`等${name}启动 ${startupMs / 1000} 秒`)
      await sleep(startupMs, start.signal)
    }
  }
}

/** Reuse MaaEnd's launcher recognition pipeline; never start Endfield.exe directly. */
export function launchMaaEnd(start: GameStart): Promise<void> {
  if (!start.scriptDir) return Promise.reject(new Error('MaaEnd 尚未安装，无法运行 LaunchGamePC'))
  const launcher = start.settings.pcExe
  if (launcher !== undefined && !/(?:^|[\\/])launcher\.exe$/i.test(launcher)) {
    return Promise.reject(new Error('MaaEnd 启动路径必须是官方 Launcher.exe，不能直接运行 Endfield.exe；清除路径可自动查找'))
  }
  const options = {
    LaunchGamePCRegion: start.settings.pcRegion ?? 'CN',
    LaunchGamePCLauncherPath: launcher === undefined ? 'Auto' : 'Manual',
    ...(launcher === undefined ? {} : { LaunchGamePCLauncherExe: { LauncherExe: launcher } }),
    LaunchGamePCGameSetting: 'No',
  }
  const program = join(start.scriptDir, 'agent', 'go-service.exe')
  const args = ['--pretask', 'LaunchGamePC', JSON.stringify(options)]
  if (start.exec !== undefined) {
    return start.exec(program, args, { cwd: start.scriptDir, timeoutMs: 240_000, signal: start.signal }).then(result => {
      if (result.code !== 0) throw new Error(`MaaEnd LaunchGamePC 启动失败（退出码 ${result.code}）${result.stderr.trim() ? `\n${result.stderr.trim().slice(-2000)}` : ''}`)
      start.line('MaaEnd LaunchGamePC 完成，游戏窗口已就绪')
    })
  }
  return new Promise((resolve, reject) => {
    execFile(program, args, {
      cwd: start.scriptDir, signal: start.signal, timeout: 240_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    }, (error, _stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`MaaEnd LaunchGamePC 启动失败：${error.message}${stderr.trim() ? `\n${stderr.trim().slice(-2000)}` : ''}`, { cause: error }))
        return
      }
      start.line('MaaEnd LaunchGamePC 完成，游戏窗口已就绪')
      resolve()
    })
  })
}

/** Is a process with this image name running? (Windows `tasklist`.) */
export function processRunning(name: string): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const image = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`
  return new Promise(resolve => {
    execFile('tasklist.exe', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 15_000 }, (_error, stdout) => {
      resolve(String(stdout).toLowerCase().includes(`"${image.toLowerCase()}"`))
    })
  })
}

/** Close every process with this image name (and its children); `force` ends it without asking. */
export function stopProgram(name: string, force: boolean): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve()
  const image = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`
  return new Promise(resolve => {
    execFile('taskkill.exe', ['/IM', image, '/T', ...(force ? ['/F'] : [])], { windowsHide: true, timeout: 15_000 }, () => resolve())
  })
}

/** Start a program on its own, not as our child (it outlives the run). */
export function startProgram(exe: string): void {
  const child = spawn(exe, [], { cwd: dirname(exe), detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', () => {})
  child.unref()
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
}
