import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import type { BetaFeatures } from '@adg/protocol'
import * as live from '../src/index.ts'

const PICK = { provider: 'relay', model: 'gemini-3.8-flash' }

/** The plugin with a stand-in for the gateway: one agent, the capabilities served, what the pages are told. */
async function plugin(dir: string) {
  const served = new Map<string, Record<string, (params: unknown, call: unknown) => Promise<unknown>>>()
  const agent = { tools: new Set<string>(), sections: new Map<string, () => string>() }
  const told: string[] = [], offered: string[][] = []
  const scope = {
    tools: { register: (tool: { name: string }) => { agent.tools.add(tool.name); return () => { agent.tools.delete(tool.name) } } },
    systemPrompt: { section: (s: { name: string; text: () => string }) => { agent.sections.set(s.name, s.text); return () => { agent.sections.delete(s.name) } } },
  }
  class Gateway extends Service {
    constructor(ctx: Context) { super(ctx, 'adgGateway') }
    agentPart(_label: string, part: (scope: unknown) => () => void) { return part(scope) }
    register(registration: { id: string; methods: never }) { served.set(registration.id, registration.methods); return () => { served.delete(registration.id) } }
    broadcast(method: string) { told.push(method) }
    capabilitiesChanged() { offered.push([...served.keys()].sort()) }
    async modelRoute() { return undefined }
  }
  class Runner extends Service { runner = { locks: {} }; constructor(ctx: Context) { super(ctx, 'adgRunner') } }
  class Intervene extends Service { screens = { windows: async () => [] }; constructor(ctx: Context) { super(ctx, 'adgIntervene') } }
  const ctx = new Context()
  await ctx.plugin(Runner as never)
  await ctx.plugin(Intervene as never)
  await ctx.plugin(Gateway as never)
  await ctx.plugin(live as never, { dataDir: dir } as never)
  const call = <T>(capability: string, method: string, params: object = {}) => served.get(capability)![method]!(params, { signal: new AbortController().signal }) as Promise<T>
  return { served, agent, told, offered, call, set: (features: BetaFeatures) => call<BetaFeatures>('beta', 'beta/set', features) }
}

test('off until turned on: neither is served, and the agents have no tool for it and are told nothing of it', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-beta-'))
  // Models chosen earlier stay chosen, and turn nothing on.
  writeFileSync(join(dir, 'live.json'), JSON.stringify({ model: PICK }))
  writeFileSync(join(dir, 'live-mode.json'), JSON.stringify({ model: PICK, speak: false }))
  const { served, agent, told, offered, call, set } = await plugin(dir)
  assert.deepEqual([...served.keys()], ['beta'])
  assert.deepEqual([agent.tools.size, agent.sections.size], [0, 0])
  assert.deepEqual(await call('beta', 'beta/get'), { liveMode: false, liveControl: false })

  // A running agent gets the tool at once.
  assert.deepEqual(await set({ liveMode: false, liveControl: true }), { liveMode: false, liveControl: true })
  assert.deepEqual([...agent.tools], ['screen_live'])
  assert.match(agent.sections.get('adg:live')!(), /screen_live/)
  assert.deepEqual(await call('live-control', 'liveControl/get'), { model: PICK })
  assert.deepEqual([told, offered], [['beta/changed'], [['beta', 'live-control']]])
  // On already: not a second time.
  await set({ liveMode: true, liveControl: true })
  assert.deepEqual(offered.at(-1), ['beta', 'live-control', 'live-mode'])
  assert.deepEqual((await call<{ settings: unknown }>('live-mode', 'liveMode/get')).settings, { model: PICK, speak: false })

  // Kept for the next start.
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'beta.json'), 'utf8')), { liveMode: true, liveControl: true })
  const again = await plugin(dir)
  assert.deepEqual([[...again.served.keys()].sort(), again.agent.tools.size], [['beta', 'live-control', 'live-mode'], 1])

  await set({ liveMode: false, liveControl: false })
  assert.deepEqual([[...served.keys()], agent.tools.size, agent.sections.size], [['beta'], 0, 0])
})

test('the live mode takes only models that hear and see by themselves', { skip: process.platform !== 'win32' }, async () => {
  const { call, set } = await plugin(mkdtempSync(join(tmpdir(), 'adg-beta-')))
  await set({ liveMode: true, liveControl: false })
  for (const model of ['gpt-6.1-terra', 'deepseek-v4.1-flash', 'gemini-3-flash-image']) {
    await assert.rejects(call('live-mode', 'liveMode/set', { model: { provider: 'relay', model }, speak: true }), /只能用自己就能听声音、看视频的模型/)
  }
  // Known to: only its service is missing here.
  await assert.rejects(call('live-mode', 'liveMode/set', { model: PICK, speak: true }), /它的模型服务没有配好/)
})

test('changes are made one after another, and turning one off waits until it has ended', async () => {
  const events: string[] = []
  const feature = (name: string) => () => { events.push(`${name} on`); return async () => { await new Promise(resolve => setTimeout(resolve, 10)); events.push(`${name} off`) } }
  const switches = new live.Switches({
    file: join(mkdtempSync(join(tmpdir(), 'adg-beta-')), 'data', 'beta.json'),
    open: { liveMode: feature('mode'), liveControl: feature('control') }, changed: f => { events.push(`told ${f.liveMode} ${f.liveControl}`) },
  })
  const set = switches.registration().methods['beta/set']
  await Promise.all([set({ liveMode: true, liveControl: false }), set({ liveMode: false, liveControl: true }), set({ liveMode: true, liveControl: true })])
  assert.deepEqual(events, ['mode on', 'told true false', 'mode off', 'control on', 'told false true', 'mode on', 'told true true'])
  await assert.rejects(set({ liveMode: 'yes' }))
})
