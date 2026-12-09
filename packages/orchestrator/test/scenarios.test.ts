/**
 * Awkward pipelines, end to end through the engine (and the scheduler on a
 * fake clock): pipelines calling each other in loops and diamonds, deep
 * nesting, runs started by the timetable, and many edges into and out of one
 * node with weekday rules. Each must either run to a clear end or be refused
 * with a clear reason — never throw, hang, or leave a run behind.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pipeline, PipelineEdge, PipelineInput, PipelineRun, PipelineTrigger } from '@adg/protocol'
import { Scheduler, type SavedState } from '../../scheduler/src/scheduler.ts'
import { checkPipeline } from '../src/check.ts'
import { fail, ok, pipeline, script, setup } from './harness.ts'

/** A pipeline that only sends a message: done at once. */
const quick = (id: string, extra: Partial<PipelineInput> = {}) => pipeline({ id, name: id.toUpperCase(), nodes: [{ id: 'n', kind: 'notify', text: id }], ...extra })
/** A pipeline whose one step calls another. */
const caller = (id: string, calls: string, extra: Partial<PipelineInput> = {}) => pipeline({ id, name: id.toUpperCase(), nodes: [{ id: 's', kind: 'pipeline', pipelineId: calls }], ...extra })
const errors = (p: Pipeline, library: Parameters<typeof checkPipeline>[1]) => checkPipeline(p, library).issues.filter(i => i.level === 'error').map(i => i.message)
/** Until the engine has nothing left running (a called run left behind would show here). */
async function settled(engine: ReturnType<typeof setup>['engine'], ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (engine.active().length > 0) {
    if (Date.now() > end) assert.fail(`still running: ${engine.active().map(r => `${r.pipelineId}(${r.id})`).join(', ')}`)
    await delay(20)
  }
}
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime()

// ── pipelines calling pipelines ──────────────────────────────────────────

test('a loop through three pipelines is refused by the check and the engine, from every one of them', async () => {
  const { engine, library, saved } = setup([])
  for (const [id, next] of [['a', 'b'], ['b', 'c'], ['c', 'a']] as const) saved.set(id, caller(id, next))
  for (const id of ['a', 'b', 'c']) {
    const p = saved.get(id)!
    assert.match(errors(p, library).join('\n'), /会循环调用/, id)
    assert.throws(() => engine.start(p, { kind: 'manual' }), /会循环调用|流水线有问题/, id)
  }
  assert.deepEqual(engine.active(), [], 'nothing was left running')
  engine.dispose()
})

test('a pipeline that calls itself further down is refused from the top', () => {
  const { engine, library, saved } = setup([])
  saved.set('c', caller('c', 'c'))
  saved.set('b', caller('b', 'c'))
  const a = caller('a', 'b')
  saved.set('a', a)
  assert.match(errors(a, library).join('\n'), /「B」 → 「C」 → 「C」/)
  assert.throws(() => engine.start(a, { kind: 'manual' }))
  engine.dispose()
})

test('a diamond (two branches calling the same pipeline) runs it twice, one after the other, and finishes', async () => {
  const { engine, saved, runs } = setup([script('slow-d', 'none', { t: ok(300) })])
  saved.set('d', pipeline({ id: 'd', name: 'D', nodes: [{ id: 't', kind: 'script-task', scriptId: 'slow-d', taskId: 't' }] }))
  saved.set('b', caller('b', 'd'))
  saved.set('c', caller('c', 'd'))
  const a = pipeline({ id: 'a', name: 'A', nodes: [{ id: 'b', kind: 'pipeline', pipelineId: 'b' }, { id: 'c', kind: 'pipeline', pipelineId: 'c' }, { id: 'done', kind: 'notify', text: '都完了' }], edges: [{ from: 'b', to: 'done' }, { from: 'c', to: 'done' }] })
  const run = await engine.finished(engine.start(a, { kind: 'manual' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  const dRuns = [...new Map(runs.filter(r => r.pipelineId === 'd').map(r => [r.id, r])).values()]
  assert.equal(dRuns.length, 2, 'D ran once for each branch')
  assert.deepEqual(dRuns.map(r => r.trigger.detail).sort(), ['B', 'C'])
  const [first, second] = dRuns.map(r => runs.filter(x => x.id === r.id).at(-1)!).sort((x, y) => x.startedAt - y.startedAt)
  assert.ok(first!.endedAt! <= second!.startedAt, 'never two runs of D at once')
  assert.ok(runs.some(r => r.pipelineId !== 'd' && Object.values(r.nodes).some(n => n.state === 'waiting' && /等「D」/.test(n.detail ?? ''))), 'one branch said it was waiting for D')
  await settled(engine)
  engine.dispose()
})

test('one pipeline calling the same pipeline from two parallel steps takes turns', async () => {
  const { engine, saved } = setup([])
  saved.set('d', quick('d'))
  const run = await engine.finished(engine.start(pipeline({ id: 'a', name: 'A', nodes: [{ id: 'x', kind: 'pipeline', pipelineId: 'd' }, { id: 'y', kind: 'pipeline', pipelineId: 'd' }] }), { kind: 'manual' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  assert.notEqual(run.nodes['x']!.pipelineRunId, run.nodes['y']!.pipelineRunId)
  engine.dispose()
})

test('five levels deep runs to the end; a sixth is refused before anything runs', async () => {
  const { engine, saved, library } = setup([])
  saved.set('l5', quick('l5'))
  for (let i = 4; i >= 1; i--) saved.set(`l${i}`, caller(`l${i}`, `l${i + 1}`))
  const top = caller('l0', 'l1')
  const run = await engine.finished(engine.start(top, { kind: 'manual' }).id)
  assert.equal(run.state, 'succeeded', run.outcome)
  saved.set('l6', quick('l6'))
  saved.set('l5', caller('l5', 'l6'))
  assert.match(errors(top, library).join('\n'), /套得太深/)
  assert.throws(() => engine.start(top, { kind: 'manual' }), /套得太深/)
  await settled(engine)
  engine.dispose()
})

test('cancelling the top of a three-deep run cancels every run below it', async () => {
  const { engine, saved } = setup([script('long-x', 'none', { t: ok(30_000) })])
  saved.set('c', pipeline({ id: 'c', name: 'C', nodes: [{ id: 't', kind: 'script-task', scriptId: 'long-x', taskId: 't' }] }))
  saved.set('b', caller('b', 'c'))
  const top = engine.start(caller('a', 'b'), { kind: 'manual' })
  for (let i = 0; i < 100 && engine.active().length < 3; i++) await delay(50)
  assert.equal(engine.active().length, 3, 'A, B and C are running')
  const below = engine.active().filter(r => r.id !== top.id).map(r => r.id)
  engine.cancel(top.id)
  const ends = await Promise.all([top.id, ...below].map(id => engine.finished(id)))
  assert.deepEqual(ends.map(r => r.state), ['cancelled', 'cancelled', 'cancelled'])
  await settled(engine)
  engine.dispose()
})

test('a called pipeline that fails is retried per the step, then the step fails and the rest goes on', async () => {
  const { engine, saved } = setup([script('bad-x', 'none', { t: fail() })])
  saved.set('bad', pipeline({ id: 'bad', name: 'BAD', nodes: [{ id: 't', kind: 'script-task', scriptId: 'bad-x', taskId: 't' }] }))
  const run = await engine.finished(engine.start(pipeline({
    id: 'a', name: 'A',
    nodes: [{ id: 's', kind: 'pipeline', pipelineId: 'bad', onFailure: { retries: 1, then: 'continue' } }, { id: 'after', kind: 'notify', text: '照常' }],
    edges: [{ from: 's', to: 'after', when: 'always' }],
  }), { kind: 'manual' }).id)
  assert.equal(run.nodes['s']!.state, 'failed')
  assert.equal(run.nodes['s']!.attempts, 2)
  assert.equal(run.nodes['after']!.state, 'succeeded')
  engine.dispose()
})

test('a called pipeline deleted or broken while the run waits makes that step fail with a reason, not the engine', async () => {
  const { engine, saved } = setup([])
  saved.set('gone', quick('gone'))
  saved.set('broken', quick('broken'))
  const a = pipeline({
    id: 'a', name: 'A',
    nodes: [{ id: 'g', kind: 'gate', text: '继续吗' }, { id: 'x', kind: 'pipeline', pipelineId: 'gone' }, { id: 'y', kind: 'pipeline', pipelineId: 'broken' }],
    edges: [{ from: 'g', to: 'x' }, { from: 'g', to: 'y' }],
  })
  const started = engine.start(a, { kind: 'manual' })
  await delay(50)
  saved.delete('gone')
  saved.set('broken', pipeline({ id: 'broken', name: 'BROKEN', nodes: [{ id: 'p', kind: 'notify', text: 'p' }, { id: 'q', kind: 'notify', text: 'q' }], edges: [{ from: 'p', to: 'q' }, { from: 'q', to: 'p' }] }))
  engine.gate(started.id, 'g', 'continue')
  const run = await engine.finished(started.id)
  assert.match(run.nodes['x']!.detail ?? '', /没有流水线 gone/)
  assert.match(run.nodes['y']!.detail ?? '', /流水线有问题.*成环/)
  assert.equal(run.state, 'failed')
  await settled(engine)
  engine.dispose()
})

// ── started by the timetable ─────────────────────────────────────────────

/** The scheduler driving the real engine, on a clock the test moves. */
function timetable(pipelines: Pipeline[], start: number) {
  let now = start
  const env = setup([], { now: () => now })
  for (const p of pipelines) env.saved.set(p.id, p)
  let state: SavedState | undefined
  const scheduler = new Scheduler({
    pipelines: () => [...env.saved.values()],
    start: (id: string, trigger: PipelineTrigger) => { env.engine.start(env.saved.get(id)!, trigger) },
    isRunning: id => env.engine.isRunning(id),
    lastSuccessAt: () => undefined,
    store: { load: async () => structuredClone(state ?? {}), save: async s => { state = structuredClone(s) } },
    autostart: { available: () => false, status: async () => ({ registered: false }), register: async () => {}, unregister: async () => {} },
    autostarted: false,
    manualStartDelayMs: 0,
    now: () => now,
    changed: () => {},
    log: { info() {}, warn() {} },
  })
  const ended: PipelineRun[] = []
  env.engine.onEnded(run => { ended.push(run); scheduler.pipelineEnded(run) })
  return { ...env, scheduler, ended, set: (t: number) => { now = t } }
}

const timed = (times: string[], extra: Partial<Pipeline['schedule']> = {}) => ({ schedule: { enabled: true, times, days: [], catchUpMinutes: 10, ...extra } })

test('a scheduled pipeline that calls one due at the same time: the called one is not started twice over itself', async () => {
  const env = timetable([caller('parent', 'child', timed(['04:30'])), quick('child', timed(['04:30']))], at(2026, 12, 9, 4, 0))
  await env.scheduler.start(0)
  env.set(at(2026, 12, 9, 4, 30)); env.scheduler.tick()
  await settled(env.engine)
  const history = env.scheduler.history()
  assert.deepEqual(history.map(h => `${h.pipelineId}:${h.outcome}`).sort(), ['child:skipped', 'parent:fired'], JSON.stringify(history))
  const parent = env.ended.find(r => r.pipelineId === 'parent')!
  assert.equal(parent.state, 'succeeded', parent.outcome)
  assert.equal(env.runs.filter(r => r.pipelineId === 'child' && r.state === 'succeeded').length, 1, 'the child ran once, as the parent\'s step')
  env.scheduler.stop(); env.engine.dispose()
})

test('"run after" follows the outer pipeline, not a pipeline it called', async () => {
  const env = timetable([
    caller('parent', 'child', timed(['04:30'])),
    quick('child'),
    quick('after-child', timed([], { after: 'child' })),
    quick('after-parent', timed([], { after: 'parent' })),
  ], at(2026, 12, 9, 4, 0))
  await env.scheduler.start(0)
  env.set(at(2026, 12, 9, 4, 30)); env.scheduler.tick()
  await settled(env.engine)
  const ran = new Set(env.ended.map(r => r.pipelineId))
  assert.ok(ran.has('after-parent'), 'chained after the outer one')
  assert.ok(!ran.has('after-child'), 'a called run chains nothing')
  assert.ok(env.ended.every(r => r.pipelineId !== 'child'), 'a called run is not announced as ended to the scheduler')
  env.scheduler.stop(); env.engine.dispose()
})

test('a scheduled pipeline that loops is recorded as failed, with the reason, and the timetable goes on', async () => {
  const env = timetable([caller('a', 'b', timed(['04:30'])), caller('b', 'a'), quick('fine', timed(['04:30']))], at(2026, 12, 9, 4, 0))
  await env.scheduler.start(0)
  env.set(at(2026, 12, 9, 4, 30))
  assert.doesNotThrow(() => env.scheduler.tick())
  await settled(env.engine)
  const a = env.scheduler.history().find(h => h.pipelineId === 'a')!
  assert.equal(a.outcome, 'failed')
  assert.match(a.detail ?? '', /会循环调用/)
  assert.equal(env.scheduler.history().find(h => h.pipelineId === 'fine')?.outcome, 'fired')
  env.scheduler.stop(); env.engine.dispose()
})

test('weekday rules go by the day the scheduled run started, even when a step is reached after midnight', async () => {
  // Saturday 2026-12-12, 23:59; the gate is answered on Sunday.
  const env = timetable([pipeline({
    id: 'weekend', name: '周末', ...timed(['23:59']),
    nodes: [{ id: 'g', kind: 'gate', text: '继续' }, { id: 'sat', kind: 'notify', text: '周六才跑' }, { id: 'sun', kind: 'notify', text: '周日才跑' }],
    edges: [{ from: 'g', to: 'sat', weekdays: { mode: 'only', days: [6] } }, { from: 'g', to: 'sun', weekdays: { mode: 'only', days: [0] } }],
  })], at(2026, 12, 12, 23, 50))
  await env.scheduler.start(0)
  env.set(at(2026, 12, 12, 23, 59)); env.scheduler.tick()
  const live = env.engine.active()[0]!
  env.set(at(2026, 12, 13, 0, 1))
  for (let i = 0; i < 50 && env.engine.active()[0]?.nodes['g']!.state !== 'running'; i++) await delay(20)
  env.engine.gate(live.id, 'g', 'continue')
  const run = await env.engine.finished(live.id)
  assert.equal(run.nodes['sat']!.state, 'succeeded')
  assert.equal(run.nodes['sun']!.state, 'skipped')
  env.scheduler.stop(); env.engine.dispose()
})

// ── many edges ───────────────────────────────────────────────────────────

test('edges of every kind into one node: each join follows its own conditions', async () => {
  const { engine } = setup([script('bad-y', 'none', { t: fail() })])
  const run = await engine.finished(engine.start(pipeline({
    nodes: [
      { id: 'bad', kind: 'script-task', scriptId: 'bad-y', taskId: 't' },
      { id: 'good', kind: 'notify', text: 'good' },
      { id: 'rescue', kind: 'notify', text: 'bad 失败、good 成功' },
      { id: 'both', kind: 'notify', text: '两个都成功' },
      { id: 'either', kind: 'notify', text: '两个都结束' },
    ],
    edges: [
      { from: 'bad', to: 'rescue', when: 'failure' }, { from: 'good', to: 'rescue', when: 'success' },
      { from: 'bad', to: 'both', when: 'success' }, { from: 'good', to: 'both', when: 'success' },
      { from: 'bad', to: 'either', when: 'always' }, { from: 'good', to: 'either', when: 'always' },
    ],
  }), { kind: 'manual' }).id)
  assert.deepEqual(['rescue', 'both', 'either'].map(id => run.nodes[id]!.state), ['succeeded', 'skipped', 'succeeded'])
  engine.dispose()
})

test('the same edge drawn twice (an agent may write it so) runs its node once', async () => {
  const { engine, library } = setup([])
  const p = pipeline({ nodes: [{ id: 'a', kind: 'notify', text: 'a' }, { id: 'b', kind: 'notify', text: 'b' }], edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }, { from: 'a', to: 'b', when: 'always' }] })
  assert.ok(checkPipeline(p, library).ok)
  const run = await engine.finished(engine.start(p, { kind: 'manual' }).id)
  assert.equal(run.nodes['b']!.state, 'succeeded')
  assert.equal(run.nodes['b']!.attempts, 1)
  engine.dispose()
})

test('fan out to five with weekday rules, then a "wait for all" join: the join runs once the day-skipped ones are done', async () => {
  const wednesday = at(2026, 12, 9, 10, 0)
  const { engine } = setup([], { now: () => wednesday })
  const branches = ['b1', 'b2', 'b3', 'b4', 'b5']
  const rules: (PipelineEdge['weekdays'])[] = [undefined, { mode: 'only', days: [3] }, { mode: 'skip', days: [3] }, { mode: 'only', days: [6, 0] }, { mode: 'skip', days: [1, 2] }]
  const run = await engine.finished(engine.start(pipeline({
    nodes: [{ id: 'root', kind: 'notify', text: 'root' }, ...branches.map(id => ({ id, kind: 'notify' as const, text: id })), { id: 'join', kind: 'notify', text: 'join', waitForAll: true }],
    edges: [
      ...branches.map((to, i) => ({ from: 'root', to, ...(rules[i] === undefined ? {} : { weekdays: rules[i] }) })),
      ...branches.map(from => ({ from, to: 'join', when: 'always' as const })),
    ],
  }), { kind: 'manual' }).id)
  assert.deepEqual(branches.map(id => run.nodes[id]!.state), ['succeeded', 'succeeded', 'skipped', 'skipped', 'succeeded'])
  assert.equal(run.nodes['join']!.state, 'succeeded', run.nodes['join']!.detail)
  assert.equal(run.state, 'succeeded')
  engine.dispose()
})

test('two edges into one node that disagree on the day: either one stopping it skips it, and the rest goes on', async () => {
  const wednesday = at(2026, 12, 9, 10, 0)
  const { engine } = setup([], { now: () => wednesday })
  const run = await engine.finished(engine.start(pipeline({
    nodes: [{ id: 'a', kind: 'notify', text: 'a' }, { id: 'b', kind: 'notify', text: 'b' }, { id: 'x', kind: 'notify', text: 'x' }, { id: 'next', kind: 'notify', text: 'next' }],
    edges: [{ from: 'a', to: 'x', weekdays: { mode: 'only', days: [3] } }, { from: 'b', to: 'x', weekdays: { mode: 'skip', days: [3] } }, { from: 'x', to: 'next' }],
  }), { kind: 'manual' }).id)
  assert.equal(run.nodes['x']!.state, 'skipped')
  assert.equal(run.nodes['next']!.state, 'succeeded')
  engine.dispose()
})

test('a weekday rule on an edge into 结束 is ignored: 结束 is always reached', async () => {
  const sunday = at(2026, 12, 13, 10, 0)
  const { engine } = setup([], { now: () => sunday })
  const run = await engine.finished(engine.start(pipeline({
    nodes: [{ id: 'start', kind: 'start' }, { id: 'a', kind: 'notify', text: 'a' }, { id: 'end', kind: 'end' }],
    edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'end', when: 'always', weekdays: { mode: 'skip', days: [0] } }],
  }), { kind: 'manual' }).id)
  assert.equal(run.nodes['end']!.state, 'succeeded')
  assert.equal(run.state, 'succeeded')
  engine.dispose()
})

test('a dense pipeline (every node linked to every later one) and a long chain both run in order', async () => {
  const { engine } = setup([])
  const ids = Array.from({ length: 12 }, (_, i) => `n${i}`)
  const mesh = pipeline({
    nodes: ids.map(id => ({ id, kind: 'notify' as const, text: id })),
    edges: ids.flatMap((from, i) => ids.slice(i + 1).map(to => ({ from, to, when: 'always' as const }))),
  })
  assert.equal(mesh.edges.length, 66)
  const run = await engine.finished(engine.start(mesh, { kind: 'manual' }).id)
  assert.ok(ids.every(id => run.nodes[id]!.state === 'succeeded'))
  const order = ids.map(id => run.nodes[id]!.endedAt!)
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'each after the ones before it')

  const chain = Array.from({ length: 58 }, (_, i) => `c${i}`)
  const long = pipeline({ nodes: chain.map(id => ({ id, kind: 'notify' as const, text: id })), edges: chain.slice(1).map((to, i) => ({ from: chain[i]!, to })) })
  const done = await engine.finished(engine.start(long, { kind: 'manual' }).id)
  assert.equal(done.state, 'succeeded', done.outcome)
  engine.dispose()
})

test('starting from a node in the middle while an edge before it skips by weekday: the skip does not reach back', async () => {
  const wednesday = at(2026, 12, 9, 10, 0)
  const { engine } = setup([], { now: () => wednesday })
  const run = await engine.finished(engine.start(pipeline({
    nodes: [{ id: 'a', kind: 'notify', text: 'a' }, { id: 'b', kind: 'notify', text: 'b' }, { id: 'c', kind: 'notify', text: 'c' }],
    edges: [{ from: 'a', to: 'b', weekdays: { mode: 'skip', days: [3] } }, { from: 'b', to: 'c' }],
  }), { kind: 'manual' }, { from: 'c' }).id)
  assert.equal(run.nodes['a']!.state, 'skipped')
  assert.equal(run.nodes['b']!.state, 'skipped')
  assert.equal(run.nodes['c']!.state, 'succeeded')
  engine.dispose()
})
