import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseManifest } from '@adg/pack-schema'
import type { ScriptInfo } from '@adg/protocol'
import { BusyError } from '../src/locks.ts'
import { Runner, type BackdeskBridge } from '../src/runs.ts'
import { runnerTools, TOOL_NAMES } from '../src/tools.ts'

const CLI = fileURLToPath(new URL('../../test-kit/src/fake-script-cli.ts', import.meta.url))

const PACK = `
id: tool
name: Tool
launch:
  exe: tool.exe
tasks:
  - id: desk
    title: 桌面任务
    args: ['ok.json']
    resources: { input: desktop }
  - id: slow
    title: 慢的桌面任务
    args: ['slow.json']
    resources: { input: desktop }
  - id: win
    title: 窗口任务
    args: ['ok.json']
    resources: { input: window }
  - id: cli
    title: 命令行任务
    args: ['ok.json']
logs:
  sources:
    - stdout: true
  rules: []
`

function scriptDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adg-bd-run-'))
  writeFileSync(join(dir, 'tool.exe'), 'MZ')
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ steps: [{ log: 'hello from the script' }, { exit: 0 }] }))
  writeFileSync(join(dir, 'slow.json'), JSON.stringify({ steps: [{ log: 'working' }, { sleepMs: 30_000 }, { exit: 0 }] }))
  return dir
}

/** A background desktop that runs programs here, recording what it was asked. */
function fakeDesk() {
  const spawned: string[][] = []
  const held = new Set<string>()
  let prepared = 0
  const sizes: Array<{ width: number; height: number } | undefined> = []
  const desk: BackdeskBridge = {
    ready: true,
    prepare: async ({ onStatus, resolution }) => { prepared++; sizes.push(resolution); onStatus('登录后台桌面…'); return { session: 7 } },
    spawn: (file, args, options) => { spawned.push([file, ...args]); return spawn(file, [...args], { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] }) },
    startProgram: async () => 1,
    status: async () => { throw new Error('not here') },
    processRunning: async () => false,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    call: async () => { throw new Error('not here') },
    hold: runId => { held.add(runId); return () => held.delete(runId) },
    logoff: async () => {},
  }
  return { desk, spawned, held, sizes, prepared: () => prepared }
}

function setup(dirs: Record<string, string>, desk?: BackdeskBridge, pack = PACK) {
  const manifest = parseManifest(pack)
  const runner = new Runner({
    library: {
      get: id => ({ id, name: id, source: { kind: 'local', path: dirs[id]! }, dir: dirs[id], versions: [], addedAt: 0 }) as ScriptInfo,
      packOf: () => ({ manifest }),
    },
    dataDir: mkdtempSync(join(tmpdir(), 'adg-bd-data-')),
    ...(desk === undefined ? {} : { backdesk: () => desk }),
    onState: () => {},
    onLog: () => {},
    command: (_exe, args) => ({ file: process.execPath, args: [CLI, ...args] }),
    log: { info() {}, warn() {} },
    pollMs: 100,
  })
  return runner
}

test('a script set to run in the background desktop runs there: its own lock, the run marked, the program started through it', async () => {
  const fake = fakeDesk()
  const runner = setup({ tool: scriptDir() }, fake.desk)
  await runner.launch.set('tool', { background: true })
  const info = await runner.start('tool', 'desk')
  assert.deepEqual(info.resources, ['backdesk'])
  assert.equal(info.background, true)
  const done = await runner.finished(info.id)
  assert.equal(done.state, 'succeeded', done.outcome)
  assert.equal(fake.prepared(), 1)
  assert.equal(fake.spawned.length, 1)
  assert.equal(fake.spawned[0]![0], process.execPath)
  const log = runner.logs(info.id).map(l => l.text)
  assert.ok(log.includes('hello from the script'), 'the output comes back')
  assert.ok(log.some(t => t.includes('后台桌面已就绪（子会话 7）')), log.join('\n'))
  assert.equal(fake.held.size, 0, 'released when the run ended')
  assert.equal(runner.launch.peek('tool')?.background, true)
})

test('the background desktop and the person\'s desktop do not wait for each other; two background desktop tasks do', async () => {
  const fake = fakeDesk()
  const runner = setup({ front: scriptDir(), back: scriptDir(), back2: scriptDir() }, fake.desk)
  await runner.launch.set('back', { background: true })
  await runner.launch.set('back2', { background: true })
  const front = await runner.start('front', 'slow')
  const back = await runner.start('back', 'slow')
  assert.deepEqual(front.resources, ['desktop'])
  assert.deepEqual(back.resources, ['backdesk'])
  const busy = await runner.start('back2', 'slow').then(() => undefined, (error: unknown) => error)
  assert.ok(busy instanceof BusyError, String(busy))
  assert.match(busy.message, /后台桌面的鼠标键盘/)
  const checked = await runner.check('back2', 'slow')
  assert.equal(checked.busy?.key, 'backdesk')
  await runner.stop(front.id)
  await runner.stop(back.id)
})

test('window and command-line tasks: a window task follows the setting (no lock), a command-line task stays here', async () => {
  const fake = fakeDesk()
  const runner = setup({ tool: scriptDir() }, fake.desk)
  await runner.launch.set('tool', { background: true })
  const win = await runner.finished((await runner.start('tool', 'win')).id)
  assert.equal(win.state, 'succeeded', win.outcome)
  assert.equal(win.background, true)
  assert.deepEqual(win.resources, [])
  assert.equal(fake.spawned.length, 1)
  const cli = await runner.finished((await runner.start('tool', 'cli')).id)
  assert.equal(cli.background, undefined)
  assert.equal(fake.spawned.length, 1, 'a command-line task is not sent there')
})

test('set to the background desktop without it loaded: the run fails saying so, nothing is started', async () => {
  const runner = setup({ tool: scriptDir() })
  await runner.launch.set('tool', { background: true })
  const done = await runner.finished((await runner.start('tool', 'desk')).id)
  assert.equal(done.state, 'failed')
  assert.match(done.outcome ?? '', /后台桌面没有加载/)
})

test('a background desktop that cannot sign in fails the run with its reason', async () => {
  const fake = fakeDesk()
  const desk: BackdeskBridge = { ...fake.desk, prepare: async () => { throw new Error('登录后台桌面被 Windows 拒绝：Windows 说密码不对') } }
  const runner = setup({ tool: scriptDir() }, desk)
  await runner.launch.set('tool', { background: true })
  const done = await runner.finished((await runner.start('tool', 'desk')).id)
  assert.equal(done.state, 'failed')
  assert.match(done.outcome ?? '', /密码不对/)
  assert.equal(fake.spawned.length, 0)
})

test('what the script pack says about the background desktop: a game that needs a size gets it, one that does not work there is not started', async () => {
  const fake = fakeDesk()
  const sized = setup({ tool: scriptDir() }, fake.desk, PACK.replace('logs:', "background: { support: yes, resolution: 1600x900 }\nlogs:"))
  await sized.launch.set('tool', { background: true })
  const done = await sized.finished((await sized.start('tool', 'desk')).id)
  assert.equal(done.state, 'succeeded', done.outcome)
  assert.deepEqual(fake.sizes, [{ width: 1600, height: 900 }])
  assert.deepEqual((await sized.launchView('tool')).background, { support: 'yes', resolution: '1600x900' })

  const refusing = setup({ tool: scriptDir() }, fake.desk, PACK.replace('logs:', "background: { support: no, note: 游戏检测到远程桌面会退出 }\nlogs:"))
  await refusing.launch.set('tool', { background: true })
  const refused = await refusing.finished((await refusing.start('tool', 'desk')).id)
  assert.equal(refused.state, 'failed')
  assert.match(refused.outcome ?? '', /脚本包说明它在后台桌面不能用：游戏检测到远程桌面会退出/)
  assert.equal(fake.spawned.length, 1, 'nothing more was started')
})

test('the agent switches how a script starts on its own: background desktop or not, who starts the game; it is told what it was', async () => {
  const fake = fakeDesk()
  let state = 'idle'
  const desk: BackdeskBridge = { ...fake.desk, status: async () => ({ state, text: state === 'off' ? '还没开启' : '已开启，没有登录' }) as never }
  const library = { get: (id: string) => ({ id, name: id }) as ScriptInfo, packOf: () => ({ manifest: parseManifest(PACK) }) }
  const tool = (runner: Runner) => {
    const t = runnerTools(runner, { library, dataDir: '' }).find(x => x.name === TOOL_NAMES.launchSet)!
    return (args: Record<string, unknown>) => t.execute(args as never, {} as never) as Promise<Record<string, unknown>>
  }
  const runner = setup({ tool: scriptDir() }, desk)
  const set = tool(runner)

  const on = await set({ id: 'tool', background: true })
  assert.deepEqual(on['was'], { background: false, mode: 'auto' })
  assert.deepEqual((on['now'] as Record<string, unknown>)['background'], true)
  assert.match(String((on['notes'] as string[])[0]), /脚本包还没说明它在后台桌面能不能用/)
  assert.equal((await runner.launch.get('tool')).background, true)

  const off = await set({ id: 'tool', mode: 'off' })
  assert.deepEqual(off['now'], { background: true, mode: 'off', mode_text: '不启动（交给脚本或用户）' })
  assert.equal((await set({ id: 'tool', mode: 'off' }))['note'], '本来就是这样，没有改')
  await assert.rejects(set({ id: 'tool' }), /写 background 或 mode/)

  await set({ id: 'tool', background: false })
  state = 'off'
  await assert.rejects(set({ id: 'tool', background: true }), /后台桌面还没开启：请用户在「设置 → 后台桌面」/)
  await assert.rejects(tool(setup({ tool: scriptDir() }))({ id: 'tool', background: true }), /这台电脑用不了后台桌面/)
  state = 'idle'
  const refusing = setup({ tool: scriptDir() }, desk, PACK.replace('logs:', "background: { support: no, note: 游戏检测到远程桌面会退出 }\nlogs:"))
  await assert.rejects(tool(refusing)({ id: 'tool', background: true }), /脚本包说明它在后台桌面不能用：游戏检测到远程桌面会退出/)
  assert.equal((await tool(refusing)({ id: 'tool', mode: 'platform' }) as { now: { mode: string } }).now.mode, 'platform', 'who starts the game can still change')
})
