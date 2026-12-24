/**
 * Screens the agent can look at and act on, behind one interface:
 *
 *   emulator   ADB on the emulator (`screencap`, `input`); does not take the mouse
 *   desktop    the whole Windows desktop (the helper): every monitor side by side
 *   monitor    one monitor: by its number (left to right), or the one a window is on
 *   window     one window, found by title or by process (captured even when covered)
 *   background         the background desktop (后台桌面, a Windows child session) as a whole
 *   background_window  one window in it
 *
 * The background desktop is another desk: its own windows, mouse and keyboard
 * (the `backdesk` lock), reached through its helper (@adg/backdesk). Acting on
 * it never moves the person's mouse.
 *
 * A run's incident is captured on the monitor its window is on (its error box,
 * if it has one in sight), not the whole desktop: as much detail with fewer
 * pixels, and nothing of the other screen goes out with the notice.
 *
 * Every screenshot comes with a frame: where its pixel (0, 0) is on the
 * device and how much it was shrunk. Actions take coordinates in the latest
 * screenshot of that target and are mapped back here, so the model never
 * deals with DPI, window offsets or scaling.
 */
import { ownedBy, runWindows, toRaise, unseen, type RunOwner, type RunWindow } from './hidden.ts'
import { fitPng } from './png.ts'
import type { WinMonitor, WinOps, WinWindow } from './winhelper.ts'

export type TargetKind = 'emulator' | 'desktop' | 'monitor' | 'window' | 'background' | 'background_window'

/** The person's desktop, or the background desktop. */
export type Desk = 'main' | 'back'

/** The desk a target is on. */
export const deskOf = (target: TargetKind): Desk => (target === 'background' || target === 'background_window' ? 'back' : 'main')

interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** How much of `a` lies in `b` (pixels). */
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** Monitors numbered as people see them: left to right (then top to bottom), from 1. */
export function numbered(monitors: readonly WinMonitor[]): WinMonitor[] {
  return [...monitors].sort((a, b) => a.x - b.x || a.y - b.y)
}

/** The monitor most of `box` is on (1-based in `list`); undefined when it is on none. */
export function monitorOf(box: Box, list: readonly WinMonitor[]): number | undefined {
  let best: number | undefined
  let most = 0
  list.forEach((m, i) => { const area = overlap(box, m); if (area > most) { most = area; best = i + 1 } })
  return best
}

export function monitorLabel(n: number, monitor: WinMonitor, count: number): string {
  return `第 ${n} 块屏幕（共 ${count} 块，${monitor.width}×${monitor.height}${monitor.primary ? '，主屏' : ''}）`
}

/** A process's main window: shown, not a dialog or an overlay, the largest. */
export function mainWindow(windows: readonly WinWindow[]): WinWindow | undefined {
  const shown = windows.filter(w => !w.minimized && w.transparent !== true)
  const area = (w: WinWindow) => w.width * w.height
  return [...shown.filter(w => w.dialog !== true)].sort((a, b) => area(b) - area(a))[0] ?? shown[0]
}

export interface Frame {
  readonly target: TargetKind
  readonly label: string
  /** The lock an action needs: `desktop`, `backdesk` or `adb:<address>`. */
  readonly lockKey: string
  readonly originX: number
  readonly originY: number
  /** Screenshot pixels per device pixel (≤ 1). */
  readonly scale: number
  readonly width: number
  readonly height: number
  readonly address?: string
  readonly hwnd?: number
  /** A window's size on the screen when it was captured (a click checks it has not changed). */
  readonly deviceWidth?: number
  readonly deviceHeight?: number
}

export interface Shot {
  readonly png: Buffer
  readonly frame: Frame
}

/**
 * Whether an action is given to the window itself: one window of the person's own desktop, unless the real
 * mouse and keyboard are asked for (`real`). The background desktop has a pointer and a keyboard of its own.
 */
export function inBackground(frame: Pick<Frame, 'target' | 'hwnd'>, real?: boolean): boolean {
  return frame.target === 'window' && frame.hwnd !== undefined && real !== true
}

/** Device coordinates for a point in the screenshot. @throws Error when it lies outside the image. */
export function toDevice(frame: Frame, x: number, y: number): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > frame.width || y > frame.height) {
    throw new Error(`坐标 (${x}, ${y}) 不在截图里（截图大小 ${frame.width}×${frame.height}）`)
  }
  return { x: Math.round(frame.originX + x / frame.scale), y: Math.round(frame.originY + y / frame.scale) }
}

/** How a capture says there is no desktop to take (winhelper.ts explain). */
export const NO_DESKTOP = '没有可截图的桌面'
/** A background desktop capture waits up to SETTLE_TRIES × SETTLE_MS for its desktop to be drawn. */
const SETTLE_TRIES = 6
const SETTLE_MS = 2000

/** What the screens need from the emulator plugin. */
export interface AdbPort {
  screencap?(address: string, signal: AbortSignal): Promise<Buffer>
  shell?(address: string, args: readonly string[], timeoutMs?: number): Promise<string>
  expectedAddress?(): Promise<string | undefined>
}

const ANDROID_KEYS: Readonly<Record<string, number>> = {
  back: 4, home: 3, enter: 66, return: 66, esc: 111, escape: 111, tab: 61, backspace: 67, del: 67, delete: 112,
  up: 19, down: 20, left: 21, right: 22, menu: 82, space: 62, recent: 187, app_switch: 187, power: 26, volume_up: 24, volume_down: 25,
}

export class Screens {
  readonly #adb: () => AdbPort | undefined
  readonly #main: WinOps
  readonly #back: () => WinOps | undefined
  readonly #maxEdge: () => number
  readonly #settle: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(options: { adb: () => AdbPort | undefined; win: WinOps; back?: () => WinOps | undefined; maxEdge: () => number; settle?: (ms: number, signal?: AbortSignal) => Promise<void> }) {
    this.#adb = options.adb
    this.#main = options.win
    this.#back = options.back ?? (() => undefined)
    this.#maxEdge = options.maxEdge
    this.#settle = options.settle ?? ((ms, signal) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
    }))
  }

  /** The helper for a desk. @throws Error when the background desktop is not running. */
  #win(desk: Desk = 'main'): WinOps {
    if (desk === 'main') return this.#main
    const back = this.#back()
    if (back === undefined) throw new Error('后台桌面没有在运行（它在有脚本要在后台桌面运行时登录，也可以在「设置 → 后台桌面」启动）')
    return back
  }

  /**
   * The background desktop's picture, waiting while it is not drawn yet: for some seconds after it signs in
   * Windows is still setting up its desktop, and a capture then has no desktop to take ("handle is invalid").
   */
  async #settled<T>(take: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await take()
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith(NO_DESKTOP)) throw error
        if (attempt === SETTLE_TRIES) throw new Error(`后台桌面还没有画面：刚登录时 Windows 要准备一会儿桌面，等了 ${(SETTLE_TRIES - 1) * SETTLE_MS / 1000} 秒还是没有；过一会儿再截，或看「设置 → 后台桌面」的状态和自检`)
        await this.#settle(SETTLE_MS, signal)
      }
    }
  }

  /** Whether the background desktop is running now. */
  get backReady(): boolean {
    return this.#back() !== undefined
  }

  async capture(target: TargetKind, options: { address?: string | undefined; window?: string | undefined; pid?: number | undefined; monitor?: number | undefined; signal: AbortSignal }): Promise<Shot> {
    if (target === 'emulator') {
      const adb = this.#adb()
      const address = options.address ?? await adb?.expectedAddress?.()
      if (adb?.screencap === undefined || address === undefined) throw new Error('没有可用的模拟器（模拟器插件没有加载，或还没有设置模拟器）')
      const fitted = fitPng(await adb.screencap(address, options.signal), this.#maxEdge())
      return { png: fitted.png, frame: { target, label: `模拟器 ${address}`, lockKey: `adb:${address}`, originX: 0, originY: 0, scale: fitted.scale, width: fitted.width, height: fitted.height, address } }
    }
    if (target === 'background' || target === 'background_window') {
      const win = this.#win('back')
      let hwnd = 0
      let label = '后台桌面'
      if (target === 'background_window') {
        const found = options.pid !== undefined ? await this.windowOf(options.pid, 'back') : await this.findWindow(options.window ?? '', 'back')
        hwnd = found.hwnd
        label = `后台桌面的窗口「${found.title}」`
      }
      const raw = await this.#settled(() => win.capture(hwnd), options.signal)
      const fitted = fitPng(raw.png, this.#maxEdge())
      return { png: fitted.png, frame: { target, label, lockKey: 'backdesk', originX: raw.x, originY: raw.y, scale: fitted.scale, width: fitted.width, height: fitted.height, ...(hwnd === 0 ? {} : { hwnd, deviceWidth: raw.width, deviceHeight: raw.height }) } }
    }
    if (target === 'monitor') {
      const list = numbered(await this.#win().monitors())
      if (list.length === 0) throw new Error('没有找到显示器')
      let n = options.monitor
      if (n === undefined && (options.window !== undefined || options.pid !== undefined)) {
        const found = options.pid !== undefined ? await this.windowOf(options.pid) : await this.findWindow(options.window!)
        n = monitorOf(found, list)
        if (n === undefined) throw new Error(`窗口「${found.title}」不在任何一块屏幕上（可能最小化了）`)
      }
      n ??= list.findIndex(m => m.primary) + 1 || 1
      const monitor = list[n - 1]
      if (monitor === undefined) throw new Error(`没有第 ${n} 块屏幕：一共 ${list.length} 块（从左到右数）`)
      const fitted = fitPng(await this.#win().captureRect(monitor), this.#maxEdge())
      return { png: fitted.png, frame: { target, label: monitorLabel(n, monitor, list.length), lockKey: 'desktop', originX: monitor.x, originY: monitor.y, scale: fitted.scale, width: fitted.width, height: fitted.height } }
    }
    let hwnd = 0
    let label = '桌面'
    if (target === 'window') {
      const found = options.pid !== undefined ? await this.windowOf(options.pid) : await this.findWindow(options.window ?? '')
      hwnd = found.hwnd
      label = `窗口「${found.title}」`
    }
    const raw = await this.#win().capture(hwnd)
    const fitted = fitPng(raw.png, this.#maxEdge())
    return { png: fitted.png, frame: { target, label, lockKey: 'desktop', originX: raw.x, originY: raw.y, scale: fitted.scale, width: fitted.width, height: fitted.height, ...(hwnd === 0 ? {} : { hwnd, deviceWidth: raw.width, deviceHeight: raw.height }) } }
  }

  /** The main window of a process or its children. @throws Error when it has none on the screen. */
  async windowOf(pid: number, desk: Desk = 'main'): Promise<WinWindow> {
    const win = this.#win(desk)
    const pids = new Set(await win.tree(pid).catch(() => [pid]))
    const windows = (await win.windows()).filter(w => pids.has(w.pid))
    const found = mainWindow(windows)
    if (found === undefined) throw new Error(`进程 ${pid}（和它的子进程）没有可见的窗口`)
    return found
  }

  /** The monitors, numbered left to right from 1. */
  async monitors(desk: Desk = 'main'): Promise<WinMonitor[]> {
    return numbered(await this.#win(desk).monitors())
  }

  /** @throws Error when no visible window's title contains `title`, listing what there is. */
  async findWindow(title: string, desk: Desk = 'main'): Promise<WinWindow> {
    const windows = await this.#win(desk).windows()
    const wanted = title.trim().toLowerCase()
    const found = windows.find(w => w.title.toLowerCase() === wanted) ?? windows.find(w => wanted !== '' && w.title.toLowerCase().includes(wanted))
    if (found === undefined) throw new Error(`${desk === 'back' ? '后台桌面里' : ''}没有标题包含「${title}」的窗口。现有窗口：${windows.slice(0, 15).map(w => w.title).join('、') || '（没有）'}`)
    return found
  }

  windows(desk: Desk = 'main'): Promise<WinWindow[]> {
    return this.#win(desk).windows()
  }

  /** A run's windows (its processes' and its game's), topmost first, and which are covered. */
  async runWindows(owner: { pid: number | undefined; processes: readonly string[] }, desk: Desk = 'main'): Promise<RunWindow[]> {
    const win = this.#win(desk)
    const pids = new Set(owner.pid === undefined ? [] : await win.tree(owner.pid).catch(() => [owner.pid!]))
    const own: RunOwner = { pids, processes: owner.processes }
    return runWindows(await win.windows(), ownedBy(own))
  }

  /**
   * Bring a run's windows in front of the others when one of them is out of
   * sight: an error box behind another window is then on the screen, and taps
   * at its place land on it. Needs the run not paused (a paused window moves
   * only once it runs again).
   * @returns the run's windows now; `raised`: titles brought into sight; `hidden`: still out of sight (behind an always-on-top window, or one run as administrator).
   */
  async reveal(owner: { pid: number | undefined; processes: readonly string[] }, desk: Desk = 'main'): Promise<{ windows: RunWindow[]; raised: string[]; hidden: string[] }> {
    const before = await this.runWindows(owner, desk)
    const raise = toRaise(before)
    let after = before
    if (raise.length > 0) {
      await this.#win(desk).raise(raise.map(w => w.hwnd))
      after = await this.runWindows(owner, desk)
    }
    const out = new Set(after.filter(unseen).map(s => s.window.hwnd))
    return {
      windows: after,
      raised: before.filter(s => unseen(s) && !out.has(s.window.hwnd)).map(s => s.window.title),
      hidden: after.filter(s => out.has(s.window.hwnd)).map(s => s.window.title),
    }
  }

  /**
   * A run's screen (raw PNG) after `reveal`: with several monitors, the one its error box is on (one in
   * sight), else its main window's; the whole desktop when it has no window on any.
   * @returns also `area`: what was captured, in words.
   */
  async captureFor(owner: { pid: number | undefined; processes: readonly string[] }, desk: Desk = 'main'): Promise<{ png: Buffer; raised: string[]; hidden: string[]; area: string }> {
    const { windows, raised, hidden } = await this.reveal(owner, desk)
    const win = this.#win(desk)
    if (desk === 'back') return { png: (await win.capture(0)).png, raised, hidden, area: '后台桌面' }
    const list = numbered(await win.monitors().catch(() => []))
    const shown = windows.map(s => s.window).filter(w => !w.minimized)
    const anchor = shown.find(w => w.dialog === true && w.transparent !== true) ?? mainWindow(shown)
    const n = list.length > 1 && anchor !== undefined ? monitorOf(anchor, list) : undefined
    if (n !== undefined) {
      const monitor = list[n - 1]!
      return { png: await win.captureRect(monitor), raised, hidden, area: `${monitorLabel(n, monitor, list.length)}，「${anchor!.title}」在这块屏幕上` }
    }
    return { png: (await win.capture(0)).png, raised, hidden, area: '桌面' }
  }

  /** The person's desktop cleared as Win+D does, but for `keep` (a window's handle). @returns the titles of the windows minimized. */
  clearDesk(keep?: number): Promise<string[]> {
    return this.#main.minimizeAll(keep === undefined ? [] : [keep])
  }

  async focus(title: string, desk: Desk = 'main'): Promise<WinWindow> {
    const found = await this.findWindow(title, desk)
    await this.#win(desk).focus(found.hwnd)
    return found
  }

  /** @throws Error when the window would not take the keyboard (keys would go elsewhere). */
  async #focusFor(frame: Frame, keyboard: boolean): Promise<void> {
    if (frame.hwnd === undefined) return
    const focused = await this.#win(deskOf(frame.target)).focus(frame.hwnd)
    if (keyboard && !focused) throw new Error(`没能把${frame.label}切到最前（按键会落到别的窗口上）；先点一下这个窗口再试`)
  }

  /**
   * A window's frame where the window is now: it may have moved since the screenshot (coordinates follow it).
   * @throws Error when it closed, was minimized or changed size: the screenshot no longer matches.
   */
  async #now(frame: Frame): Promise<Frame> {
    if ((frame.target !== 'window' && frame.target !== 'background_window') || frame.hwnd === undefined || frame.deviceWidth === undefined || frame.deviceHeight === undefined) return frame
    const rect = await this.#win(deskOf(frame.target)).rect(frame.hwnd)
    if (rect === undefined) throw new Error(`${frame.label}已经关掉或最小化了：先用 screen_capture 重新截图`)
    if (Math.abs(rect.width - frame.deviceWidth) > 2 || Math.abs(rect.height - frame.deviceHeight) > 2) throw new Error(`${frame.label}的大小变了（${frame.deviceWidth}×${frame.deviceHeight} → ${rect.width}×${rect.height}）：先用 screen_capture 重新截图`)
    return rect.x === frame.originX && rect.y === frame.originY ? frame : { ...frame, originX: rect.x, originY: rect.y }
  }

  async tap(frame: Frame, x: number, y: number, options: { button?: 'left' | 'right'; double?: boolean; real?: boolean } = {}): Promise<void> {
    frame = await this.#now(frame)
    const at = toDevice(frame, x, y)
    if (frame.target === 'emulator') {
      await this.#shell(frame, ['input', 'tap', String(at.x), String(at.y)])
      if (options.double === true) await this.#shell(frame, ['input', 'tap', String(at.x), String(at.y)])
      return
    }
    const click = { x: at.x, y: at.y, button: options.button ?? 'left', double: options.double === true }
    if (inBackground(frame, options.real)) return void await this.#main.call('postClick', { hwnd: frame.hwnd, ...click })
    await this.#focusFor(frame, false)
    await this.#win(deskOf(frame.target)).call('click', click)
  }

  async swipe(frame: Frame, x1: number, y1: number, x2: number, y2: number, ms: number, real?: boolean): Promise<void> {
    frame = await this.#now(frame)
    const a = toDevice(frame, x1, y1)
    const b = toDevice(frame, x2, y2)
    const duration = Math.max(50, Math.min(5000, Math.round(ms)))
    if (frame.target === 'emulator') return void await this.#shell(frame, ['input', 'swipe', String(a.x), String(a.y), String(b.x), String(b.y), String(duration)])
    const drag = { x1: a.x, y1: a.y, x2: b.x, y2: b.y, ms: duration }
    if (inBackground(frame, real)) return void await this.#main.call('postDrag', { hwnd: frame.hwnd, ...drag }, duration + 10_000)
    await this.#focusFor(frame, false)
    await this.#win(deskOf(frame.target)).call('drag', drag, duration + 10_000)
  }

  async scroll(frame: Frame, x: number, y: number, notches: number, real?: boolean): Promise<void> {
    frame = await this.#now(frame)
    const at = toDevice(frame, x, y)
    if (frame.target === 'emulator') {
      // A scroll is a short swipe on a phone: down the page = finger moving up.
      const dy = Math.round(-notches * 120 / frame.scale)
      return void await this.#shell(frame, ['input', 'swipe', String(at.x), String(at.y), String(at.x), String(Math.max(0, at.y + dy)), '300'])
    }
    const scroll = { x: at.x, y: at.y, notches: Math.round(notches) }
    if (inBackground(frame, real)) return void await this.#main.call('postScroll', { hwnd: frame.hwnd, ...scroll })
    await this.#focusFor(frame, false)
    await this.#win(deskOf(frame.target)).call('scroll', scroll)
  }

  async key(frame: Frame, key: string, real?: boolean): Promise<void> {
    if (frame.target === 'emulator') {
      const code = ANDROID_KEYS[key.trim().toLowerCase()]
      if (code === undefined) throw new Error(`模拟器上能按的键：${Object.keys(ANDROID_KEYS).join('、')}`)
      return void await this.#shell(frame, ['input', 'keyevent', String(code)])
    }
    if (inBackground(frame, real)) return void await this.#main.call('postKeys', { hwnd: frame.hwnd, keys: key })
    await this.#focusFor(frame, true)
    await this.#win(deskOf(frame.target)).call('keys', { keys: key })
  }

  async type(frame: Frame, text: string, real?: boolean): Promise<void> {
    if (frame.target === 'emulator') {
      if (!/^[\x20-\x7e]*$/.test(text)) throw new Error('模拟器里只能直接输入英文、数字和符号；中文请让用户输入，或点选候选项')
      // `input text` takes %s for spaces; quote everything else for the device shell.
      return void await this.#shell(frame, ['input', 'text', `'${text.replace(/ /g, '%s').replace(/'/g, `'\\''`)}'`])
    }
    if (inBackground(frame, real)) return void await this.#main.call('postType', { hwnd: frame.hwnd, text }, 10_000 + text.length * 40)
    await this.#focusFor(frame, true)
    await this.#win(deskOf(frame.target)).call('type', { text })
  }

  async #shell(frame: Frame, args: string[]): Promise<void> {
    const adb = this.#adb()
    if (adb?.shell === undefined || frame.address === undefined) throw new Error('模拟器插件没有加载')
    await adb.shell(frame.address, args)
  }
}
