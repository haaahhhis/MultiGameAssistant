/**
 * @adg/analyzer — understanding scripts.
 *
 * - `script_analyze`: the facts about a script directory (read-only);
 * - `script_help`: a program's own `--help` output (asks first for scripts no
 *   built-in pack describes, since it starts their program);
 * - `pack_propose`: a validated Script Pack, in use at once (the pack it
 *   replaces is kept in the history; the user is not asked to accept it);
 * - every pack's SKILL.md and the `script-analysis` guide as agent skills;
 * - the `packs@1` capability for the drafts left from when each waited for the user.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-skill'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@adg/gateway'
import type {} from '@adg/runner'
import { discoverMcp, discoverSkills, mcpEndpoints } from '@adg/script-registry'
import { guideIssues, isScriptLauncher, launchCommand, MANIFEST_FILE, parseManifest, patternIssues, SKILL_FILE, strayKeys, type ScriptManifest } from '@adg/pack-schema'
import { BUILTIN_PACK_VERSION, PACKS_CAPABILITY, ScriptId, type PackDraft, type PackVersion, type RequestParams } from '@adg/protocol'
import { z } from 'zod'
import { analyzeDir } from './analyze.ts'
import { DraftStore, type StoredDraft } from './drafts.ts'
import { parseSkill } from './skills.ts'

export { analyzeDir, type AnalysisReport } from './analyze.ts'
export { DraftStore } from './drafts.ts'
export { parseJsonc, stripJsonc } from './jsonc.ts'
export { readInterface, type MaaInterface, type MaaTask } from './maafw.ts'
export { parseSkill } from './skills.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    adgAnalyzer: AdgAnalyzer
  }
}

const GUIDE = new URL('../skills/script-analysis.md', import.meta.url)

export class AdgAnalyzer extends Service {
  static inject = ['adgScripts']
  readonly drafts: DraftStore

  constructor(ctx: Context) {
    super(ctx, 'adgAnalyzer')
    const log = ctx.logger('adg-analyzer')
    const scripts = ctx.adgScripts
    const library = scripts.library
    this.drafts = new DraftStore(library.dataDir)
    const drafts = this.drafts
    const changed = (packId?: string) => ctx.get('adgGateway')?.broadcast('packs/changed', packId === undefined ? {} : { packId })
    /** A pack just put among the user's packs becomes its script's. @returns why it could not, if so. */
    const use = async (packId: string, scriptId: string): Promise<string | undefined> => {
      await library.reloadPacks()
      try {
        await library.attachPack(scriptId, packId)
        return undefined
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error)
        log.warn(`pack ${packId} saved but could not attach it to ${scriptId}: ${problem}`)
        return problem
      }
    }

    /**
     * The game's app in the emulator, for a pack with emulator tasks: looked
     * up when the emulator is already up (it is not started for this), and the
     * user's build kept for the script when there is exactly one.
     */
    const android = async (scriptId: string, manifest: ScriptManifest): Promise<AndroidCheck | undefined> => {
      if (!manifest.tasks.some(t => t.resources.input === 'adb')) return undefined
      const runner = ctx.get('adgRunner')?.runner
      const emulators = ctx.get('adgEmulators')
      if (runner === undefined || emulators?.findApps === undefined) return undefined
      const game = manifest.game
      const names = game?.name === undefined ? [] : [game.name]
      const packages = game?.android?.package === undefined ? [] : [{ package: game.android.package, source: '脚本包写的包名' }]
      if (names.length === 0 && packages.length === 0) return { note: '脚本包没写 game.name，查不了模拟器里装的是哪个游戏' }
      let found
      try {
        found = await emulators.findApps({ packages, names }, AbortSignal.timeout(120_000), undefined, { start: false })
      } catch (error) {
        return { note: `没查模拟器里的游戏（${error instanceof Error ? error.message : String(error)}）；模拟器开着时用 emulator_apps 查` }
      }
      const candidates = found.candidates.map(c => ({ package: c.package, ...(c.label === undefined ? {} : { label: c.label }), ...(c.client === undefined ? {} : { client: c.client }), reason: c.reason }))
      const saved = (await runner.launch.get(scriptId)).androidPackage
      const only = found.candidates.length === 1 && found.candidates[0]!.score >= 80 ? found.candidates[0]! : undefined
      // The pack's own package needs no setting of the script's: a later pack update still applies.
      if (saved === undefined && only !== undefined && only.package !== game?.android?.package) {
        await runner.launch.set(scriptId, { androidPackage: only.package })
        return { device: found.device, candidates, saved_for_script: only.package }
      }
      return { device: found.device, candidates, ...(saved === undefined ? {} : { script_has: saved }) }
    }

    // ── skills ──
    // The guide is for every session; a pack's SKILL.md only for the sessions working on its scripts (the gateway's skill scope).
    ctx.inject(['skills', 'adgGateway'], scoped => {
      let disposers: Array<() => void> = []
      const register = async () => {
        await scripts.ready
        for (const dispose of disposers.splice(0)) dispose()
        const guide = parseSkill(await readFile(GUIDE, 'utf8'), 'script-analysis')
        if (guide !== undefined) disposers.push(scoped.adgGateway.generalSkill({ ...guide, source: 'bundled' }, () => scoped.skills.register({ ...guide, source: 'bundled' })))
        const { scripts: inLibrary } = library.list()
        for (const pack of library.packs()) {
          // A pack from the 技能库: the hub registers its SKILL.md (as the skill it downloaded).
          if (pack.skill === undefined || pack.hub === true) continue
          const skill = parseSkill(pack.skill, pack.manifest.id)
          if (skill === undefined) {
            log.warn(`pack ${pack.manifest.id}: SKILL.md has no usable frontmatter; not registered as a skill`)
            continue
          }
          const owner = {
            scripts: [pack.manifest.id, ...inLibrary.filter(s => s.packId === pack.manifest.id).map(s => s.id)],
            ...(pack.manifest.game?.name === undefined ? {} : { games: [pack.manifest.game.name] }),
          }
          try {
            disposers.push(scoped.adgGateway.skillScope.register({ ...skill, source: pack.builtin ? 'bundled' : 'custom', path: join(pack.dir, SKILL_FILE), resourceBase: { kind: 'directory', path: pack.dir }, owner, kind: 'script-pack', pack: pack.manifest.id, ...(library.isOwnPack(pack.manifest.id) ? { ownPack: true } : {}) }))
          } catch (error) {
            log.warn(`pack ${pack.manifest.id}: skill not registered: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      void register()
      scoped.effect(() => library.onPacksChanged(() => void register()), 'adg-analyzer pack skills')
      scoped.effect(() => () => { for (const dispose of disposers.splice(0)) dispose() }, 'adg-analyzer skills')
    })

    // ── tools ──
    const approve = async (exec: ToolRunContext, reason: string) => {
      const approval = ctx.get('approval')
      if (approval === undefined || exec.agent === undefined) throw new Error('这个操作需要用户批准，但当前没有可用的审批渠道')
      const outcome = await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, reason, signal: exec.signal })
      if (outcome !== 'allowed-once') throw new Error(outcome === 'rejected' ? '用户拒绝了这个操作' : `没有得到用户批准（${outcome}）`)
    }
    ctx.inject(['adgGateway'], gateway => gateway.adgGateway.agentPart('adg-analyzer tools', agent => {
      const registered: Array<() => void> = []
      // 设置 → 权限 decides per area (the gateway's guardTool).
      for (const tool of analyzerTools({ library, drafts, approve, ready: scripts.ready, changed, use, android })) registered.push(agent.tools.register({ ...tool, execute: async (args, exec) => { await ctx.get('adgGateway')?.guardTool(exec); return tool.execute(args, exec) } }))
      return () => { for (const dispose of registered) dispose() }
    }))

    // ── capability ──
    ctx.inject(['adgGateway'], scoped => {
      scoped.adgGateway.register({
        id: PACKS_CAPABILITY,
        version: 1,
        methods: {
          'packs/drafts': async params => {
            await scripts.ready
            const p = params as RequestParams<'packs/drafts'>
            const items = (await drafts.list()).filter(d => p.scriptId === undefined || d.scriptId === p.scriptId)
            return { items: await Promise.all(items.map(d => describe(d))) }
          },
          'packs/accept': async params => {
            await scripts.ready
            const { packId } = params as RequestParams<'packs/accept'>
            const { dir, meta } = await drafts.accept(packId)
            await use(packId, meta.scriptId)
            changed(packId)
            return { packId, dir }
          },
          'packs/reject': async params => {
            const { packId } = params as RequestParams<'packs/reject'>
            await drafts.reject(packId)
            changed(packId)
            return {}
          },
          'packs/history': async params => {
            await scripts.ready
            const { packId } = params as RequestParams<'packs/history'>
            const tasksOf = (manifest: string) => { try { return parseManifest(manifest).tasks.map(t => ({ id: t.id, title: t.title })) } catch { return [] } }
            const items: PackVersion[] = (await drafts.history(packId)).map(v => ({ id: v.id, at: v.at, tasks: tasksOf(v.manifest) }))
            // A user pack used instead of a built-in one: the built-in one is the way back when nothing else is.
            const over = library.pack(packId)?.over
            if (over !== undefined) items.push({ id: BUILTIN_PACK_VERSION, builtin: true, tasks: over.manifest.tasks.map(t => ({ id: t.id, title: t.title })) })
            return { items }
          },
          'packs/restore': async params => {
            await scripts.ready
            const { packId, version } = params as RequestParams<'packs/restore'>
            if (version === BUILTIN_PACK_VERSION) {
              if (library.pack(packId)?.over === undefined) throw new Error(`${packId} 没有官方的脚本包可以恢复`)
              await drafts.discard(packId)
            } else {
              await drafts.restore(packId, version)
            }
            // The scripts using it take the pack as it now is (its tasks, what it needs installed).
            await library.reloadPacks()
            for (const script of library.list().scripts) if (script.packId === packId) await use(packId, script.id)
            changed(packId)
            return {}
          },
        },
      })
    })

    const describe = async (draft: StoredDraft): Promise<PackDraft> => {
      const current = library.pack(draft.packId)
      let tasks: { id: string; title: string }[] = []
      try { tasks = parseManifest(draft.manifest).tasks.map(t => ({ id: t.id, title: t.title })) } catch { /* shown as invalid in the UI */ }
      const currentManifest = current === undefined ? undefined : await readFile(join(current.dir, MANIFEST_FILE), 'utf8').catch(() => undefined)
      return {
        packId: draft.packId, scriptId: draft.scriptId, proposedAt: draft.proposedAt, summary: draft.summary,
        ...(draft.docs === undefined ? {} : { docs: draft.docs.map(d => ({ ...d })) }),
        ...(draft.noDocs === undefined ? {} : { noDocs: draft.noDocs }),
        manifest: draft.manifest, skill: draft.skill, tasks,
        ...(draft.sessionId === undefined ? {} : { sessionId: draft.sessionId }),
        ...(current === undefined || currentManifest === undefined ? {} : { current: { manifest: currentManifest, builtin: current.builtin, ...(current.skill === undefined ? {} : { skill: current.skill }) } }),
      }
    }
  }
}

interface ToolDeps {
  readonly library: import('@adg/script-registry').ScriptLibrary
  readonly drafts: DraftStore
  readonly approve: (exec: ToolRunContext, reason: string) => Promise<void>
  readonly ready: Promise<void>
  readonly changed: (packId?: string) => void
  /** Make a saved pack its script's (reload the packs, attach it). @returns why it could not, if so. */
  readonly use: (packId: string, scriptId: string) => Promise<string | undefined>
  /** The game's app in the emulator for a pack with emulator tasks (see the constructor). */
  readonly android?: (scriptId: string, manifest: ScriptManifest) => Promise<AndroidCheck | undefined>
}

/** What pack_propose found of the game in the emulator. */
export interface AndroidCheck {
  readonly device?: string
  readonly candidates?: ReadonlyArray<{ package: string; label?: string; client?: string; reason: string }>
  /** Saved as the script's package (the user's build, not the pack's). */
  readonly saved_for_script?: string
  /** The script's package saved before. */
  readonly script_has?: string
  readonly note?: string
}

/**
 * What a rewritten pack lost of the one it replaces that the platform acts
 * on: the 日常 / 周常 the game page ticks off (routines), and that the script
 * starts the game itself (without it the platform starts it too, first).
 */
export function rewriteIssues(previous: ScriptManifest | undefined, manifest: ScriptManifest, text: string): string[] {
  const issues: string[] = []
  const lost = (previous?.routines ?? []).filter(r => !manifest.routines.some(n => n.id === r.id))
  if (lost.length > 0) issues.push(`原来的脚本包有日常周常（routines）：${lost.map(r => `${r.name}（${r.id}）`).join('、')}，新的里没有。游戏页靠它们自动勾选，照原样保留（log 换成运行日志里真实的原文更好）`)
  const selfLaunch = previous?.game?.selfLaunch
  // Written out as never on purpose is a decision, not a loss.
  if (selfLaunch !== undefined && selfLaunch !== 'never' && (manifest.game?.selfLaunch ?? 'never') === 'never' && !/^\s*selfLaunch\s*:/m.test(text)) {
    issues.push(`原来的脚本包写着脚本自己会启动游戏（game.selfLaunch: ${typeof selfLaunch === 'string' ? selfLaunch : JSON.stringify(selfLaunch)}），新的里没有了：平台会在脚本之前再启动一次游戏。照原样保留 game 一节；确实要平台来启动时明写 selfLaunch: never，并在 summary 里说明依据`)
  }
  return issues
}

/** What the agent does next about the package, after pack_propose. */
export function androidNext(manifest: ScriptManifest, check: AndroidCheck | undefined): string {
  if (check === undefined) return ''
  const own = manifest.game?.android?.package
  const list = (check.candidates ?? []).map(c => `${c.label ?? c.package}${c.client === undefined ? '' : `（${c.client}）`} ${c.package}`).join('、')
  const parts: string[] = []
  if (own === undefined) {
    parts.push(list === ''
      ? `这个脚本有模拟器任务，但 game.android.package 没写：${check.note ?? '模拟器里没找到这个游戏'}。查到包名后写进 game.android.package（写官服的），再 pack_propose 一次`
      : `这个脚本有模拟器任务，但 game.android.package 没写：模拟器里装的是 ${list}。把官服的包名写进 game.android.package（只装了渠道服时写它本身），再 pack_propose 一次`)
  }
  if (check.saved_for_script !== undefined) parts.push(`已把模拟器里装的 ${check.saved_for_script} 存为这个脚本的游戏包名（脚本页「启动游戏」里能看到），告诉用户`)
  else if ((check.candidates?.length ?? 0) > 1 && check.script_has === undefined) parts.push(`模拟器里装了好几个版本（${list}）：问用户玩哪个，用 game_path_set 的 android_package 存给这个脚本`)
  return parts.length === 0 ? '' : `${parts.join('；')}。`
}

function analyzerTools(deps: ToolDeps): ToolDefinition[] {
  const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as never
  const parse = <T,>(schema: z.ZodType<T>, args: unknown): T => {
    const parsed = schema.safeParse(args)
    if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
    return parsed.data
  }
  const tool = (spec: { name: string; description: string; properties: Record<string, JsonSchemaNode>; required: string[]; kind: 'read' | 'execute' | 'edit'; title: (a: Record<string, unknown>) => string; timeoutMs?: number; execute: (args: unknown, exec: ToolRunContext) => Promise<unknown> }): ToolDefinition => ({
    name: spec.name,
    description: spec.description,
    parameters: { type: 'object', properties: spec.properties, required: spec.required, additionalProperties: false },
    output: { schema: {}, render: (_a, value): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    timeoutMs: spec.timeoutMs ?? 120_000,
    isConcurrencySafe: () => spec.kind === 'read',
    execute: async (args, exec) => { await deps.ready; return json(await spec.execute(args, exec)) },
    presentCall: args => ({ card: 'generic', title: spec.title((args ?? {}) as Record<string, unknown>), kind: spec.kind }),
  })
  const id = { type: 'string', description: '脚本库里的脚本 id。' } as const

  return [
    tool({
      name: 'script_analyze',
      description: '分析脚本库里的一个脚本目录（只读）：目录结构、项目自带的文档（docs：README、使用说明、更新日志、帮助）和文档网址（docLinks：仓库、Wiki、文档站）、MaaFramework 的 interface.json、配置文件、日志样本、建议的适配家族，以及它现有的脚本包。写脚本包前先调用；按 script-analysis 技能的步骤进行：先读文档，再看代码。',
      properties: { id },
      required: ['id'],
      kind: 'read',
      title: a => `分析脚本：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId }), args)
        const script = deps.library.get(a.id)
        if (script.dir === undefined) throw new Error(`${script.name} 还没有安装`)
        const report = await analyzeDir(script.dir)
        const pack = deps.library.packOf(a.id)
        const manifest = pack === undefined ? undefined : await readFile(join(pack.dir, MANIFEST_FILE), 'utf8').catch(() => undefined)
        // Where its documentation is online: the repository it updates from (README, Wiki), and the pages its README links.
        const repo = script.channels.github?.repo
        const online = [...(repo === undefined ? [] : [`https://github.com/${repo}`, `https://github.com/${repo}/wiki`]), ...report.docLinks]
        // What it offers agents beyond tasks: its MCP servers (its own config files) and the skills it ships.
        const found = await discoverMcp(script.dir)
        const servers = mcpEndpoints(script.dir, found, undefined, false)
        const skills = await discoverSkills(script.dir).catch(() => [])
        return {
          script: { id: script.id, name: script.name, source: script.source, family: script.family },
          ...report,
          docLinks: [...new Set(online)],
          mcp: servers.length === 0 ? null : {
            servers: servers.map(e => ({ name: e.name, file: e.file, server: e.server, transport: e.transport, ...(e.transport === 'stdio' ? { command: e.command, args: e.args } : { url: e.url }), ...(e.problem === undefined ? {} : { problem: e.problem }) })),
            todo: '这个脚本有 MCP 服务：脚本包要写 mcp 一节（servers 用 from 指向它的配置文件；用 script_mcp_tools 连上看看工具后写 usage 和 tools），SKILL.md 里写一节「MCP」说明什么时候用 MCP、什么时候用 script_run（见 script-analysis 技能「MCP」一节）',
          },
          skills: skills.length === 0 ? null : {
            items: skills.map(k => ({ name: k.name, description: k.description, path: k.path, ...(k.problem === undefined ? {} : { problem: k.problem }) })),
            todo: '这个脚本自带技能：软件找到就自动放进技能库（归到这个脚本），读一读它们，SKILL.md 里提一句，不要重写成另一个技能；script_skills 里还没放进去的用 script_skills_import 放',
          },
          readFirst: '先读文档（docs 里的文件、readme、docLinks 里的网页），再结合代码和配置核对、补全；只有完全找不到文档时才直接从代码分析。',
          currentPack: pack === undefined ? null : { id: pack.manifest.id, builtin: pack.builtin, manifest, skill: pack.skill },
        }
      },
    }),
    tool({
      name: 'script_help',
      description: '运行脚本程序的帮助参数（默认 --help），拿到它自己说明的命令和任务。最多运行 20 秒后结束。还没有脚本包的脚本会先请用户确认，因为这会启动一个没见过的程序；已经有脚本包（用户在用它跑任务）的直接运行。.bat / .cmd / .ps1 启动器多半不认 --help、会直接开始跑任务：先用读文件工具看它里面调用的真正程序和参数（例如 runtime\\python.exe main.py），再用 exe 和 args 直接问那个程序。',
      properties: {
        id,
        exe: { type: 'string', description: '要运行的程序（相对脚本目录），例如 runtime\\node.exe 或 python\\python.exe；省略时用脚本包的启动程序，或找到的第一个程序（.exe 优先于 .bat）。' },
        args: { type: 'array', items: { type: 'string' }, description: '参数，默认 ["--help"]；也可以是 ["-h"]、["-l"]、["--list-workflows"]；exe 是解释器时先写入口文件，例如 ["main.py", "--help"]。' },
      },
      required: ['id'],
      kind: 'execute',
      timeoutMs: 60_000,
      title: a => `查看帮助：${String(a['id'] ?? '')} ${Array.isArray(a['args']) ? a['args'].join(' ') : '--help'}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ id: ScriptId, exe: z.string().min(1).max(300).nullish(), args: z.array(z.string().max(100)).max(8).nullish() }), args)
        const script = deps.library.get(a.id)
        if (script.dir === undefined) throw new Error(`${script.name} 还没有安装`)
        const pack = deps.library.packOf(a.id)
        // A program before a .bat / .cmd / .ps1: a launcher seldom knows --help and starts the job instead.
        const found = script.probe?.executables ?? []
        const exe = a.exe ?? pack?.manifest.launch?.exe ?? found.find(e => !isScriptLauncher(e)) ?? found[0]
        if (exe === undefined) throw new Error('没有找到可执行文件，请用 exe 参数指定')
        if (exe.split(/[\\/]/).includes('..') || /^([A-Za-z]:|[\\/])/.test(exe)) throw new Error('exe 必须是脚本目录里的相对路径')
        const helpArgs = a.args ?? ['--help']
        const launcher = isScriptLauncher(exe) ? `；${exe} 是批处理启动器，它可能不认这些参数、直接开始跑任务` : ''
        // First contact asks: a program never run here. One with a pack (its tasks already run) does not: 优化脚本 and the check after an update use it unattended.
        if (pack === undefined) await deps.approve(exec, `为了分析 ${script.name}，运行 ${exe} ${helpArgs.join(' ')}（最多 20 秒，只看它的帮助输出${launcher}）`)
        return runHelp(join(script.dir, exe), helpArgs, script.dir)
      },
    }),
    tool({
      name: 'script_changelog',
      description: '读一个脚本这几个版本的更新日志：GitHub 上每个发布版的说明、Mirror酱 最新版的说明，以及脚本目录里的 CHANGELOG / 更新日志文件。脚本更新后检查脚本包时先调用；from 默认是脚本包写成时的版本，to 默认是现在的版本。',
      properties: {
        id,
        from: { type: 'string', description: '从哪个版本之后（不含）；省略为脚本包写成时的版本。' },
        to: { type: 'string', description: '到哪个版本（含）；省略为现在的版本。' },
      },
      required: ['id'],
      kind: 'read',
      title: a => `读更新日志：${String(a['id'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ id: ScriptId, from: z.string().max(60).nullish(), to: z.string().max(60).nullish() }), args)
        return deps.library.changelog(a.id, { from: a.from ?? undefined, to: a.to ?? undefined, signal: exec.signal })
      },
    }),
    tool({
      name: 'pack_reviewed',
      description: '脚本更新后检查过脚本包、确认不用改时调用：记下脚本包已经对照现在的版本检查过，不再提醒。要改就用 pack_propose 保存，保存时会自动记下，不用调用这个。',
      properties: {
        id,
        reason: { type: 'string', description: '为什么不用改（会告诉用户），例如「这几个版本只修了识别问题，任务、配置和日志都没变」。' },
      },
      required: ['id', 'reason'],
      kind: 'edit',
      title: a => `脚本包不用改：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, reason: z.string().min(4).max(1000) }), args)
        const info = await deps.library.packReviewed(a.id)
        return { ok: true, version: info.localVersion?.version ?? info.current, reason: a.reason }
      },
    }),
    tool({
      name: 'pack_propose',
      description: '保存脚本包（adg.script.yaml 和 SKILL.md），直接生效，不用用户再确认：新写一份，或者用原来的 id 改已有的一份（官方的、用户确认过的都可以；被替换的那一版留在历史里）。会按 schema 校验，并检查 manifest 里给用户看的使用说明（guide、任务和参数的 description、临时修改的 note）：缺了或混进了给 agent 的内容（工具名、脚本包字段、占位符、核验依据、待确认）都会失败并返回具体位置，脚本包保持原样，修正后重新提交；通过后这个脚本马上用新的脚本包，之后的 script_run、script_tasks 都按它来。不会修改脚本本身。',
      properties: {
        pack_id: { type: 'string', description: '脚本包 id（与 manifest 里的 id 相同；改进已有脚本包时用原 id）。' },
        script_id: { type: 'string', description: '这个包描述的脚本库里的脚本 id。' },
        manifest: { type: 'string', description: 'adg.script.yaml 的完整内容，包括 guide（给用户看的使用说明，脚本页显示）。' },
        skill: { type: 'string', description: 'SKILL.md 的完整内容（以 name / description frontmatter 开头）：只给 agent 看的备注——用户说法怎么对应任务、操作要点、核验依据、限制、待确认。' },
        summary: { type: 'string', description: '给用户看的一段话：做了什么、依据是什么、哪些还待确认。' },
        docs: {
          type: 'array',
          description: '写这份脚本包读过的项目文档（先读文档再看代码）：每项写出处（脚本目录里的相对路径或网址）和从中得到了什么。',
          items: { type: 'object', properties: { source: { type: 'string' }, used: { type: 'string' } }, required: ['source', 'used'], additionalProperties: false },
        },
        no_docs: { type: 'string', description: '确实找不到任何文档（目录、仓库、Wiki、文档站都没有）才填：说明找过哪些地方。填了它 docs 可以为空。' },
      },
      required: ['pack_id', 'script_id', 'manifest', 'skill', 'summary', 'docs'],
      kind: 'edit',
      title: a => `保存脚本包：${String(a['pack_id'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({
          pack_id: ScriptId, script_id: ScriptId, manifest: z.string().min(10).max(200_000), skill: z.string().min(10).max(200_000), summary: z.string().min(1).max(4000),
          docs: z.array(z.object({ source: z.string().min(1).max(500), used: z.string().min(1).max(1000) })).max(40).nullish(),
          no_docs: z.string().max(1000).nullish(),
        }), args)
        const docs = a.docs ?? []
        // Documentation first (script-analysis): a draft says what it was read from, or where documentation was looked for.
        if (docs.length === 0 && (a.no_docs ?? '').trim().length < 10) {
          throw new Error('先读项目的文档再写脚本包：docs 里写出读过的文档（出处和得到了什么）；确实找不到文档时用 no_docs 说明找过哪些地方（脚本目录、仓库 README、Wiki、文档站）')
        }
        deps.library.get(a.script_id) // must exist
        // The guide is for the user (the 脚本 page shows it); the agent's own notes go in SKILL.md.
        const manifest = parseManifest(a.manifest, `${a.pack_id}/${MANIFEST_FILE}`)
        const issues = guideIssues(manifest)
        // Keys the schema does not know are dropped without a word: say where they are.
        const strays = strayKeys(a.manifest)
        if (strays.length > 0) issues.push(`这些不是脚本包的字段，保存时会被丢掉：${strays.join('、')}（常见问题写在 guide.troubleshooting 下；日常周常的日志写 routines[].log）`)
        // Log patterns that parse but cannot be meant (every line an error, no line a 日常).
        issues.push(...patternIssues(manifest))
        // A rewrite keeps what the old pack said that the platform acts on.
        let previous
        try { previous = deps.library.pack(a.pack_id)?.manifest } catch { previous = undefined }
        issues.push(...rewriteIssues(previous, manifest, a.manifest))
        // A script with MCP servers gets a pack that says how to use them (or why not).
        const dir = deps.library.get(a.script_id).dir
        if (manifest.mcp === undefined && dir !== undefined && (await discoverMcp(dir)).some(e => e.disabled !== true)) {
          issues.push('这个脚本目录里有 MCP 配置：manifest 要写 mcp 一节——servers（用 from 指向脚本的配置文件）、usage（什么时候用 MCP、怎么用）和 tools（主要工具的用途）；确实用不了就写 mcp: { servers: [], note: 为什么 }。SKILL.md 里也写一节「MCP」')
        }
        if (issues.length > 0) throw new Error(`脚本包还要改（使用说明按 script-analysis 技能「使用说明」一节）：\n- ${issues.join('\n- ')}`)
        const saved = await deps.drafts.save({
          packId: a.pack_id, scriptId: a.script_id, proposedAt: Date.now(), summary: a.summary,
          ...(docs.length === 0 ? {} : { docs }),
          ...(docs.length > 0 || a.no_docs == null ? {} : { noDocs: a.no_docs.trim() }),
          ...(exec.agent === undefined ? {} : { sessionId: exec.agent.session.id }),
        }, a.manifest, a.skill)
        const problem = await deps.use(a.pack_id, a.script_id)
        deps.changed(a.pack_id)
        // Emulator tasks: which app in the emulator is the game (the platform starts and closes it, the game page shows its icon).
        const android = problem === undefined ? await deps.android?.(a.script_id, manifest).catch(() => undefined) : undefined
        return {
          ok: true, pack_id: a.pack_id, tasks: saved.tasks, in_use: problem === undefined, replaced: saved.replaced,
          ...(problem === undefined ? {} : { problem }),
          ...(android === undefined ? {} : { android }),
          next: problem === undefined
            ? `脚本包已经保存并生效${saved.replaced ? '（之前的版本留在历史里）' : ''}，不用用户确认。${androidNext(manifest, android)}回复里告诉用户改了什么、依据了哪些文档、哪些还待确认。`
            : `脚本包已经保存，但没能接到脚本 ${a.script_id} 上：${problem}。把这个原因告诉用户。`,
        }
      },
    }),
  ]
}

function runHelp(file: string, args: readonly string[], cwd: string): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  return new Promise(resolve => {
    // A .bat / .cmd launcher runs through cmd.exe (Node will not spawn one directly).
    const command = launchCommand(file, args, process.platform, process.env['ComSpec'])
    execFile(command.file, [...command.args], { cwd, windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer', windowsVerbatimArguments: command.verbatim }, (error, stdout, stderr) => {
      const raw = Buffer.concat([stdout as Buffer, stderr as Buffer])
      let output = new TextDecoder('utf-8').decode(raw)
      // Chinese Windows consoles often print GBK; prefer it when UTF-8 decoding is mostly replacement characters.
      if ((output.match(/�/g)?.length ?? 0) > 5) output = new TextDecoder('gbk').decode(raw)
      const timedOut = (error as { killed?: boolean } | null)?.killed === true
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null
      resolve({ exitCode: code, output: output.slice(0, 12_000), timedOut })
    })
  })
}

export default AdgAnalyzer
