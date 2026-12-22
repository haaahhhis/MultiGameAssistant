/**
 * MultiGameAssistant desktop shell.
 *
 * Boots dsh (profile "adg") with Electron's own Node runtime, waits for the
 * gateway's `adg gateway: <url>` line, and opens a sandboxed window on that
 * URL; the gateway serves the UI and the protocol on the same loopback origin.
 * The shell owns no product logic: replace it and the UI still works in any
 * browser pointed at the gateway.
 *
 * Unattended use: closing the window keeps the app in
 * the tray so schedules keep running; `--auto-start` (the logon task the
 * scheduler registers) starts hidden in the tray; `--wake` (the task that
 * wakes the computer for a scheduled time) does too, without running the
 * on-start pipelines, and is ignored when the app already runs; dsh is
 * restarted when it dies, and the scheduler picks up where it left off.
 *
 * Updates (installed only, updates.mjs): newer releases on GitHub are offered
 * in the window and the tray; installing one quits and runs its installer.
 *
 * 「官方界面」 (official.mjs): the switch in the title bar, or the tray, shows
 * dsh's own stock web UI in this window instead, a separate dsh with its own
 * conversations; the agent service keeps running behind it.
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { devHome, prepareAdgProfile } from './profile.mjs'
import { trayIconPng } from './icon.mjs'
import { createOfficialUi } from './official.mjs'
import { createUpdater } from './updates.mjs'
import { AgentBrowser } from './browser.mjs'
import { startBrowserBridge } from './browser-bridge.mjs'

const here = dirname(fileURLToPath(import.meta.url))
/**
 * Installed (scripts/package-desktop.mjs writes installed.json): dsh and the
 * bundle are in this folder's node_modules, the UI in web/, and the data in
 * %LOCALAPPDATA%\MultiGameAssistant (outside the install folder, so upgrades
 * and uninstalling keep it). The scripts it downloads (MAA and the like, the
 * big part) go in the folder chosen when installing, `<install folder>\scripts`
 * (scriptsDir), which upgrades and uninstalling keep too (installer.nsh).
 * Otherwise this runs from the repository.
 */
const installed = readInstalled()
/** Before the rename (2026-10) the app and its folders were called this. */
const LEGACY_NAME = 'AutoDailyGamePlay'
const paths = installed !== undefined
  ? {
      dshBin: join(here, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      bundleDir: join(here, 'node_modules', '@adg', 'bundle'),
      uiDir: join(here, 'web'),
      home: process.env.DSH_HOME ?? movedFromLegacy(join(process.env.LOCALAPPDATA ?? app.getPath('appData'), 'MultiGameAssistant')),
    }
  : (() => {
      const root = resolve(here, '..', '..') // the repository root
      return {
        dshBin: join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
        bundleDir: join(root, 'packages', 'bundle'),
        uiDir: join(root, 'apps', 'web', 'dist'),
        // Development shares sessions with `pnpm dev:host`, outside the checkout (profile.mjs devHome).
        home: devHome(root),
      }
    })()
/** Files opened directly from a link; the rest are only shown in Explorer. */
const VIEWABLE = /\.(txt|log|md|json|jsonl|ya?ml|toml|ini|cfg|conf|csv|xml|html?|png|jpe?g|gif|webp|bmp|pdf)$/i
const READY_TIMEOUT_MS = 180_000
/** The UI page's HTML should be there in moments (it is a local file); past this the window would only stay blank. */
const UI_LOAD_TIMEOUT_MS = 30_000
/** The page's --bg, so the window never flashes another colour while pages change. */
const BACKGROUND = { light: '#f2f2f0', dark: '#0b0b0c' }
/** The window's own title bar (no menu, icon or title): the page draws it, Windows keeps the three buttons. */
const TITLE_BAR_HEIGHT = 34
const TITLE_BAR_SYMBOLS = { light: '#3d3d42', dark: '#d6d6db' }
const THEMES = ['system', 'light', 'dark']
const LOG_TAIL_LINES = 40
/** Restarts allowed within RESTART_WINDOW_MS before asking the user. */
const MAX_RESTARTS = 5
const RESTART_WINDOW_MS = 10 * 60_000
const autoStarted = process.argv.includes('--auto-start')
const woken = process.argv.includes('--wake')
/**
 * How the logon task starts this app again: the packaged exe, or Electron with this app's folder.
 * From the repository, Electron through this folder's node_modules link rather than process.execPath:
 * that is its real folder in pnpm's store, whose name changes with the dependencies (the next
 * `pnpm install` deletes the old one, and the task would start nothing).
 */
const launchCommand = app.isPackaged ? [process.execPath, '--auto-start'] : [sourceElectron(), here, '--auto-start']

/** @type {import('node:child_process').ChildProcess | null} */
let host = null
/** @type {BrowserWindow | null} */
let win = null
let quitting = false
/** @type {Tray | null} */
let tray = null
let toldAboutTray = false
/** The splash is showing (not the UI): its buttons are answered, its state can be pushed. */
let onSplash = false
/** dsh has come up once: later starts are restarts (the scheduler does not run on-start pipelines again). */
let everReady = false
/** What the failure screen's 「复制错误信息」 copies. */
let failure = ''
const restarts = []
const logTail = []
/** Agent services stopHost ended: their exit is not a crash to recover from. */
const stoppedOnPurpose = new WeakSet()
/** @type {ReturnType<typeof createUpdater> | null} Only for an installed build: from the repository, git pull. */
let updater = null
/** @type {ReturnType<typeof createOfficialUi> | null} */
let official = null
/** The built-in browser the agent operates (browser.mjs), and how dsh reaches it (browser-bridge.mjs). */
/** @type {AgentBrowser | null} */
let browser = null
/** @type {Awaited<ReturnType<typeof startBrowserBridge>> | null} */
let browserBridge = null
/** The size of the UI's browser panel while it is on screen, kept while dsh's own page covers the window. */
let browserSize = null

// The desktop shell's own folder (logs, theme) moves with the rename too, before anything opens a file in it.
if (installed !== undefined) movedFromLegacy(app.getPath('userData'))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // The logon and wake tasks starting it again are not someone asking for the window.
  app.on('second-instance', (_event, argv) => { if (!argv.includes('--wake') && !argv.includes('--auto-start')) showWindow() })
  app.whenReady().then(start)
}

// Closing the window hides it (see start); quitting is the tray's "退出".
app.on('window-all-closed', () => {})
app.on('before-quit', () => {
  quitting = true
  stopHost()
  official?.stop()
  browser?.closeAll()
  browserBridge?.close()
})

async function start() {
  // No File / Edit / View menu: the window has the app's own title bar (see TITLE_BAR_HEIGHT).
  Menu.setApplicationMenu(null)
  createTray()
  // The theme the user picked in the UI, so the splash before it matches.
  nativeTheme.themeSource = savedTheme()
  // The windows only ever show pages from this machine (127.0.0.1); the system
  // proxy would otherwise get them too when it is set to include loopback, and
  // a proxy tool that has stopped leaves the window at ERR_PROXY_CONNECTION_FAILED.
  // Downloads and model calls run in Node and dsh, not here, so they keep theirs.
  await session.defaultSession.setProxy({ mode: 'direct' })
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    title: 'MultiGameAssistant',
    backgroundColor: background(),
    ...titleBar(),
    show: false,
    icon: nativeImage.createFromBuffer(trayIconPng(64)),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(here, 'preload.cjs') },
  })
  // The one thing the page cannot do itself: let the user pick a file or folder and learn its path.
  ipcMain.handle('adg:pick-file', async (event, options) => {
    if (win === null || event.sender !== win.webContents) return null
    const o = typeof options === 'object' && options !== null ? options : {}
    const folder = o.folder === true
    const extensions = Array.isArray(o.extensions) ? o.extensions.filter(e => typeof e === 'string' && /^\w+$/.test(e)) : []
    const result = await dialog.showOpenDialog(win, {
      title: typeof o.title === 'string' ? o.title : folder ? '选择文件夹' : '选择文件',
      ...(typeof o.defaultPath === 'string' && o.defaultPath !== '' ? { defaultPath: o.defaultPath } : {}),
      filters: !folder && extensions.length > 0 ? [{ name: typeof o.filterName === 'string' ? o.filterName : '文件', extensions }, { name: '所有文件', extensions: ['*'] }] : [],
      properties: [folder ? 'openDirectory' : 'openFile'],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  // A file or folder the agent linked to. Folders and files to look at open; anything else
  // (programs, scripts, shortcuts) is only shown selected in Explorer, never run.
  ipcMain.handle('adg:open-path', async (event, target) => {
    if (win === null || event.sender !== win.webContents || typeof target !== 'string' || !isAbsolute(target)) return 'missing'
    let stat
    try { stat = statSync(target) } catch { return 'missing' }
    if (stat.isDirectory() || VIEWABLE.test(target)) {
      const failed = await shell.openPath(target)
      if (failed === '') return 'opened'
    }
    shell.showItemInFolder(target)
    return 'revealed'
  })
  ipcMain.handle('adg:theme', (_event, theme) => {
    if (!THEMES.includes(theme)) return
    nativeTheme.themeSource = theme
    try { writeFileSync(themeFile(), JSON.stringify({ theme })) } catch { /* a preference, not worth failing over */ }
    // Not the built-in browser's pages: they are web pages, drawn offscreen in windows without a title bar.
    for (const w of BrowserWindow.getAllWindows().filter(w => browser?.owns(w) !== true)) {
      w.setBackgroundColor(background())
      w.setTitleBarOverlay?.(titleBar().titleBarOverlay)
    }
  })
  // The splash's buttons when starting failed.
  ipcMain.handle('adg:splash', async (event, action) => {
    if (win === null || event.sender !== win.webContents || !onSplash) return false
    if (action === 'restart') {
      restarts.length = 0
      stopHost()
      await showSplash({ step: 'service', title: '正在重新启动 agent 服务', slowHint: slowHint() })
      void launchHost()
    } else if (action === 'reload' && uiUrl !== null) {
      void openUi(uiUrl)
    } else if (action === 'logs') {
      await shell.openPath(logDir())
    } else if (action === 'copy') {
      clipboard.writeText(failure)
      return true
    } else if (action === 'quit') {
      quitting = true
      app.quit()
    }
    return false
  })
  // 「重启 agent 服务」 (设置 → 对话压缩): dsh reads some settings only when it starts.
  ipcMain.handle('adg:restart-service', async event => {
    if (win === null || event.sender !== win.webContents || onSplash) return
    startupLog('[desktop] restarting the agent service (asked from the window)')
    restarts.length = 0
    stopHost()
    await showSplash({ step: 'service', title: '正在重新启动 agent 服务', slowHint: slowHint() })
    void launchHost()
  })
  // For 「设置 → 关于」: which build this is.
  ipcMain.handle('adg:app-info', () => ({
    fromSource: installed === undefined,
    arch: installed?.arch ?? process.arch,
    ...(installed?.version === undefined ? {} : { version: installed.version }),
    ...(typeof installed?.commit === 'string' ? { commit: installed.commit } : {}),
  }))
  ipcMain.handle('adg:copy-image', (event, dataUrl) => {
    if (win === null || event.sender !== win.webContents || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return
    clipboard.writeImage(nativeImage.createFromDataURL(dataUrl))
  })
  updater = installed === undefined ? null : createUpdater({
    current: installed.version,
    arch: installed.arch ?? process.arch,
    dir: join(app.getPath('userData'), 'updates'),
    log: { info: line => startupLog(`[update] ${line}`), warn: line => startupLog(`[update] ${line}`) },
    onChange: state => { for (const w of BrowserWindow.getAllWindows().filter(w => browser?.owns(w) !== true)) w.webContents.send('adg:update-state', state) },
    onFound: version => {
      // In the window the notice shows it; the balloon is for when it is in the tray.
      if (tray !== null && process.platform === 'win32' && !(win?.isVisible() ?? false)) {
        tray.displayBalloon({ title: `MultiGameAssistant ${version} 可以更新了`, content: '打开窗口查看更新内容并安装。', iconType: 'info' })
      }
    },
  })
  updater?.start()
  // The update notice and 「设置 → 关于」. null: running from the repository, nothing to update.
  ipcMain.handle('adg:update', async (_event, action, value) => {
    if (updater === null) return null
    if (action === 'check') return updater.check()
    if (action === 'download') return updater.download()
    if (action === 'skip' && typeof value === 'string') return updater.skip(value)
    if (action === 'auto' && typeof value === 'boolean') return updater.setAuto(value)
    if (action === 'install') { await installUpdate(); return updater.state() }
    return updater.state()
  })
  official = createOfficialUi({
    window: win,
    dshBin: paths.dshBin,
    // Inside the data folder, so it moves, stays and is removed with it; its own dsh home all the same.
    home: join(paths.home, 'official'),
    top: TITLE_BAR_HEIGHT,
    logFile: join(logDir(), 'dsh-official.log'),
    background,
    prepare: (contents, origin) => {
      guardContents(contents, origin, false)
      windowChrome(contents)
    },
    endLeftover,
    onChange: state => {
      win?.webContents.send('adg:ui-mode', state)
      tray?.setContextMenu(trayMenu())
      // dsh's own page covers the window: the browser panel is not on screen meanwhile.
      browser?.show(state.mode === 'official' ? undefined : browserSize ?? undefined)
    },
  })
  // The title bar's switch (apps/web UiSwitch.tsx): MultiGameAssistant's page or dsh's own.
  ipcMain.handle('adg:ui-mode', async (event, action) => {
    if (win === null || event.sender !== win.webContents || official === null) return null
    if (action === 'official' && !onSplash) return official.show()
    if (action === 'adg') return official.hide()
    return official.state()
  })
  win.on('close', event => {
    if (quitting) return
    // Keep running for schedules; the tray brings the window back.
    event.preventDefault()
    win?.hide()
    if (!toldAboutTray && tray !== null && process.platform === 'win32') {
      toldAboutTray = true
      tray.displayBalloon({ title: 'MultiGameAssistant 仍在运行', content: '定时任务会照常执行。点托盘图标打开，右键「退出」关闭。', iconType: 'info' })
    }
  })
  win.on('closed', () => { win = null })
  windowChrome(win.webContents)
  watchUi(win.webContents)
  await startBrowser()
  win.once('ready-to-show', () => { if (!autoStarted && !woken) win?.show() })
  await showSplash({ step: 'env', title: '正在准备运行环境' })

  if (!existsSync(join(paths.uiDir, 'index.html'))) {
    await fail('界面还没有构建', installed === undefined ? '请先在项目目录运行 pnpm build（或用 pnpm desktop:dev 启动）。' : `安装不完整（缺少 ${paths.uiDir}），请重新运行安装程序。`)
    return
  }
  startupLog(`=== ${new Date().toISOString()} app start (${installed === undefined ? 'from the repository' : `installed ${installed.version}`}, data ${paths.home}) ===`)
  try {
    const profile = await prepareAdgProfile({
      home: paths.home,
      bundleDir: paths.bundleDir,
      dshBin: paths.dshBin,
      node: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    startupLog(`[desktop] profile ready: ${profile}`)
  } catch (error) {
    startupLog(`[desktop] profile failed: ${String(error)}`)
    await fail('无法准备运行环境', String(error))
    return
  }
  await showSplash({ step: 'service', title: '正在启动 agent 服务', slowHint: slowHint() })
  void launchHost()
}

/**
 * The built-in browser (browser.mjs): its pages, the loopback bridge dsh's
 * browser tools call, and what the UI's panel asks of it. A browser that
 * fails to start leaves the app working without it.
 */
async function startBrowser() {
  if (win === null) return
  try {
    browser = new AgentBrowser({
      blocked: () => (uiUrl === null ? [] : [new URL(uiUrl).origin]),
      log: startupLog,
    })
    browserBridge = await startBrowserBridge(browser)
  } catch (error) {
    startupLog(`[desktop] the built-in browser did not start: ${error instanceof Error ? error.message : String(error)}`)
    browser = null
    return
  }
  browser.on('state', state => win?.webContents.send('adg:browser-state', state))
  // Only while the panel is on screen (show): a JPEG of the tab it shows.
  browser.on('frame', frame => win?.webContents.send('adg:browser-frame', frame))
  // The page reloading takes its panel along; it says again when it is back.
  win.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) { browserSize = null; browser?.show(undefined) } })
  ipcMain.on('adg:browser-input', (event, input) => {
    if (win !== null && event.sender === win.webContents) browser?.input(input)
  })
  ipcMain.handle('adg:browser', async (event, action, arg) => {
    if (win === null || event.sender !== win.webContents || browser === null) return null
    const a = typeof arg === 'object' && arg !== null ? arg : {}
    switch (action) {
      case 'state': return browser.state()
      case 'show': {
        const s = a.size
        browserSize = typeof s?.width === 'number' && typeof s?.height === 'number' ? { width: s.width, height: s.height } : null
        if (official?.state().mode !== 'official') browser.show(browserSize ?? undefined)
        return browser.state()
      }
      // The user's toolbar: the shown tab, as the user, not an agent.
      case 'navigate':
        return browser.navigate({ ...(typeof a.url === 'string' ? { url: a.url } : {}), ...(typeof a.action === 'string' ? { action: a.action } : {}), ...(a.newTab === true ? { newTab: true } : {}) }).then(() => browser?.state())
      case 'select': browser.select(String(a.tab)); return browser.state()
      case 'close': browser.close(String(a.tab)); return browser.state()
      case 'text': await browser.insertText(String(a.text ?? '')); return null
      default: return browser.state()
    }
  })
}

/** Shown while the agent service starts slowly: why, and where to look. */
function slowHint() {
  return `第一次启动或更新之后要安装插件，可能需要一两分钟。日志：${join(logDir(), 'dsh.log')}`
}

/** One line in dsh.log from the shell itself (before dsh runs, or about it). */
function startupLog(line) {
  try {
    mkdirSync(logDir(), { recursive: true })
    appendFileSync(join(logDir(), 'dsh.log'), `${line}\n`)
  } catch { /* the log is a help, not a requirement */ }
}

/**
 * The agent service a previous start of this app left running (the app was
 * killed, or crashed, before it could stop it). It would keep running the
 * schedules and scripts on the same data: end it before starting a new one.
 */
const HOST_FILE = () => join(paths.home, 'adg', 'desktop-host.json')
async function endLeftoverHost() {
  if (!await endLeftover(HOST_FILE())) return
  // Its schedule lock (packages/scheduler/src/lock.ts) would otherwise hold the new one back for a minute and a half.
  rmSync(join(paths.home, 'adg', 'data', 'schedule.lock'), { force: true })
}

/**
 * End the dsh whose id `file` holds, when it is still running and still ours.
 * @returns whether one was ended.
 */
async function endLeftover(file) {
  let pid
  try { pid = JSON.parse(readFileSync(file, 'utf8')).pid } catch { return false }
  if (!Number.isInteger(pid) || pid === host?.pid) return false
  try { process.kill(pid, 0) } catch (error) { if (error?.code !== 'EPERM') { rmSync(file, { force: true }); return false } }
  // Only if it is still our program: the id may belong to something else by now.
  const image = await new Promise(resolve => execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (_e, out) => resolve(String(out ?? '').split(',')[0]?.replaceAll('"', '').trim().toLowerCase() ?? '')))
  if (image !== basename(process.execPath).toLowerCase()) { rmSync(file, { force: true }); return false }
  startupLog(`[desktop] a dsh from an earlier start is still running (pid ${pid}, ${file}): ending it`)
  await new Promise(resolve => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve(undefined)))
  rmSync(file, { force: true })
  return true
}

/** The splash: loaded once, then updated in place so its animation does not restart. */
async function showSplash(state) {
  if (win === null) return
  // Over the official UI the startup screen (and what went wrong) would not be seen.
  official?.hide()
  if (onSplash) {
    const pushed = await win.webContents.executeJavaScript(`window.adgSplash ? (window.adgSplash.set(${JSON.stringify(state)}), true) : false`).catch(() => false)
    if (pushed) return
  }
  onSplash = true
  await win.loadFile(join(here, 'splash.html'), { query: { s: JSON.stringify(state) } }).catch(() => {})
}

function themeFile() {
  return join(app.getPath('userData'), 'theme.json')
}

function savedTheme() {
  try {
    const { theme } = JSON.parse(readFileSync(themeFile(), 'utf8'))
    return THEMES.includes(theme) ? theme : 'system'
  } catch {
    return 'system'
  }
}

function background() {
  return nativeTheme.shouldUseDarkColors ? BACKGROUND.dark : BACKGROUND.light
}

/** Window options for the app's own title bar: the minimise / maximise / close buttons in the page's colours. */
function titleBar() {
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: background(), symbolColor: nativeTheme.shouldUseDarkColors ? TITLE_BAR_SYMBOLS.dark : TITLE_BAR_SYMBOLS.light, height: TITLE_BAR_HEIGHT },
  }
}

/**
 * What every window's page gets from the shell: the title bar's height (the
 * pages draw the strip, boot.css .title-bar), and the shortcuts the removed
 * menu used to give — zoom always, developer tools only when running from
 * the repository.
 * @param {Electron.WebContents} contents
 */
function windowChrome(contents) {
  contents.on('dom-ready', () => { void contents.insertCSS(`:root { --title-bar: ${TITLE_BAR_HEIGHT}px; }`).catch(() => {}) })
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const ctrl = input.control || input.meta
    if ((input.key === 'F12' || (ctrl && input.shift && input.key.toLowerCase() === 'i')) && !app.isPackaged) {
      contents.toggleDevTools()
    } else if (ctrl && (input.key === '=' || input.key === '+')) {
      contents.setZoomLevel(Math.min(contents.getZoomLevel() + 0.5, 4))
    } else if (ctrl && input.key === '-') {
      contents.setZoomLevel(Math.max(contents.getZoomLevel() - 0.5, -3))
    } else if (ctrl && input.key === '0') {
      contents.setZoomLevel(0)
    } else {
      return
    }
    event.preventDefault()
  })
}

/**
 * What the packaging script recorded about this build (version, commit, when);
 * undefined when running from the repository.
 * @returns {{ version: string, commit?: string, builtAt?: string } | undefined}
 */
function readInstalled() {
  try {
    const value = JSON.parse(readFileSync(join(here, 'installed.json'), 'utf8'))
    return typeof value?.version === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

/** @type {string | null | undefined} null: no scripts folder of the install's own (see scriptsDir). */
let scriptsDirChecked

/**
 * Installed: where scripts are installed, `<install folder>\scripts` — on the
 * drive the user picked, not in %LOCALAPPDATA%. Undefined from the repository,
 * when ADG_TOOLS_DIR is already set, or when the install folder cannot be
 * written (then the default, <data>\adg\tools). Scripts installed before keep
 * working where they are and move over with their next update
 * (packages/script-registry, formerToolsDirs).
 * @returns {string | undefined}
 */
function scriptsDir() {
  if (scriptsDirChecked !== undefined) return scriptsDirChecked ?? undefined
  scriptsDirChecked = null
  if (installed === undefined || process.env.ADG_TOOLS_DIR) return undefined
  const dir = join(dirname(process.execPath), 'scripts')
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, `.write-test-${process.pid}`)
    writeFileSync(probe, '')
    rmSync(probe, { force: true })
    scriptsDirChecked = dir
  } catch (error) {
    startupLog(`[desktop] scripts stay in ${join(paths.home, 'adg', 'tools')}: the install folder cannot be written (${String(error)})`)
  }
  return scriptsDirChecked ?? undefined
}

/** Electron at a path that stays the same across installs (pnpm's link in apps/desktop/node_modules), when there is one. */
function sourceElectron() {
  const linked = join(here, 'node_modules', 'electron', 'dist', basename(process.execPath))
  return existsSync(linked) ? linked : process.execPath
}

function logDir() {
  return join(app.getPath('userData'), 'logs')
}

function createTray() {
  tray = new Tray(nativeImage.createFromBuffer(trayIconPng(32)))
  tray.setToolTip(autoStarted ? 'MultiGameAssistant（开机自动启动）' : woken ? 'MultiGameAssistant（定时唤醒）' : 'MultiGameAssistant')
  tray.setContextMenu(trayMenu())
  tray.on('click', () => showWindow())
  tray.on('balloon-click', () => showWindow())
}

function trayMenu() {
  const officialShown = official?.state().mode === 'official'
  return Menu.buildFromTemplate([
    { label: '打开 MultiGameAssistant', click: () => showWindow() },
    officialShown
      ? { label: '切回 MultiGameAssistant 界面', click: () => { official?.hide(); showWindow() } }
      // Not over the startup screen: that would hide it.
      : { label: '切换到 dsh 官方界面', click: () => { showWindow(); if (!onSplash) void official?.show() } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ])
}

/**
 * Quit and run the downloaded installer over this install: quietly (/S) in the
 * folder chosen when installing, without asking to close the app (--updated),
 * starting the new version when done (--force-run). Data and schedules stay.
 */
async function installUpdate() {
  const { file, args } = updater.installCommand()
  startupLog(`[update] installing ${file}`)
  try {
    // Quit only once it has started: if it cannot, the app keeps running and says why.
    await new Promise((resolve, reject) => {
      const child = spawn(file, args, { detached: true, stdio: 'ignore' })
      child.once('spawn', () => { child.unref(); resolve(undefined) })
      child.once('error', reject)
    })
  } catch (error) {
    throw new Error(`打不开安装程序：${error instanceof Error ? error.message : String(error)}`)
  }
  quitting = true
  app.quit()
}

function showWindow() {
  if (win === null) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

async function launchHost() {
  if (process.platform === 'win32') await endLeftoverHost().catch(error => startupLog(`[desktop] checking for a leftover service failed: ${String(error)}`))
  const token = randomBytes(24).toString('base64url')
  mkdirSync(logDir(), { recursive: true })
  const logFile = createWriteStream(join(logDir(), 'dsh.log'), { flags: 'a' })
  logFile.write(`\n=== ${new Date().toISOString()} starting dsh (home ${paths.home}) ===\n`)

  const child = spawn(process.execPath, [paths.dshBin, '--profile', 'adg', '--no-open', '--port', '0'], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: paths.home,
      ADG_GATEWAY_TOKEN: token,
      ADG_GATEWAY_PORT: '0',
      ADG_UI_DIR: paths.uiDir,
      ADG_LAUNCH_COMMAND: JSON.stringify(launchCommand),
      ADG_AUTOSTARTED: autoStarted && !everReady ? '1' : '0',
      ADG_APP_START: everReady || woken ? '0' : '1',
      // For a downloaded skill's `requires` (the skills repository); none when run from the repository.
      ...(installed?.version === undefined ? {} : { ADG_APP_VERSION: installed.version }),
      // Its end goes into 「设置 → 关于 → 导出报错日志」 (packages/gateway/src/error-log.ts).
      ADG_LOG_FILE: join(logDir(), 'dsh.log'),
      ...(scriptsDir() === undefined ? {} : { ADG_TOOLS_DIR: scriptsDir() }),
      ...(browserBridge === null ? {} : { ADG_BROWSER_URL: browserBridge.url, ADG_BROWSER_TOKEN: browserBridge.token }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  host = child
  try {
    mkdirSync(dirname(HOST_FILE()), { recursive: true })
    writeFileSync(HOST_FILE(), JSON.stringify({ pid: child.pid, startedAt: Date.now() }))
  } catch { /* only used to clean up after a crash */ }

  let ready = false
  /** dsh's "N entries did not activate" block, while it is being printed. */
  let inactive = null
  /** The failure was already shown: the exit that follows stopping it does not replace the message. */
  let reported = false
  const timer = setTimeout(() => {
    if (!ready) {
      reported = true
      stopHost()
      void fail('agent 服务启动超时', tail(), true)
    }
  }, READY_TIMEOUT_MS)

  const onLine = line => {
    logFile.write(`${line}\n`)
    logTail.push(line)
    if (logTail.length > LOG_TAIL_LINES) logTail.shift()
    // dsh lists the plugins that did not start; without the gateway there is no window to show, so say why now.
    if (!ready && /entr(y|ies) did not activate/.test(line)) inactive = [line]
    else if (inactive !== null && /^\S+ \(.+\): /.test(line)) inactive.push(line)
    if (!ready && inactive !== null && inactive.some(l => l.startsWith('adg-gateway '))) {
      const why = inactive.join('\n')
      inactive = null
      reported = true
      clearTimeout(timer)
      stopHost()
      // "failed to import": dsh's own packages do not load — a broken install, not a setting.
      const next = !/failed to import/.test(why) ? '' : installed === undefined
        ? '\n\n有 dsh 的插件加载失败（failed to import），一般是 node_modules 坏了：在项目目录运行 pnpm check:dsh 看具体原因，pnpm install --force 通常能修好。'
        : '\n\n有 dsh 的插件加载失败（failed to import），一般是安装不完整：重新运行安装程序（数据不会丢）。'
      void fail('agent 服务的网关没有启动', `${why}\n\n（脚本插件可能已经先启动了；网关等的服务没出现，界面就连不上。）${next}`, true)
      return
    }
    const match = /adg gateway: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/.exec(line)
    if (match !== null && !ready) {
      ready = true
      everReady = true
      clearTimeout(timer)
      void openUi(match[1])
    }
  }
  for (const stream of [child.stdout, child.stderr]) {
    let buffer = ''
    stream.setEncoding('utf8')
    stream.on('data', chunk => {
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        onLine(buffer.slice(0, newline).replace(/\r$/, ''))
        buffer = buffer.slice(newline + 1)
      }
    })
  }

  child.on('exit', (code, signal) => {
    clearTimeout(timer)
    logFile.end(`=== dsh exited (code ${code}, signal ${signal}) ===\n`)
    if (host === child) host = null
    try { if (JSON.parse(readFileSync(HOST_FILE(), 'utf8')).pid === child.pid) rmSync(HOST_FILE(), { force: true }) } catch { /* not there */ }
    // Stopped on purpose (restarting, quitting): whoever stopped it starts the next one.
    if (quitting || reported || stoppedOnPurpose.has(child)) return
    // Unattended: bring dsh back by itself a few times before asking.
    const now = Date.now()
    while (restarts.length > 0 && now - restarts[0] > RESTART_WINDOW_MS) restarts.shift()
    if (ready && restarts.length < MAX_RESTARTS) {
      restarts.push(now)
      logTail.push(`[desktop] dsh exited (code ${code}); restarting (${restarts.length}/${MAX_RESTARTS})`)
      void showSplash({ step: 'service', title: 'agent 服务意外退出，正在重新启动', hint: '定时任务会在重新启动后继续。' })
      setTimeout(() => { if (!quitting) void launchHost() }, 3000)
      return
    }
    void fail(ready ? 'agent 服务反复意外退出' : 'agent 服务没能启动', tail(), true)
  })
}

/** The UI's address (with its token), for 「重新载入」 after it did not load. */
let uiUrl = null
/** Counts the UI loads, so a watchdog only speaks for its own. */
let uiLoads = 0

async function openUi(url) {
  if (win === null) return
  uiUrl = url
  await showSplash({ step: 'ui', title: '正在载入界面' })
  onSplash = false
  guardContents(win.webContents, new URL(url).origin)
  const load = ++uiLoads
  const started = Date.now()
  // Until the page's own startup screen is up, a stuck load is a blank window: say so instead.
  const watchdog = setTimeout(() => {
    if (load !== uiLoads || onSplash || win === null) return
    startupLog(`[desktop] the UI did not load within ${UI_LOAD_TIMEOUT_MS / 1000} s (${withoutToken(url)})`)
    void uiFailed('界面没有载入', `${UI_LOAD_TIMEOUT_MS / 1000} 秒内没有收到界面（${withoutToken(url)}）。agent 服务可能正忙，可以重新载入；一直这样就重新启动。`)
  }, UI_LOAD_TIMEOUT_MS)
  win.webContents.once('dom-ready', () => {
    clearTimeout(watchdog)
    if (load === uiLoads && !onSplash) startupLog(`[desktop] UI loaded in ${Date.now() - started} ms`)
  })
  // A failed load is reported by did-fail-load (watchUi).
  await win.loadURL(url).catch(() => {})
  // The startup screen came before the UI in this window: mouse back must not go there.
  win?.webContents.navigationHistory.clear()
}

/**
 * What happens to the UI page goes to dsh.log, the only trace from a computer
 * we cannot look at: a load that failed (shown on the startup screen, not as a
 * blank window), the page's own errors, a hang and a crash.
 * @param {Electron.WebContents} contents
 */
function watchUi(contents) {
  let logged = 0
  contents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) logged = 0 })
  contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3: replaced by another load (the startup screen, a reload): nothing went wrong.
    if (!isMainFrame || code === -3 || onSplash) return
    startupLog(`[desktop] the UI did not load: ${description} (${code}) ${withoutToken(url)}`)
    void uiFailed('界面没能载入', `${description}（${code}）\n${withoutToken(url)}`)
  })
  contents.on('console-message', event => {
    if (onSplash || event.level !== 'error' || logged >= 30) return
    logged += 1
    startupLog(`[ui] ${event.message.slice(0, 500)}${event.sourceId ? ` (${withoutToken(event.sourceId)}:${event.lineNumber})` : ''}`)
  })
  contents.on('unresponsive', () => startupLog('[desktop] the UI page stopped responding'))
  contents.on('responsive', () => startupLog('[desktop] the UI page responds again'))
  contents.on('render-process-gone', (_event, details) => {
    startupLog(`[desktop] the UI process is gone: ${details.reason} (exit code ${details.exitCode})`)
    if (!quitting) void fail('界面进程崩溃', details.reason, false)
  })
}

/** The UI did not come up: the startup screen says why, with a reload beside the restart. */
async function uiFailed(title, detail) {
  if (win === null) return
  failure = `${title}\n\n${detail}\n\n完整日志：${join(logDir(), 'dsh.log')}`
  await showSplash({
    step: 'ui', title,
    error: {
      title, detail,
      actions: [
        { id: 'reload', label: '重新载入', primary: true },
        { id: 'restart', label: '重新启动' },
        { id: 'copy', label: '复制错误信息' },
        { id: 'logs', label: '打开日志文件夹' },
      ],
    },
  })
  showWindow()
}

/** An address for the log: the token stays out. */
function withoutToken(url) {
  return String(url).replace(/([?&]token=)[^&#]+/, '$1…')
}

/**
 * Keep a window on the UI origin: same-origin `window.open` becomes another
 * sandboxed app window under the same rules;
 * any other link or navigation goes to the system browser.
 * @param {Electron.WebContents} contents
 * @param {string} origin
 * @param {boolean} [bridge] - its windows get the preload (adgDesktop); not dsh's own page's.
 */
function guardContents(contents, origin, bridge = true) {
  const sameOrigin = target => {
    try { return new URL(target).origin === origin } catch { return false }
  }
  contents.setWindowOpenHandler(({ url: target }) => {
    if (sameOrigin(target)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100,
          height: 780,
          minWidth: 480,
          minHeight: 360,
          backgroundColor: background(),
          ...titleBar(),
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, ...(bridge ? { preload: join(here, 'preload.cjs') } : {}) },
        },
      }
    }
    openExternal(target)
    return { action: 'deny' }
  })
  contents.on('did-create-window', child => {
    guardContents(child.webContents, origin, bridge)
    windowChrome(child.webContents)
  })
  contents.on('will-navigate', (event, target) => {
    if (!sameOrigin(target)) {
      event.preventDefault()
      openExternal(target)
    }
  })
}

function openExternal(target) {
  try {
    const { protocol } = new URL(target)
    if (protocol === 'http:' || protocol === 'https:') void shell.openExternal(target)
  } catch {
    // not a URL: ignore
  }
}

/**
 * Starting failed: the splash turns into the error with its details and
 * buttons. Without the preload bridge (it should always be there) the
 * buttons fall back to a native dialog.
 */
async function fail(title, detail, offerRestart = false) {
  if (win === null) return
  failure = `${title}\n\n${detail}\n\n完整日志：${join(logDir(), 'dsh.log')}`
  const actions = [
    ...(offerRestart ? [{ id: 'restart', label: '重新启动', primary: true }] : []),
    { id: 'copy', label: '复制错误信息' },
    { id: 'logs', label: '打开日志文件夹' },
    { id: 'quit', label: '退出' },
  ]
  await showSplash({ step: 'service', title, error: { title, detail, actions } })
  showWindow()
  const bridged = await win.webContents.executeJavaScript('typeof window.adgDesktop?.splash === "function"').catch(() => false)
  if (bridged || !offerRestart) return
  const { response } = await dialog.showMessageBox(win, {
    type: 'error',
    title: 'MultiGameAssistant',
    message: title,
    detail: failure,
    buttons: ['重新启动', '退出'],
    defaultId: 0,
  })
  if (response === 0) {
    restarts.length = 0
    stopHost()
    await showSplash({ step: 'service', title: '正在重新启动 agent 服务', slowHint: slowHint() })
    void launchHost()
  } else {
    quitting = true
    app.quit()
  }
}

function stopHost() {
  const child = host
  host = null
  if (child === null || child.exitCode !== null || child.pid === undefined) return
  stoppedOnPurpose.add(child)
  if (process.platform === 'win32') {
    // Kill the whole tree: dsh spawns shells and language servers.
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {})
  } else {
    child.kill('SIGTERM')
  }
}

function tail() {
  return logTail.slice(-15).join('\n') || '（没有输出）'
}

/**
 * A data folder under its new name, moved from the old name (AutoDailyGamePlay)
 * the first time a renamed version starts: sessions, scripts and settings come
 * along. When it cannot be moved (something has a file in it open), the old
 * folder is used as it is and the move is tried again on the next start.
 */
function movedFromLegacy(folder) {
  const legacy = join(dirname(folder), LEGACY_NAME)
  if (existsSync(folder) || !existsSync(legacy)) return folder
  try {
    renameSync(legacy, folder)
    return folder
  } catch (error) {
    console.warn(`could not move ${legacy} to ${folder}: ${error instanceof Error ? error.message : String(error)}`)
    return legacy
  }
}
