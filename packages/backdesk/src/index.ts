/**
 * @adg/backdesk — the background desktop (后台桌面, `ctx.adgBackdesk`): a
 * Windows child session where scripts set to run there (脚本页「启动游戏」→
 * 「在后台桌面运行」), their games and the screen tools work without taking
 * the person's mouse and keyboard. The runner starts runs there through
 * `BackdeskBridge`; the screen tools reach it as the `background` targets.
 * Contributes the `backdesk@1` capability (设置 → 后台桌面).
 */
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@adg/gateway'
import type { BackdeskBridge } from '@adg/runner'
import { WinHelper } from '@adg/intervene'
import { BACKDESK_CAPABILITY, type BackdeskStatus, type RequestParams } from '@adg/protocol'
import { z } from 'zod'
import { Backdesk, message } from './backdesk.ts'
import { runSelfTest } from './selftest.ts'
import type { RemoteChild } from './remote-child.ts'

export { Backdesk, DEFAULT_SETTINGS, disconnectText, toCheck, unsupported, type BackdeskOptions, type RawCheck } from './backdesk.ts'
export { commandLine, quoteArg } from './args.ts'
export { RemoteChild } from './remote-child.ts'
export { difference, hasContent, runSelfTest } from './selftest.ts'
export { Viewer, type ViewerEvent } from './viewer.ts'

const ConfigSchema = z.object({
  /** The background desktop's files: `<dataDir>/backdesk/` (its helper, settings, the setup record, logs). */
  dataDir: z.string().min(1),
})
export type Config = z.input<typeof ConfigSchema>

export class AdgBackdesk extends Service implements BackdeskBridge {
  readonly backdesk: Backdesk
  // Not #private: other plugins get a Cordis proxy of the service.
  private selfTesting = false

  constructor(ctx: Context, config: Config) {
    super(ctx, 'adgBackdesk')
    const spec = ConfigSchema.parse(config)
    const log = ctx.logger('adg-backdesk')
    let timer: NodeJS.Timeout | undefined
    // Pages showing it read the whole status again, at most a few times a second.
    const changed = () => {
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        const gateway = ctx.get('adgGateway')
        if (gateway === undefined) return
        void this.backdesk.status().then(status => gateway.broadcast('backdesk/changed', status), () => {})
      }, 150)
    }
    this.backdesk = new Backdesk({ dataDir: spec.dataDir, log: { info: m => log.info(m), warn: m => log.warn(m) }, onChange: changed })
    const backdesk = this.backdesk
    ctx.effect(() => () => { if (timer !== undefined) clearTimeout(timer); backdesk.dispose() }, 'adg-backdesk window')

    ctx.inject(['adgGateway'], scoped => {
      scoped.adgGateway.register({
        id: BACKDESK_CAPABILITY,
        version: 1,
        methods: {
          'backdesk/status': async params => backdesk.status((params as RequestParams<'backdesk/status'>).refresh === true),
          'backdesk/setup': async params => {
            await backdesk.setup((params as RequestParams<'backdesk/setup'>).undo === true)
            return backdesk.status(true)
          },
          'backdesk/start': async params => {
            // Signing in can take minutes (a password to type): the page follows backdesk/changed.
            void backdesk.prepare({ show: (params as RequestParams<'backdesk/start'>).show === true }).catch(error => log.warn(`starting the background desktop failed: ${message(error)}`))
            await new Promise(resolve => setTimeout(resolve, 200))
            return backdesk.status()
          },
          'backdesk/window': async params => {
            await backdesk.window((params as RequestParams<'backdesk/window'>).visible)
            return backdesk.status()
          },
          'backdesk/logoff': async params => {
            await backdesk.logoff((params as RequestParams<'backdesk/logoff'>).force === true)
            return backdesk.status()
          },
          'backdesk/password': async params => {
            const p = params as RequestParams<'backdesk/password'>
            return backdesk.password(p.forget === true, p.none === true)
          },
          'backdesk/blank/set': async params => {
            await backdesk.allowBlank((params as RequestParams<'backdesk/blank/set'>).allow)
            return backdesk.status()
          },
          'backdesk/settings/set': async params => backdesk.setSettings(params as RequestParams<'backdesk/settings/set'>),
          'backdesk/selftest': async params => {
            if (!this.selfTesting) {
              this.selfTesting = true
              const p = params as RequestParams<'backdesk/selftest'>
              // The person's own desktop, to check the mouse is left alone.
              const main = new WinHelper({ cacheDir: join(spec.dataDir, 'intervene', 'bin') })
              void runSelfTest(backdesk, main, { disconnect: p.disconnect, lockScreen: p.lockScreen })
                .catch(error => log.warn(`the self-check failed: ${message(error)}`))
                .finally(() => { this.selfTesting = false; main.dispose(); changed() })
              await new Promise(resolve => setTimeout(resolve, 300))
            }
            return backdesk.status()
          },
          'backdesk/logs/open': async () => {
            await new Promise<void>(resolve => execFile('explorer.exe', [backdesk.dir], { windowsHide: false }, () => resolve()))
            return { path: backdesk.dir }
          },
          'backdesk/logs/read': async () => {
            await backdesk.flushLog()
            const logs = join(backdesk.dir, 'logs')
            const newest = (await readdir(logs).catch(() => [] as string[])).filter(name => /^selftest-.*\.log$/.test(name)).sort().pop()
            const file = backdesk.selfTest?.file ?? (newest === undefined ? backdesk.logFile : join(logs, newest))
            const text = (await readFile(file, 'utf8').catch(() => '')).replace(/^\uFEFF/, '')
            return { path: file, text: file === backdesk.logFile ? text.split(/\r?\n/).slice(-200).join('\n') : text }
          },
        },
      })
    })
  }

  get ready(): boolean {
    return this.backdesk.ready
  }

  prepare(options: { signal: AbortSignal; onStatus: (text: string) => void; resolution?: { width: number; height: number } | undefined }): Promise<{ session: number }> {
    return this.backdesk.prepare(options)
  }

  spawn(file: string, args: readonly string[], options: { cwd: string; verbatim?: boolean }): RemoteChild {
    return this.backdesk.spawn(file, args, options)
  }

  startProgram(exe: string, options?: { args?: string; cwd?: string }): Promise<number> {
    return this.backdesk.startProgram(exe, options)
  }

  status(): Promise<BackdeskStatus> {
    return this.backdesk.status()
  }

  processRunning(name: string): Promise<boolean> {
    return this.backdesk.processRunning(name)
  }

  exec(file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined }): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return this.backdesk.exec(file, args, options)
  }

  call<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return this.backdesk.call<T>(op, args, timeoutMs)
  }

  hold(runId: string): () => void {
    return this.backdesk.hold(runId)
  }

  logoff(force = false): Promise<void> {
    return this.backdesk.logoff(force)
  }
}

export default AdgBackdesk
