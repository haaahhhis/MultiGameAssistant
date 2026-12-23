import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { ComputerUse, type CuaCall, type CuaQuestion } from '../src/cua.ts'
import { hold, mayAct } from '../src/tools.ts'

interface Exec extends CuaCall {
  readonly agent: { readonly session: { readonly id: string } }
}

const ALLOW = 'Allow for this session'
const accessTo = (name: string): CuaQuestion => ({ id: 'cua-app-access', intent: { kind: 'approval', approve: ALLOW, subject: { name } } })

/** The app's rules around a stand-in for dsh's `cua`: `getApp` asks the conversation once per program. */
function setup(options: { approve?: boolean; mode?: 'act' | 'diagnose'; keys?: string[]; holder?: string; gone?: boolean } = {}) {
  const held = new Map<string, { runId: string; label: string }>()
  if (options.holder !== undefined) held.set('desktop', { runId: 'run-1', label: options.holder })
  const locks = {
    held: () => held,
    acquire: (keys: readonly string[], holder: { runId: string; label: string }) => {
      for (const key of keys) held.set(key, holder)
      return () => { for (const key of keys) held.delete(key) }
    },
  }
  const interventions = { forSession: () => (options.mode === undefined ? undefined : { mode: options.mode, allowedKeys: new Set(options.keys ?? []) }) }
  const deps = { locks, interventions } as unknown as Parameters<typeof mayAct>[0]
  const asked: string[] = []
  const guarded: string[] = []
  const ran: string[] = []
  const granted = new Set<string>()
  const root = { session: { id: 'home' } }
  const computer = new ComputerUse<Exec>({
    mayAct: (id, frame) => mayAct(deps, id, frame),
    hold: (id, key) => hold(deps, id, key),
    guard: async (_exec, what) => { guarded.push(what) },
    approve: async (_exec, reason) => { asked.push(reason); return options.approve ?? true },
    rootOf: () => (options.gone === true ? undefined : root),
    unanswered: () => new UserQuestionError('nobody', 'NO_PROVIDER'),
  })
  /** dsh's tool: only the conversation's own agent may ask, and what it was granted holds for its sub-agents. */
  const body = async (args: { method: string; params: { selector?: string } }, agent: Exec['agent']): Promise<unknown> => {
    if (args.method !== 'getApp') return { value: { ok: true } }
    const app = args.params.selector!
    if (!granted.has(app)) {
      if (agent !== root) throw new Error('APP_APPROVAL_UNAVAILABLE')
      const answer = computer.answer('home', [accessTo(app)])
      if (answer?.answers[0]?.selected[0] !== ALLOW) throw new Error('APP_ACCESS_DENIED')
      granted.add(app)
    }
    ran.push(`${agent.session.id}:${app}`)
    return { value: { appHandle: `handle-${app}`, name: app } }
  }
  const call = (method: string, params: Record<string, unknown> = {}, session = 'child') => {
    const agent = { session: { id: session } }
    const args = { method, params }
    const exec: Exec = { name: 'cua', arguments: args, agent, definition: { execute: (a, e) => body(a, (e as Exec).agent) } }
    return computer.run(exec, async () => {
      if (method !== 'getApp') ran.push(`${method}${held.has('desktop') ? ' on the desktop' : ''}`)
      return body(args as never, agent)
    })
  }
  return { computer, call, asked, guarded, ran, held }
}

test('looking is free: it asks nothing, takes nothing, and works while a script holds the desktop', async () => {
  const { call, asked, guarded, ran } = setup({ holder: '一条龙', mode: 'diagnose' })
  for (const method of ['getCapabilities', 'listApps', 'getState', 'screenshot']) await call(method)
  assert.deepEqual([asked, guarded], [[], []])
  assert.equal(ran.length, 4)
})

test('acting holds the desktop for the one operation, and is refused while something else has it', async () => {
  const { call, ran, held } = setup()
  await call('click', { appHandle: 'x' })
  assert.deepEqual(ran, ['click on the desktop'])
  assert.equal(held.size, 0, 'given back')
  const busy = setup({ holder: '一条龙' })
  await assert.rejects(busy.call('click'), /桌面正被「一条龙」使用/)
  await assert.rejects(busy.call('getApp', { selector: '记事本' }), /桌面正被/, 'it may start the program')
  await assert.rejects(busy.call('somethingNewer'), /桌面正被/, 'an operation not known here counts as acting')
  assert.deepEqual([busy.ran, busy.asked], [[], []])
})

test('operations asked for at once take turns', async () => {
  const { call, ran } = setup()
  await Promise.all([call('click'), call('typeText'), call('click', {}, 'another')])
  assert.deepEqual(ran, ['click on the desktop', 'typeText on the desktop', 'click on the desktop'])
})

test('an intervention acts on the screen it was given, and on nothing when it only diagnoses', async () => {
  const mine = setup({ mode: 'act', keys: ['desktop'], holder: '出错的脚本' })
  await mine.call('click')
  assert.equal(mine.held.get('desktop')?.label, '出错的脚本', "the run's own lock is left alone")
  await assert.rejects(setup({ mode: 'diagnose' }).call('click'), /只做诊断/)
})

test("a sub-agent's new program is asked about once, by name, in the conversation it works for", async () => {
  const { call, asked, ran } = setup()
  await call('getApp', { selector: '启动器' })
  assert.equal(asked.length, 1)
  assert.match(asked[0]!, /「启动器」/)
  assert.deepEqual(ran, ['home:启动器', 'child:启动器'], 'granted to the conversation, then selected by the sub-agent')
  await call('getApp', { selector: '启动器' })
  assert.equal(asked.length, 1, 'dsh keeps the consent for the conversation')
})

test('refused, the program is not touched, and dsh keeps no consent', async () => {
  const { call, asked, ran } = setup({ approve: false })
  await assert.rejects(call('getApp', { selector: '启动器' }), /用户没有同意操作「启动器」/)
  await assert.rejects(call('getApp', { selector: '启动器' }), /用户没有同意/)
  assert.equal(asked.length, 2)
  assert.deepEqual(ran, [])
})

test('two programs asked for at once are settled one after the other, each under its own name', async () => {
  const { call, asked } = setup()
  await Promise.all([call('getApp', { selector: '甲' }), call('getApp', { selector: '乙' })])
  assert.equal(asked.length, 2)
  assert.match(asked[0]!, /「甲」/)
  assert.match(asked[1]!, /「乙」/)
})

test('without the conversation it works for, the call goes to dsh as it is', async () => {
  const { call, asked } = setup({ gone: true })
  await assert.rejects(call('getApp', { selector: '启动器' }), /APP_APPROVAL_UNAVAILABLE/)
  assert.deepEqual(asked, [])
})

test('the person who is asked every time reads what is done and to which program', async () => {
  const { call, guarded } = setup()
  await call('getApp', { selector: '启动器' })
  await call('setValue', { appHandle: 'handle-启动器' })
  await call('click', { appHandle: 'unknown' })
  assert.deepEqual(guarded, ['agent 想要打开并操作「启动器」', 'agent 想要填写「启动器」', 'agent 想要点击一个程序'])
})

test("dsh's own questions are answered only while the app settles one; its first-use notice is skipped, not dismissed", () => {
  const { computer } = setup()
  assert.equal(computer.answer('home', [accessTo('启动器')]), undefined, 'not one of ours: shown as any question')
  assert.equal(computer.answer('home', [{ id: 'q1' }]), undefined)
  assert.throws(() => computer.answer('home', [{ id: 'cua-first-use' }]), (error: unknown) => error instanceof UserQuestionError && error.code === 'NO_PROVIDER')
})
