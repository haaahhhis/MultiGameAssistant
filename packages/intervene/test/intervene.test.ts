import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Incident, RunInfo } from '@adg/protocol'
import type { Holder } from '@adg/runner'
import { schemaProblems } from '../../test-kit/src/schema-lint.ts'
import { Interventions } from '../src/interventions.ts'
import { decodePng, encodePng, fitPng, pngSize, shrink } from '../src/png.ts'
import { Screens, toDevice, type Frame } from '../src/screens.ts'
import { screenTools } from '../src/tools.ts'
import { ownedBy, runWindows, toRaise, unseen, type RunWindow } from '../src/hidden.ts'
import type { WinHelper, WinMonitor, WinWindow } from '../src/winhelper.ts'

/** A w×h PNG: red left half, blue right half. */
function picture(w: number, h: number): Buffer {
  const data = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(x < w / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * w + x) * 4)
  return encodePng({ width: w, height: h, data })
}

test('PNG: encode, decode and shrink keep the picture', () => {
  const png = picture(400, 200)
  assert.deepEqual(pngSize(png), { width: 400, height: 200 })
  const raster = decodePng(png)
  assert.deepEqual([...raster.data.subarray(0, 4)], [255, 0, 0, 255])
  assert.deepEqual([...raster.data.subarray((399) * 4, 400 * 4)], [0, 0, 255, 255])
  const small = shrink(raster, 100)
  assert.deepEqual([small.width, small.height], [100, 50])
  assert.deepEqual([...small.data.subarray(0, 4)], [255, 0, 0, 255])
  const fitted = fitPng(png, 100)
  assert.equal(fitted.scale, 0.25)
  assert.deepEqual(pngSize(fitted.png), { width: 100, height: 50 })
  assert.equal(fitPng(png, 1280).png, png, 'small enough: unchanged')
})

test('coordinates in a shrunk window screenshot map back to the screen', () => {
  const frame: Frame = { target: 'window', label: '窗口「游戏」', lockKey: 'desktop', originX: 1920, originY: 100, scale: 0.5, width: 960, height: 540, hwnd: 42 }
  assert.deepEqual(toDevice(frame, 480, 270), { x: 2880, y: 640 })
  assert.throws(() => toDevice(frame, 961, 10), /不在截图里/)
})

function fakeWin(options: { windows?: () => WinWindow[]; focused?: boolean; tree?: number[]; onRaise?: (hwnds: readonly number[]) => void; monitors?: WinMonitor[]; rect?: (hwnd: number) => { x: number; y: number; width: number; height: number } | undefined } = {}) {
  const calls: Record<string, unknown>[] = []
  const win = {
    monitors: async () => options.monitors ?? [{ x: 0, y: 0, width: 2560, height: 1440, primary: true }],
    rect: async (hwnd: number) => options.rect !== undefined ? options.rect(hwnd) : { x: 100, y: 50, width: 1280, height: 720 },
    captureRect: async (rect: { x: number; y: number; width: number; height: number }) => { calls.push({ op: 'captureRect', ...rect }); return picture(rect.width, rect.height) },
    call: async (op: string, args: Record<string, unknown> = {}) => { calls.push({ op, ...args }); return true },
    focus: async (hwnd: number) => { calls.push({ op: 'focus', hwnd }); return options.focused ?? true },
    tree: async (pid: number) => options.tree ?? [pid],
    raise: async (hwnds: readonly number[]) => { calls.push({ op: 'raise', hwnds: [...hwnds] }); options.onRaise?.(hwnds) },
    windows: async () => options.windows?.() ?? [{ hwnd: 42, title: '终末地', pid: 7, process: 'Endfield', x: 100, y: 50, width: 1280, height: 720, minimized: false }],
    capture: async (hwnd = 0) => { calls.push({ op: 'capture', hwnd }); return { png: picture(hwnd === 0 ? 2560 : 1280, hwnd === 0 ? 1440 : 720), x: hwnd === 0 ? 0 : 100, y: hwnd === 0 ? 0 : 50, width: hwnd === 0 ? 2560 : 1280, height: hwnd === 0 ? 1440 : 720 } },
  }
  return { win: win as unknown as WinHelper, calls }
}

test('screens: the emulator through ADB, a window through the helper, in screenshot coordinates', async () => {
  const shell: string[] = []
  const { win, calls } = fakeWin()
  const screens = new Screens({
    adb: () => ({ screencap: async () => picture(1920, 1080), shell: async (_a, args) => { shell.push(args.join(' ')); return '' }, expectedAddress: async () => '127.0.0.1:16384' }),
    win, maxEdge: () => 1280,
  })
  const emu = await screens.capture('emulator', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual([emu.frame.width, emu.frame.height, emu.frame.lockKey], [1280, 720, 'adb:127.0.0.1:16384'])
  await screens.tap(emu.frame, 640, 360)
  await screens.swipe(emu.frame, 100, 600, 100, 100, 300)
  await screens.key(emu.frame, 'back')
  await screens.type(emu.frame, "it's ok")
  assert.deepEqual(shell, ['input tap 960 540', 'input swipe 150 900 150 150 300', 'input keyevent 4', `input text 'it'\\''s%sok'`])
  await assert.rejects(screens.type(emu.frame, '中文'), /只能直接输入英文/)
  await assert.rejects(screens.key(emu.frame, 'f5'), /模拟器上能按的键/)

  const window = await screens.capture('window', { window: '终末', signal: AbortSignal.timeout(5000) })
  assert.equal(window.frame.label, '窗口「终末地」')
  await screens.tap(window.frame, 640, 360, { double: true, real: true })
  assert.deepEqual(calls.slice(-2), [{ op: 'focus', hwnd: 42 }, { op: 'click', x: 740, y: 410, button: 'left', double: true }])
  const desktop = await screens.capture('desktop', { signal: AbortSignal.timeout(5000) })
  assert.equal(desktop.frame.scale, 0.5)
  await screens.key(desktop.frame, 'ctrl+a')
  assert.deepEqual(calls.at(-1), { op: 'keys', keys: 'ctrl+a' })
  await assert.rejects(screens.findWindow('记事本'), /没有标题包含「记事本」的窗口。现有窗口：终末地/)
})

function interventions(over: { ask?: (sessionId: string, text: string, images: readonly Buffer[]) => Promise<string>; vision?: string; run?: Partial<RunInfo>; windows?: RunWindow[]; now?: () => number } = {}) {
  const suspended: string[] = []
  const restarted: string[] = []
  const handedOff: { by: string; title: string; relay: boolean }[] = []
  const run = { id: 'run-1', state: 'running', resources: ['adb:127.0.0.1:16384'], ...over.run } as RunInfo
  let iv!: Interventions
  iv = new Interventions({
    runner: {
      get: () => run, processId: () => 4242,
      restart: async id => { restarted.push(id); return run }, stop: async () => {}, note: () => {},
    },
    suspend: async (pid, resume) => { suspended.push(`${resume ? 'resume' : 'suspend'} ${pid}`); return 2 },
    // 干预's one conversation: every incident goes into it.
    conversations: () => ({
      home: async () => 's-iv',
      ask: async (sessionId, text, _signal, images = []) => (over.ask ?? (async () => '好的'))(sessionId, text, images),
      handOff: async input => {
        handedOff.push({ by: input.by, title: input.title, relay: input.relay === true })
        return { blocks: [{ kind: 'text', text: await (over.ask ?? (async () => '好的'))('s-iv', input.task, input.images ?? []) }] }
      },
    }),
    visionProblem: async () => over.vision,
    describeTargets: r => r.resources.join('、'),
    ...(over.windows === undefined ? {} : { revealWindows: async () => { suspended.push('reveal'); return over.windows! } }),
    onChange: () => {},
    dataDir: mkdtempSync(join(tmpdir(), 'adg-iv-')),
    timeoutMs: 500,
    ...(over.now === undefined ? {} : { now: over.now }),
    log: { info() {}, warn() {} },
  })
  return { iv: () => iv, suspended, restarted, handedOff }
}

const incident: Incident = {
  id: 'inc-1', runId: 'run-1', scriptId: 'maa', scriptName: 'MAA', taskId: 'daily', taskTitle: '日常', kind: 'error', severity: 'error',
  tag: 'task-error', title: 'MAA · 日常：出错', detail: '任务出错: 游戏更新', lines: ['[ERR] 任务出错: 游戏更新'], status: 'open', createdAt: 0, updatedAt: 0, steps: [], screenshot: true,
}

test('an intervention pauses the script, hands the agent the incident and screenshot, and resumes it when resolved', async () => {
  let prompt = ''
  let images: readonly Buffer[] = []
  const env = interventions({
    ask: async (sessionId, text, imgs) => {
      prompt = text
      images = imgs
      assert.deepEqual([...env.iv().forSession(sessionId)!.allowedKeys], ['adb:127.0.0.1:16384'], 'it may act on the paused run\'s emulator')
      env.iv().done(sessionId, 'resolved', '游戏更新弹窗，已点「确认」并等更新完成')
      return '处理完了'
    },
  })
  const out = await env.iv().handle(incident, 'act', Buffer.from('png'))
  assert.deepEqual(env.handedOff, [{ by: '监控', title: 'MAA · 日常：出错', relay: true }], "handed to 干预 as the monitor's, its reply going on to 助手")
  assert.equal(out.state, 'resolved')
  assert.equal(out.summary, '游戏更新弹窗，已点「确认」并等更新完成')
  assert.deepEqual(env.suspended, ['suspend 4242', 'resume 4242'])
  assert.match(prompt, /脚本已经暂停/)
  assert.match(prompt, /任务出错: 游戏更新/)
  assert.match(prompt, /intervention_done/)
  assert.equal(images[0]?.toString(), 'png')
  assert.equal(env.iv().list()[0]?.state, 'resolved')
  assert.equal(env.iv().countToday(), 1)
})

test("a whole two-screen desktop is shown to 干预 shrunk to 2560 on its longer side, a 2560 emulator as it is; the picture for the person stays as it was", async () => {
  let images: readonly Buffer[] = []
  const env = interventions({
    ask: async (sessionId, _text, imgs) => {
      images = imgs
      env.iv().done(sessionId, 'resolved', '看过了')
      return '好了'
    },
  })
  const desktop = encodePng({ width: 4480, height: 1440, data: Buffer.alloc(4480 * 1440 * 4, 200) })
  await env.iv().handle(incident, 'act', desktop)
  assert.equal(pngSize(images[0]!)?.width, 2560)
  assert.ok(images[0]!.length < desktop.length)
  const emulator = encodePng({ width: 2560, height: 1440, data: Buffer.alloc(2560 * 1440 * 4, 100) })
  await env.iv().handle({ ...incident, id: 'inc-2' }, 'act', emulator)
  assert.ok(images[0]!.equals(emulator), 'not wider than 2560: as it is')
  assert.deepEqual(pngSize(desktop), { width: 4480, height: 1440 }, 'the caller keeps the full picture (the notice sends it)')
})

test("the agent's questions while it handles an incident get an answer at once; other sessions' do not", async () => {
  let answers: ReturnType<Interventions['unattended']>
  const env = interventions({
    ask: async s => {
      answers = env.iv().unattended(s, [{ id: 'q1' }, { id: 'q2' }])
      env.iv().done(s, 'give-up', '需要输入验证码，交给你')
      return ''
    },
  })
  await env.iv().handle(incident, 'act', undefined)
  assert.deepEqual(answers!.map(a => [a.id, a.selected]), [['q1', []], ['q2', []]])
  assert.match(answers![0]!.custom!, /没有人在旁边.*intervention_done/)
  assert.equal(env.iv().unattended('s-1', [{ id: 'q1' }]), undefined, 'the intervention is over')
  assert.equal(env.iv().unattended('chat', [{ id: 'q1' }]), undefined, 'not an intervention')
})

test('retry runs the task again; give-up leaves it paused for the user; diagnose mode never pauses', async () => {
  const retry = interventions({ ask: async s => { retry.iv().done(s, 'retry', '脚本版本过旧，已更新'); return '' } })
  assert.equal((await retry.iv().handle(incident, 'act', undefined)).state, 'retried')
  assert.deepEqual(retry.restarted, ['run-1'])

  const giveUp = interventions({ ask: async s => { giveUp.iv().done(s, 'give-up', '需要输入验证码，交给你'); return '' } })
  const out = await giveUp.iv().handle(incident, 'act', undefined)
  assert.deepEqual([out.state, out.paused], ['gave-up', true])
  assert.deepEqual(giveUp.suspended, ['suspend 4242'], 'still paused')
  assert.equal(await giveUp.iv().resumeRun('run-1'), true)
  assert.deepEqual(giveUp.suspended, ['suspend 4242', 'resume 4242'])

  const diagnose = interventions({ ask: async () => '看起来是网络断了' })
  const d = await diagnose.iv().handle(incident, 'diagnose', undefined)
  assert.deepEqual([d.state, d.summary, d.paused], ['gave-up', '看起来是网络断了', false], 'no intervention_done: the answer is the summary')
  assert.deepEqual(diagnose.suspended, [])
})

test('how long it held the run paused, for the monitor: while the agent works, left paused for the user, and across a second pause', async () => {
  let clock = 1_000
  let asked = 0
  const env = interventions({
    now: () => clock,
    ask: async s => {
      if (++asked === 1) {
        clock += 30_000
        assert.deepEqual(env.iv().heldPaused('run-1'), { ms: 30_000, now: true }, 'counting while the agent works')
        env.iv().done(s, 'give-up', '要输入验证码，交给你')
      } else {
        clock += 5_000
        env.iv().done(s, 'resolved', '点了「重新连接」')
      }
      return ''
    },
  })
  assert.deepEqual(env.iv().heldPaused('run-1'), { ms: 0, now: false }, 'never paused')
  await env.iv().handle(incident, 'act', undefined)
  clock += 60_000
  assert.deepEqual(env.iv().heldPaused('run-1'), { ms: 90_000, now: true }, 'given up, left paused for the user: still counting')
  await env.iv().resumeRun('run-1')
  clock += 10_000
  assert.deepEqual(env.iv().heldPaused('run-1'), { ms: 90_000, now: false }, 'resumed: the clock stops')
  await env.iv().handle({ ...incident, id: 'inc-2' }, 'act', undefined)
  assert.deepEqual(env.iv().heldPaused('run-1'), { ms: 95_000, now: false }, 'a second pause adds to it, and resolving resumes')
  assert.deepEqual(env.iv().heldPaused('run-2'), { ms: 0, now: false }, 'another run: none')
})

test('no image-capable model, a timeout, and a takeover', async () => {
  const blind = interventions({ vision: '默认模型不能看图片' })
  assert.deepEqual([(await blind.iv().handle(incident, 'act', undefined)).state], ['failed'])
  assert.deepEqual(blind.suspended, [], 'nothing paused when it cannot start')

  const slow = interventions({ ask: () => new Promise((_, reject) => setTimeout(() => reject(new Error('aborted')), 800)) })
  assert.equal((await slow.iv().handle(incident, 'act', undefined)).state, 'timeout')
  // The agent stopped at the limit: its turn just ends, without an error and without words.
  const cut = interventions({ ask: () => new Promise(resolve => setTimeout(() => resolve('（agent 没有回复文字）'), 800)) })
  const cutShort = await cut.iv().handle(incident, 'act', undefined)
  assert.deepEqual([cutShort.state, cutShort.summary, cutShort.paused],['timeout', 'agent 在 0 分钟内没有处理完', true])

  const taken = interventions({ ask: (s) => new Promise((_, reject) => { setTimeout(() => { taken.iv().takeover(taken.iv().list()[0]!.id) ; reject(new Error('aborted')) }, 50) }) })
  const t = await taken.iv().handle(incident, 'act', undefined)
  assert.equal(t.state, 'taken-over')
  await taken.iv().release(taken.iv().list()[0]!.id, 'resume')
  assert.deepEqual(taken.suspended, ['suspend 4242', 'resume 4242'])

  // 停止 / 重试 / 忽略 / 继续 on the incident while the agent works stops the agent too.
  const cancelled = interventions({ ask: () => new Promise((_, reject) => { setTimeout(() => { cancelled.iv().cancel('inc-1', '停止'); reject(new Error('aborted')) }, 50) }) })
  const c = await cancelled.iv().handle(incident, 'act', undefined)
  assert.deepEqual([c.state, cancelled.iv().list()[0]!.summary], ['taken-over', '你已经点了「停止」，agent 已停止'])
  cancelled.iv().cancel('inc-1', '停止')
  assert.equal(cancelled.iv().list()[0]!.state, 'taken-over', 'an ended one is left alone')
})

test('screen tools: strict schemas; acting needs the lock, an intervention may act on its run, others ask once', async () => {
  const held = new Map<string, Holder>()
  const asked: string[] = []
  const shell: string[] = []
  const env = interventions({})
  let failSend = false
  const tools = screenTools({
    screens: new Screens({ adb: () => ({ screencap: async () => picture(1280, 720), shell: async (_a, args) => { shell.push(args.join(' ')); return '' }, expectedAddress: async () => '127.0.0.1:16384' }), win: fakeWin().win, maxEdge: () => 1280 }),
    interventions: env.iv(),
    locks: {
      held: () => held,
      acquire: (keys, holder) => { for (const k of keys) held.set(k, holder); return () => { for (const k of keys) held.delete(k) } },
    },
    saveImage: async () => ({ attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1280, height: 720 }),
    checkVision: async () => {},
    approve: async (_exec, reason) => { asked.push(reason); return true },
    sendToSession: async () => { if (failSend) throw new Error('上传图片失败：应用缺少权限'); return true },
  })
  for (const t of tools) assert.deepEqual(schemaProblems(t.parameters), [], t.name)
  const byName = (n: string) => tools.find(t => t.name === n)!
  const exec = (session: string) => ({ agent: { session: { id: session } }, signal: AbortSignal.timeout(5000), name: 'screen_tap' }) as unknown as ToolRunContext

  const shot = await byName('screen_capture').execute({ target: 'emulator', send_to_user: true }, exec('chat')) as { width: number; sent_to_user: string }
  assert.deepEqual([shot.width, shot.sent_to_user], [1280, '已发给用户'])
  failSend = true
  const unsent = await byName('screen_capture').execute({ target: 'emulator', send_to_user: true }, exec('chat')) as { sent_to_user: string }
  assert.equal(unsent.sent_to_user, '没能发给用户：上传图片失败：应用缺少权限', 'the agent is told why, not that it was sent')
  failSend = false
  const rendered = byName('screen_capture').output.render({}, shot as never)
  assert.equal((rendered[1] as { type: string }).type, 'image')

  await byName('screen_tap').execute({ target: 'emulator', x: 10, y: 20 }, exec('chat'))
  await byName('screen_tap').execute({ target: 'emulator', x: 30, y: 40 }, exec('chat'))
  assert.equal(asked.length, 1, 'asked once per session')
  assert.deepEqual(shell, ['input tap 10 20', 'input tap 30 40'])
  assert.equal(held.size, 0, 'the short action lock is released')

  held.set('adb:127.0.0.1:16384', { runId: 'run-9', label: 'MAA · 日常' })
  await assert.rejects(byName('screen_tap').execute({ target: 'emulator', x: 1, y: 1 }, exec('chat')), /正被「MAA · 日常」使用/)
  await assert.rejects(byName('screen_tap').execute({ target: 'desktop', x: 1, y: 1 }, exec('chat')), /先用 screen_capture/)
})

test('starting to work on the person\'s desktop clears it first, as Win+D does; a whole-desktop click then waits for a new screenshot', async () => {
  const { win, calls } = fakeWin()
  const minimized: number[][] = []
  Object.assign(win, { minimizeAll: async (keep: readonly number[]) => { minimized.push([...keep]); return ['MultiGameAssistant', '记事本'] } })
  const tools = screenTools({
    screens: new Screens({ adb: () => undefined, win, maxEdge: () => 1280 }),
    interventions: interventions({}).iv(),
    locks: { held: () => new Map(), acquire: () => () => {} },
    saveImage: async () => ({}), checkVision: async () => {}, approve: async () => true, sendToSession: async () => false,
  })
  const run = (name: string, args: Record<string, unknown>, session: string) => tools.find(t => t.name === name)!.execute(args as never, { agent: { session: { id: session } }, signal: AbortSignal.timeout(5000) } as never) as Promise<Record<string, unknown>>
  const clicks = () => calls.filter(c => c['op'] === 'click').length

  await run('screen_capture', { target: 'desktop' }, 'a')
  const first = await run('screen_tap', { target: 'desktop', x: 10, y: 10 }, 'a')
  assert.deepEqual([first['ok'], first['cleared_desktop'], clicks()], [false, ['MultiGameAssistant', '记事本'], 0], 'cleared, and the stale click not made')
  assert.match(String(first['next']), /Win\+D.*重新截图/)
  assert.deepEqual(minimized, [[]])
  await run('screen_capture', { target: 'desktop' }, 'a')
  const second = await run('screen_tap', { target: 'desktop', x: 10, y: 10 }, 'a')
  assert.deepEqual([second['ok'], second['cleared_desktop'], clicks(), minimized.length], [true, undefined, 1, 1], 'not cleared again while it works')

  // A window is clicked in the background: nothing minimized, the real mouse not used.
  await run('screen_capture', { target: 'window', window: '终末' }, 'b')
  const behind = await run('screen_tap', { target: 'window', x: 10, y: 10 }, 'b')
  assert.deepEqual([behind['ok'], behind['background'], behind['cleared_desktop'], clicks(), minimized.length], [true, true, undefined, 1, 1])
  assert.deepEqual(calls.at(-1), { op: 'postClick', hwnd: 42, x: 110, y: 60, button: 'left', double: false })
  assert.match(String(behind['next']), /没有反应.*real_input=true/)

  // With the real mouse the window keeps its place: everything else is minimized and the click goes on.
  const inWindow = await run('screen_tap', { target: 'window', x: 10, y: 10, real_input: true }, 'b')
  assert.deepEqual([inWindow['ok'], inWindow['background'], clicks(), minimized.at(-1)], [true, undefined, 2, [42]])

  const focused = await run('window_focus', { title: '终末' }, 'c')
  assert.deepEqual([focused['window'], focused['cleared_desktop'], minimized.at(-1)], ['终末地', ['MultiGameAssistant', '记事本'], [42]])
})

test('a conclusion after the intervention ended (it timed out) still reruns or resumes the task', async () => {
  const late = interventions({ ask: () => new Promise((_, reject) => setTimeout(() => reject(new Error('aborted')), 800)) })
  const out = await late.iv().handle(incident, 'act', undefined)
  assert.equal(out.state, 'timeout')
  const sessionId = late.iv().list()[0]!.sessionId!
  // The agent finished the job afterwards, in the same session.
  assert.match(await late.iv().done(sessionId, 'retry', '从鹰角启动器进了游戏'), /已经重新运行/)
  assert.deepEqual(late.restarted, ['run-1'])
  assert.deepEqual([late.iv().list()[0]!.state, late.iv().list()[0]!.paused], ['retried', false])
  await assert.rejects(late.iv().done('some-other-session', 'retry', 'x'), /不是在处理异常.*script_run/)
})

/** A window for the z-order tests. */
function w(hwnd: number, title: string, pid: number, process: string, x: number, y: number, width: number, height: number, extra: Partial<WinWindow> = {}): WinWindow {
  return { hwnd, title, pid, process, x, y, width, height, minimized: false, ...extra }
}

test("a run's windows a screenshot misses: an error box under another app's window, a minimized one, Windows' crash box", () => {
  const desktop = [
    w(1, 'NVIDIA GeForce Overlay', 50, 'NVIDIA Share', 0, 0, 2560, 1440, { topmost: true, transparent: true }),
    w(2, 'MultiGameAssistant', 60, 'MultiGameAssistant', 300, 200, 1600, 1000),
    w(3, '错误', 71, 'March7th Assistant', 900, 600, 400, 200, { dialog: true, className: '#32770' }),
    w(4, '三月七小助手', 70, 'March7th Assistant', 0, 0, 1920, 1080),
    w(5, '崩坏：星穹铁道', 80, 'StarRail', 0, 0, 2560, 1440),
    w(6, 'StarRail.exe 已停止工作', 90, 'WerFault', 1000, 600, 500, 250, { dialog: true, minimized: true }),
    w(7, '记事本', 91, 'notepad', 0, 0, 800, 600),
  ]
  const owns = ownedBy({ pids: new Set([70, 71]), processes: ['starrail.EXE'] })
  const states = runWindows(desktop, owns)
  assert.deepEqual(states.map(s => [s.window.title, s.covered, s.coveredByOthers, unseen(s)]), [
    ['错误', true, true, true],
    ['三月七小助手', true, true, true],
    ['崩坏：星穹铁道', true, true, true],
    ['StarRail.exe 已停止工作', false, false, true],
  ], "the click-through overlay hides nothing; notepad is not the run's")
  assert.deepEqual(toRaise(states).map(x => x.hwnd), [3, 6, 4, 5], 'the hidden dialogs on top, the rest in their own order')

  const inSight = [desktop[2]!, desktop[3]!, w(2, 'MultiGameAssistant', 60, 'MultiGameAssistant', 2000, 1200, 500, 200)]
  assert.deepEqual(toRaise(runWindows(inSight, owns)), [], 'nothing out of sight: nothing is moved')
  const underItsScript = [w(4, '三月七小助手', 70, 'March7th Assistant', 0, 0, 1920, 1080), w(3, '错误', 71, 'March7th Assistant', 900, 600, 400, 200, { dialog: true })]
  const box = runWindows(underItsScript, owns)[1]!
  assert.ok(box.covered && !box.coveredByOthers && unseen(box), "a dialog under its own script's window is out of sight too")
})

test("screens: the run's hidden windows are brought forward before the desktop shot; what stays hidden is reported", async () => {
  let z = [w(2, 'MultiGameAssistant', 60, 'MultiGameAssistant', 0, 0, 1920, 1080), w(3, '错误', 71, 'maa', 800, 500, 300, 150, { dialog: true }), w(4, 'MAA', 70, 'maa', 0, 0, 1280, 720)]
  const { win, calls } = fakeWin({ windows: () => z, tree: [70, 71], onRaise: () => { z = [z[1]!, z[2]!, z[0]!] } })
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 1280 })
  const shot = await screens.captureFor({ pid: 70, processes: [] })
  assert.deepEqual(calls.filter(c => c['op'] === 'raise'), [{ op: 'raise', hwnds: [3, 4] }])
  assert.deepEqual([shot.raised, shot.hidden], [['错误', 'MAA'], []])
  assert.deepEqual(pngSize(shot.png), { width: 2560, height: 1440 }, 'the raw desktop, not shrunk')

  // Behind an always-on-top window (or run as administrator): raising does nothing.
  z = [w(9, '置顶播放器', 99, 'player', 0, 0, 1920, 1080, { topmost: true }), w(3, '错误', 71, 'maa', 800, 500, 300, 150, { dialog: true })]
  const stuck = fakeWin({ windows: () => z, tree: [71] })
  const again = await new Screens({ adb: () => undefined, win: stuck.win, maxEdge: () => 1280 }).captureFor({ pid: 71, processes: [] })
  assert.deepEqual([again.raised, again.hidden], [[], ['错误']])

  // Nothing hidden: no window is moved.
  const calm = fakeWin({ windows: () => [w(3, '错误', 71, 'maa', 800, 500, 300, 150, { dialog: true })], tree: [71] })
  await new Screens({ adb: () => undefined, win: calm.win, maxEdge: () => 1280 }).captureFor({ pid: 71, processes: [] })
  assert.equal(calm.calls.filter(c => c['op'] === 'raise').length, 0)
})

// Two screens as on a desk: a 1080p one left of the 1440p primary.
const TWO_SCREENS: WinMonitor[] = [{ x: 0, y: 0, width: 2560, height: 1440, primary: true }, { x: -1920, y: 0, width: 1920, height: 1080, primary: false }]

test('screens: one monitor of two, by its number (left to right), by a window on it, or the primary; taps map to that screen', async () => {
  const windows = [w(42, '鸣潮', 7, 'Client-Win64-Shipping', -1700, 100, 1280, 720), w(43, 'OK-WW', 8, 'pythonw', 300, 300, 900, 600)]
  const { win, calls } = fakeWin({ monitors: TWO_SCREENS, windows: () => windows, tree: [5, 7] })
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 2560 })
  const signal = AbortSignal.timeout(5000)
  assert.deepEqual((await screens.monitors()).map(m => m.x), [-1920, 0], 'numbered left to right')

  const left = await screens.capture('monitor', { monitor: 1, signal })
  assert.equal(left.frame.label, '第 1 块屏幕（共 2 块，1920×1080）')
  assert.deepEqual(calls.at(-1), { op: 'captureRect', x: -1920, y: 0, width: 1920, height: 1080, primary: false })
  await screens.tap(left.frame, 100, 200)
  assert.deepEqual(calls.at(-1), { op: 'click', x: -1820, y: 200, button: 'left', double: false }, 'a point on the left screen')

  assert.equal((await screens.capture('monitor', { window: '鸣潮', signal })).frame.label, '第 1 块屏幕（共 2 块，1920×1080）', "the game's screen")
  assert.equal((await screens.capture('monitor', { pid: 5, signal })).frame.label, '第 1 块屏幕（共 2 块，1920×1080）', 'by process: its child is the game')
  assert.equal((await screens.capture('monitor', { signal })).frame.label, '第 2 块屏幕（共 2 块，2560×1440，主屏）', 'nothing said: the primary')
  await assert.rejects(screens.capture('monitor', { monitor: 3, signal }), /没有第 3 块屏幕：一共 2 块/)

  const byPid = await screens.capture('window', { pid: 5, signal })
  assert.equal(byPid.frame.label, '窗口「鸣潮」', "a process's window: its own or its children's")
  const lone = new Screens({ adb: () => undefined, win: fakeWin({ windows: () => windows, tree: [99] }).win, maxEdge: () => 2560 })
  await assert.rejects(lone.windowOf(99), /进程 99（和它的子进程）没有可见的窗口/)
})

test("screens: an incident on two screens is captured on the screen with the run's error box, else its window; one screen, the desktop", async () => {
  const windows = [w(3, '错误', 71, 'maa', -1500, 400, 400, 200, { dialog: true }), w(4, 'MAA', 70, 'maa', 200, 100, 1280, 720)]
  const { win, calls } = fakeWin({ monitors: TWO_SCREENS, windows: () => windows, tree: [70, 71] })
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 1280 })
  const shot = await screens.captureFor({ pid: 70, processes: [] })
  assert.equal(shot.area, '第 1 块屏幕（共 2 块，1920×1080），「错误」在这块屏幕上')
  assert.deepEqual(pngSize(shot.png), { width: 1920, height: 1080 }, 'that screen, not shrunk')
  assert.equal(calls.filter(c => c['op'] === 'capture').length, 0, 'not the whole desktop')

  const noBox = fakeWin({ monitors: TWO_SCREENS, windows: () => [w(4, 'MAA', 70, 'maa', 200, 100, 1280, 720)], tree: [70] })
  assert.match((await new Screens({ adb: () => undefined, win: noBox.win, maxEdge: () => 1280 }).captureFor({ pid: 70, processes: [] })).area, /^第 2 块屏幕.*「MAA」在这块屏幕上/)

  const single = fakeWin({ windows: () => windows, tree: [70, 71] })
  const one = await new Screens({ adb: () => undefined, win: single.win, maxEdge: () => 1280 }).captureFor({ pid: 70, processes: [] })
  assert.equal(one.area, '桌面')
  const none = fakeWin({ monitors: TWO_SCREENS, windows: () => [], tree: [70] })
  assert.equal((await new Screens({ adb: () => undefined, win: none.win, maxEdge: () => 1280 }).captureFor({ pid: 70, processes: [] })).area, '桌面', 'no window of the run: the desktop')
})

test('screens: a click follows a window that moved since its screenshot; one closed or resized asks for a new screenshot', async () => {
  let rect: { x: number; y: number; width: number; height: number } | undefined = { x: 100, y: 50, width: 1280, height: 720 }
  const { win, calls } = fakeWin({ rect: () => rect })
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 1280 })
  const shot = await screens.capture('window', { window: '终末地', signal: AbortSignal.timeout(5000) })
  rect = { x: 400, y: 300, width: 1280, height: 720 }
  await screens.tap(shot.frame, 10, 10)
  assert.deepEqual(calls.at(-1), { op: 'postClick', hwnd: 42, x: 410, y: 310, button: 'left', double: false }, 'where the window is now')
  rect = { x: 400, y: 300, width: 1600, height: 900 }
  await assert.rejects(screens.tap(shot.frame, 10, 10), /窗口「终末地」的大小变了（1280×720 → 1600×900）：先用 screen_capture 重新截图/)
  rect = undefined
  await assert.rejects(screens.swipe(shot.frame, 10, 10, 20, 20, 300), /已经关掉或最小化了/)
})

test('screens: one window is operated in the background, without the focus; a whole desktop with the real mouse', async () => {
  const { win, calls } = fakeWin()
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 1280 })
  const { frame } = await screens.capture('window', { window: '终末地', signal: AbortSignal.timeout(5000) })
  calls.length = 0
  await screens.tap(frame, 10, 10, { button: 'right' })
  await screens.swipe(frame, 10, 10, 20, 30, 300)
  await screens.scroll(frame, 10, 10, -3)
  await screens.key(frame, 'ctrl+a')
  await screens.type(frame, '你好')
  assert.deepEqual(calls, [
    { op: 'postClick', hwnd: 42, x: 110, y: 60, button: 'right', double: false },
    { op: 'postDrag', hwnd: 42, x1: 110, y1: 60, x2: 120, y2: 80, ms: 300 },
    { op: 'postScroll', hwnd: 42, x: 110, y: 60, notches: -3 },
    { op: 'postKeys', hwnd: 42, keys: 'ctrl+a' },
    { op: 'postType', hwnd: 42, text: '你好' },
  ])
  const desktop = (await screens.capture('desktop', { signal: AbortSignal.timeout(5000) })).frame
  calls.length = 0
  await screens.tap(desktop, 10, 10)
  await screens.key(desktop, 'esc')
  assert.deepEqual(calls.map(c => c['op']), ['click', 'keys'])
})

test('screens: with the real keyboard, keys and text into a window that would not take the focus are refused; a tap still goes', async () => {
  const { win, calls } = fakeWin({ focused: false })
  const screens = new Screens({ adb: () => undefined, win, maxEdge: () => 1280 })
  const shot = await screens.capture('window', { window: '终末地', signal: AbortSignal.timeout(5000) })
  await assert.rejects(screens.key(shot.frame, 'enter', true), /没能把窗口「终末地」切到最前/)
  await assert.rejects(screens.type(shot.frame, 'ok', true), /没能把窗口「终末地」切到最前/)
  await screens.tap(shot.frame, 10, 10, { real: true })
  assert.equal(calls.at(-1)?.['op'], 'click')
  assert.equal(calls.filter(c => c['op'] === 'keys' || c['op'] === 'type').length, 0)
})

test("the agent is told about the run's windows, which are brought forward before the script is paused", async () => {
  let prompt = ''
  const windows: RunWindow[] = [
    { window: w(3, '错误', 71, 'maa', 800, 500, 300, 150, { dialog: true }), covered: false, coveredByOthers: false },
    { window: w(4, 'MAA', 70, 'maa', 0, 0, 1280, 720, { minimized: true }), covered: false, coveredByOthers: false },
  ]
  const env = interventions({ windows, ask: async (sessionId, text) => { prompt = text; env.iv().done(sessionId, 'resolved', '关掉了报错框'); return '好' } })
  await env.iv().handle(incident, 'act', Buffer.from('png'))
  assert.deepEqual(env.suspended.slice(0, 2), ['reveal', 'suspend 4242'], 'a paused window does not move: revealed first')
  assert.match(prompt, /这次运行在桌面上的窗口（从上到下）：「错误」（对话框）、「MAA」（最小化）/)
  assert.match(prompt, /先看清它写了什么/)
  assert.match(prompt, /screen_capture（target=window/)
})

test('the agent first checks the incident still needs handling, sees the others open with it, and updates only through official channels', async () => {
  let prompt = ''
  const env = interventions({ ask: async (s, text) => { prompt = text; env.iv().done(s, 'resolved', '不需要处理：10:53 同一任务已经跑成功'); return '' } })
  const other: Incident = { ...incident, id: 'inc-2', runId: 'run-0', title: '三月七小助手 · 日常：警告', detail: '账号登录过期', createdAt: 1000 }
  await env.iv().handle({ ...incident, createdAt: 2000 }, 'act', undefined, [other])
  assert.match(prompt, /第一步：先确认现在还需不需要处理/)
  assert.match(prompt, /script_runs/)
  assert.match(prompt, /同时还开着这些异常[\s\S]*三月七小助手 · 日常：警告（运行 run-0）：账号登录过期/)
  assert.match(prompt, /不要用 git clone \/ pull \/ checkout 拉代码/)
})

test('settled otherwise (the task then ran through) while the agent is already at it: it is left to finish in its own words', async () => {
  let release!: () => void
  const env = interventions({ ask: () => new Promise(r => { release = () => r('') }) })
  const working = env.iv().handle(incident, 'act', undefined)
  await new Promise(r => setTimeout(r, 20))
  env.iv().cancel('inc-1', '已解决', '不用再处理：之后同一任务运行成功了')
  assert.equal(env.iv().list()[0]?.state, 'running', 'the one whose turn is running is left to finish')
  release()
  await working
})
