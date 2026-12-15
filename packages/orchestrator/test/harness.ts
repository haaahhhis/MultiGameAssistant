/**
 * What the orchestrator's tests share: fake scripts (each task plays a JSON
 * scenario through the test kit's fake CLI), an engine wired to a real runner,
 * and small builders.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseManifest, type ScriptManifest } from '@adg/pack-schema'
import { parseTask, Pipeline, type PipelineInput, type PipelineRun, type ScriptInfo } from '@adg/protocol'
import { Runner, type BackdeskBridge } from '@adg/runner'
import { Engine, type EngineNotice } from '../src/engine.ts'

const CLI = fileURLToPath(new URL('../../test-kit/src/fake-script-cli.ts', import.meta.url))

/** A script directory whose pack has the given tasks; each task plays `<task>.json`. */
export function script(id: string, input: 'adb' | 'desktop' | 'none', scenarios: Record<string, unknown[]>, extra = ''): { id: string; dir: string; manifest: ScriptManifest } {
  const dir = mkdtempSync(join(tmpdir(), `adg-orch-${id}-`))
  writeFileSync(join(dir, 'tool.exe'), 'MZ')
  mkdirSync(join(dir, 'debug'))
  for (const [task, steps] of Object.entries(scenarios)) writeFileSync(join(dir, `${task}.json`), JSON.stringify({ steps }))
  const tasks = Object.keys(scenarios).map(task => `  - { id: ${task}, title: ${task}, args: ['${task}.json'], resources: { input: ${input} }, expectedDuration: 10m }`).join('\n')
  const manifest = parseManifest(`id: ${id}\nname: ${id.toUpperCase()}\nlaunch: { exe: tool.exe }\ntasks:\n${tasks}\n${extra}`)
  return { id, dir, manifest }
}

export const ok = (ms = 300) => [{ log: 'working' }, { sleepMs: ms }, { exit: 0 }]
export const fail = (ms = 100) => [{ log: 'boom' }, { sleepMs: ms }, { exit: 2 }]

/** A background desktop that runs programs here: `signOuts` counts the pipeline engine's sign-outs. */
function fakeDesk(): BackdeskBridge {
  return {
    ready: true,
    prepare: async () => ({ session: 7 }),
    spawn: (file, args, options) => spawn(file, [...args], { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] }),
    startProgram: async () => 1,
    status: async () => { throw new Error('not here') },
    processRunning: async () => false,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    call: async () => { throw new Error('not here') },
    hold: () => () => {},
    logoff: async () => {},
  }
}

export function setup(scripts: ReturnType<typeof script>[], options: { prepare?: () => Promise<{ address: string; label: string }>; now?: () => number; backdesk?: boolean } = {}) {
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
    ...(options.backdesk === true ? { backdesk: (desk => () => desk)(fakeDesk()) } : {}),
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
  let signOuts = 0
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
    ...(options.backdesk === true ? { backdesk: () => ({ signOut: async () => { signOuts++; return '已注销' } }) } : {}),
    onRun: run => runs.push(run),
    retryWaitingMs: 100,
    ...(options.now === undefined ? {} : { now: options.now }),
    log: { info() {}, warn() {} },
  })
  return { runner, engine, library, notices, updates, runs, saved, emulatorStops: () => emulatorStops, signOuts: () => signOuts }
}

export const pipeline = (input: Omit<PipelineInput, 'id' | 'name'> & { id?: string; name?: string }) => Pipeline.parse({ id: 'p', name: '测试流水线', ...input })
export const window = (runner: Runner, run: PipelineRun, nodeId: string) => {
  const info = runner.get(run.nodes[nodeId]!.runIds.at(-1)!)
  return [info.startedAt, info.endedAt!] as const
}
