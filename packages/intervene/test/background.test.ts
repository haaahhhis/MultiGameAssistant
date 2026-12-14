import { strict as assert } from 'node:assert'
import { writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { encodePng } from '../src/png.ts'
import { Screens } from '../src/screens.ts'
import { WinOps } from '../src/winhelper.ts'

/** A desk that records what it was asked and has one window. */
class FakeDesk extends WinOps {
  readonly ops: string[] = []
  readonly window: { hwnd: number; title: string; pid: number }
  constructor(window: { hwnd: number; title: string; pid: number }) {
    super()
    this.window = window
  }

  dispose(): void {
    this.disposeTemp()
  }

  async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    this.ops.push(op)
    const w = { ...this.window, x: 100, y: 50, width: 400, height: 300, minimized: false, process: 'Game' }
    switch (op) {
      case 'windows': return [w] as T
      case 'tree': return [args['pid']] as T
      case 'monitors': return [{ x: 0, y: 0, width: 1920, height: 1080, primary: true }] as T
      case 'rect': return { x: 100, y: 50, width: 400, height: 300 } as T
      case 'focus': return true as T
      case 'capture': {
        const width = args['hwnd'] === 0 ? 1920 : 400
        const height = args['hwnd'] === 0 ? 1080 : 300
        await writeFile(String(args['path']), encodePng({ width, height, data: Buffer.alloc(width * height * 4, 200) }))
        return (args['hwnd'] === 0 ? { x: 0, y: 0, width, height } : { x: 100, y: 50, width, height }) as T
      }
      default: return true as T
    }
  }
}

test('the background targets are captured and acted on through the background desktop, under its own lock', async () => {
  const main = new FakeDesk({ hwnd: 1, title: '记事本', pid: 10 })
  const back = new FakeDesk({ hwnd: 2, title: '崩坏：星穹铁道', pid: 20 })
  const screens = new Screens({ adb: () => undefined, win: main, back: () => back, maxEdge: () => 1280 })
  try {
    const whole = await screens.capture('background', { signal: AbortSignal.timeout(5000) })
    assert.equal(whole.frame.lockKey, 'backdesk')
    assert.equal(whole.frame.label, '后台桌面')
    const shot = await screens.capture('background_window', { window: '星穹', signal: AbortSignal.timeout(5000) })
    assert.equal(shot.frame.label, '后台桌面的窗口「崩坏：星穹铁道」')
    assert.equal(shot.frame.hwnd, 2)
    main.ops.length = 0
    await screens.tap(shot.frame, 10, 10)
    await screens.type(shot.frame, 'hi')
    assert.deepEqual(main.ops, [], 'the person\'s desktop is not touched')
    assert.ok(back.ops.includes('click') && back.ops.includes('type') && back.ops.includes('focus'))
    assert.equal((await screens.windows('back'))[0]!.title, '崩坏：星穹铁道')
    assert.equal((await screens.findWindow('记事本')).hwnd, 1)
    await assert.rejects(screens.findWindow('记事本', 'back'), /后台桌面里没有标题包含「记事本」的窗口/)
    const forRun = await screens.captureFor({ pid: 20, processes: [] }, 'back')
    assert.equal(forRun.area, '后台桌面')
  } finally {
    main.dispose()
    back.dispose()
  }
})

test('without the background desktop running, its targets say so', async () => {
  const main = new FakeDesk({ hwnd: 1, title: '记事本', pid: 10 })
  const screens = new Screens({ adb: () => undefined, win: main, maxEdge: () => 1280 })
  assert.equal(screens.backReady, false)
  await assert.rejects(screens.capture('background', { signal: AbortSignal.timeout(5000) }), /后台桌面没有在运行/)
})

test('the agent opens and ends programs in the background desktop (signing in first), and sees its state', async () => {
  const { screenTools } = await import('../src/tools.ts')
  const main = new FakeDesk({ hwnd: 1, title: '记事本', pid: 10 })
  const back = new FakeDesk({ hwnd: 2, title: 'March7th Assistant', pid: 4242 })
  const started: unknown[] = []
  const killed: unknown[] = []
  const desk = {
    ready: true,
    prepare: async ({ onStatus }: { onStatus: (text: string) => void }) => { onStatus('登录后台桌面…'); return { session: 3 } },
    startProgram: async (exe: string, options: unknown) => { started.push([exe, options]); return 4242 },
    status: async () => ({ state: 'ready', text: '已登录，子会话 3', session: 3, settings: { width: 1920, height: 1080 } }),
    call: async (op: string, args: Record<string, unknown>) => {
      if (op === 'processes') return [{ pid: 4242, name: 'March7th Assistant' }]
      if (op === 'kill') { killed.push(args); return 0 }
      throw new Error(`unexpected ${op}`)
    },
  }
  const screens = new Screens({ adb: () => undefined, win: main, back: () => back, maxEdge: () => 1280 })
  const tools = screenTools({
    screens, interventions: {} as never, locks: { held: () => new Map(), acquire: () => () => {} },
    saveImage: async () => ({}), checkVision: async () => {}, approve: async () => true, sendToSession: async () => false,
    backdesk: () => desk as never,
  })
  const run = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(args as never, { signal: AbortSignal.timeout(5000) } as never) as Promise<Record<string, unknown>>
  try {
    const status = await run('background_desktop_status', {})
    assert.equal(status['signed_in'], true)
    assert.equal(status['size'], '1920x1080')
    assert.deepEqual((status['windows'] as Array<{ title: string }>).map(w => w.title), ['March7th Assistant'])

    const program = process.execPath
    const result = await run('background_program_start', { path: program, arguments: '--version' })
    assert.equal(result['pid'], 4242)
    assert.deepEqual(result['steps'], ['登录后台桌面…'])
    assert.deepEqual(started, [[program, { args: '--version', cwd: dirname(program) }]])
    await assert.rejects(run('background_program_start', { path: 'Z:\\nowhere\\game.exe' }), /找不到程序/)

    assert.deepEqual(await run('background_program_stop', { pid: 4242 }), { stopped: 4242, process: 'March7th Assistant' })
    assert.deepEqual(killed, [{ pid: 4242, force: false }])
    await assert.rejects(run('background_program_stop', { pid: 999 }), /后台桌面里没有进程 999/)
  } finally {
    main.dispose()
    back.dispose()
  }
})
