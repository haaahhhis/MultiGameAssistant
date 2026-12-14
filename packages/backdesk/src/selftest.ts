/**
 * The self-check (自检): every step the background desktop depends on, tried
 * for real, each written to a log as it finishes, so the log can be sent as
 * it is when something does not work.
 *
 *   environment → signed in → its own session → the helper → a command and its
 *   output → Notepad started there (not here) → screenshot → typing → clicking
 *   and keys → the person's mouse and window untouched → still drawing with its
 *   window hidden → (optional) disconnected → (optional) this screen locked →
 *   tidy up; then the app's and the helper's own log lines.
 *
 * Screenshots go next to the log (`<log>.files/`).
 */
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodePng, pngSize, type WinOps } from '@adg/intervene'
import type { BackdeskSelfTest, BackdeskSelfTestItem } from '@adg/protocol'
import { message, unsupported, type Backdesk } from './backdesk.ts'

export interface SelfTestOptions {
  readonly disconnect?: boolean | undefined
  readonly lockScreen?: boolean | undefined
}

interface Win { hwnd: number; title: string; pid: number; x: number; y: number; width: number; height: number; process?: string | null }

const MARK = 'MGA-BACKDESK-OK'

/** How many pixels differ between two screenshots; Infinity when their sizes differ. */
export function changedPixels(a: Buffer, b: Buffer): number {
  const x = decodePng(a)
  const y = decodePng(b)
  if (x.width !== y.width || x.height !== y.height) return Infinity
  let changed = 0
  for (let i = 0; i < x.data.length; i += 4) {
    if (Math.abs(x.data[i]! - y.data[i]!) + Math.abs(x.data[i + 1]! - y.data[i + 1]!) + Math.abs(x.data[i + 2]! - y.data[i + 2]!) > 24) changed++
  }
  return changed
}

/** How much two screenshots differ: the share of pixels that changed (0–1); 1 when their sizes differ. */
export function difference(a: Buffer, b: Buffer): number {
  const pixels = changedPixels(a, b)
  const size = pngSize(a)
  return pixels === Infinity || size === undefined ? 1 : pixels / (size.width * size.height)
}

/**
 * Whether typing showed: a few characters change some hundreds of pixels however big the window (a share of
 * the picture misjudges a large one), a blinking or moved caret a few dozen.
 */
export const TYPED_PIXELS = 150

/** A change between screenshots in words, and whether it shows typing. */
function change(before: Buffer | undefined, after: Buffer): { typed: boolean; text: string } {
  if (before === undefined) return { typed: true, text: '没有前一张可比' }
  const pixels = changedPixels(before, after)
  if (pixels === Infinity) return { typed: true, text: '画面大小变了' }
  const size = pngSize(after)
  const share = size === undefined ? 0 : pixels / (size.width * size.height)
  return { typed: pixels >= TYPED_PIXELS, text: `画面变化 ${pixels} 个像素（${(share * 100).toFixed(2)}%）` }
}

/** Whether a screenshot shows anything: not one flat colour (a black or blank capture). */
export function hasContent(png: Buffer): boolean {
  const r = decodePng(png)
  const first = r.data.readUInt32BE(0)
  let sampled = 0
  let other = 0
  for (let i = 0; i < r.data.length; i += 4 * 7) {
    sampled++
    if (r.data.readUInt32BE(i) !== first) other++
  }
  return other > Math.max(2, sampled * 0.001)
}

export async function runSelfTest(backdesk: Backdesk, main: WinOps, options: SelfTestOptions = {}): Promise<BackdeskSelfTest> {
  const started = new Date()
  const stamp = `${started.getFullYear()}${pad(started.getMonth() + 1)}${pad(started.getDate())}-${pad(started.getHours())}${pad(started.getMinutes())}${pad(started.getSeconds())}`
  const logsDir = join(backdesk.dir, 'logs')
  const file = join(logsDir, `selftest-${stamp}.log`)
  const shots = join(logsDir, `selftest-${stamp}.files`)
  await mkdir(shots, { recursive: true })
  const state: BackdeskSelfTest = { running: true, startedAt: started.getTime(), items: [], file }
  const publish = () => backdesk.setSelfTest({ ...state, items: [...state.items] })
  const write = (text: string) => appendFile(file, text, 'utf8').catch(() => {})

  // A BOM first: Windows PowerShell 5.1 reads it as UTF-8 then.
  await writeFile(file, '\uFEFF' + [
    '多游戏助手 · 后台桌面自检',
    `开始：${started.toLocaleString('zh-CN', { hour12: false })}`,
    `选项：${options.disconnect === true ? '测断开连接' : '不测断开连接'}；${options.lockScreen === true ? '测锁屏' : '不测锁屏'}`,
    `截图：${shots}`,
    '',
  ].join('\n') + '\n', 'utf8')
  backdesk.log(`self-check started: ${file}`)
  publish()

  let n = 0
  const record = async (name: string, item: Omit<BackdeskSelfTestItem, 'name'>) => {
    const full: BackdeskSelfTestItem = { name: `${++n}. ${name}`, ...item }
    state.items.push(full)
    const mark = { pass: '[通过]', fail: '[失败]', skip: '[跳过]', info: '[信息]' }[full.state]
    await write(`${mark} ${full.name}${full.ms === undefined ? '' : `（${(full.ms / 1000).toFixed(1)} 秒）`}\n       ${full.detail.replace(/\n/g, '\n       ')}\n`)
    backdesk.log(`self-check ${mark} ${full.name}: ${full.detail.replace(/\n/g, ' | ')}`)
    publish()
  }
  /** One step: its outcome, or a failure with the error. @returns the step's value, undefined when it failed. */
  const step = async <T>(name: string, work: () => Promise<{ state?: BackdeskSelfTestItem['state']; detail: string; value?: T }>): Promise<T | undefined> => {
    const t0 = Date.now()
    try {
      const r = await work()
      await record(name, { state: r.state ?? 'pass', detail: r.detail, ms: Date.now() - t0 })
      return r.value
    } catch (error) {
      await record(name, { state: 'fail', detail: message(error), ms: Date.now() - t0 })
      return undefined
    }
  }
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  let shotNo = 0

  let notepad: Win | undefined
  let notepadPid: number | undefined
  try {
    // 1. The environment, in full (it is what is asked first when something does not work).
    const env = await step('环境', async () => {
      const { raw, check } = await backdesk.check(true)
      const lines = [
        `系统：${check.os}（${raw.edition}）`,
        `本程序所在会话：${raw.session}，${check.remoteSession ? '是远程桌面会话（这台电脑正被远程使用）' : '本机屏幕前的会话'}，${check.elevated ? '以管理员身份运行' : '普通权限'}（完整性级别 ${check.integrity}）`,
        `助手程序：${await backdesk.exe()}`,
        `账户：${check.account}`,
        `显卡：${check.adapters.join('、') || '（读不到）'}`,
        `子会话功能：${check.api ? '有' : '没有'}，${check.enabled ? '已开启' : '未开启'}${raw.childSession === null ? '' : `，现有子会话 ${raw.childSession}`}`,
        `远程桌面服务：${check.termService}，${check.termsrvNative ? '系统原版 termsrv.dll' : `被替换：${raw.serviceDll ?? '?'}（RDP Wrapper 一类）`}`,
        `允许远程桌面连接：${check.connectionsDenied ? '否' : '是'}（fDenyTSConnections=${raw.denyConnections ?? '无'}，策略=${raw.denyConnectionsPolicy ?? '无'}）`,
        `最小化时继续画：${check.drawsMinimized ? '是' : '否'}；远程会话用显卡：${check.hardwareGraphics ? '是' : '否'}`,
        `空密码限制：${raw.limitBlankPasswordUse ?? '无'}；仅 Windows Hello 登录：${raw.passwordLess ?? '无'}`,
        `已保存登录密码：${check.savedPassword ? '是' : '否'}`,
        `助手版本：${raw.build_id}`,
        `后台桌面分辨率：${(await backdesk.settings()).width}×${(await backdesk.settings()).height}`,
      ]
      const no = unsupported(check)
      return { state: no === undefined ? 'info' : 'fail', detail: no === undefined ? lines.join('\n') : `${no}\n${lines.join('\n')}`, value: { raw, check } }
    })
    if (env === undefined || unsupported(env.check) !== undefined) return state
    if (!env.check.enabled) {
      await record('一次性设置', { state: 'fail', detail: '还没有开启子会话功能：先在「设置 → 后台桌面」点「开启后台桌面」，再自检' })
      return state
    }
    await record('一次性设置', { state: 'pass', detail: existsSync(backdesk.stateFile) ? '已由本应用开启（可以还原）' : '子会话功能已经开着' })

    // 2. Signed in, with the helper inside.
    const session = await step('登录后台桌面并启动助手', async () => {
      const lines: string[] = []
      const r = await backdesk.prepare({ onStatus: text => lines.push(text) })
      return { detail: `子会话 ${r.session}\n过程：${lines.join(' → ') || '已经登录着'}`, value: r.session }
    })
    if (session === undefined) return state
    await step('子会话是另一个会话', async () => {
      const ok = session !== env.raw.session
      return { state: ok ? 'pass' : 'fail', detail: `本程序在会话 ${env.raw.session}，后台桌面是会话 ${session}` }
    })
    await step('助手在后台桌面里', async () => {
      const hello = await backdesk.call<{ build: string; session: number; pid: number; elevated: boolean }>('hello')
      const ok = hello.session === session
      return { state: ok ? 'pass' : 'fail', detail: `助手进程 ${hello.pid} 在会话 ${hello.session}${hello.elevated ? '，管理员权限' : '，普通权限'}，版本 ${hello.build}` }
    })

    // 3. A command, its output and exit code back.
    await step('运行命令并取回输出', async () => {
      const r = await backdesk.exec(`${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\cmd.exe`, ['/d', '/c', `echo ${MARK}& ver& exit 7`], { cwd: process.env['SystemRoot'] ?? 'C:\\Windows', timeoutMs: 30_000, verbatim: true })
      const ok = r.stdout.includes(MARK) && r.code === 7
      return { state: ok ? 'pass' : 'fail', detail: `退出码 ${r.code}（应为 7）；输出：${r.stdout.trim().replace(/\s+/g, ' ').slice(0, 200) || '（没有）'}${r.stderr.trim() === '' ? '' : `；错误输出：${r.stderr.trim().slice(0, 200)}`}` }
    })

    // 4. A window there: Notepad, started in the background desktop and not here.
    notepad = await step('在后台桌面打开记事本', async () => {
      notepadPid = await backdesk.startProgram(`${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\notepad.exe`)
      let found: Win | undefined
      for (let waited = 0; found === undefined && waited < 15_000; waited += 500) {
        await sleep(500)
        const tree = new Set(await backdesk.call<number[]>('tree', { pid: notepadPid }).catch(() => [notepadPid!]))
        const windows = await backdesk.call<Win[]>('windows')
        found = windows.find(w => tree.has(w.pid)) ?? windows.find(w => (w.process ?? '').toLowerCase() === 'notepad')
      }
      if (found === undefined) throw new Error(`记事本（进程 ${notepadPid}）15 秒内没有出现窗口；后台桌面里现有窗口：${(await backdesk.call<Win[]>('windows').catch(() => [])).map(w => w.title).join('、') || '（没有）'}`)
      const where = await backdesk.call<number>('session', { pid: found.pid })
      const here = (await main.windows().catch(() => [])).some(w => w.pid === found!.pid)
      const ok = where === session && !here
      return { state: ok ? 'pass' : 'fail', detail: `窗口「${found.title}」${found.width}×${found.height}，进程 ${found.pid} 在会话 ${where}${here ? '；但在你的桌面上也看得到它（不应该）' : '；你的桌面上没有它'}`, value: found }
    })

    if (notepad !== undefined) {
      const target = notepad
      // Each input there, with your cursor read just before and after it: only a jump to the very point
      // clicked there is ours; other moves (milliseconds apart) are your own hand.
      const foregroundBefore = await main.call<number>('foreground').catch(() => undefined)
      const leaks: string[] = []
      const moved: string[] = []
      let inputs = 0
      const input = async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
        const a = await main.cursor().catch(() => undefined)
        const result = await backdesk.call<T>(op, args)
        const b = await main.cursor().catch(() => undefined)
        inputs++
        if (a !== undefined && b !== undefined && (a.x !== b.x || a.y !== b.y)) {
          const clicked = op === 'click' && Math.abs(b.x - Number(args['x'])) <= 1 && Math.abs(b.y - Number(args['y'])) <= 1
          if (clicked) leaks.push(`后台点击后，你的鼠标跳到了点击的位置 (${b.x}, ${b.y})`)
          else moved.push(`${op}：(${a.x}, ${a.y}) → (${b.x}, ${b.y})`)
        }
        return result
      }
      const capture = async (label: string) => {
        const path = join(shots, `${++shotNo}-${label}.png`)
        const shot = await backdesk.call<{ x: number; y: number; width: number; height: number }>('capture', { hwnd: target.hwnd, path })
        return { png: await readFile(path), path, size: `${shot.width}×${shot.height}` }
      }
      let last: { png: Buffer; path: string; size: string } | undefined
      last = await step('截图', async () => {
        const shot = await capture('notepad')
        const ok = hasContent(shot.png)
        return { state: ok ? 'pass' : 'fail', detail: `${shot.size}，${ok ? '有画面' : '一片纯色（截到的是黑屏或空白）'}：${shot.path}`, value: shot }
      })
      const typed = await step('输入文字', async () => {
        const focused = await input<boolean>('focus', { hwnd: target.hwnd })
        await input('type', { text: '后台桌面输入测试 MGA 123' })
        await sleep(700)
        const shot = await capture('typed')
        const c = change(last?.png, shot.png)
        return { state: c.typed ? 'pass' : 'fail', detail: `${focused ? '记事本拿到了键盘' : '没能把记事本切到最前'}；输入后${c.text}${c.typed ? '' : '（字没打进去）'}：${shot.path}`, value: shot }
      })
      if (typed !== undefined) last = typed
      const clicked = await step('点击和按键', async () => {
        await input('click', { x: Math.round(target.x + target.width / 2), y: Math.round(target.y + target.height / 2), button: 'left', double: false })
        await input('keys', { keys: 'ctrl+a' })
        await input('type', { text: `${MARK} 点击后输入` })
        await sleep(700)
        const shot = await capture('clicked')
        const c = change(last?.png, shot.png)
        return { state: c.typed ? 'pass' : 'fail', detail: `点击窗口中间、Ctrl+A、再输入：${c.text}：${shot.path}`, value: shot }
      })
      if (clicked !== undefined) last = clicked

      await step('你的鼠标和窗口没被动', async () => {
        const foregroundAfter = await main.call<number>('foreground').catch(() => undefined)
        const windowSame = foregroundBefore === foregroundAfter
        const lines = [
          leaks.length > 0 ? leaks.join('；') : `后台的 ${inputs} 次输入都没有动到你的鼠标`,
          ...(moved.length > 0 ? [`其间你的鼠标动过 ${moved.length} 次，但没有跳到后台点击的位置，是你自己动的：${moved.join('；')}`] : []),
          `你桌面上的当前窗口${windowSame ? '没变' : `变了（${foregroundBefore} → ${foregroundAfter}）；如果测试时你自己切了窗口，这一项不算数`}`,
        ]
        return { state: leaks.length === 0 && windowSame ? 'pass' : 'fail', detail: lines.join('\n') }
      })

      const hidden = await step('窗口隐藏后还在画', async () => {
        await backdesk.window(false)
        await sleep(2000)
        await backdesk.call('type', { text: ' 隐藏后输入 MGA-HIDDEN-OK' })
        await sleep(700)
        const shot = await capture('hidden')
        const c = change(last?.png, shot.png)
        const ok = c.typed && hasContent(shot.png)
        return { state: ok ? 'pass' : 'fail', detail: `后台桌面的窗口隐藏后输入：${c.text}${hasContent(shot.png) ? '' : '，截到的是纯色'}：${shot.path}`, value: shot }
      })
      if (hidden !== undefined) last = hidden

      if (options.disconnect === true) {
        await step('断开连接后', async () => {
          await backdesk.disconnect()
          await sleep(4000)
          const lines: string[] = []
          const hello = await backdesk.call<{ pid: number }>('hello').then(h => { lines.push(`助手还在（进程 ${h.pid}）`); return h }, error => { lines.push(`助手不应答：${message(error)}`); return undefined })
          let works = false
          if (hello !== undefined) {
            try {
              await backdesk.call('type', { text: ' 断开后输入 MGA-DISCONNECTED-OK' })
              await sleep(700)
              const shot = await capture('disconnected')
              const c = change(last?.png, shot.png)
              works = c.typed && hasContent(shot.png)
              lines.push(`断开后输入：${c.text}${hasContent(shot.png) ? '' : '，截到的是纯色'}：${shot.path}`)
              last = shot
            } catch (error) {
              lines.push(`断开后截图或输入失败：${message(error)}`)
            }
          }
          const back = await backdesk.prepare().then(r => `重新连上了（子会话 ${r.session}）`, error => `没能重新连上：${message(error)}`)
          lines.push(back)
          return { state: works ? 'pass' : 'info', detail: `${lines.join('\n')}\n${works ? '断开后照样能用：窗口可以不一直连着' : '断开后不能用：后台桌面的窗口要一直连着'}` }
        })
      } else {
        await record('断开连接后', { state: 'skip', detail: '没选这一项' })
      }

      if (options.lockScreen === true) {
        await step('锁屏后', async () => {
          await backdesk.lockScreen()
          await sleep(5000)
          const cursor = await main.cursor().catch(() => undefined)
          const lines = [`锁屏后读你的鼠标：${cursor === undefined ? '读不到（屏幕已锁）' : `(${cursor.x}, ${cursor.y})`}`]
          let works = false
          try {
            await backdesk.call('type', { text: ' 锁屏后输入 MGA-LOCKED-OK' })
            await sleep(700)
            const shot = await capture('locked')
            const c = change(last?.png, shot.png)
            works = c.typed && hasContent(shot.png)
            lines.push(`锁屏后输入：${c.text}${hasContent(shot.png) ? '' : '，截到的是纯色'}：${shot.path}`)
          } catch (error) {
            lines.push(`锁屏后截图或输入失败：${message(error)}`)
          }
          return { state: works ? 'pass' : 'fail', detail: `${lines.join('\n')}\n${works ? '锁屏后照样能用' : '锁屏后不能用'}` }
        })
      } else {
        await record('锁屏后', { state: 'skip', detail: '没选这一项' })
      }
    }
  } catch (error) {
    await record('自检中断', { state: 'fail', detail: message(error) })
  } finally {
    if (notepadPid !== undefined) {
      await step('收尾：关掉记事本', async () => {
        await backdesk.call('kill', { pid: notepadPid, force: true })
        return { detail: '记事本已关闭；后台桌面保持登录' }
      })
    }
    state.running = false
    state.endedAt = Date.now()
    const count = (s: BackdeskSelfTestItem['state']) => state.items.filter(i => i.state === s).length
    await write(`\n结果：通过 ${count('pass')} 项，失败 ${count('fail')} 项，跳过 ${count('skip')} 项；用时 ${((state.endedAt - state.startedAt) / 1000).toFixed(0)} 秒\n`)
    await backdesk.flushLog()
    await write(`\n===== 后台桌面日志（最后 80 行）：${backdesk.logFile} =====\n${await tail(backdesk.logFile, 80)}\n`)
    const native = await backdesk.nativeLogFile().catch(() => '')
    await write(`\n===== 助手自己的日志（最后 80 行）：${native} =====\n${await tail(native, 80)}\n`)
    backdesk.log(`self-check done: ${count('pass')} passed, ${count('fail')} failed`)
    publish()
  }
  return state
}

async function tail(file: string, lines: number): Promise<string> {
  try {
    return (await readFile(file, 'utf8')).split(/\r?\n/).filter(l => l !== '').slice(-lines).join('\n')
  } catch {
    return '（没有这个文件）'
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}
