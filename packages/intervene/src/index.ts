/**
 * @adg/intervene — the agent looking at the screen and acting on it
 * (`ctx.adgIntervene`): the `screen_*` / `window_*` tools for any
 * image-capable model, and interventions — the monitor hands over what L0
 * recovery could not settle; the script is paused, the agent handles it or
 * explains why it cannot. Contributes the `intervene@1` capability.
 *
 * Executors: ADB through `@adg/emulator` for the emulator; a small Windows
 * helper (Win32 calls, compiled once) for the desktop and windows.
 */
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@adg/gateway'
import type {} from '@adg/notify'
import type {} from '@adg/runner'
import { sessionConversations } from '@adg/notify'
import { INTERVENE_CAPABILITY, type Incident, type RequestParams } from '@adg/protocol'
import { z } from 'zod'
import { INTERVENE_ROLE, Interventions, type Outcome } from './interventions.ts'
import { Screens } from './screens.ts'
import { screenTools } from './tools.ts'
import { WinHelper } from './winhelper.ts'

export { Interventions, type Active, type InterventionDeps, type Outcome } from './interventions.ts'
export { Screens, toDevice, type AdbPort, type Frame, type Shot, type TargetKind } from './screens.ts'
export { screenTools, type ScreenToolDeps } from './tools.ts'
export { WinHelper, type WinWindow } from './winhelper.ts'
export { coveredShare, ownedBy, runWindows, toRaise, unseen, type RunOwner, type RunWindow } from './hidden.ts'
export { decodePng, encodePng, fitPng, pngSize, shrink, type Raster } from './png.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    adgIntervene: AdgIntervene
  }
}

const ConfigSchema = z.object({
  /** Intervention records: `<dataDir>/intervene/`. */
  dataDir: z.string().min(1),
  /** Screenshots are shrunk to this long edge for the model. @default 1280 */
  maxEdge: z.number().int().min(320).max(4096).default(1280),
  /** An intervention gives up after this many minutes. @default 15 */
  timeoutMinutes: z.number().int().min(1).max(120).default(15),
})
export type Config = z.input<typeof ConfigSchema>

export class AdgIntervene extends Service {
  static inject = ['adgRunner']
  readonly interventions: Interventions
  readonly ready: Promise<void>
  readonly screens: Screens
  /** Whose windows are a run's: its process tree (while it runs) and its game's executable. */
  readonly runOwner: (runId: string) => Promise<{ pid: number | undefined; processes: string[] }>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'adgIntervene')
    const spec = ConfigSchema.parse(config)
    const log = ctx.logger('adg-intervene')
    const runner = ctx.adgRunner.runner
    // The compiled desktop helper is kept with the plugin's data, so it is built once.
    const helper = new WinHelper({ cacheDir: join(spec.dataDir, 'intervene', 'bin') })
    ctx.effect(() => () => helper.dispose(), 'adg-intervene helper')

    const screens = this.screens = new Screens({ adb: () => ctx.get('adgEmulators'), win: helper, maxEdge: () => spec.maxEdge })
    const ownerOf = this.runOwner = async runId => {
      let pid: number | undefined
      try { pid = runner.processId(runId) } catch { pid = undefined }
      let scriptId: string | undefined
      try { scriptId = runner.get(runId).scriptId } catch { scriptId = undefined }
      return { pid, processes: scriptId === undefined ? [] : await runner.gameProcesses(scriptId) }
    }

    /** Whether a model accepts images. */
    const sees = async (provider: string, model: string, signal?: AbortSignal): Promise<boolean> => {
      const llm = ctx.get('llm')
      if (llm === undefined) return true
      const info = await llm.resolveModelInfo(provider, model, signal)
      return info.inputModalities?.includes('image') === true
    }

    const interventions = new Interventions({
      runner,
      suspend: (pid, resume) => helper.call<number>('suspend', { pid, resume }),
      conversations: () => {
        const sessions = ctx.get('sessionController')
        return sessions === undefined ? undefined : sessionConversations(sessions, () => ctx.get('adgGateway')?.workspaceDir(), (id, f) => ctx.get('adgGateway')?.skillScope.setFocus(id, f) ?? Promise.resolve(), () => ctx.get('adgGateway'))
      },
      visionProblem: async () => {
        // 干预 is handed the incident's screenshot (its own model, else the default); its sub-agents take the next ones.
        const gateway = ctx.get('adgGateway')
        const own = gateway?.agentModel(INTERVENE_ROLE.id)
        const lead = own ?? ctx.get('agentDefaultModel')?.currentSelection()
        if (lead === undefined) return undefined
        const fix = '在「设置 → 模型」换成能看图的（例如 Claude、GPT-4o、Gemini、通义 VL）'
        if (!(await sees(lead.provider, lead.model))) return `${own === undefined ? '默认模型' : '「干预助手」的模型'} ${lead.model} 不能看图片，agent 没法查看截图；${fix}`
        const sub = gateway?.subAgentModel(INTERVENE_ROLE.id)
        if (sub !== undefined && !(await sees(sub.provider, sub.model))) return `「干预助手」的子 agent 用的 ${sub.model} 不能看图片，没法截图看画面；${fix}`
        return undefined
      },
      revealWindows: async runId => process.platform === 'win32' ? (await screens.reveal(await ownerOf(runId))).windows : [],
      describeTargets: run => {
        const parts = run.resources.flatMap(r => r.startsWith('adb:') ? [`模拟器 ${r.slice(4)}（target=emulator）`] : r === 'desktop' ? ['桌面（target=desktop；用 window_list 找到游戏窗口后也可以 target=window 只截这个窗口）'] : [])
        return parts.length > 0 ? parts.join('；') : '没有（这个任务不用模拟器也不用桌面，只能截图查看、更新或重新运行脚本）'
      },
      parentOf: sessionId => ctx.get('adgGateway')?.parentSession(sessionId),
      onChange: item => ctx.get('adgGateway')?.broadcast('intervene/changed', item),
      settle: async (incidentId, action) => {
        // The monitor depends on this plugin, so it is looked up by name, not imported.
        const monitor = (ctx.get('adgMonitor' as never) as { monitor?: { act(id: string, action: 'retry' | 'resume' | 'resolve', who: { by: 'agent'; name: string }): Promise<unknown> } } | undefined)?.monitor
        if (monitor === undefined) return false
        await monitor.act(incidentId, action, { by: 'agent', name: 'agent' })
        return true
      },
      dataDir: spec.dataDir,
      timeoutMs: spec.timeoutMinutes * 60_000,
      log: { info: m => log.info(m), warn: m => log.warn(m) },
    })
    this.interventions = interventions
    this.ready = interventions.load()

    ctx.inject(['adgGateway'], gateway => gateway.adgGateway.agentPart('adg-intervene tools', agent => {
      const registered: Array<() => void> = []
      const tools = screenTools({
        screens,
        interventions,
        locks: runner.locks,
        saveImage: async png => {
          const attachments = ctx.get('attachments')
          if (attachments === undefined) throw new Error('没有图片存储服务，无法把截图交给模型')
          return { ...(await attachments.saveImage({ data: png, mediaType: 'image/png', name: 'screen.png' })) } as unknown as Record<string, unknown>
        },
        checkVision: async exec => {
          const routed = exec.agent?.session.requestHeader()?.config
          const provider = routed?.provider ?? exec.agent?.options.provider
          const model = routed?.model ?? exec.agent?.options.model
          if (provider === undefined || model === undefined) return
          if (!(await sees(provider, model, exec.signal))) throw new Error(`当前模型 ${model} 不能看图片：在输入框旁边换一个能看图的模型（例如 Claude、GPT-4o、Gemini）再试`)
        },
        approve: async (exec, reason) => {
          const approval = ctx.get('approval')
          if (approval === undefined || exec.agent === undefined) return false
          return (await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, reason, signal: exec.signal })) === 'allowed-once'
        },
        sendToSession: async (session, title, png) => {
          // A sub-agent's picture goes where its parent is talking.
          const sessionId = gateway.adgGateway.parentSession(session) ?? session
          const notify = ctx.get('adgNotify')
          if (notify === undefined) return false
          return notify.sendToSession(sessionId, { id: `shot:${Date.now()}`, scope: 'intervene', title: `截图：${title}`, text: new Date().toLocaleString('zh-CN', { hour12: false }), severity: 'info', image: png })
        },
      })
      // 设置 → 权限 decides per area (the gateway's guardTool).
      for (const tool of tools) registered.push(agent.tools.register({ ...tool, execute: async (args, exec) => { await ctx.get('adgGateway')?.guardTool(exec); return tool.execute(args, exec) } }))
      return () => { for (const dispose of registered) dispose() }
    }))

    ctx.inject(['adgGateway'], scoped => {
      scoped.effect(() => scoped.adgGateway.role(INTERVENE_ROLE), 'adg-intervene role')
      // The agent's questions while it handles an incident are answered at once: nobody may be there.
      scoped.adgGateway.addQuestionAnswerer({
        active: sessionId => interventions.forSession(sessionId) !== undefined,
        asked: request => {
          const answers = interventions.unattended(request.sessionId, request.questions)
          if (answers !== undefined) scoped.adgGateway.respondQuestion(request.questionId, answers)
        },
        resolved: () => {},
      })
      scoped.adgGateway.register({
        id: INTERVENE_CAPABILITY,
        version: 1,
        methods: {
          'intervene/list': async params => { await this.ready; return { items: interventions.list((params as RequestParams<'intervene/list'>).limit ?? 30) } },
          'intervene/takeover': async params => { await this.ready; return interventions.takeover((params as RequestParams<'intervene/takeover'>).id) },
          'intervene/release': async params => {
            await this.ready
            const p = params as RequestParams<'intervene/release'>
            return interventions.release(p.id, p.then)
          },
        },
      })
    })
  }

  /**
   * The screen for an incident of a run, with the run's windows brought in
   * front first when one is out of sight (an error box behind another window):
   * with several monitors, the one its window is on (`area` says which).
   * @throws Error off Windows or when the desktop cannot be captured.
   */
  captureDesktop(runId: string): Promise<{ png: Buffer; raised: string[]; hidden: string[]; area: string }> {
    return this.runOwner(runId).then(owner => this.screens.captureFor(owner))
  }

  /** The monitor hands over an incident. Never throws. */
  async handle(incident: Incident, mode: 'diagnose' | 'act', screenshot: Buffer | undefined, related: readonly Incident[] = []): Promise<Outcome> {
    await this.ready
    return this.interventions.handle(incident, mode, screenshot, related)
  }

  countToday(): number {
    return this.interventions.countToday()
  }

  cancel(incidentId: string, why: string, summary?: string): void {
    this.interventions.cancel(incidentId, why, summary)
  }

  /** The latest screenshot the screen tools took in a session. */
  lastShot(sessionId: string): Buffer | undefined {
    return this.interventions.lastShot(sessionId)
  }

  resumeRun(runId: string): Promise<boolean> {
    return this.interventions.resumeRun(runId)
  }

  /** How long interventions have held the run paused, for the monitor's stall and overtime clocks. */
  heldPaused(runId: string): { ms: number; now: boolean } {
    return this.interventions.heldPaused(runId)
  }
}

export default AdgIntervene
