/**
 * @adg/runner — runs Script Pack tasks as a Cordis service (`ctx.adgRunner`).
 *
 * Needs the script library (`ctx.adgScripts`); uses the emulator plugin
 * (`ctx.adgEmulators`) for `adb` tasks when it is loaded. Contributes the
 * `script_tasks` / `script_run` / `script_stop` / `script_runs` agent tools and
 * the `runs@1` gateway capability.
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@adg/gateway'
import type {} from '@adg/script-registry'
import { RUNS_CAPABILITY, type RequestParams } from '@adg/protocol'
import { z } from 'zod'
import { Runner, type BackdeskBridge, type EmulatorBridge, type LibraryView } from './runs.ts'
import { configStatus, importConfig, readConfig } from './config.ts'
import { runnerTools } from './tools.ts'
import { runLogsPart } from './export.ts'

export { Runner, killTree, parseDuration, type BackdeskBridge, type EmulatorBridge, type RunChild, type LibraryView, type RunListener, type RunnerOptions } from './runs.ts'
export { applyPatches, editText, setIn } from './patch.ts'
export { ConfigProfiles, declaredFiles, type Injection, type ProfileStatus } from './profiles.ts'
export { BusyError, ResourceLocks, describe as describeResource, type Holder } from './locks.ts'
export { LogTail } from './tail.ts'
export { clipLine, KEEP_DAYS, LINE_MAX, LIVE_LOG_MAX, PACK_AFTER_MS, SCRIPT_LOG_BUDGET, readRunLog, tidyRuns, type TidyResult } from './retention.ts'
export { PARAMS_SCHEMA, parseValue, runnerTools, taskParams, TOOL_NAMES } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    adgRunner: AdgRunner
    /** Provided by `@adg/emulator`; declared here so the runner can use it without depending on it. */
    adgEmulators?: EmulatorBridge
    /** Provided by `@adg/backdesk` (the background desktop); declared here for the same reason. */
    adgBackdesk?: BackdeskBridge
  }
}

const ConfigSchema = z.object({
  /** Run records, logs and config backups: `<dataDir>/runs/<id>/`. */
  dataDir: z.string().min(1),
})
export type Config = z.input<typeof ConfigSchema>

/** How often saved runs are tidied besides at startup and after each run: once a day. */
const TIDY_EVERY_MS = 24 * 60 * 60_000

export class AdgRunner extends Service {
  static inject = ['adgScripts']
  readonly runner: Runner

  constructor(ctx: Context, config: Config) {
    super(ctx, 'adgRunner')
    const spec = ConfigSchema.parse(config)
    const log = ctx.logger('adg-runner')
    const scripts = ctx.adgScripts
    this.runner = new Runner({
      library: { get: id => scripts.library.get(id), packOf: id => scripts.library.packOf(id) },
      dataDir: spec.dataDir,
      emulators: () => ctx.get('adgEmulators'),
      backdesk: () => ctx.get('adgBackdesk'),
      onState: run => {
        ctx.get('adgGateway')?.broadcast('runs/state', run)
        // One more clean run of the script to learn from (优化脚本).
        if (run.kind === 'task' && run.state === 'succeeded') void scripts.library.ranClean(run.scriptId).catch(error => log.warn(`counting the run of ${run.scriptId} failed: ${String(error)}`))
      },
      onLog: (runId, lines) => ctx.get('adgGateway')?.broadcast('runs/log', { runId, lines }),
      updateFirst: async (scriptId, signal) => { await scripts.ready; return scripts.library.updateBeforeRun(scriptId, signal) },
      log: { info: m => log.info(m), warn: m => log.warn(m) },
    })
    const runner = this.runner
    // Earlier runs and their saved logs, for the run list and the agent; then the retention rules (retention.ts),
    // again after every run and once a day (the app can stay up for weeks).
    const tidy = () => runner.tidy().catch(error => log.warn(`tidying run logs failed: ${String(error)}`))
    void runner.loadHistory().catch(error => log.warn(`loading run history failed: ${String(error)}`)).then(tidy)
    ctx.effect(() => {
      const every = setInterval(() => void tidy(), TIDY_EVERY_MS)
      every.unref()
      return () => clearInterval(every)
    }, 'adg-runner run log retention')
    const library: LibraryView = { get: id => scripts.library.get(id), packOf: id => scripts.library.packOf(id) }
    // Pages showing a script's profiles (its config card, pipeline steps) re-read them.
    const profilesChanged = async (scriptId: string) => {
      const list = await runner.profiles.list(scriptId)
      ctx.get('adgGateway')?.broadcast('configs/profiles/changed', { scriptId, list })
      return list
    }
    ctx.effect(() => () => { void runner.dispose() }, 'adg-runner runs')

    ctx.inject(['adgGateway'], gateway => gateway.adgGateway.agentPart('adg-runner tools', agent => {
      const registered: Array<() => void> = []
      const watchInput = (exec: Parameters<typeof gateway.adgGateway.watchInput>[0]) => gateway.adgGateway.watchInput(exec)
      for (const tool of runnerTools(runner, { library, dataDir: spec.dataDir, profilesChanged, watchInput })) {
        registered.push(agent.tools.register({ ...tool, execute: async (args, exec) => { await scripts.ready; await ctx.get('adgGateway')?.guardTool(exec); return tool.execute(args, exec) } }))
      }
      return () => { for (const dispose of registered) dispose() }
    }))

    // history_export: the runs of the stretch the user asks for, every line (export.ts).
    ctx.inject(['adgGateway'], scoped => {
      scoped.effect(() => scoped.adgGateway.exportPart(runLogsPart(runner)), 'adg-runner run logs export')
    })

    ctx.inject(['adgGateway'], scoped => {
      scoped.adgGateway.register({
        id: RUNS_CAPABILITY,
        version: 1,
        methods: {
          'runs/tasks': async params => { await scripts.ready; const p = params as RequestParams<'runs/tasks'>; return runner.tasks(p.scriptId, p.profile) },
          'runs/start': async params => {
            await scripts.ready
            const p = params as RequestParams<'runs/start'>
            return runner.start(p.scriptId, p.taskId, p.params ?? {}, { profile: p.profile })
          },
          'runs/stop': async params => { await runner.stop((params as RequestParams<'runs/stop'>).runId); return {} },
          'runs/list': params => ({ items: runner.list((params as RequestParams<'runs/list'>).scriptId) }),
          'runs/logs': async params => {
            const p = params as RequestParams<'runs/logs'>
            const limit = p.limit ?? 200
            const memory = (() => { try { return runner.logs(p.runId, limit) } catch { return [] } })()
            if (memory.length >= limit) return { lines: memory }
            const saved = await runner.readLog(p.runId, { limit }).catch(() => undefined)
            return { lines: saved !== undefined && saved.lines.length > memory.length ? saved.lines.map(({ n: _n, ...line }) => line) : memory }
          },
          'configs/profiles': async params => {
            await scripts.ready
            return runner.profiles.list((params as RequestParams<'configs/profiles'>).scriptId)
          },
          'configs/profiles/create': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/profiles/create'>
            const created = await runner.createProfile(p.scriptId, p.name, p.from)
            return { ...created, list: await profilesChanged(p.scriptId) }
          },
          'configs/profiles/update': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/profiles/update'>
            if (p.name !== undefined) await runner.profiles.rename(p.scriptId, p.profile, p.name)
            if (p.current === true) await runner.profiles.setCurrent(p.scriptId, p.profile)
            return profilesChanged(p.scriptId)
          },
          'configs/profiles/remove': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/profiles/remove'>
            await runner.removeProfile(p.scriptId, p.profile)
            return profilesChanged(p.scriptId)
          },
          'configs/status': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/status'>
            return configStatus(library, runner.profiles, p.scriptId, p.profile)
          },
          'configs/read': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/read'>
            const { file, content, truncated } = await readConfig(library, runner.profiles, p.scriptId, p.file, p.profile)
            return { file, content, truncated }
          },
          'configs/import': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/import'>
            return { imported: await importConfig(library, runner.profiles, p.scriptId, p.profile) }
          },
          'configs/done': async params => {
            await runner.finishSettings((params as RequestParams<'configs/done'>).runId)
            return {}
          },
          'configs/open': async params => {
            await scripts.ready
            const p = params as RequestParams<'configs/open'>
            return runner.settings(p.scriptId, p.profile)
          },
          'runs/choices/create': async params => {
            await scripts.ready
            const p = params as RequestParams<'runs/choices/create'>
            return { value: await runner.createChoice(p.scriptId, p.taskId, p.param, p.name, p.profile) }
          },
          'configs/launch': async params => {
            await scripts.ready
            return runner.launchView((params as RequestParams<'configs/launch'>).scriptId)
          },
          'configs/launch/set': async params => {
            await scripts.ready
            const { scriptId, ...patch } = params as RequestParams<'configs/launch/set'>
            await runner.launch.set(scriptId, patch)
            return runner.launchView(scriptId)
          },
          'configs/launch/locate': async params => {
            await scripts.ready
            return runner.locateGame((params as RequestParams<'configs/launch/locate'>).scriptId)
          },
        },
      })
    })
  }
}

export default AdgRunner
