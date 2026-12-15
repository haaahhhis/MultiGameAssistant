/**
 * @adg/guard — constraint 7 of the plan: without the user's explicit word,
 * the agent may only change a script through its declared config files and
 * official updates, never edit the script's own files.
 *
 * Hooks `tools/pre-execute` for every agent tool call and denies writes into
 * protected directories (each script's directories, and the whole tools
 * directory). The user lifts that for one script for a limited time from the
 * UI (`guard@1`); there is deliberately no agent tool for it. Full access
 * (设置 → 权限, served by the gateway) lifts it for every script.
 *
 * The app's own folders are protected with no grant, full access or not:
 * its program (the checkout, the install folder or the plugin's package: an
 * update replaces it, and an agent once rewrote the app's source on being
 * told a page lacked something), its data and settings (each changed through
 * its own tool: pack_propose, skill_save, game_routine…), and the dsh settings
 * it runs on. `ADG_GUARD_ALLOW_APP_EDITS=1` in the host's environment lifts
 * that, for developing the app with its own agents.
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@adg/gateway'
import type {} from '@adg/script-registry'
import { GUARD_CAPABILITY, type GuardGrant, type RequestParams } from '@adg/protocol'
import { existsSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_DATA, APP_FILES, APP_SETTINGS, denialReason, guardDirs, judgeCall, TOOLS, type ProtectedDir } from './policy.ts'

export { APP_DATA, APP_FILES, APP_SETTINGS, denialReason, guardDirs, isAppEntry, judgeCall, TOOLS, type CallFacts, type GuardState, type ProtectedDir, type Verdict } from './policy.ts'

/**
 * The folder holding all of MultiGameAssistant's packages: `packages/` in a
 * checkout, `node_modules/@adg/` once installed (no asar). Their core skills,
 * script packs and game packs are replaced whole by an update.
 */
export const APP_FILES_DIR = fileURLToPath(new URL('../../', import.meta.url))

/**
 * The app's whole program folder, from where this module is: the checkout's
 * root (the parent of `packages/`, with its apps, scripts and .git), the
 * installed app's folder (`<install>/resources/app/node_modules/@adg/…` →
 * `<install>`), or the dsh plugin's own package (bundled: `<package>/lib/`).
 */
export function appRoot(moduleDir: string, exists: (path: string) => boolean = existsSync): string {
  let pkg = resolve(moduleDir)
  while (!exists(join(pkg, 'package.json'))) {
    const up = dirname(pkg)
    if (up === pkg) return resolve(moduleDir)
    pkg = up
  }
  const parent = dirname(pkg)
  if (basename(parent) === 'packages' && exists(join(dirname(parent), 'pnpm-workspace.yaml'))) return dirname(parent)
  if (basename(parent) === '@adg' && basename(dirname(parent)) === 'node_modules') {
    const app = dirname(dirname(parent))
    return basename(app).toLowerCase() === 'app' && basename(dirname(app)).toLowerCase() === 'resources' ? dirname(dirname(app)) : app
  }
  return pkg
}

export const APP_ROOT = appRoot(fileURLToPath(new URL('.', import.meta.url)))

export interface Config {
  /** dsh's settings folders the app runs on (its profiles), protected when the app has dsh to itself (not a shared plugin). */
  readonly settingsDirs?: readonly string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    adgGuard: AdgGuard
  }
}

const within = (path: string, dir: string) => {
  const rel = relative(resolve(dir), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export class AdgGuard extends Service {
  static inject = ['adgScripts']
  private readonly grantMap = new Map<string, GuardGrant & { dirs: string[] }>()
  private blocked = 0

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'adgGuard')
    const log = ctx.logger('adg-guard')
    const scripts = ctx.adgScripts
    const appEdits = process.env['ADG_GUARD_ALLOW_APP_EDITS'] === '1'
    if (appEdits) log.warn('ADG_GUARD_ALLOW_APP_EDITS=1: agents may change the app\'s own program, data and settings')

    /** The app's own folders, the program last (a data folder inside it keeps its own name). */
    const appDirs = (): ProtectedDir[] => {
      if (appEdits) return []
      const dirs: ProtectedDir[] = [{ scriptId: APP_DATA, dir: scripts.library.dataDir }]
      if (ctx.get('adgGateway')?.shared !== true) for (const dir of config.settingsDirs ?? []) dirs.push({ scriptId: APP_SETTINGS, dir })
      dirs.push({ scriptId: APP_FILES, dir: APP_ROOT })
      return dirs
    }

    const dirs = () => {
      const gateway = ctx.get('adgGateway')
      return guardDirs({
        fullAccess: gateway?.fullAccess() === true,
        scripts: scripts.library.list().scripts.map(s => ({ id: s.id, dirs: s.versions.map(v => v.dir) })),
        toolsDirs: [scripts.library.toolsDir, ...scripts.library.formerToolsDirs],
        grants: this.grants(),
        app: appDirs(),
        workspace: gateway?.workspaceDir(),
      })
    }

    /** The session's working directory (dsh's working-directory service), for relative paths and commands without a workdir. */
    const cwdOf = (agent: unknown): string | undefined => {
      if (agent === undefined) return undefined
      try {
        const service = (ctx as unknown as { get(name: string): { get(session: unknown): string } | undefined }).get('workingDirectory')
        return service?.get((agent as { session: unknown }).session)
      } catch {
        return undefined
      }
    }

    ctx.on('tools/pre-execute', async (exec, next) => {
      const { protectedDirs, allowed } = dirs()
      if (protectedDirs.length === 0) return next()
      const verdict = judgeCall({ toolName: exec.name, args: exec.arguments, cwd: cwdOf(exec.agent) }, protectedDirs, allowed)
      if (verdict === undefined) return next()
      this.blocked += 1
      const name = verdict.scriptId === TOOLS ? '工具目录' : verdict.scriptId === APP_FILES ? '软件自带的文件' : nameOf(verdict.scriptId)
      log.info(`blocked ${exec.name} on ${verdict.target}`)
      ctx.get('adgGateway')?.broadcast('guard/blocked', { toolName: exec.name, target: verdict.target, at: Date.now(), ...(exec.agent === undefined ? {} : { sessionId: exec.agent.session.id }) })
      // Noted for the refusal brake (gateway refusals.ts): the same call again, or a third refusal this turn, stops there.
      const reason = denialReason(verdict, name)
      const note = ctx.get('adgGateway')?.refused(exec, 'blocked', reason) ?? ''
      return { kind: 'deny', reason: note === '' ? reason : `${reason}${note}` }
    }, true)

    const nameOf = (id: string) => {
      try { return scripts.library.get(id).name } catch { return id }
    }

    ctx.inject(['adgGateway'], scoped => {
      scoped.adgGateway.register({
        id: GUARD_CAPABILITY,
        version: 1,
        methods: {
          'guard/grants': () => ({ items: this.grants().map(({ dirs: _dirs, ...grant }) => grant), blocked: this.blocked }),
          'guard/grant': params => {
            const p = params as RequestParams<'guard/grant'>
            const script = scripts.library.get(p.scriptId)
            // A script kept inside the app's own folders (an import from the checkout) cannot be opened that way.
            const app = appDirs().find(entry => script.versions.some(v => within(v.dir, entry.dir)))
            if (app !== undefined) throw new Error(`${script.name} 在软件自己的文件夹里（${app.dir}），不能开启修改授权`)
            const now = Date.now()
            const grant = { scriptId: p.scriptId, dir: script.dir ?? '', grantedAt: now, expiresAt: now + p.minutes * 60_000, dirs: script.versions.map(v => v.dir) }
            this.grantMap.set(p.scriptId, grant)
            log.info(`user granted file changes on ${p.scriptId} for ${p.minutes} min`)
            scoped.adgGateway.broadcast('guard/changed', {})
            const { dirs: _dirs, ...shown } = grant
            return shown
          },
          'guard/revoke': params => {
            this.grantMap.delete((params as RequestParams<'guard/revoke'>).scriptId)
            scoped.adgGateway.broadcast('guard/changed', {})
            return {}
          },
        },
      })
    })
  }

  /** Grants still in force. */
  grants(): (GuardGrant & { dirs: string[] })[] {
    const now = Date.now()
    for (const [id, grant] of this.grantMap) if (grant.expiresAt <= now) this.grantMap.delete(id)
    return [...this.grantMap.values()]
  }
}

export default AdgGuard
