/**
 * The background desktop (后台桌面): a Windows child session — a second
 * desktop of the same user on the same PC, signed in over a loopback Remote
 * Desktop connection — where desktop scripts, their games and the screen
 * tools work without taking the person's mouse and keyboard.
 *
 *   Node ──JSON lines──▶ AdgBackdesk -viewer  (this session: the Remote Desktop window)
 *                               │ named pipe, this user only, both ends checked
 *                               ▼
 *                        AdgBackdesk -agent   (the child session: windows, input, programs)
 *
 * The helper is compiled on the PC (native.ts). Its files, the settings, the
 * one-time setup's record and the logs are in `<dataDir>/backdesk/`.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { compileCSharp, sourceHash, WIN_CSHARP } from '@adg/intervene'
import { runElevated } from '@adg/installer'
import type { BackdeskCheck, BackdeskSelfTest, BackdeskSettings, BackdeskStatus } from '@adg/protocol'
import { commandLine } from './args.ts'
import { BACKDESK_CS, BACKDESK_REFERENCES, BUILD_PLACEHOLDER } from './native.ts'
import { RemoteChild } from './remote-child.ts'
import { Viewer, type ViewerEvent } from './viewer.ts'

export const DEFAULT_SETTINGS: BackdeskSettings = { width: 1920, height: 1080 }

/** What `-check` prints (native.ts BdCheck). */
export interface RawCheck {
  readonly edition: string
  readonly product: string
  readonly build: string
  readonly version: string | null
  readonly home: boolean
  readonly session: number
  readonly remoteSession: boolean
  readonly elevated: boolean
  /** The helper's own integrity level (low when its file is marked so: then Windows refuses it). */
  readonly integrity: string
  readonly account: string
  readonly childSessionsApi: boolean
  readonly childSessionsEnabled: boolean
  readonly childSession: number | null
  readonly denyConnections: number | null
  readonly denyConnectionsPolicy: number | null
  readonly hardwareGraphics: number | null
  readonly suppressWhenMinimized: number | null
  readonly limitBlankPasswordUse: number | null
  readonly passwordLess: number | null
  readonly serviceDll: string | null
  readonly termsrvNative: boolean
  readonly termService: string
  readonly adapters: readonly string[]
  readonly savedPassword: boolean
  readonly build_id: string
}

export function toCheck(raw: RawCheck): BackdeskCheck {
  return {
    os: `${raw.product} ${raw.build}${raw.version === null || raw.version === '' ? '' : `（${raw.version}）`}`,
    home: raw.home,
    api: raw.childSessionsApi,
    enabled: raw.childSessionsEnabled,
    remoteSession: raw.remoteSession,
    elevated: raw.elevated,
    integrity: raw.integrity,
    connectionsDenied: raw.denyConnections === 1 || raw.denyConnectionsPolicy === 1,
    termsrvNative: raw.termsrvNative,
    termService: raw.termService,
    drawsMinimized: raw.suppressWhenMinimized === 2,
    hardwareGraphics: raw.hardwareGraphics === 1,
    adapters: [...raw.adapters],
    account: raw.account,
    savedPassword: raw.savedPassword,
    blankPasswordAllowed: raw.limitBlankPasswordUse === 0,
  }
}

/** Why the background desktop cannot work on this PC at all; undefined when it can. */
export function unsupported(check: BackdeskCheck): string | undefined {
  if (check.home) return 'Windows 家庭版没有远程桌面功能，用不了后台桌面（专业版、企业版、教育版可以）'
  if (!check.api) return '这个 Windows 版本没有子会话功能，用不了后台桌面（需要 Windows 10 1803 或更新的版本）'
  if (check.integrity === 'low') return '本应用以「低完整性」运行（被当成不可信的程序），Windows 不让它开后台桌面：请正常安装后从开始菜单或桌面快捷方式打开'
  return undefined
}

/** A failed sign-in, for people (`noPassword`: the account is known to have none). */
export function disconnectText(event: Extract<ViewerEvent, { event: 'rdp' }>, noPassword = false): string {
  if (event.signIn !== undefined) {
    const after = event.passwordForgotten === true ? '。保存的密码已删除，请在「设置 → 后台桌面」重新保存' : ''
    return `登录后台桌面被 Windows 拒绝：${event.signIn}${after}${noPassword ? '。这个账户没有密码：在「设置 → 后台桌面 → 登录密码」里看怎么办' : ''}`
  }
  const why = event.text !== undefined && event.text.trim() !== '' ? event.text.trim() : `原因代码 ${event.reason ?? '?'}`
  return `后台桌面的连接断开了：${why}（代码 ${event.reason ?? '?'} / ${event.extended ?? 0}）`
}

export interface BackdeskOptions {
  /** The app's data folder: the background desktop keeps its files in `<dataDir>/backdesk/`. */
  readonly dataDir: string
  readonly log: { info(message: string): void; warn(message: string): void }
  /** Something people see changed (state, window, runs, the self-check). */
  readonly onChange?: () => void
  /** Injected in tests. */
  readonly runElevated?: (file: string, args: readonly string[]) => Promise<number>
}

const LOG_MAX = 2 * 1024 * 1024

export class Backdesk {
  readonly dir: string
  readonly binDir: string
  readonly logFile: string
  readonly stateFile: string
  readonly #settingsFile: string
  readonly #options: BackdeskOptions
  #exe: Promise<string> | undefined
  #viewer: Viewer | undefined
  #check: { raw: RawCheck; check: BackdeskCheck } | undefined
  #settings: BackdeskSettings | undefined
  /** The screen size it is signed in at, and the one to sign in at next (a pack's). */
  #size: { width: number; height: number } | undefined
  #nextSize: { width: number; height: number } | undefined
  /** The account has no password (found when saving it), kept in `account.json`. */
  #noPassword: boolean | undefined
  #phase: 'idle' | 'starting' | 'ready' | 'error' = 'idle'
  #text = ''
  #session: number | undefined
  #rdpConnected = false
  #agentReady = false
  #visible = false
  #preparing: Promise<{ session: number }> | undefined
  readonly #children = new Map<number, RemoteChild>()
  /** Output and exits of programs whose pid has not been answered yet. */
  readonly #early = new Map<number, Array<Extract<ViewerEvent, { event: 'out' | 'exit' }>>>()
  readonly #holds = new Set<string>()
  #selfTest: BackdeskSelfTest | undefined
  #logging: Promise<void> = Promise.resolve()

  constructor(options: BackdeskOptions) {
    this.#options = options
    this.dir = join(options.dataDir, 'backdesk')
    this.binDir = join(this.dir, 'bin')
    this.logFile = join(this.dir, 'backdesk.log')
    this.stateFile = join(this.dir, 'setup-state.json')
    this.#settingsFile = join(this.dir, 'settings.json')
  }

  /** It is signed in and its helper answers. */
  get ready(): boolean {
    return this.#agentReady && this.#viewer?.running === true
  }

  get runs(): number {
    return this.#holds.size
  }

  /** The helper's native log (next to its program). */
  async nativeLogFile(): Promise<string> {
    return join(dirname(await this.exe()), 'backdesk-native.log')
  }

  /**
   * The helper program, compiled once per version. Kept in `<dataDir>/backdesk/bin`, unless Windows marks
   * programs there low integrity (a data folder made by a low-integrity process, as in development): then in a
   * folder of its own under the temp folder, where it runs as this app does.
   */
  exe(): Promise<string> {
    this.#exe ??= (async () => {
      const build = sourceHash({ sources: [WIN_CSHARP, BACKDESK_CS], target: 'winexe', references: BACKDESK_REFERENCES })
      const compile = (dir: string) => compileCSharp({ sources: [WIN_CSHARP, BACKDESK_CS.replace(BUILD_PLACEHOLDER, build)], target: 'winexe', references: BACKDESK_REFERENCES, dir, name: 'AdgBackdesk' })
      const exe = await compile(this.binDir)
      const raw = await runCheck(exe).catch(() => undefined)
      if (raw?.integrity !== 'low') return exe
      const elsewhere = await compile(join(tmpdir(), 'MultiGameAssistant-backdesk'))
      const again = await runCheck(elsewhere).catch(() => undefined)
      if (again === undefined || again.integrity === 'low') return exe
      this.#line(`${this.binDir} is marked low integrity: the helper runs from ${dirname(elsewhere)} instead`)
      return elsewhere
    })().catch(error => { this.#exe = undefined; throw error })
    return this.#exe
  }

  /** Read the PC's settings (nothing is changed). */
  async check(refresh = false): Promise<{ raw: RawCheck; check: BackdeskCheck }> {
    if (this.#check !== undefined && !refresh) return this.#check
    const raw = await runCheck(await this.exe())
    this.#check = { raw, check: toCheck(raw) }
    return this.#check
  }

  async settings(): Promise<BackdeskSettings> {
    if (this.#settings !== undefined) return this.#settings
    try {
      const saved = JSON.parse(await readFile(this.#settingsFile, 'utf8')) as Partial<BackdeskSettings>
      this.#settings = { ...DEFAULT_SETTINGS, ...saved }
    } catch {
      this.#settings = { ...DEFAULT_SETTINGS }
    }
    return this.#settings
  }

  async setSettings(patch: { readonly [K in keyof BackdeskSettings]?: BackdeskSettings[K] | undefined }): Promise<BackdeskSettings> {
    const next = { ...(await this.settings()), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as BackdeskSettings
    await mkdir(this.dir, { recursive: true })
    await writeFile(`${this.#settingsFile}.tmp`, `${JSON.stringify(next, null, 2)}\n`)
    await rename(`${this.#settingsFile}.tmp`, this.#settingsFile)
    this.#settings = next
    this.#changed()
    return next
  }

  async status(refresh = false): Promise<BackdeskStatus> {
    let check: BackdeskCheck | undefined
    let problem: string | undefined
    try {
      check = (await this.check(refresh)).check
    } catch (error) {
      problem = message(error)
    }
    const settings = await this.settings()
    const base = {
      settings, windowVisible: this.#visible, setupDone: existsSync(this.stateFile), runs: this.#holds.size, logFile: this.logFile, noPassword: await this.#readNoPassword(),
      ...(check === undefined ? {} : { check }), ...(this.#session === undefined ? {} : { session: this.#session }), ...(this.#selfTest === undefined ? {} : { selfTest: this.#selfTest }),
    }
    if (check === undefined) return { ...base, state: 'unsupported', text: problem ?? '读不出这台电脑的设置' }
    const no = unsupported(check)
    if (no !== undefined) return { ...base, state: 'unsupported', text: no }
    if (!check.enabled) return { ...base, state: 'off', text: '还没有开启：点「开启后台桌面」（要管理员权限，只做一次）' }
    if (this.#phase === 'starting') return { ...base, state: 'starting', text: this.#text || '正在启动…' }
    if (this.#phase === 'error' && !this.ready) return { ...base, state: 'error', text: this.#text }
    if (this.ready) return { ...base, state: 'ready', text: this.#rdpConnected ? `已登录，子会话 ${this.#session ?? '?'}` : `助手在运行，但窗口的连接断开了（子会话 ${this.#session ?? '?'}）` }
    return { ...base, state: 'idle', text: this.#text || '已开启，没有登录：有脚本要在后台桌面运行时会自动登录' }
  }

  /**
   * The one-time Windows setup as administrator (or `undo` it).
   * @throws Error when it was refused or failed.
   */
  async setup(undo = false): Promise<void> {
    const exe = await this.exe()
    if (undo && this.#session !== undefined) await this.logoff(true).catch(() => {})
    await mkdir(this.dir, { recursive: true })
    this.#line(`${undo ? 'undo setup' : 'setup'}: asking for administrator rights`)
    const code = await (this.#options.runElevated ?? runElevated)(exe, [undo ? '-restore' : '-setup', this.stateFile])
    this.#line(`${undo ? 'undo setup' : 'setup'}: exit ${code}`)
    await this.check(true).catch(() => undefined)
    this.#changed()
    if (code === 1223) throw new Error('没有得到管理员授权（取消了 Windows 的提示）')
    if (code === 3) throw new Error('Windows 没能开启子会话功能（看「后台桌面」日志里的详情）')
    if (code !== 0) throw new Error(`${undo ? '还原' : '设置'}没有完成（退出码 ${code}），详情在后台桌面的日志里`)
  }

  /**
   * Signed in with its helper answering, signing in when needed (at most one sign-in at a time).
   * @throws Error saying what to do.
   */
  async prepare(options: { signal?: AbortSignal | undefined; onStatus?: (text: string) => void; show?: boolean; resolution?: { width: number; height: number } | undefined } = {}): Promise<{ session: number }> {
    const onStatus = options.onStatus ?? (() => {})
    let ready: Promise<{ session: number }>
    if (this.ready && this.#rdpConnected && this.#session !== undefined) ready = Promise.resolve({ session: this.#session })
    else {
      // A first sign-in at the size asked for.
      if (options.resolution !== undefined && this.#preparing === undefined) this.#nextSize = options.resolution
      ready = this.#preparing ??= this.#prepare(onStatus, options.show === true).finally(() => { this.#preparing = undefined })
    }
    const signal = options.signal
    const done = signal === undefined ? ready : (signal.throwIfAborted(), Promise.race([ready, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]))
    const result = await done
    await this.#fit(options.resolution, onStatus)
    return result
  }

  /**
   * The background desktop at the screen size a script's pack asks for: changed while signed in (checked
   * that it took), unless other runs use it; otherwise it is used at the next sign-in.
   */
  async #fit(want: { width: number; height: number } | undefined, onStatus: (text: string) => void): Promise<void> {
    const viewer = this.#viewer
    if (want === undefined || viewer === undefined) return
    const now = this.#size
    if (now !== undefined && now.width === want.width && now.height === want.height) return
    const text = `${want.width}×${want.height}`
    const was = now === undefined ? '另一个分辨率' : `${now.width}×${now.height}`
    if (this.#holds.size > 0) {
      onStatus(`后台桌面现在是 ${was}，这个脚本的游戏要 ${text}；有别的运行在用后台桌面，先不改`)
      return
    }
    onStatus(`把后台桌面调成 ${text}（脚本包说明游戏要这个分辨率）`)
    const asked = await viewer.request<{ resized: boolean; error?: string }>('resize', want, 20_000).catch((error: unknown) => ({ resized: false, error: message(error) }))
    if (asked.resized) {
      await new Promise(resolve => setTimeout(resolve, 2500))
      const monitors = await this.call<Array<{ width: number; height: number; primary: boolean }>>('monitors').catch(() => [])
      const screen = monitors.find(m => m.primary) ?? monitors[0]
      if (screen !== undefined && screen.width === want.width && screen.height === want.height) {
        this.#size = want
        this.#line(`resized to ${text}`)
        return
      }
      this.#line(`asked for ${text}, the screen is ${screen === undefined ? 'unknown' : `${screen.width}x${screen.height}`}`)
    }
    this.#nextSize = want
    onStatus(`没能直接把后台桌面调成 ${text}${asked.error === undefined ? '' : `（${asked.error}）`}：下次登录后台桌面时用这个分辨率`)
  }

  async #prepare(onStatus: (text: string) => void, show: boolean): Promise<{ session: number }> {
    const say = (text: string) => { this.#set('starting', text); onStatus(text); this.#line(text) }
    try {
      say('检查后台桌面能不能用…')
      const { check } = await this.check(true)
      const no = unsupported(check)
      if (no !== undefined) throw new Error(no)
      if (!check.enabled) throw new Error('还没有开启后台桌面：在「设置 → 后台桌面」点「开启后台桌面」（要管理员权限，只做一次）')
      const viewer = await this.#startViewer()
      let status = await viewer.status()
      if (status.connected !== 1 || status.childSession === null) {
        say(status.savedPassword ? '登录后台桌面…' : '登录后台桌面：没有保存密码，请在弹出的「后台桌面」窗口里输入 Windows 密码')
        try {
          await this.#connect(viewer, status.savedPassword, show)
        } catch (error) {
          // An empty saved password (an account without one) that Windows would not take as it is: its
          // own sign-in window then, where the person just confirms.
          if (!status.savedPassword || !(await this.#readNoPassword())) throw error
          this.#line(`signing in with the empty password failed (${message(error)}): Windows asks now`)
          say('空密码没能直接登录：请在弹出的 Windows 登录窗口里点「确定」')
          await this.#connect(viewer, false, true, true)
        }
        status = await viewer.status()
      }
      if (status.childSession === null) throw new Error('后台桌面登录了，但 Windows 没有给出它的会话编号')
      this.#session = status.childSession
      this.#rdpConnected = status.connected === 1
      this.#visible = status.visible
      say(`启动后台桌面（子会话 ${status.childSession}）里的助手…`)
      const agent = await viewer.request<{ session: number; started: boolean; ms?: number; attempts?: number }>('agent', { timeoutMs: 60_000 }, 90_000)
      this.#agentReady = true
      this.#session = agent.session
      this.#line(`agent ready in session ${agent.session}${agent.started ? ` (started, ${agent.ms ?? '?'} ms, ${agent.attempts ?? 1} attempt${agent.attempts === 1 ? '' : 's'})` : ''}`)
      this.#set('ready', `已登录，子会话 ${agent.session}`)
      return { session: agent.session }
    } catch (error) {
      this.#set('error', message(error))
      this.#line(`start failed: ${message(error)}`)
      throw error
    }
  }

  async #startViewer(): Promise<Viewer> {
    if (this.#viewer?.running === true) return this.#viewer
    const viewer = this.#viewer ?? new Viewer(await this.exe(), line => this.#line(line))
    if (this.#viewer === undefined) {
      this.#viewer = viewer
      viewer.on('event', event => this.#onEvent(event))
      viewer.on('exit', () => {
        this.#agentReady = false
        this.#rdpConnected = false
        this.#visible = false
        this.#lostAll('后台桌面的窗口程序退出了，看不到这个程序后面的输出了')
        if (this.#phase !== 'error') this.#set('idle', '')
      })
    }
    await viewer.start()
    return viewer
  }

  /** Connect the window to the child session and wait until signed in. */
  async #connect(viewer: Viewer, saved: boolean, show: boolean, prompt = false): Promise<void> {
    const settings = await this.settings()
    const size = this.#nextSize ?? { width: settings.width, height: settings.height }
    const waitMs = saved ? 90_000 : 180_000
    let cleanup = () => {}
    const signedIn = new Promise<void>((resolve, reject) => {
      const done = (fn: () => void) => { cleanup(); fn() }
      const onEvent = (event: ViewerEvent) => {
        if (event.event === 'rdp' && event.state === 'login') done(resolve)
        else if (event.event === 'rdp' && event.state === 'disconnected') done(() => reject(new Error(disconnectText(event, this.#noPassword === true))))
      }
      // In case the sign-in event does not come: connected with a session for two looks in a row.
      let seen = 0
      const poll = setInterval(() => {
        void viewer.status().then(s => { seen = s.connected === 1 && s.childSession !== null ? seen + 1 : 0; if (seen >= 2) done(resolve) }, () => {})
      }, 2000)
      const timer = setTimeout(() => done(() => reject(new Error(saved ? `登录后台桌面超时（${waitMs / 1000} 秒）` : '等输入密码超时（3 分钟）：可以先在「设置 → 后台桌面」保存密码'))), waitMs)
      cleanup = () => { viewer.off('event', onEvent); clearInterval(poll); clearTimeout(timer) }
      viewer.on('event', onEvent)
    })
    try {
      await viewer.request('connect', { width: size.width, height: size.height, show, prompt }, 30_000)
    } catch (error) {
      cleanup()
      throw error
    }
    await signedIn
    this.#size = size
    this.#nextSize = undefined
    // Its shell starts after the sign-in; the helper is started in it next.
    await new Promise(resolve => setTimeout(resolve, 1500))
  }

  #onEvent(event: ViewerEvent): void {
    switch (event.event) {
      case 'rdp':
        if (event.state === 'disconnected') {
          this.#rdpConnected = false
          this.#line(`disconnected: ${disconnectText(event)}`)
          if (this.#phase === 'ready') this.#set('ready', '')
          this.#changed()
        } else if (event.state === 'login') {
          if (event.childSession !== undefined) this.#session = event.childSession
          this.#rdpConnected = true
          this.#line(`signed in (child session ${event.childSession ?? '?'})`)
          this.#changed()
        } else {
          this.#line(`rdp ${event.state}`)
        }
        return
      case 'state':
        this.#rdpConnected = event.connected === 1
        this.#changed()
        return
      case 'window':
        this.#visible = event.visible
        this.#changed()
        return
      case 'agent':
        this.#agentReady = false
        this.#line('the helper in the background desktop went away')
        this.#lostAll('后台桌面里的助手断开了，看不到这个程序后面的输出了')
        this.#changed()
        return
      case 'hello':
        this.#line(`helper ${event.hello.build} in session ${event.hello.session} (pid ${event.hello.pid}${event.hello.elevated ? ', administrator' : ''})`)
        return
      case 'out':
      case 'exit': {
        const child = this.#children.get(event.pid)
        if (child === undefined) {
          const list = this.#early.get(event.pid) ?? []
          list.push(event)
          this.#early.set(event.pid, list)
          // Programs nobody waits for (an earlier connection's): keep only the latest few.
          if (this.#early.size > 64) this.#early.delete(this.#early.keys().next().value!)
          return
        }
        this.#deliver(child, event)
        return
      }
    }
  }

  #deliver(child: RemoteChild, event: Extract<ViewerEvent, { event: 'out' | 'exit' }>): void {
    if (event.event === 'out') child.output(event.stream, Buffer.from(event.data, 'base64'))
    else {
      child.exited(event.code)
      if (child.pid !== undefined) this.#children.delete(child.pid)
    }
  }

  #lostAll(why: string): void {
    for (const child of this.#children.values()) {
      child.output('stderr', Buffer.from(`[多游戏助手] ${why}\r\n`, 'utf8'))
      child.exited(null)
    }
    this.#children.clear()
    this.#early.clear()
  }

  /**
   * One operation of the helper inside the background desktop.
   * @throws Error when it is not running.
   */
  call<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const viewer = this.#viewer
    if (viewer === undefined || !this.ready) return Promise.reject(new Error('后台桌面没有在运行：在「设置 → 后台桌面」点「启动」，或运行一个设成在后台桌面运行的脚本'))
    // Screenshots come back in the answer and are written here: the background desktop need not see this
    // app's folders (it does not, for one: those of an app started from a packaged app such as Claude's).
    if ((op === 'capture' || op === 'captureRect') && typeof args['path'] === 'string') {
      const { path, ...rest } = args as Record<string, unknown> & { path: string }
      return viewer.agent<{ png?: unknown; x?: number; y?: number; width?: number; height?: number }>(op, rest, timeoutMs).then(async answer => {
        if (typeof answer?.png !== 'string') throw new Error('后台桌面的助手没有送回截图')
        await writeFile(path, Buffer.from(answer.png, 'base64'))
        return (op === 'capture' ? { x: answer.x, y: answer.y, width: answer.width, height: answer.height } : true) as T
      })
    }
    return viewer.agent<T>(op, args, timeoutMs)
  }

  /** Start a program in the background desktop with its output followed (like spawn). */
  spawn(file: string, args: readonly string[], options: { cwd: string; verbatim?: boolean }): RemoteChild {
    const child = new RemoteChild(pid => this.call('kill', { pid, force: true }, 20_000))
    this.call<number>('spawn', { file, arguments: commandLine(args, options.verbatim === true), cwd: options.cwd }, 30_000).then(pid => {
      this.#children.set(pid, child)
      child.started(pid)
      this.#line(`started ${basename(file)} (pid ${pid}) in the background desktop`)
      for (const event of this.#early.get(pid) ?? []) this.#deliver(child, event)
      this.#early.delete(pid)
    }, error => child.failed(new Error(`没能在后台桌面启动 ${basename(file)}：${message(error)}`)))
    return child
  }

  /** Start a program there on its own (a game). */
  async startProgram(exe: string, options: { args?: string; cwd?: string } = {}): Promise<number> {
    const pid = await this.call<number>('start', { file: exe, arguments: options.args ?? '', cwd: options.cwd ?? dirname(exe) }, 60_000)
    this.#line(`started ${basename(exe)} on its own (pid ${pid}) in the background desktop`)
    return pid
  }

  async processRunning(name: string): Promise<boolean> {
    const list = await this.call<Array<{ pid: number }> | null>('processes', { name: name.replace(/\.exe$/i, '') })
    return (list ?? []).length > 0
  }

  /** Run a program there to its end. @throws Error on timeout or when aborted (it is ended then). */
  exec(file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined; verbatim?: boolean }): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = this.spawn(file, args, { cwd: options.cwd, verbatim: options.verbatim === true })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', chunk => out.push(chunk as Buffer))
      child.stderr.on('data', chunk => err.push(chunk as Buffer))
      let settled = false
      const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); fn() } }
      const stop = (why: Error) => { child.kill(); finish(() => reject(why)) }
      const onAbort = () => stop(options.signal?.reason instanceof Error ? options.signal.reason : new Error('已停止'))
      const timer = setTimeout(() => stop(new Error(`${basename(file)} ${options.timeoutMs / 1000} 秒内没有结束`)), options.timeoutMs)
      options.signal?.addEventListener('abort', onAbort, { once: true })
      child.once('error', error => finish(() => reject(error)))
      child.once('exit', code => finish(() => resolve({ code: code as number | null, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })))
    })
  }

  /** A run uses it until released: it is not signed out under the run. */
  hold(runId: string): () => void {
    this.#holds.add(runId)
    this.#changed()
    return () => {
      this.#holds.delete(runId)
      this.#changed()
    }
  }

  async window(visible: boolean): Promise<void> {
    const viewer = this.#viewer
    if (viewer?.running !== true) throw new Error('后台桌面没有在运行')
    await viewer.request(visible ? 'show' : 'hide')
    this.#visible = visible
    this.#changed()
  }

  /**
   * The person types the Windows password in a window of the helper (`forget`: delete it); left empty, the
   * window finds out whether the account has none and Windows lets it sign in.
   * @returns whether one is saved now, and what an empty one showed.
   */
  /**
   * Save the background desktop's password (the person types it in the helper's own window), delete it
   * (`forget`), or, for an account without one (`none`), check that with Windows and save it empty.
   * @throws Error for `none` when the account has a password, or Windows answers otherwise.
   */
  async password(forget = false, none = false): Promise<{ saved: boolean; blank?: 'allowed' | 'blocked' }> {
    const viewer = await this.#startViewer()
    let blank: 'allowed' | 'blocked' | undefined
    if (forget) {
      await viewer.request('forgetPassword')
      this.#line('saved password deleted')
    } else if (none) {
      const outcome = await viewer.request<string>('passwordNone', {}, 30_000)
      this.#line(`no password, as the person says: ${outcome}`)
      if (outcome === 'has-password') throw new Error('Windows 说这个账户有密码：点「保存登录密码…」填上它（不是 PIN）')
      if (outcome.startsWith('error')) throw new Error(`Windows 没有接受空密码（${outcome.replace('error ', '错误 ')}）`)
      blank = outcome === 'blocked' ? 'blocked' : 'allowed'
      await this.#writeNoPassword(true)
    } else {
      const outcome = await viewer.request<string>('password', {}, 30 * 60_000)
      this.#line(outcome === 'saved' ? 'password saved' : outcome === 'saved-blank' ? 'no password on the account: saved empty' : outcome === 'blocked' ? 'no password on the account, and Windows limits such accounts to the screen' : 'password dialog closed without saving')
      if (outcome === 'saved-blank') blank = 'allowed'
      else if (outcome === 'blocked') blank = 'blocked'
      if (outcome === 'saved') await this.#writeNoPassword(false)
      else if (blank !== undefined) await this.#writeNoPassword(true)
    }
    await this.check(true).catch(() => undefined)
    this.#changed()
    return { saved: this.#check?.check.savedPassword ?? false, ...(blank === undefined ? {} : { blank }) }
  }

  /**
   * Let accounts without a password sign in remotely (as administrator, recorded for 「还原」), or limit
   * that again. @throws Error when it was refused or failed.
   */
  async allowBlank(allow: boolean): Promise<void> {
    const exe = await this.exe()
    await mkdir(this.dir, { recursive: true })
    this.#line(`${allow ? 'allow' : 'limit'} blank-password sign-in: asking for administrator rights`)
    const code = await (this.#options.runElevated ?? runElevated)(exe, ['-allowblank', this.stateFile, allow ? '1' : '0'])
    this.#line(`blank-password sign-in: exit ${code}`)
    await this.check(true).catch(() => undefined)
    this.#changed()
    if (code === 1223) throw new Error('没有得到管理员授权（取消了 Windows 的提示）')
    if (code !== 0) throw new Error(`没有改成（退出码 ${code}），详情在后台桌面的日志里`)
  }

  async #readNoPassword(): Promise<boolean> {
    if (this.#noPassword === undefined) {
      try { this.#noPassword = (JSON.parse(await readFile(join(this.dir, 'account.json'), 'utf8')) as { noPassword?: boolean }).noPassword === true } catch { this.#noPassword = false }
    }
    return this.#noPassword
  }

  async #writeNoPassword(value: boolean): Promise<void> {
    this.#noPassword = value
    await mkdir(this.dir, { recursive: true })
    await writeFile(join(this.dir, 'account.json'), `${JSON.stringify({ noPassword: value }, null, 2)}\n`)
  }

  /** Sign the background desktop out: what runs in it ends. @throws Error while runs use it (unless `force`). */
  async logoff(force = false): Promise<void> {
    if (!force && this.#holds.size > 0) throw new Error(`有 ${this.#holds.size} 个运行正在用后台桌面，先停下它们`)
    const viewer = await this.#startViewer()
    this.#agentReady = false
    await viewer.request('logoff', {}, 30_000)
    this.#lostAll('后台桌面已注销')
    this.#session = undefined
    this.#rdpConnected = false
    this.#line('signed out')
    this.#set('idle', '已注销')
  }

  /** Disconnect the window only (the session and its programs stay): for the self-check. */
  async disconnect(): Promise<void> {
    await this.#viewer?.request('disconnect')
  }

  /** Lock this (the person's) session: for the self-check. */
  async lockScreen(): Promise<void> {
    await (await this.#startViewer()).request('lock')
  }

  setSelfTest(state: BackdeskSelfTest | undefined): void {
    this.#selfTest = state
    this.#changed()
  }

  get selfTest(): BackdeskSelfTest | undefined {
    return this.#selfTest
  }

  /** Close the window program: the background desktop stays signed in (disconnected), its programs keep running. */
  dispose(): void {
    this.#viewer?.dispose()
    this.#line('closed (the background desktop stays signed in)')
  }

  /** Append to the background desktop's log (rotated at 2 MB). */
  log(text: string): void {
    this.#line(text)
  }

  #line(text: string): void {
    const at = new Date()
    const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${String(at.getMilliseconds()).padStart(3, '0')}`
    this.#logging = this.#logging.then(async () => {
      await mkdir(this.dir, { recursive: true })
      const size = await stat(this.logFile).then(s => s.size, () => 0)
      const rotate = size > LOG_MAX
      if (rotate) {
        await rm(`${this.logFile}.1`, { force: true }).catch(() => {})
        await rename(this.logFile, `${this.logFile}.1`).catch(() => {})
      }
      // A new file starts with a BOM: Windows PowerShell 5.1 reads it as UTF-8 then, not the ANSI code page.
      await appendFile(this.logFile, `${size === 0 || rotate ? '\uFEFF' : ''}${stamp} ${text}\n`, 'utf8')
    }).catch(() => {})
  }

  /** Wait until the log lines so far are written. */
  flushLog(): Promise<void> {
    return this.#logging
  }

  #set(phase: 'idle' | 'starting' | 'ready' | 'error', text: string): void {
    this.#phase = phase
    this.#text = text
    this.#changed()
  }

  #changed(): void {
    try { this.#options.onChange?.() } catch { /* a listener's problem */ }
  }
}

/** The helper's `-check`. */
function runCheck(exe: string): Promise<RawCheck> {
  return new Promise<RawCheck>((resolve, reject) => {
    execFile(exe, ['-check'], { windowsHide: true, timeout: 30_000, encoding: 'utf8' }, (error, stdout) => {
      const line = stdout.trim().split(/\r?\n/).pop() ?? ''
      try { resolve(JSON.parse(line) as RawCheck) } catch { reject(new Error(`读不出这台电脑的设置${error === null ? '' : `：${error.message}`}`)) }
    })
  })
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
