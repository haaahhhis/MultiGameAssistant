import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseManifest, type ScriptManifest } from '@adg/pack-schema'
import { parseTask, Pipeline, type PipelineInput, type PipelineRun, type ScriptInfo } from '@adg/protocol'
import { Runner } from '@adg/runner'
import { checkPipeline } from '../src/check.ts'
import { Engine, waitsFor, type EngineNotice } from '../src/engine.ts'

const CLI = fileURLToPath(new URL('../../test-kit/src/fake-script-cli.ts', import.meta.url))

/** A script directory whose pack has the given tasks; each task plays `<task>.json`. */
function script(id: string, input: 'adb' | 'desktop' | 'none', scenarios: Record<string, unknown[]>, extra = ''): { id: string; dir: string; manifest: ScriptManifest } {
  const dir = mkdtempSync(join(tmpdir(), `adg-orch-${id}-`))
  writeFileSync(join(dir, 'tool.exe'), 'MZ')
  mkdirSync(join(dir, 'debug'))
  for (const [task, steps] of Object.entries(scenarios)) writeFileSync(join(dir, `${task}.json`), JSON.stringify({ steps }))
  const tasks = Object.keys(scenarios).map(task => `  - { id: ${task}, title: ${task}, args: ['${task}.json'], resources: { input: ${input} }, expectedDuration: 10m }`).join('\n')
  const manifest = parseManifest(`id: ${id}\nname: ${id.toUpperCase()}\nlaunch: { exe: tool.exe }\ntasks:\n${tasks}\n${extra}`)
  return { id, dir, manifest }
}

const ok = (ms = 300) => [{ log: 'working' }, { sleepMs: ms }, { exit: 0 }]
const fail = (ms = 100) => [{ log: 'boom' }, { sleepMs: ms }, { exit: 2 }]

function setup(scripts: ReturnType<typeof script>[], options: { prepare?: () => Promise<{ address: string; label: string }>; now?: () => number } = {}) {
  const byId = new Map(scripts.map(s => [s.id, s]))
  /** Saved pipelines that 子流水线 nodes call. */
  const saved = new Map<string, Pipeline>()
  const library = {
    pipeline: (id: string) => saved.get(id),
    get: (id: string) => {
      const s = byId.get(id)
      if (s === undefined) throw new Error(`no script ${id}`)
      return { id, name: id.toUpperCase(), source: { kind: 'local', path: s.dir }, dir: s.dir, versions: [], addedAt: 0 } as ScriptInfo
    },
    packOf: (id: string) => { const s = byId.get(id); return s === undefined ? undefined : { manifest: s.manifest } },
  }
  const runner = new Runner({
    library,
    dataDir: mkdtempSync(join(tmpdir(), 'adg-orch-data-')),
    emulators: () => ({ prepare: options.prepare ?? (async () => ({ address: '127.0.0.1:16384', label: 'MuMu 0' })), expectedAddress: async () => '127.0.0.1:16384' }),
    onState: () => {},
    onLog: () => {},
    command: (_exe, args) => ({ file: process.execPath, args: [CLI, ...args] }),
    log: { info() {}, warn() {} },
    pollMs: 50,
  })
  const notices: EngineNotice[] = []
  const updates: string[] = []
  const runs: PipelineRun[] = []
  let emulatorStops = 0
  const engine = new Engine({
    runner,
    library,
    notices: () => ({ send: async n => { notices.push(n); return ['飞书'] }, update: async (id, p) => { updates.push(`${id}:${p.done}`) } }),
    // 编排's one conversation; the agent reads the step under the note saying the pipeline asked.
    conversations: () => ({
      home: async () => 's-pipelines',
      handOff: async () => { throw new Error('not used') },
      ask: async () => { throw new Error('pipeline steps must dispatch a child') },
      prepareTask: async () => ({ id: 'worker', owner: 's-pipelines', run: async text =>
        'agent 看了：' + (parseTask(text)?.by === '流水线「测试流水线」' ? parseTask(text)!.body : '（没说是流水线交的）' + text) }),
    }),
    skills: async () => [{ name: 'game-arknights', description: '明日方舟的活动和进度' }],
    emulators: () => ({ stop: async () => { emulatorStops++ } }),
    onRun: run => runs.push(run),
    retryWaitingMs: 100,
    ...(options.now === undefined ? {} : { now: options.now }),
    log: { info() {}, warn() {} },
  })
  return { runner, engine, library, notices, updates, runs, saved, emulatorStops: () => emulatorStops }
}

const pipeline = (input: Omit<PipelineInput, 'id' | 'name'> & { id?: string; name?: string }) => Pipeline.parse({ id: 'p', name: '测试流水线', ...input })
const window = (runner: Runner, run: PipelineRun, nodeId: string) => {
  const info = runner.get(run.nodes[nodeId]!.runIds.at(-1)!)
  return [info.startedAt, info.endedAt!] as const
}

test('an emulator task and a desktop task run in parallel; the message waits for both', async () => {
  const maa = script('maa', 'adb', { daily: ok(600) })
  const m7 = script('m7', 'desktop', { main: ok(600) })
  const { runner, engine, notices, emulatorStops } = setup([maa, m7])
  const p = pipeline({
    nodes: [
      { id: 'maa', kind: 'script-task', scriptId: 'maa', taskId: 'daily' },
      { id: 'm7', kind: 'script-task', scriptId: 'm7', taskId: 'main' },
      { id: 'done', kind: 'notify', text: '日常都跑完了' },
    ],
    edges: [{ from: 'maa', to: 'done', when: 'always' }, { from: 'm7', to: 'done', when: 'always' }],
    stopEmulatorAfter: true,
  })
  const run = await engine.finished(engine.start(p, { kind: 'schedule' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  const [aStart, aEnd] = window(runner, run, 'maa')
  const [bStart, bEnd] = window(runner, run, 'm7')
  assert.ok(aStart < bEnd && bStart < aEnd, 'the two runs overlapped')
  assert.equal(notices[0]?.text, '日常都跑完了')
  assert.match(notices.at(-1)!.title, /测试流水线：已完成/, 'an unattended run sends a summary')
  assert.equal(emulatorStops(), 1, 'the emulator is shut down afterwards')
  engine.dispose()
})

test('two desktop tasks drawn in parallel take turns: the check says so, the second waits for the resource', async () => {
  const a = script('a', 'desktop', { t: ok(500) })
  const b = script('b', 'desktop', { t: ok(300) })
  const { runner, engine, library, runs } = setup([a, b])
  const p = pipeline({ nodes: [{ id: 'a', kind: 'script-task', scriptId: 'a', taskId: 't' }, { id: 'b', kind: 'script-task', scriptId: 'b', taskId: 't' }] })
  const check = checkPipeline(p, library)
  assert.deepEqual(check.serialized.map(s => s.resource), ['桌面鼠标键盘'])
  assert.match(check.issues[0]!.message, /会自动排队依次运行/)
  assert.equal(check.estimateMinutes, 20, 'two 10-minute tasks on one resource')

  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  const [aStart, aEnd] = window(runner, run, 'a')
  const [bStart, bEnd] = window(runner, run, 'b')
  assert.ok(aEnd <= bStart || bEnd <= aStart, 'no overlap')
  assert.ok(runs.some(r => Object.values(r.nodes).some(n => n.state === 'waiting' && /等待资源：桌面鼠标键盘/.test(n.detail ?? ''))), 'one of them showed it was waiting for the desktop')
  engine.dispose()
})

test('a failing node is retried, then the pipeline carries on: success edges skip, failure edges run, other branches finish', async () => {
  const bad = script('bad', 'none', { t: fail() })
  const good = script('good', 'none', { t: ok(200) })
  const { engine } = setup([bad, good])
  const p = pipeline({
    nodes: [
      { id: 'bad', kind: 'script-task', scriptId: 'bad', taskId: 't', onFailure: { retries: 1, then: 'continue' } },
      { id: 'after', kind: 'notify', text: '成功后' },
      { id: 'rescue', kind: 'notify', text: '失败后' },
      { id: 'good', kind: 'script-task', scriptId: 'good', taskId: 't' },
    ],
    edges: [{ from: 'bad', to: 'after' }, { from: 'bad', to: 'rescue', when: 'failure' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.state, 'failed')
  assert.equal(run.nodes['bad']!.attempts, 2)
  assert.equal(run.nodes['bad']!.runIds.length, 2)
  assert.equal(run.nodes['after']!.state, 'skipped')
  assert.match(run.nodes['after']!.detail ?? '', /失败了，按连线条件跳过/)
  assert.equal(run.nodes['rescue']!.state, 'succeeded')
  assert.equal(run.nodes['good']!.state, 'succeeded')
  assert.match(run.outcome ?? '', /2 个成功，1 个失败，1 个跳过/)
  engine.dispose()
})

test('"then: stop" stops the pipeline: a parallel run is stopped and the rest is cancelled', async () => {
  const bad = script('bad', 'none', { t: fail(200) })
  const slow = script('slow', 'none', { t: ok(30_000) })
  const { runner, engine } = setup([bad, slow])
  const p = pipeline({
    onFailure: { retries: 0, then: 'stop' },
    nodes: [
      { id: 'bad', kind: 'script-task', scriptId: 'bad', taskId: 't' },
      { id: 'slow', kind: 'script-task', scriptId: 'slow', taskId: 't' },
      { id: 'next', kind: 'notify', text: 'x' },
    ],
    edges: [{ from: 'slow', to: 'next' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.state, 'failed')
  assert.equal(run.nodes['slow']!.state, 'cancelled')
  assert.equal(runner.get(run.nodes['slow']!.runIds[0]!).state, 'cancelled', 'the parallel script run was stopped')
  assert.equal(run.nodes['next']!.state, 'cancelled')
  assert.match(run.outcome ?? '', /按设置停止流水线/)
  engine.dispose()
})

test('a gate waits for the user; stop ends the pipeline, continue goes on', async () => {
  const { engine, notices, updates } = setup([])
  const p = pipeline({ nodes: [{ id: 'g', kind: 'gate', text: '要继续吗' }, { id: 'n', kind: 'notify', text: '继续了' }], edges: [{ from: 'g', to: 'n' }] })
  const first = engine.start(p, { kind: 'manual' })
  await delay(50)
  assert.deepEqual(notices[0]?.actions?.map(a => a.id), ['continue', 'stop'])
  engine.gate(first.id, 'g', 'continue')
  const done = await engine.finished(first.id)
  assert.equal(done.state, 'succeeded')
  assert.equal(updates[0], `pipeline:${first.id}:g:已继续`)
  assert.throws(() => engine.gate(first.id, 'g', 'stop'), /没有正在进行|没有在等/)

  const second = engine.start(p, { kind: 'manual' })
  await delay(50)
  engine.gate(second.id, 'g', 'stop')
  const stopped = await engine.finished(second.id)
  assert.equal(stopped.state, 'failed')
  assert.equal(stopped.nodes['n']!.state, 'cancelled')
  engine.dispose()
})

test('a run the monitor restarts is followed to its replacement', async () => {
  const flaky = script('flaky', 'none', { t: [{ once: 'debug/.once', steps: [{ log: 'stuck' }, { sleepMs: 30_000 }] }, { log: 'fine' }, { exit: 0 }] })
  const { runner, engine } = setup([flaky])
  const p = pipeline({ nodes: [{ id: 'f', kind: 'script-task', scriptId: 'flaky', taskId: 't' }] })
  const started = engine.start(p, { kind: 'manual' })
  let firstRun: string | undefined
  for (let i = 0; i < 50 && firstRun === undefined; i++) { await delay(50); firstRun = engine.active()[0]?.nodes['f']?.runIds[0] }
  await delay(200)
  await runner.restart(firstRun!, '测试：L0 重启')
  const run = await engine.finished(started.id)
  assert.equal(run.state, 'succeeded', run.outcome)
  assert.equal(run.nodes['f']!.runIds.length, 2)
  assert.equal(run.nodes['f']!.attempts, 1, 'a restart is not a retry')
  engine.dispose()
})

test('cancel stops what is running, saying at once what it is closing; agent and wait nodes work', async () => {
  const slow = script('slow', 'none', { t: ok(30_000) })
  const { runner, engine, runs } = setup([slow])
  const p = pipeline({
    nodes: [{ id: 'ask', kind: 'agent', prompt: '活动还剩几天' }, { id: 'w', kind: 'wait', minutes: 1 }, { id: 's', kind: 'script-task', scriptId: 'slow', taskId: 't' }],
    edges: [{ from: 'ask', to: 's' }],
  })
  const started = engine.start(p, { kind: 'manual' })
  for (let i = 0; i < 50 && engine.active()[0]?.nodes['s']?.state !== 'running'; i++) await delay(50)
  assert.throws(() => engine.start(p, { kind: 'manual' }), /正在运行/)
  engine.cancel(started.id, '用户取消')
  const stopping = runs.at(-1)!
  assert.equal(stopping.state, 'running', 'still closing what it started')
  assert.match(stopping.stopping ?? '', /^正在结束「.*」的进程…$/)
  const run = await engine.finished(started.id)
  assert.equal(run.state, 'cancelled')
  assert.equal(run.stopping, undefined, 'done stopping')
  assert.match(run.nodes['ask']!.detail ?? '', /^agent 看了：活动还剩几天\n\n（这是编排里的自动步骤.*不要用 ask_user_question 提问/, 'the agent is told nobody may be there to answer')
  assert.equal(run.nodes['w']!.state, 'cancelled')
  assert.equal(runner.get(run.nodes['s']!.runIds[0]!).state, 'cancelled')
  engine.dispose()
})

test('an agent step starting with /skill or /command runs as the full instruction', async () => {
  const { engine } = setup([])
  const run = await engine.finished(engine.start(pipeline({ nodes: [{ id: 'a', kind: 'agent', prompt: '/game-arknights 看看商店还剩什么' }, { id: 'b', kind: 'agent', prompt: '/资讯 明日方舟' }] }), { kind: 'manual' }).id)
  assert.match(run.nodes['a']!.detail ?? '', /^agent 看了：\/game-arknights 看看商店还剩什么\n\n使用技能「game-arknights」：先用 skill 工具加载它，再按它的说明做：看看商店还剩什么/)
  assert.match(run.nodes['b']!.detail ?? '', /^agent 看了：\/资讯 明日方舟\n\n上网查「明日方舟」最近的资讯/)
  engine.dispose()
})

test('the check finds cycles, unknown scripts and tasks, and bad parameters; a broken pipeline does not start', () => {
  const s = script('s', 'none', { t: ok() }, '')
  s.manifest.tasks[0]!.params = { stage: { type: 'string', enum: ['1-7', 'CE-6'] } } as never
  const { engine, library } = setup([s])
  const cyclic = pipeline({ nodes: [{ id: 'a', kind: 'notify', text: 'a' }, { id: 'b', kind: 'notify', text: 'b' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })
  assert.match(checkPipeline(cyclic, library).issues[0]!.message, /成环/)
  const wrong = pipeline({ nodes: [
    { id: 'x', kind: 'script-task', scriptId: 'nope', taskId: 't' },
    { id: 'y', kind: 'script-task', scriptId: 's', taskId: 'missing' },
    { id: 'z', kind: 'script-task', scriptId: 's', taskId: 't', params: { stage: 'H8-4' } },
  ] })
  const issues = checkPipeline(wrong, library).issues.map(i => `${i.nodeId}:${i.message}`)
  assert.ok(issues.some(i => i.startsWith('x:脚本库里没有 nope')))
  assert.ok(issues.some(i => i.startsWith('y:') && i.includes('没有任务 missing')))
  assert.ok(issues.some(i => i.startsWith('z:') && i.includes('stage')), issues.join('\n'))
  assert.throws(() => engine.start(wrong, { kind: 'manual' }), /流水线有问题/)
  assert.throws(() => Pipeline.parse({ id: 'w', name: 'w', nodes: [{ id: 'w', kind: 'wait' }] }), /写分钟数或时间其中一个/)
  engine.dispose()
})

test('开始 and 结束: 结束 waits for every step, is never skipped, and neither is counted', async () => {
  const bad = script('bad', 'none', { t: fail() })
  const slow = script('slow', 'none', { t: ok(600) })
  const { engine, library } = setup([bad, slow])
  const p = pipeline({
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 'bad', kind: 'script-task', scriptId: 'bad', taskId: 't' },
      { id: 'loose', kind: 'script-task', scriptId: 'slow', taskId: 't' }, // drawn without edges: still waited for
      { id: 'end', kind: 'end' },
    ],
    edges: [{ from: 'start', to: 'bad' }, { from: 'bad', to: 'end' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.nodes['start']!.state, 'succeeded')
  assert.equal(run.nodes['end']!.state, 'succeeded', 'a success edge from a failed step does not skip 结束')
  assert.equal(run.nodes['end']!.detail, '结束（1 个失败）')
  assert.ok(run.nodes['end']!.startedAt! >= run.nodes['loose']!.endedAt!, '结束 came after the unconnected step')
  assert.match(run.outcome ?? '', /^1 个成功，1 个失败$/)

  const twice = checkPipeline(pipeline({ nodes: [{ id: 'a', kind: 'start' }, { id: 'b', kind: 'start' }, { id: 'e', kind: 'end' }], edges: [{ from: 'e', to: 'a' }] }), library)
  assert.deepEqual(twice.issues.filter(i => i.level === 'error').map(i => i.message).sort(), [
    '「开始」前面不能再连别的节点', '「结束」后面不能再连别的节点', '只能有一个「开始」节点', '流水线里还没有步骤',
  ])
  engine.dispose()
})

test('starting from a node: it and what follows run, the rest is passed over and does not block a step after it', async () => {
  const a = script('a', 'none', { t: ok(100) })
  const { engine } = setup([a])
  const p = pipeline({
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 'first', kind: 'script-task', scriptId: 'a', taskId: 't' },
      { id: 'second', kind: 'script-task', scriptId: 'a', taskId: 't', title: '第二步' },
      { id: 'other', kind: 'notify', text: '另一支' },
      { id: 'join', kind: 'notify', text: '都完了' },
      { id: 'end', kind: 'end' },
    ],
    edges: [
      { from: 'start', to: 'first' }, { from: 'first', to: 'second' }, { from: 'start', to: 'other' },
      { from: 'second', to: 'join' }, { from: 'other', to: 'join' }, { from: 'join', to: 'end', when: 'always' },
    ],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }, { from: 'second' }).id)
  assert.deepEqual(Object.fromEntries(Object.entries(run.nodes).map(([id, n]) => [id, n.state])), {
    start: 'skipped', first: 'skipped', second: 'succeeded', other: 'skipped', join: 'succeeded', end: 'succeeded',
  }, '「都完了」waits on a passed-over branch and still runs')
  assert.equal(run.nodes['first']!.detail, '从「第二步」开始，没有运行')
  assert.equal(run.from, 'second')
  assert.equal(run.state, 'succeeded')
  assert.equal(run.outcome, '2 个成功；从「第二步」开始')
  assert.throws(() => engine.start(p, { kind: 'manual' }, { from: 'end' }), /不能从「结束」开始/)
  assert.throws(() => engine.start(p, { kind: 'manual' }, { from: 'nope' }), /没有节点 nope/)
  engine.dispose()
})

test('a retried node holds back what follows until the retry ends', async () => {
  // Fails on the first run, succeeds (slowly) on the second.
  const flaky = script('flaky', 'none', { t: [{ once: 'debug/.once', steps: [{ log: 'boom' }, { exit: 2 }] }, { log: 'working' }, { sleepMs: 800 }, { exit: 0 }] })
  const { engine, runner } = setup([flaky])
  const p = pipeline({
    nodes: [
      { id: 'a', kind: 'script-task', scriptId: 'flaky', taskId: 't', onFailure: { retries: 1, then: 'continue' } },
      { id: 'b', kind: 'notify', text: '下一步' },
    ],
    edges: [{ from: 'a', to: 'b', when: 'always' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.nodes['a']!.state, 'succeeded')
  assert.equal(run.nodes['a']!.runIds.length, 2)
  const second = runner.get(run.nodes['a']!.runIds[1]!)
  assert.ok(run.nodes['b']!.startedAt! >= second.endedAt!, `b started ${second.endedAt! - run.nodes['b']!.startedAt!} ms before the retry ended`)
  engine.dispose()
})

test('a run that failed as it started, held for its incident and rerun, is followed: the step succeeds with the rerun (11-30 MAA)', async () => {
  const maa = script('maa1', 'adb', { t: ok(200) })
  // As on 11-30: the first start fails before the script runs (the game could not be started over ADB).
  let prepared = 0
  const { engine, runner } = setup([maa], { prepare: async () => {
    if (++prepared === 1) throw new Error("启动 com.hypergryph.arknights 失败：连不上模拟器 127.0.0.1:16384（adb.exe: device '127.0.0.1:16384' not found）")
    return { address: '127.0.0.1:16384', label: 'MuMu 0' }
  } })
  // Like the monitor: an error holds the run while it is handled; the handling reruns it.
  const off = runner.watch({ state: run => {
    if (run.state !== 'failed' || run.retryOf !== undefined) return
    const release = runner.hold(run.id)
    setTimeout(() => { void runner.restart(run.id, '处理后重跑').finally(release) }, 200)
  } })
  const p = pipeline({
    nodes: [{ id: 'a', kind: 'script-task', scriptId: 'maa1', taskId: 't' }, { id: 'b', kind: 'notify', text: '下一步' }],
    edges: [{ from: 'a', to: 'b', when: 'always' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  off()
  assert.equal(run.nodes['a']!.state, 'succeeded', run.nodes['a']!.detail)
  assert.equal(run.nodes['a']!.runIds.length, 2, 'the failed start and its rerun')
  assert.equal(run.state, 'succeeded')
  assert.ok(run.nodes['b']!.startedAt! >= runner.get(run.nodes['a']!.runIds[1]!).endedAt!, 'b waited for the rerun')
  engine.dispose()
})

test('a run that failed as it started and nobody took up ends the step at once', async () => {
  const maa = script('maa2', 'adb', { t: ok(200) })
  const { engine } = setup([maa], { prepare: async () => { throw new Error('没有模拟器') } })
  const run = await engine.finished(engine.start(pipeline({ nodes: [{ id: 'a', kind: 'script-task', scriptId: 'maa2', taskId: 't' }] }), { kind: 'manual' }).id)
  assert.equal(run.nodes['a']!.state, 'failed')
  assert.match(run.nodes['a']!.detail ?? '', /没有模拟器/)
  engine.dispose()
})

test('a rerun that ends while the pipeline is still going is recorded on the step that gave up; a success makes it good', async () => {
  const maa = script('maa3', 'none', { t: fail(50) })
  const { engine, runner } = setup([maa])
  // b waits for a 确认 this test gives only once the rerun is recorded: the pipeline is still going however slow the machine is.
  const p = pipeline({
    nodes: [{ id: 'a', kind: 'script-task', scriptId: 'maa3', taskId: 't' }, { id: 'b', kind: 'gate', text: '继续吗？' }],
    edges: [{ from: 'a', to: 'b', when: 'always' }],
  })
  const started = engine.start(p, { kind: 'manual' })
  // The step gives up on its run; while b waits, the run is rerun and succeeds (the scenario now passes).
  const waiting = () => { const nodes = engine.active()[0]?.nodes; return nodes?.['a']?.state === 'failed' && nodes['b']?.state === 'running' }
  for (let i = 0; i < 1500 && !waiting(); i++) await delay(20)
  assert.ok(waiting(), 'a gave up and b is waiting')
  const first = engine.active()[0]!.nodes['a']!.runIds.at(-1)!
  writeFileSync(join(maa.dir, 't.json'), JSON.stringify({ steps: ok(50) }))
  const rerun = await runner.restart(first, '补跑')
  const ended = await runner.finished(rerun.id)
  assert.equal(ended.state, 'succeeded')
  const live = engine.recordRepair(ended)
  assert.equal(live?.state, 'running', 'recorded while the pipeline still runs')
  engine.gate(started.id, 'b', 'continue')
  const run = await engine.finished(started.id)
  assert.equal(run.nodes['a']!.state, 'succeeded')
  assert.equal(run.nodes['a']!.repair?.runId, rerun.id)
  assert.deepEqual(run.nodes['a']!.runIds, [first, rerun.id])
  assert.equal(run.state, 'succeeded', 'the pipeline no longer counts MAA as failed')
  engine.dispose()
})

test('a run restarted after it failed (the monitor, the agent, 重试) is followed: the next node waits for the rerun', async () => {
  const flaky = script('flaky2', 'none', { t: [{ once: 'debug/.once', steps: [{ log: 'boom' }, { exit: 2 }] }, { log: 'working' }, { sleepMs: 500 }, { exit: 0 }] })
  const { engine, runner } = setup([flaky])
  // Like the monitor: hold a failed run, decide a while later to run it again.
  const off = runner.watch({ state: run => {
    if (run.state !== 'failed' || run.retryOf !== undefined) return
    const release = runner.hold(run.id)
    setTimeout(() => { void runner.restart(run.id, '监控重试').finally(release) }, 400)
  } })
  const p = pipeline({
    nodes: [{ id: 'a', kind: 'script-task', scriptId: 'flaky2', taskId: 't' }, { id: 'b', kind: 'notify', text: '下一步' }],
    edges: [{ from: 'a', to: 'b', when: 'always' }],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  off()
  assert.equal(run.nodes['a']!.state, 'succeeded', run.nodes['a']!.detail)
  assert.equal(run.nodes['a']!.runIds.length, 2, 'followed to the rerun')
  const rerun = runner.get(run.nodes['a']!.runIds[1]!)
  assert.ok(run.nodes['b']!.startedAt! >= rerun.endedAt!, 'b waited for the rerun')
  engine.dispose()
})

test('a rerun that has failed too by the time it is reached, and was rerun again, is followed to the end: no run after the one that succeeded', async () => {
  const flaky = script('flaky3', 'none', { t: [{ once: 'debug/.one', steps: [{ log: 'boom' }, { exit: 2 }] }, { once: 'debug/.two', steps: [{ log: 'boom again' }, { exit: 2 }] }, { log: 'working' }, { sleepMs: 300 }, { exit: 0 }] })
  const { engine, runner } = setup([flaky])
  // As on 11-16: the first run is held while its rerun fails and is rerun in turn; the hold goes only after that.
  const seen = new Set<string>()
  let releaseFirst: (() => void) | undefined
  const off = runner.watch({ state: run => {
    if (run.state !== 'failed' || seen.has(run.id)) return
    seen.add(run.id)
    if (run.retryOf === undefined) {
      releaseFirst = runner.hold(run.id)
      setTimeout(() => { void runner.restart(run.id, '第一次重跑') }, 50)
    } else {
      const release = runner.hold(run.id)
      void runner.restart(run.id, '第二次重跑').then(() => { release(); releaseFirst?.() })
    }
  } })
  const p = pipeline({ nodes: [{ id: 'a', kind: 'script-task', scriptId: 'flaky3', taskId: 't', onFailure: { retries: 1, then: 'continue' } }] })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  off()
  assert.equal(run.nodes['a']!.state, 'succeeded', run.nodes['a']!.detail)
  assert.equal(run.nodes['a']!.runIds.length, 3, 'R1, R2 and R3, the one that succeeded')
  assert.equal(run.nodes['a']!.attempts, 1, 'no retry started after the success')
  assert.equal(runner.list('flaky3').length, 3, 'no fourth run')
  engine.dispose()
})

test('closing games afterwards: each game where it played, none in an emulator that is shut down anyway', async () => {
  const maa = script('maa', 'adb', { daily: ok(200) })
  const m7 = script('m7', 'desktop', { main: ok(200) })
  for (const stopEmulatorAfter of [false, true]) {
    const { runner, engine } = setup([maa, m7])
    const closed: string[] = []
    runner.closeGame = async (scriptId, where) => { closed.push(`${scriptId} ${where}`); return ['已关闭'] }
    const p = pipeline({
      nodes: [{ id: 'maa', kind: 'script-task', scriptId: 'maa', taskId: 'daily' }, { id: 'm7', kind: 'script-task', scriptId: 'm7', taskId: 'main' }],
      closeGameAfter: true,
      stopEmulatorAfter,
    })
    const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
    assert.equal(run.state, 'succeeded', run.outcome)
    assert.deepEqual(closed.sort(), stopEmulatorAfter ? ['m7 pc'] : ['m7 pc', 'maa emulator'])
    engine.dispose()
  }
})

test('a "wait for all" node starts only once every node not after it has finished, other branches too', async () => {
  const a = script('a', 'none', { t: ok(100) })
  const b = script('b', 'none', { t: ok(600) })
  const c = script('c', 'none', { t: ok(100) })
  const { runner, engine } = setup([a, b, c])
  // a → c, and b on its own branch: c waits for b as well.
  const p = pipeline({
    nodes: [
      { id: 'a', kind: 'script-task', scriptId: 'a', taskId: 't' },
      { id: 'b', kind: 'script-task', scriptId: 'b', taskId: 't' },
      { id: 'c', kind: 'script-task', scriptId: 'c', taskId: 't', waitForAll: true },
      { id: 'x', kind: 'notify', text: 'after c' },
    ],
    edges: [{ from: 'a', to: 'c' }, { from: 'c', to: 'x' }],
  })
  assert.deepEqual(waitsFor(p, 'c').sort(), ['a', 'b'])
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  const [, bEnd] = window(runner, run, 'b')
  const [cStart] = window(runner, run, 'c')
  assert.ok(cStart >= bEnd, 'c started after b ended')
  // Two of them side by side do not wait for each other.
  const twin = pipeline({ nodes: [{ id: 'p', kind: 'notify', text: 'p', waitForAll: true }, { id: 'q', kind: 'notify', text: 'q', waitForAll: true }, { id: 'r', kind: 'notify', text: 'r' }], edges: [] })
  assert.deepEqual(waitsFor(twin, 'p'), ['r'])
  assert.equal((await engine.finished(engine.start(twin, { kind: 'manual' }).id)).state, 'succeeded')
  engine.dispose()
})

test('a run someone stopped on purpose (「停止」 on its incident) is not run again by the step\'s retries; the pipeline carries on', async () => {
  const slow = script('slow', 'none', { t: ok(30_000) })
  const good = script('good', 'none', { t: ok(100) })
  const { runner, engine } = setup([slow, good])
  const p = pipeline({
    nodes: [
      { id: 'a', kind: 'script-task', scriptId: 'slow', taskId: 't', onFailure: { retries: 2, then: 'continue' } },
      { id: 'b', kind: 'script-task', scriptId: 'good', taskId: 't' },
    ],
    edges: [{ from: 'a', to: 'b', when: 'always' }],
  })
  const started = engine.start(p, { kind: 'manual' })
  let first: string | undefined
  for (let i = 0; i < 100 && first === undefined; i++) {
    await new Promise(r => setTimeout(r, 50))
    first = runner.list().find(r => r.scriptId === 'slow' && r.state === 'running')?.id
  }
  await runner.stop(first!, '按异常处理停止（张三）')
  const run = await engine.finished(started.id)
  assert.equal(run.nodes['a']!.state, 'failed')
  assert.equal(run.nodes['a']!.attempts, 1, 'not tried again behind their back')
  assert.equal(run.nodes['b']!.state, 'succeeded')
  engine.dispose()
})

test('a 子流水线 node runs the pipeline it calls as one step, as a run of that pipeline called by this one', async () => {
  const maa = script('maa9', 'adb', { daily: ok(200) })
  const { engine, saved, runs, emulatorStops } = setup([maa])
  saved.set('child', pipeline({ id: 'child', name: '子', nodes: [{ id: 'm', kind: 'script-task', scriptId: 'maa9', taskId: 'daily' }], stopEmulatorAfter: true, powerAfter: 'shutdown' }))
  const parent = pipeline({ id: 'parent', name: '父', nodes: [{ id: 'sub', kind: 'pipeline', pipelineId: 'child' }, { id: 'n', kind: 'notify', text: '{运行结果}' }], edges: [{ from: 'sub', to: 'n' }], stopEmulatorAfter: true })
  const ended: string[] = []
  engine.onEnded(run => ended.push(run.pipelineId))
  const run = await engine.finished(engine.start(parent, { kind: 'schedule' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  assert.equal(run.nodes['sub']!.state, 'succeeded')
  assert.match(run.nodes['sub']!.detail ?? '', /「子」完成/)
  const childRun = runs.filter(r => r.id === run.nodes['sub']!.pipelineRunId).at(-1)!
  assert.equal(childRun.pipelineId, 'child')
  assert.deepEqual(childRun.trigger, { kind: 'pipeline', detail: '父' })
  assert.equal(childRun.state, 'succeeded')
  assert.ok(runs.some(r => r.id === run.id && /「子」\d\/1 步完成/.test(r.nodes['sub']!.detail ?? '')), 'the step showed how far the called run had got')
  assert.deepEqual(ended, ['parent'], 'a called run is not chained after or put to sleep on its own')
  assert.equal(emulatorStops(), 1, 'only the outer pipeline closes the emulator it (through the called one) used')
  engine.dispose()
})

test('a pipeline cannot call itself, nor one that calls back to it, nor nest too deep; the check and the engine both refuse', async () => {
  const { engine, library, saved } = setup([])
  const self = pipeline({ id: 'a', name: 'A', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'a' }] })
  assert.match(checkPipeline(self, library).issues.find(i => i.level === 'error')!.message, /不能调用自己/)
  saved.set('b', pipeline({ id: 'b', name: 'B', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'a' }] }))
  const a = pipeline({ id: 'a', name: 'A', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'b' }] })
  saved.set('a', a)
  assert.match(checkPipeline(a, library).issues.find(i => i.level === 'error')!.message, /会循环调用.*「A」 → 「B」 → 「A」/)
  assert.throws(() => engine.start(a, { kind: 'manual' }), /会循环调用/)
  assert.match(checkPipeline(pipeline({ id: 'x', name: 'X', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'gone' }] }), library).issues[0]!.message, /没有流水线 gone/)
  // p0 → p1 → … → p6: six pipelines below p0, one more than allowed.
  for (let i = 1; i <= 6; i++) saved.set(`p${i}`, pipeline({ id: `p${i}`, name: `P${i}`, nodes: i === 6 ? [{ id: 'n', kind: 'notify', text: 'x' }] : [{ id: 's', kind: 'pipeline', pipelineId: `p${i + 1}` }] }))
  assert.match(checkPipeline(pipeline({ id: 'p0', name: 'P0', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'p1' }] }), library).issues[0]!.message, /套得太深/)
  assert.ok(checkPipeline(pipeline({ id: 'p0', name: 'P0', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'p2' }] }), library).ok, 'five deep is fine')
  engine.dispose()
})

test('a called pipeline changed to call back while the run waits is refused when its turn comes', async () => {
  const { engine, saved } = setup([])
  saved.set('b', pipeline({ id: 'b', name: 'B', nodes: [{ id: 'n', kind: 'notify', text: 'b' }] }))
  const a = pipeline({ id: 'a', name: 'A', nodes: [{ id: 'g', kind: 'gate', text: '继续吗' }, { id: 's', kind: 'pipeline', pipelineId: 'b' }], edges: [{ from: 'g', to: 's' }] })
  saved.set('a', a)
  const started = engine.start(a, { kind: 'manual' })
  await delay(50)
  saved.set('b', pipeline({ id: 'b', name: 'B', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'a' }] }))
  engine.gate(started.id, 'g', 'continue')
  const run = await engine.finished(started.id)
  assert.equal(run.nodes['s']!.state, 'failed')
  assert.match(run.nodes['s']!.detail ?? '', /循环调用/)
  assert.equal(run.nodes['s']!.attempts, 1)
  engine.dispose()
})

test('the step fails when the called pipeline fails; cancelling the outer run cancels the called one; a busy one is waited for', async () => {
  const bad = script('bad9', 'none', { t: fail() })
  const slow = script('slow9', 'none', { t: ok(30_000) })
  const { engine, saved } = setup([bad, slow])
  saved.set('broken', pipeline({ id: 'broken', name: '坏', nodes: [{ id: 'x', kind: 'script-task', scriptId: 'bad9', taskId: 't' }] }))
  const failing = await engine.finished(engine.start(pipeline({ id: 'o1', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'broken' }] }), { kind: 'manual' }).id)
  assert.equal(failing.state, 'failed')
  assert.match(failing.nodes['s']!.detail ?? '', /「坏」有失败/)

  const long = pipeline({ id: 'long', name: '长', nodes: [{ id: 'x', kind: 'script-task', scriptId: 'slow9', taskId: 't' }] })
  saved.set('long', long)
  // Already running by itself: the step waits for that run.
  const alone = engine.start(long, { kind: 'manual' })
  const outer = engine.start(pipeline({ id: 'o2', nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'long' }] }), { kind: 'manual' })
  await delay(300)
  assert.equal(engine.active().find(r => r.id === outer.id)!.nodes['s']!.state, 'waiting')
  engine.cancel(alone.id)
  await engine.finished(alone.id)
  let childId: string | undefined
  for (let i = 0; i < 50 && childId === undefined; i++) { await delay(100); childId = engine.active().find(r => r.id === outer.id)?.nodes['s']!.pipelineRunId }
  assert.ok(childId !== undefined, 'it ran once the other run had ended')
  engine.cancel(outer.id)
  const [o, c] = await Promise.all([engine.finished(outer.id), engine.finished(childId)])
  assert.equal(o.state, 'cancelled')
  assert.equal(c.state, 'cancelled')
  engine.dispose()
})

test('an edge can run its node only on some weekdays, or skip it on some; a skipped node lets what follows go on', async () => {
  // 2026-12-09 is a Wednesday (3).
  const wednesday = new Date(2026, 11, 9, 10, 0).getTime()
  const { engine } = setup([], { now: () => wednesday })
  const p = pipeline({
    nodes: [
      { id: 'a', kind: 'notify', text: 'a' },
      { id: 'weekend', kind: 'notify', text: '周末才跑' },
      { id: 'notWed', kind: 'notify', text: '周三不跑' },
      { id: 'wed', kind: 'notify', text: '周三跑' },
      { id: 'after', kind: 'notify', text: '照常' },
      { id: 'rescue', kind: 'notify', text: '只在失败时' },
    ],
    edges: [
      { from: 'a', to: 'weekend', weekdays: { mode: 'only', days: [6, 0] } },
      { from: 'a', to: 'notWed', weekdays: { mode: 'skip', days: [3] } },
      { from: 'a', to: 'wed', weekdays: { mode: 'only', days: [3] } },
      { from: 'weekend', to: 'after' },
      { from: 'notWed', to: 'rescue', when: 'failure' },
    ],
  })
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.nodes['weekend']!.state, 'skipped')
  assert.match(run.nodes['weekend']!.detail ?? '', /今天周三.*仅周六、日/)
  assert.equal(run.nodes['notWed']!.state, 'skipped')
  assert.equal(run.nodes['wed']!.state, 'succeeded')
  assert.equal(run.nodes['after']!.state, 'succeeded', 'what follows a node skipped for the day goes on')
  assert.equal(run.nodes['rescue']!.state, 'skipped', 'a rescue for its failure does not run')
  assert.equal(run.state, 'succeeded', run.outcome)
  engine.dispose()
})
