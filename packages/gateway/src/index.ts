/**
 * @adg/gateway — Cordis host plugin serving the custom UI protocol.
 *
 * Mounted by `@adg/bundle` next to the upstream host services. It is
 * the only code that touches dsh internals: it calls `ctx.sessionController`,
 * answers the `approval/request` and `user-questions/request` waterfalls, forwards `api-session/*` list
 * events, and exposes everything as protocol v1 over one WebSocket.
 *
 * Other plugins extend the protocol with `ctx.adgGateway.register()`; the
 * registration is an effect on the caller's fiber, so unloading that plugin
 * removes its capability and methods.
 */
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { WebSocket } from 'ws'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials/types'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { credentialsCapability } from './credentials.ts'
import { addRouteDefaults, declaredMaxTokens, modelRoute, providersCapability, type ModelRoute } from './providers.ts'
import { aboutCapability, pluginVersion } from './about.ts'
import { ErrorLog } from './error-log.ts'
import { readImageFile } from './image-file.ts'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import { AGENTS_CAPABILITY, APP_FILES_RULE, areaOf, COMPACTION_CAPABILITY, UI_STATE_CAPABILITY, decisionOf, grantsIn, threadsBetween, ErrorCode, INSTANCES_CAPABILITY, MAIN_AGENT_NAME, MEMORY_CAPABILITY, PERMISSIONS_CAPABILITY, PERSONA_CAPABILITY, QUESTIONS_CAPABILITY, RpcError, SKILLS_CAPABILITY, USAGE_CAPABILITY, timetableText, type AgentReminder, type Capability, type AreaPolicy, type PipelineSchedule, type ModelSelection, type NotificationMethod, type NotificationParams, type QuestionAnswerItem, type RequestParams, type SessionEvent, type SkillInfo } from '@adg/protocol'
import { ApprovalBroker, type ApprovalAnswerer } from './approvals.ts'
import { importedSkills, importSkill, importUnchanged, removeSkill, saveSkill, skillSaveTool, userSkills, type ImportedSkill, type SkillImport, type SkillSaveDeps } from './skill-save.ts'
import { invokedSkills, SkillScope, type ScopedSkillInput, type SkillOwner } from './skill-scope.ts'
import { skillFocusTool } from './skill-focus-tool.ts'
import { IDENTITY_PROMPT, PersonaStore, personaOf, personaPrompt, voicedPrompt } from './persona.ts'
import { LiveModeUsage, UsageLedger, UsagePriceStore } from './usage.ts'
import { timeFacts, timeMessage, timeNote, type TimedEvent } from './time-context.ts'
import { compactSession } from './compact.ts'
import { CompactionStore, type OutputLimit } from './compaction-settings.ts'
import { UiStateStore } from './ui-state.ts'
import { MemoryStore, memoryTools } from './memory.ts'
import { MemoryViews, type ViewAgent, type ViewSession } from './memory-view.ts'
import { AutoMemory } from './memory-auto.ts'
import { historyTools } from './history.ts'
import { historyExportTool, type ExportPart } from './history-export.ts'
import { HeldChanges, heldNote, pendingChangesTool } from './changes.ts'
import { eventText } from './low-context.ts'
import { RecallLog, recallFor, recallMessage, recallText, saidByUser } from './recall.ts'
import { SUMMARIES_FILE, summariesReader } from './low-context.ts'
import { convertRecords } from './convert.ts'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { QuestionBroker, type QuestionAnswerer } from './questions.ts'
import { builtinCapabilities, toContext, toQueue, toSessionItem, toSessionModel } from './builtin.ts'
import { resumeAfterError, TakenInput, type InboxMessage, type ResumableAgent } from './queue.ts'
import { AgentHomes, HandOffs } from './homes.ts'
import { remindersOf, type ScheduleService } from './reminders.ts'
import { LastReplies } from './last-reply.ts'
import { CUA_TOOLS, handsOn, HANDS_ON_REFUSAL, hiddenTools, SessionRoles, shownSections, subAgentSpec, teamPrompt, type RoleSpec } from './roles.ts'
import { AgentModels, type AgentModelTarget } from './agent-models.ts'
import { ModelFallback, type FallbackAgent } from './model-fallback.ts'
import { Peer } from './peer.ts'
import { pickPath } from './pick.ts'
import { Permissions, PRESET } from './permissions.ts'
import { REFUSAL_RULE, RefusalBrake, type RefusalKind } from './refusals.ts'
import { CapabilityRegistry, type CapabilityRegistration } from './registry.ts'
import { createSockets, MOUNT, serveMounted, startServer, type Sockets } from './server.ts'
import { copyLabel, Instances } from './instances.ts'
import { AGENT_PRESET, AgentParts, OwnSessions, type AgentPart } from './shared.ts'
import { NewInput, type InputWatch, type WaitingCall } from './new-input.ts'

export type { CapabilityRegistration, MethodContext, MethodHandler } from './registry.ts'
export type { ApprovalAnswerer, ApprovalOutcome } from './approvals.ts'
export type { QuestionAnswerer } from './questions.ts'
export { convertRecord, convertRecords } from './convert.ts'
export { Permissions, PRESET } from './permissions.ts'
export { LIMIT as REFUSAL_LIMIT, REFUSAL_RULE, RefusalBrake } from './refusals.ts'
export { convertEvent, convertLiveFrame, streamFacts } from './convert.ts'
export { SkillScope, type Focus, type ScopedSkillInput, type ScriptRelations, type SkillOwner } from './skill-scope.ts'
export type { ExportPart } from './history-export.ts'
export { importedSkills, importSkill, importUnchanged, userSkills, type ImportedSkill, type SkillImport, type SkillSaveDeps } from './skill-save.ts'
export { AGENT_PRESET, type AgentPart } from './shared.ts'
export { pluginVersion } from './about.ts'
export { NEW_INPUT, type InputWatch, type WaitingCall } from './new-input.ts'
export { SessionRoles, type RoleSpec } from './roles.ts'
export type { ModelRoute } from './providers.ts'
export { AgentModels, type AgentModelsState, type AgentModelTarget } from './agent-models.ts'
export { clashes, copyLabel, Instances, INSTANCES_DIR, type CopyRecord, type Fact } from './instances.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Custom UI protocol gateway and its capability registry. */
    adgGateway: AdgGateway
  }
}

/**
 * The UI the dsh plugin package carries beside its code
 * (scripts/package-plugin.mjs); a checkout and the desktop app have none
 * here (the desktop app names its own).
 */
const BUNDLED_UI = fileURLToPath(new URL('../web/', import.meta.url))

/** Show the UI in the default browser; failing only costs the person a click on the printed address. */
function openInBrowser(url: string, log: { warn(message: string): void }): void {
  const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  execFile(command, args, { windowsHide: true }, error => { if (error !== null) log.warn(`could not open the browser: ${error.message}`) })
}

/** The token kept in the data folder, made the first time; a new random one when there is no folder or it cannot be kept. */
function keptToken(dataDir: string | undefined, log: { warn(message: string): void }): string {
  const fresh = () => randomBytes(18).toString('base64url')
  if (dataDir === undefined) return fresh()
  const file = join(dataDir, 'gateway-token')
  try {
    const saved = readFileSync(file, 'utf8').trim()
    if (/^[\w-]{16,}$/.test(saved)) return saved
  } catch { /* not made yet */ }
  const token = fresh()
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, `${token}\n`)
  } catch (error) {
    log.warn(`the gateway token could not be kept in ${file}; the address changes on every start: ${String(error)}`)
  }
  return token
}

export interface Config {
  /** Listen address; loopback by default. */
  readonly host?: string
  /** Listen port; 0 picks a free port. @default 3290 */
  readonly port?: number
  /**
   * Connection token. Omitted: the one kept in `dataDir` (made the first
   * time), so the address stays the same between starts; without a data
   * folder, a new random one each start. It is printed either way.
   */
  readonly token?: string
  /** Built UI directory to serve at `/`; default: the UI a plugin install carries (`web/` beside `lib/`), if any. */
  readonly staticDir?: string
  /** Open the UI in the default browser once listening (the dsh plugin build: nothing else shows it). @default false */
  readonly openBrowser?: boolean
  /** Extra `host[:port]` authorities accepted beyond loopback. */
  readonly trustedHosts?: readonly string[]
  /** Log protocol violations in handler results. @default false */
  readonly validateResults?: boolean
  /** Settings namespace (Loader entry id) of the pi-ai adapter that serves custom providers. @default 'llm-pi-ai' */
  readonly providersNamespace?: string
  /** Settings namespace of the default-model entry. @default 'agent-default-model' */
  readonly defaultModelNamespace?: string
  /**
   * The working folder of sessions that do not name one (created if missing).
   * Kept apart from the app: dsh's Windows sandbox labels it low-integrity for good.
   */
  readonly workspaceDir?: string
  /** Where the gateway keeps its own state (the permission mode). */
  readonly dataDir?: string
  /** Where the skills the agent saves are kept (this app's data, e.g. `<data>/skills`). Absent: no `skill_save`. */
  readonly skillsDir?: string
  /**
   * The dsh is shared with the person's other work (the plugin in a profile
   * of theirs, such as dsh desktop's): only the sessions this app created are
   * its concern, and what it gives its agents goes into its agent preset
   * (`@adg/gateway/agent`, shared.ts) instead of to every agent. @default false
   */
  readonly shared?: boolean
  /** Where the copies of the app running on this computer keep their heartbeats (instances.ts). @default INSTANCES_DIR */
  readonly instancesDir?: string
  /**
   * Listen on a port of its own (what the desktop app loads). Off: the UI is
   * only under dsh's own web server, at `/adg/`. @default true
   */
  readonly listen?: boolean
  /** How long a conversation is quiet before automatic memory reads it (memory-auto.ts). @default DEFAULT_IDLE_MS */
  readonly memoryIdleMs?: number
}

/** What a skill belongs to, as the 技能 page shows it. */
function ownerInfo(owner: SkillOwner | undefined): Pick<SkillInfo, 'owner'> {
  if (owner === undefined) return {}
  return { owner: { ...(owner.scripts === undefined ? {} : { scripts: [...owner.scripts] }), ...(owner.games === undefined ? {} : { games: [...owner.games] }) } }
}

/**
 * The slice of dsh's web server (dsh-host-webserver) the mount uses. With `auth: 'required'` dsh turns away who
 * is not signed in before the handler, and hands it who is (`peer`).
 */
interface WebServerSlice {
  register(route: { kind: 'prefix'; path: string; auth: 'required'; handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void }): () => void
  registerUpgrade(route: { path: string; auth: 'required'; handler: (req: IncomingMessage, socket: Duplex, head: Buffer, peer?: unknown) => void }): () => void
}

/** The slice of dsh's session and permission-preset services the mode needs. */
interface PresetSession {
  readonly id: string
  /** Record a session event (how dsh's own preset service sets the sandbox and approval knobs). */
  append?(type: string, data: unknown): void
}
interface PresetService {
  current(session: PresetSession): string
  set(session: PresetSession, name: string): void
}

/** A tool call as dsh's tools events give it (dsh-tools ToolExecution), the parts read here. */
interface AgentToolCall {
  readonly name: string
  readonly agent?: { readonly session: { readonly id: string } }
  readonly arguments: Record<string, unknown>
}

/** The slice of a dsh agent (dsh-agent runtime-types) a role narrows: its session, and its own scope. */
interface LiveAgent {
  readonly session: { readonly id: string; readonly seq?: number; readonly header?: { readonly parentSession?: string; readonly origin?: string } }
  readonly ctx: Context
  /** dsh-agent's model choice for the agent's next steps (agent.model). */
  readonly model?: {
    current(): Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined
    select(selection: Readonly<{ provider: string; model: string; reasoningEffort?: string }>): void
  }
  whenIdle?(): Promise<void>
}

type ChildPrompt = Pick<Parameters<SessionController['prompt']>[0], 'requestId' | 'content' | 'clientTimeZone'> & {
  childSessionId: string
  delivery: 'steer' | 'queue'
}

/** The slice of dsh's subagent service a hand-off needs. */
interface SubagentService {
  prompt(request: ChildPrompt, signal: AbortSignal): Promise<{ messageId: string }>
  startActivation(spec: {
    parent: unknown; provider: 'spawn'; childId: string; label: string; agentPreset?: string
    prompt: readonly unknown[]; delivery: 'parent'; signal: AbortSignal
  }): Promise<{ name: string; result: Promise<{ stopReason: string; diagnostic?: string; output: readonly { type: string; text?: string }[] }>; dispose(): Promise<void> }>
  /** Joins the work still going on in the tree under `root`; true: some was joined (look at the root again). */
  waitForTreeWork(root: LiveAgent): Promise<boolean>
  interrupt(targetSessionId: string, authority: { kind: 'user' }): void
}

/** Said to every role agent: its last words close the turn, and go back to whoever handed it the work. */
const ROLE_CLOSING = [
  '软件派发的任务由你的原生子 agent 执行。只收到派发通知时可以结束本轮，收到子任务的交付通知后，按任务里的完成标准核对它带回的证据，再处理结果并汇报。自行安排本角色工作时用 subagent；agent_delegate 用于不同角色之间的协作。',
  '这是你唯一的对话：用户直接找你说的话、别的 agent 和软件交给你的事（消息开头写着「（…交给你的事：…）」）都在这里，一件接一件。',
  '能用工具、命令行、读文件（配置、日志、版本号）或脚本自己的命令和设置做到、确认到的，就这样做；截图、看画面、点屏幕是最后的办法——只有画面上才看得到、别的办法都确认不了时才用，用之前先说为什么。',
  '你每一轮最后一段回复就是这件事的结论：写清楚结果，以及需要用户做的事（没有就不写）。别人交给你的事，这段回复会作为结论交回给它；在那之前、在那之后要让它知道的，用 agent_message 发到那条线索。',
].join('\n')

/**
 * The main agent (助手, docs/design/agent-roles.md §9, §10): it talks with the
 * person and hands the work to the role agents (agent_delegate), so of the
 * app's tools it keeps what it needs to know where things stand and to plan;
 * doing — screens, emulators, running and installing scripts, games — is the
 * role agents'. dsh's own tools stay, as with every agent (but roles.ts NOBODY).
 */
export const MAIN_AGENT: RoleSpec = {
  id: 'main',
  name: MAIN_AGENT_NAME,
  description: '',
  order: 0,
  tools: [
    'agent_delegate', 'notice_act', 'chat_send_image', 'system_info', 'skill_focus', 'skill_save', 'skill_hub_list',
    'script_list', 'script_runs', 'script_run_log', 'script_help', 'script_search', 'script_tasks', 'script_mcp_list',
    'game_list', 'game_activities', 'game_report',
    // Where pipelines stand, and starting one; making and timing them is 编排's (no draft tool here either).
    'pipeline_list', 'pipeline_get', 'pipeline_status', 'pipeline_run',
    // A task the user named, started or stopped in one call (roles.ts LIGHT); choosing, settings and failures are 脚本's.
    'script_run', 'script_stop',
    // Timed tasks: at a time, an agent does one thing. dsh's reminders (schedule_create…) stay besides.
    'schedule_task_*',
    'monitor_incidents', 'monitor_stall_check', 'emulator_status', 'window_list',
    // Looking, for its sub-agents ("截个图看看", the background desktop too): its own conversation hands
    // screenshots out (roles.ts HANDS_ON); clicking and typing in games and emulators stay 干预's, 脚本's and 游戏's.
    'screen_capture', 'background_desktop_status',
    // The windows of ordinary programs (an installer, a launcher, the browser the user has open), for its sub-agents:
    // no other agent's work, like the commands and files they do for it.
    ...CUA_TOOLS,
    // The user's chat and the runs' logs to a folder, in one call (history-export.ts).
    'history_export',
    // The built-in browser, for its sub-agents (its own conversation hands it out: roles.ts HANDS_ON).
    'browser_*',
  ],
}

/** Whose memory an agent reads: its own, or for a sub-agent (`<lead>:sub`, roles.ts subAgentSpec) its lead's. */
function memoryOwnerOf(spec: RoleSpec): string {
  return spec.subAgentOf === undefined ? spec.id : spec.id.replace(/:sub$/, '')
}

/** The same model at the same thinking level. */
function sameRoute(a: { provider: string; model: string; reasoningEffort?: unknown }, b: { provider: string; model: string; reasoningEffort?: unknown }): boolean {
  return a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
}

/** Whether `current` is what `wanted` asks for: the same model, and its thinking level when `wanted` names one. */
function sameChoice(current: { provider: string; model: string; reasoningEffort?: unknown }, wanted: ModelSelection): boolean {
  return current.provider === wanted.provider && current.model === wanted.model && (wanted.reasoningEffort === undefined || current.reasoningEffort === wanted.reasoningEffort)
}

/** 助手 as the others know it. */
const MAIN_AGENT_MEMBER = { id: MAIN_AGENT.id, name: MAIN_AGENT.name, description: '和用户对话，分发任务，做决定' }

/**
 * The main agent's duty, with who it can hand work to; read when the prompt is built, since the roster changes.
 * @param computer - its sub-agents have dsh's computer use (Windows and macOS, and not turned off in 设置 → 权限).
 */
export function mainDuty(roles: readonly { readonly name: string; readonly description: string }[], computer: boolean): string {
  return [
    `# 你的角色：${MAIN_AGENT_NAME}`,
    `你是「${MAIN_AGENT_NAME}」，用户的主 agent：` + '和用户对话，弄清要做什么，安排谁来做。截图点击、安装脚本、改脚本设置、分析脚本和写脚本包、读游戏、排流水线这些具体的事交给对应的 agent（agent_delegate），你自己不做。分析脚本、写或改脚本包交给「脚本助手」：保存脚本包的 pack_propose 只有它有，你的子 agent 没有。新建、修改流水线和它们的定时交给「编排助手」：保存流水线只有它能做。',
    '用户要在游戏里做一件事时，交出去之前先用 script_list、script_tasks 看这个游戏下的脚本有没有这个功能：有，而且就是用户说的那个任务、不用改设置，你自己用 script_run 启动它（要等结果，用 script_runs 带上 run_id 和 wait_seconds），要停用 script_stop；要在几个脚本里挑、要改设置、跑失败了要处理，交给「脚本助手」，写明用哪个脚本的哪个任务；脚本自带 MCP 服务时（script_mcp_list），「脚本助手」 还能直接调用它的工具，做到整个任务之外的细粒度操作（查状态、只跑某一项、改设置），也交给它；确认脚本都做不了，才交给能截图点击的 agent 自己动手，并在任务里写上脚本为什么做不了。',
    // Who they are and what each takes is the team section's list (teamPrompt): not twice in the prompt.
    roles.length === 0 ? '现在没有可以交给的 agent，能做的你自己做。' : '可以交给谁、各自做什么，见「团队」里的主 agent 列表：按那里写的交，交错了，对方没有做这件事的工具。',
    '这些你自己做，不交出去，也不开子 agent：导出聊天记录和脚本运行日志用 history_export，一次调用就把整个文件夹写好，不要去翻软件的数据目录或源码；提醒（schedule_create）和到点让某个 agent 做一件事的定时任务（schedule_task_save）你自己设；查脚本、运行记录和日志、游戏活动、流水线状态这些看一眼的事，用你自己的工具。',
    '运行命令、改文件这些工具不在你的对话里：用户要的这类事（整理文件、查系统），还有查资料、比较几个方案，开自己的子 agent（subagent）去做，它把结果交回来，你告诉用户。',
    computer ? '操作电脑上普通程序的窗口也开自己的子 agent 去做：启动器、安装程序、程序的设置窗口，还有用户自己开着的浏览器（例如他已经登录的 Chrome）。它能读窗口里的文字和按钮，在后台点击、填写，不用看图；第一次操作某个程序时软件会问用户，你不用先问。任务里写明是哪个程序、哪个窗口。这不包括游戏画面、模拟器和脚本的设置，那些照上面说的交给对应的 agent。' : '',
    '交出去的事在那个 agent 自己的对话里做，它看不到你和用户的对话。agent_delegate 的 task 写目标和你已经知道的情况，limits 写边界，done_when 写完成标准，expecting 写要它带回的证据；用户已经明确要做的改动（装、删、改设置、存技能），那一类写进 allow，它就直接做，不然它会先交回去决定。不写一步步怎么做，用什么工具由它决定。交出去以后用一句话告诉用户交给了谁、做什么，然后结束这一轮：不要等它，也不要替它回答。',
    '它做的过程中可能回头问你（消息开头是「（「某 agent」在线索 … 里问你：…）」），这种消息会插进你正在做的事：它在等，先回答它。能答就用 agent_message 回答；要用户决定的，先用 kind: update 说一声、去问用户，有了结果再回答。它也可能只是告诉你一件事（「… 里告诉你：…」），不用回它。你要补充或改主意，同样用 agent_message 发到那条线索，马上送到它那里。',
    '它做完后，回复会作为一条新消息发到这里，开头是「（「某 agent」交回了…）」或「（「某 agent」没有做完…）」。收到后先看它带回的证据对不对得上完成标准（看得到的用你的工具看一眼，不要重做），对不上就用 agent_message 让它补，或者照实告诉用户没做成；对得上就用一两句话把要点告诉用户：结论、要用户做的事。没做成就直说：没做成、当时请它做什么、你接下来能做什么。',
    '软件自己也会把事交给 agent（比如监控发现脚本出了问题，交给干预处理），结果同样发到这里，你照样把要点告诉用户。主 agent 之间可以直接交流，不会叫醒你；要知道它们说了什么，用 agent_threads 看。用户也可以直接去某个 agent 的对话里找它，那些你看不到。',
  ].filter(part => part !== '').join('\n\n')
}

/** The slice of dsh's `agent/pre-step` waterfall (dsh-agent runtime-types) the stale-context reminder uses. */
interface PreStep {
  readonly agent: { readonly session: { readonly id: string; readonly seq: number; eventAt(seq: number): TimedEvent | undefined } }
  readonly step: number
  readonly signal: AbortSignal
}
type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[]; startsRequestSeries?: true }

export class AdgGateway extends Service {
  static inject = ['sessionController']

  private readonly registry = new CapabilityRegistry()
  private readonly workspace: string | undefined
  private archived = new Set<string>()
  /** What other parts of the app add to history_export (the runner's run logs). */
  private readonly exportParts = new Set<ExportPart>()
  /** The latest context projections per session (a control frame carries only the keys its event changed). */
  private readonly contexts = new Map<string, { pressure?: unknown; breakdown?: unknown }>()
  /** The latest non-empty inbox projection per session, so the queue can be sent again when only the taken messages change. */
  private readonly inboxes = new Map<string, unknown>()
  /** The person's messages the agent took for a step and has not logged yet (queue.ts). */
  private readonly taken = new TakenInput(sessionId => this.broadcast('session/queue', { sessionId, items: toQueue(this.inboxes.get(sessionId), this.taken.items(sessionId)) }))
  private readonly peers = new Set<Peer>()
  private readonly approvals: ApprovalBroker
  private readonly questions: QuestionBroker
  private readonly permissions: Permissions
  private readonly permissionsReady: Promise<void>
  /** Tool calls the user already approved through guardTool: their own approval asks are not asked again. */
  private readonly approvedCalls = new Set<string>()
  /** What each conversation was refused this turn (refusals.ts). */
  private readonly refusals = new RefusalBrake()
  /** Resolved after the listener binds. */
  url: string | undefined
  /**
   * Skill isolation (skill-scope.ts): plugins register script and game skills
   * here with what they belong to, and set what a session they start is about.
   */
  readonly skillScope: SkillScope
  /** The dsh is shared with other work (Config.shared). */
  readonly shared: boolean
  /**
   * Other copies of the app running on this computer (the desktop app and the
   * plugin both open). Plugins report what must not be used twice with `fact`.
   */
  readonly instances: Instances
  private readonly own: OwnSessions
  /** The role agents and which sessions are theirs (roles.ts). */
  readonly roles: SessionRoles
  /** Which model each agent and its sub-agents use (agent-models.ts). */
  readonly agentModels: AgentModels
  /** For 备用模型 (model-fallback.ts), the model catalog as last read: services and their models by id, with their names; undefined: not read yet. */
  private catalogNames: Map<string, { readonly name: string; readonly models: ReadonlyMap<string, string> }> | undefined
  private catalogReadAt = 0
  private catalogReading = false
  /** Choosing a session's model runs one at a time: each puts the default back as it found it (selectSessionModel). */
  private modelChoices: Promise<unknown> = Promise.resolve()
  /** Sessions given a model of their own through `session/selectModel` (automation, tests): 设置 → 模型 does not take them back. */
  private readonly ownModel = new Set<string>()
  /** Each agent's one conversation, and the work they hand each other (homes.ts). */
  readonly homes: AgentHomes
  readonly handOffs: HandOffs
  /** The threads under way between agents (@adg/notify's desk), one for all the plugins that hand work on. */
  handOffDesk: unknown
  private readonly homeMaking = new Map<string, Promise<string>>()
  private readonly parts: AgentParts
  private readonly newInput: NewInput
  private readonly sockets: Sockets
  /** Bring one session's permission preset in line with the mode. */
  private presetOf: (sessionId: string) => void = () => {}
  /** Live agents by session, and what narrows each to its role (`narrow`). */
  private readonly agents = new Map<string, LiveAgent>()
  private readonly narrowed = new Map<LiveAgent, { readonly spec: RoleSpec; readonly home: boolean; readonly denied: string; readonly hides: (tool: string) => boolean; readonly dispose: () => void }>()
  private readonly appChildren = new Set<string>()
  /** Lasting changes sub-agents asked for, held for their leads (changes.ts). */
  private readonly held: HeldChanges
  /** What each sub-agent's brief lets it change itself (grantsIn), read once. */
  private readonly grants = new Map<string, Set<string>>()
  private readonly assignedSpecs = new WeakMap<RoleSpec, RoleSpec>()
  private readonly subAgentSpecs = new WeakMap<RoleSpec, RoleSpec>()
  private persona: PersonaStore | undefined
  private liveModeUsage: LiveModeUsage | undefined
  /**
   * Long-term memory (memory.ts) as each conversation was shown it (memory-view.ts): every agent's prompt carries
   * what it may read, pinned as the conversation began, with the changes since as notes.
   */
  private memoryViews: MemoryViews | undefined
  private compaction: CompactionStore | undefined
  private readonly compactionScopes = new Set<() => boolean>()
  /** A model's declared output limit, from the routes in 设置 → 模型服务 (while that service is there). */
  private outputLimit: OutputLimit | undefined
  /** How to call a model of those routes directly (modelRoute; while that service is there). */
  private routeOf: ((provider: string, model: string, effort?: string) => Promise<ModelRoute | undefined>) | undefined
  private readonly log: ReturnType<Context['logger']>
  /** The skills kept in this app's skills folder (`skillsDir`): written by skill_save and the 技能 page. */
  private savedSkills: { readonly registered: ReadonlyMap<string, unknown>; readonly deps: SkillSaveDeps; remove(name: string): Promise<void> } | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'adgGateway')
    // First, so that what goes wrong while starting is in it too.
    const errorLog = new ErrorLog({ dataDir: config.dataDir, outputFile: process.env['ADG_LOG_FILE'], version: process.env['ADG_APP_VERSION'] ?? pluginVersion() })
    ctx.logger.exporter(errorLog.exporter as never)
    ctx.effect(() => errorLog.watchProcess(), 'adg-gateway error log')
    const log = ctx.logger('adg-gateway')
    this.log = log
    this.workspace = config.workspaceDir
    this.shared = config.shared === true
    this.own = new OwnSessions(this.shared && config.dataDir !== undefined ? join(config.dataDir, 'own-sessions.json') : undefined)
    this.parts = new AgentParts(log)
    this.newInput = new NewInput(ctx)
    this.agentModels = new AgentModels(config.dataDir === undefined ? undefined : join(config.dataDir, 'agent-models.json'), config.dataDir === undefined ? undefined : join(config.dataDir, 'role-model.json'))
    this.roles = new SessionRoles(config.dataDir === undefined ? undefined : join(config.dataDir, 'session-roles.json'), () => this.broadcast('roles/changed', { items: this.roles.list() }))
    this.held = new HeldChanges(config.dataDir === undefined ? undefined : join(config.dataDir, 'held-changes.json'))
    this.homes = new AgentHomes(config.dataDir === undefined ? undefined : join(config.dataDir, 'agent-homes.json'))
    this.handOffs = new HandOffs(config.dataDir === undefined ? undefined : join(config.dataDir, 'handoffs.json'), item => this.broadcast('handoffs/changed', { item }), log)
    // A dsh of its own: every agent gets the app's parts (agentPart), registered from here.
    if (!this.shared) ctx.inject(['tools', 'systemPrompt'], scoped => { scoped.effect(() => this.parts.attach(scoped), 'adg-gateway agent parts') })
    this.skillScope = new SkillScope(config.dataDir, log)
    this.skillScope.inheritFrom(sessionId => this.parentSession(sessionId))
    this.skillScope.toolsOf((agent, tool) => !this.hidesTool(agent, tool))
    if (this.shared) this.skillScope.limitTo(sessionId => this.isOwn(sessionId))
    this.sockets = createSockets(socket => this.accept(socket, config.validateResults ?? false, log))
    this.instances = new Instances({
      label: copyLabel(this.shared), log,
      ...(config.dataDir === undefined ? {} : { dataDir: config.dataDir }),
      ...(config.instancesDir === undefined ? {} : { dir: config.instancesDir }),
    })
    ctx.effect(() => {
      this.instances.start(30_000, others => this.broadcast('instances/changed', { others }))
      return () => void this.instances.stop()
    }, 'adg-gateway instances')
    ctx.effect(() => this.registry.register({
      id: INSTANCES_CAPABILITY,
      version: 1,
      methods: { 'instances/others': async () => { await this.instances.beat(); return { others: this.instances.others() } } },
    }), 'adg-gateway capability instances')
    // 设置 → 关于 in the dsh plugin package: its version, and whether a newer one is out (about.ts).
    ctx.effect(() => this.registry.register(aboutCapability({ errorLog: () => errorLog.text() })), 'adg-gateway capability about')

    this.approvals = new ApprovalBroker({
      broadcastRequested: request => this.broadcast('approval/requested', request),
      broadcastResolved: (approvalId, outcome) => this.broadcast('approval/resolved', { approvalId, outcome }),
    })
    this.questions = new QuestionBroker({
      broadcastRequested: request => this.broadcast('question/requested', request),
      broadcastResolved: (questionId, outcome, answers) => this.broadcast('question/resolved', { questionId, outcome, ...(answers === undefined ? {} : { answers }) }),
    })

    if (config.workspaceDir !== undefined) {
      try { mkdirSync(config.workspaceDir, { recursive: true }) } catch (error) { log.warn(`cannot create the workspace ${config.workspaceDir}: ${String(error)}`) }
    }
    for (const capability of builtinCapabilities({
      sessions: ctx.sessionController,
      modelCatalog: () => this.modelCatalog(),
      ...(config.workspaceDir === undefined ? {} : { workspaceDir: config.workspaceDir }),
      ...this.sessionPreset(),
      isOwn: sessionId => this.isOwn(sessionId),
      adopt: sessionId => this.adopt(sessionId),
      roles: () => this.roles.list(),
      roleOf: (sessionId, title) => this.roles.of(sessionId, title),
      requestedByOf: sessionId => this.roles.requestedBy(sessionId),
      homeOf: sessionId => this.homes.agentOf(sessionId),
      // A task given on a role agent's page: you asked for it.
      tagRole: async (sessionId, role) => {
        await this.tagSession(sessionId, role, '你')
        await this.applyAgentModel(sessionId, role)
      },
      selectModel: (sessionId, selection) => {
        this.ownModel.add(sessionId)
        return this.selectSessionModel(sessionId, selection)
      },
      lastReplies: new LastReplies(ctx.sessionController),
      takenOf: sessionId => this.taken.items(sessionId),
      approvals: this.approvals,
      serverInfo: { name: 'adg-gateway', version: '0.1.0' },
      compact: (sessionId, signal) => compactSession(ctx, sessionId, signal),
      focus: (sessionId, focus) => this.skillScope.setFocus(sessionId, { scripts: focus.scripts ?? [], games: focus.games ?? [] }),
      capabilities: () => this.offered(),
      notify: (call, method, params) => call.peer.notify(method, params),
    })) {
      ctx.effect(() => this.registry.register(capability), `adg-gateway capability ${capability.id}`)
    }

    // Claim approvals only while a protocol client or a chat channel can answer them. Prepended:
    // dsh's own remote bridge (dsh-api-remotes) holds a request for its browser
    // client even when none is attached, so answerers after it never run.
    ctx.on('approval/request', (request, next) => {
      // Another chat in a shared dsh: dsh's own page answers it, as it would without this app.
      if (!this.isOwn(request.agent.session.id)) return next()
      // A sub-agent's goes to the person where they are: its parent's conversation. Nobody has the sub-agent's open.
      const parent = this.parentSession(request.agent.session.id)
      const asker = parent ?? request.agent.session.id
      // 设置 → 权限: under full access everything is allowed; under 标准 the area's own setting decides.
      const policy = this.permissions.policyFor(request.toolName)
      if (request.callId !== undefined && this.approvedCalls.has(request.callId)) return Promise.resolve('allowed-once' as const)
      const requester = request.agent.session.id
      const scope = areaOf(request.toolName)?.id ?? request.toolName
      if (policy === 'deny') {
        this.refusals.record(requester, { kind: 'not-allowed', tool: request.toolName, scope, reason: `「设置 → 权限」不允许 ${request.toolName}` })
        return Promise.resolve('rejected' as const)
      }
      // Declined once this turn: not put to the user again.
      if (this.refusals.declined(requester, request.toolName, scope)) {
        this.refusals.record(requester, { kind: 'user-declined', tool: request.toolName, scope, reason: '用户这一轮已经拒绝过' })
        return Promise.resolve('rejected' as const)
      }
      // Full access, or an area set to allow: no question. @adg/guard's two rules (a script's own files, the
      // app's own folders) are decided before any approval, so they hold either way.
      if (policy === 'allow') {
        this.permissions.allowed({ at: Date.now(), sessionId: request.agent.session.id, toolName: request.toolName, ...(request.reason === undefined ? {} : { reason: request.reason }) })
        this.broadcast('permissions/changed', this.permissions.state())
        return Promise.resolve('allowed-once' as const)
      }
      if (!this.hasClients() && !this.approvals.hasActiveAnswerer(asker)) return next()
      const said = (text: string) => (parent === undefined ? text : `子 agent 要做：${text}`)
      const noteDeclined = <T extends string>(outcome: T): T => {
        if (outcome === 'rejected') this.refusals.record(requester, { kind: 'user-declined', tool: request.toolName, scope, reason: '用户拒绝了' })
        return outcome
      }
      return this.approvals.ask({
        sessionId: asker,
        toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        ...(request.reason === undefined ? (parent === undefined ? {} : { reason: said(request.toolName) }) : { reason: said(request.reason) }),
        ...(request.displayReason === undefined ? {} : { displayReason: Object.fromEntries(Object.entries(request.displayReason).map(([lang, text]) => [lang, said(String(text))])) }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }).then(noteDeclined)
    }, true)
    ctx.effect(() => () => this.approvals.dispose(), 'adg-gateway approvals')

    // The agent's questions (dsh's ask_user_question), the same way: prepended,
    // and claimed only while someone here can answer them.
    ctx.on('user-questions/request', (request, next) => {
      const sessionId = request.agent?.session.id
      if (sessionId === undefined || !this.isOwn(sessionId) || (!this.hasClients() && !this.questions.hasActiveAnswerer(sessionId))) return next()
      return this.questions.ask({
        sessionId,
        ...(request.wait?.callId === undefined ? {} : { callId: request.wait.callId }),
        questions: request.questions,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    }, true)
    ctx.effect(() => () => this.questions.dispose(), 'adg-gateway questions')
    ctx.effect(() => this.registry.register({
      id: QUESTIONS_CAPABILITY,
      version: 1,
      methods: {
        'question/respond': params => {
          const p = params as RequestParams<'question/respond'>
          if (!this.questions.respond(p.questionId, p.answers)) throw new RpcError(ErrorCode.NotFound, `no pending question ${p.questionId}`)
          return {}
        },
      },
    }), 'adg-gateway capability questions')

    // ── permissions: the app's sessions run in dsh's sandbox under 标准 (not under full access, or while 运行命令 is allowed), approvals answered here ──
    this.permissions = new Permissions(config.dataDir === undefined ? undefined : join(config.dataDir, 'permissions.json'))
    const presetFor = (session: PresetSession) => {
      const presets = ctx.get('permissionPresets' as never) as PresetService | undefined
      if (presets === undefined || !this.isOwn(session.id)) return
      const sandboxed = this.permissions.sandboxed
      const name = sandboxed ? PRESET.sandboxed : PRESET.open
      try {
        // A shared dsh keeps the person's own preset table, which has no full-access (no sandbox, approvals
        // still asked: dsh's `never` would refuse the app's own approvals). Its two settings go on directly,
        // as a preset would put them (dsh-sandbox-policy setSandboxMode, dsh-user-approval setApprovalPolicy).
        if (this.shared && !sandboxed) {
          if (presets.current(session) !== 'custom') {
            session.append?.('sandbox/mode', { mode: 'danger-full-access' })
            session.append?.('approval/policy', { policy: 'ask' })
          }
          return
        }
        if (presets.current(session) !== name) presets.set(session, name)
      } catch (error) {
        log.warn(`permission preset for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const liveSessions = () => (ctx.get('sessions' as never) as { list(): PresetSession[] } | undefined)?.list() ?? []
    const everySession = () => {
      for (const session of liveSessions()) presetFor(session)
    }
    // A shared dsh's session becomes the app's after it is created (session/created came first).
    this.presetOf = sessionId => {
      const session = liveSessions().find(s => s.id === sessionId)
      if (session !== undefined) void this.permissionsReady.then(() => presetFor(session))
    }
    this.permissionsReady = Promise.all([this.permissions.load(), this.own.loaded]).then(() => {
      everySession()
      // Agents made before the settings were read: hide what 设置 → 权限 does not allow.
      for (const agent of this.agents.values()) this.narrow(agent)
    })
    ctx.on('session/created' as never, ((session: PresetSession) => { void this.permissionsReady.then(() => presetFor(session)) }) as never)

    // A role session's agent sees only its role's tools and is told its duty (roles.ts); again when it resumes.
    // dsh awaits these listeners before the agent takes its first input, so its first step already runs the model chosen here.
    ctx.on('agent/created' as never, (async (payload: { agent: LiveAgent }) => {
      this.agents.set(payload.agent.session.id, payload.agent)
      // dsh pins every sub-agent's approvals to `never` once its session is created, and for one that runs code (the
      // default) that comes after presetFor above: each would be refused without anyone being asked. Here they go to
      // its parent's conversation, or are allowed under full access (approval/request).
      if (payload.agent.session.header?.parentSession !== undefined) {
        await this.permissionsReady
        presetFor(payload.agent.session as PresetSession)
      }
      this.narrow(payload.agent)
      this.alignModel(payload.agent)
      await this.routeSubAgent(payload.agent)
    }) as never)
    // How to use a tool goes where the tool goes.
    ctx.on('system-prompt/assemble', async (_assembly, { agent }, next) => {
      const assembled = await next()
      return agent === undefined ? assembled : { ...assembled, sections: shownSections(assembled.sections, tool => this.hidesTool(agent, tool)) }
    })
    // The refusal brake (refusals.ts): a call refused this turn is not run again, and too many refusals stop the turn's calls.
    ctx.on('tools/pre-execute' as never, ((exec: { name: string; arguments?: unknown; agent?: { session: { id: string } } }, next: () => unknown) => {
      const sessionId = exec.agent?.session.id
      if (sessionId === undefined || !this.isOwn(sessionId)) return next()
      const refusal = this.refusals.before(sessionId, exec.name, exec.arguments)
      if (refusal === undefined) return next()
      this.log.info(`refused again ${exec.name} in ${sessionId} (${this.refusals.count(sessionId)} this turn)`)
      return { kind: 'deny', reason: refusal }
    }) as never, true)
    this.agentPart('adg-gateway refusal turns', agent => agent.on('agent/pre-step' as never, ((payload: PreStep, next: () => unknown) => {
      if (payload.step === 1) this.refusals.newTurn(payload.agent.session.id)
      return next()
    }) as never, true))
    // A reminder set while working on a thread says where its words go: by the time it comes, the agent may not remember.
    ctx.on('tools/execute' as never, ((exec: { name: string; agent?: { session: { id: string } }; arguments: Record<string, unknown> }, next: () => unknown) => {
      if ((exec.name === 'subagent' || exec.name === 'list_subagent_models') && exec.agent !== undefined) {
        const parent = this.specOf(exec.agent.session.id)
        if (parent !== undefined) {
          const pinned = exec.name === 'subagent' && this.subAgentModel(memoryOwnerOf(parent)) !== undefined
          const args = { ...exec.arguments }
          for (const field of ['provider', 'model', 'reasoning_effort']) {
            if (pinned || args[field] === '') delete args[field]
          }
          exec.arguments = args
        }
      }
      if (exec.name === 'schedule_create' && exec.agent !== undefined && typeof exec.arguments.prompt === 'string') {
        const desk = this.handOffDesk as { reminderNote?(sessionId: string, prompt: string): string | undefined } | undefined
        const noted = desk?.reminderNote?.(exec.agent.session.id, exec.arguments.prompt)
        if (noted !== undefined) exec.arguments = { ...exec.arguments, prompt: noted }
      }
      // A sub-agent's lasting change waits for its lead, unless its brief allows that kind (changes.ts).
      const held = this.holdForLead(exec)
      if (held !== undefined) return held
      return next()
    }) as never)
    // An agent set a timed task or a reminder with its own tool: the UI tells the person, and takes them to 定时.
    ctx.on('tools/result' as never, ((exec: AgentToolCall, result: { isError: boolean; value?: unknown }) => {
      if (result.isError || (exec.name !== 'schedule_task_save' && exec.name !== 'schedule_create')) return
      void this.announceSchedule(exec, result.value).catch(error => log.warn(`could not announce a timed task: ${String(error)}`))
    }) as never)
    ctx.on('agent/disposed' as never, ((payload: { agent: LiveAgent }) => {
      if (this.agents.get(payload.agent.session.id) === payload.agent) {
        this.agents.delete(payload.agent.session.id)
        this.refusals.forget(payload.agent.session.id)
      }
      this.narrowed.delete(payload.agent)
    }) as never)
    ctx.effect(() => this.registry.register({
      id: PERMISSIONS_CAPABILITY,
      version: 1,
      methods: {
        'permissions/get': async () => { await this.permissionsReady; return this.permissions.state() },
        'permissions/set': async params => {
          await this.permissionsReady
          await this.permissions.set((params as RequestParams<'permissions/set'>).mode)
          everySession()
          // Full access sets 不允许 aside, 标准 brings it back: the agents' tool lists follow.
          for (const agent of this.agents.values()) this.narrow(agent)
          log.info(`permissions: ${this.permissions.mode}`)
          const state = this.permissions.state()
          this.broadcast('permissions/changed', state)
          return state
        },
        'permissions/area/set': async params => {
          await this.permissionsReady
          const { area, policy } = params as RequestParams<'permissions/area/set'>
          await this.permissions.setArea(area, policy)
          log.info(`permissions: ${area} → ${policy}`)
          for (const agent of this.agents.values()) this.narrow(agent)
          if (area === 'shell') everySession()
          const state = this.permissions.state()
          this.broadcast('permissions/changed', state)
          return state
        },
      },
    }), 'adg-gateway capability permissions')

    // Optional capability: present exactly while the host mounts a credentials controller.
    ctx.inject(['credentialsController'], scoped => {
      scoped.effect(() => this.registry.register(credentialsCapability(scoped.credentialsController)), 'adg-gateway capability credentials')
      scoped.on('credentials/reference-updated', ref => this.broadcast('credentials/changed', { ref }))
    })

    // Optional capability: custom provider routes need both the settings forms and the LLM registry.
    ctx.inject(['settings', 'llm'], scoped => {
      let queued = false
      const providersChanged = () => {
        if (queued) return
        queued = true
        queueMicrotask(() => {
          queued = false
          this.broadcast('providers/changed', {})
        })
      }
      // Routes saved before the retry policy, the `system` role and OpenAI's thinking levels existed get them once (see addRouteDefaults).
      void addRouteDefaults(scoped.settings, config.providersNamespace ?? 'llm-pi-ai', config.dataDir === undefined ? undefined : join(config.dataDir, 'efforts-upgraded'))
        .then(n => { if (n > 0) ctx.logger('adg-gateway').info(`updated ${n} model route(s) with the retry policy, the system role or the thinking levels`) })
        .catch(error => ctx.logger('adg-gateway').warn(`updating model routes failed: ${String(error)}`))
      const namespace = config.providersNamespace ?? 'llm-pi-ai'
      scoped.effect(() => {
        this.outputLimit = (provider, model) => declaredMaxTokens(scoped.settings, namespace, provider, model)
        return () => { this.outputLimit = undefined }
      }, 'adg-gateway output limits')
      const secret = async (ref: string) => (await scoped.get('credentials')?.resolve(ref as CredentialRef))?.value
      scoped.effect(() => {
        this.routeOf = (provider, model, effort) => modelRoute({ settings: scoped.settings, namespace, secret }, provider, model, effort)
        return () => { this.routeOf = undefined }
      }, 'adg-gateway model routes')
      scoped.effect(() => this.registry.register(providersCapability({
        settings: scoped.settings,
        llm: scoped.llm,
        credentials: () => scoped.get('credentialsController'),
        secret,
        namespace,
        changed: providersChanged,
        defaultModel: () => {
          const service = scoped.get('agentDefaultModel')
          if (service === undefined) return undefined
          return {
            provider: service.currentSelection().provider,
            reset: () => scoped.settings.replace(config.defaultModelNamespace ?? 'agent-default-model', {}),
          }
        },
      })), 'adg-gateway capability providers')
      // Routes registered or dropped from anywhere: this UI, dsh's own page, or a hand-edited profile.
      scoped.on('llm/adapters-updated', providersChanged)
    })

    // Optional capability: choosing the default model needs the default-model service.
    ctx.inject(['agentDefaultModel'], scoped => {
      scoped.effect(() => this.registry.register({
        id: 'model-default',
        version: 1,
        methods: {
          'models/setDefault': async params => {
            const p = params as RequestParams<'models/setDefault'>
            const selection = { provider: p.provider, model: p.model, ...(p.reasoningEffort === undefined ? {} : { reasoningEffort: p.reasoningEffort }) }
            await this.oneModelChoice(() => scoped.agentDefaultModel.saveSelection(selection as never))
            this.broadcast('providers/changed', {})
            // 助手's conversation, and those of the agents that follow the default, switch too (not waited for: it may have to load them).
            void this.refreshHomes([MAIN_AGENT.id, ...this.roles.list().map(r => r.id).filter(id => this.agentModels.of(id) === undefined)])
            return {}
          },
        },
      }), 'adg-gateway capability model-default')
    })

    // A file or folder dialog for pages without the desktop app's (pick.ts).
    ctx.effect(() => this.registry.register({
      id: 'files',
      version: 1,
      methods: {
        'files/pick': async (params, call) => {
          const path = await pickPath(params as RequestParams<'files/pick'>, call.signal)
          return path === undefined ? {} : { path }
        },
      },
    }), 'adg-gateway capability files')

    // Which model each agent and its sub-agents use (agent-models.ts).
    ctx.effect(() => this.registry.register({
      id: 'agent-models',
      version: 1,
      methods: {
        'models/agentModels': async () => {
          await this.agentModels.loaded
          return this.agentModels.state()
        },
        'models/setAgentModel': async params => {
          const { agentId, sub, model } = params as RequestParams<'models/setAgentModel'>
          const target: AgentModelTarget = { agentId, sub }
          if (agentId !== undefined && agentId !== MAIN_AGENT.id && this.roles.spec(agentId) === undefined) throw new RpcError(ErrorCode.InvalidParams, `没有这个 agent：${agentId}`)
          if (agentId === MAIN_AGENT.id && sub !== true) throw new RpcError(ErrorCode.InvalidParams, '助手用默认模型：用 models/setDefault 设置')
          if (agentId === undefined && sub !== true) throw new RpcError(ErrorCode.InvalidParams, '要说明是哪个 agent 的模型')
          await this.agentModels.set(target, model)
          this.broadcast('models/agentModelsChanged', this.agentModels.state())
          // Its conversation switches at its next request (not waited for: it may have to load it); sub-agents take theirs when they start.
          if (sub !== true && agentId !== undefined) void this.refreshHomes([agentId])
          return model === null ? {} : await this.visionWarning(model, target)
        },
        'models/setFallbacks': async params => {
          const { sub, models } = params as RequestParams<'models/setFallbacks'>
          await this.agentModels.setFallbacks(sub, models)
          this.broadcast('models/agentModelsChanged', this.agentModels.state())
          this.readCatalog(true)
          return {}
        },
      },
    }), 'adg-gateway capability agent-models')

    // Each agent's one conversation, the work they hand each other, their reminders.
    ctx.effect(() => this.registry.register({
      id: AGENTS_CAPABILITY,
      version: 1,
      methods: {
        'agents/home': async params => {
          const { agentId, focus } = params as RequestParams<'agents/home'>
          try {
            const sessionId = await this.home(agentId)
            // Added to what it is about: the conversation goes on, the scripts and games it was already on stay.
            if (focus !== undefined) await this.skillScope.setFocus(sessionId, { scripts: focus.scripts ?? [], games: focus.games ?? [] }, 'add')
            return { sessionId }
          } catch (error) {
            throw new RpcError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
          }
        },
        'subagents/stop': params => {
          this.stopSubAgent((params as RequestParams<'subagents/stop'>).sessionId)
          return { accepted: true }
        },
        'handoffs/list': async params => {
          await this.handOffs.loaded
          return { items: this.handOffs.of((params as RequestParams<'handoffs/list'>).sessionId) }
        },
        'handoffs/between': async params => {
          await this.handOffs.loaded
          const { a, b } = params as RequestParams<'handoffs/between'>
          return { items: threadsBetween(this.handOffs.all(), a, b) }
        },
        'handoffs/get': async params => {
          await this.handOffs.loaded
          const item = this.handOffs.get((params as RequestParams<'handoffs/get'>).id)
          if (item === undefined) throw new RpcError(ErrorCode.InvalidParams, '没有这次交接（可能太久以前，已经清掉了）')
          return item
        },
        'reminders/list': async params => {
          const { agent } = params as RequestParams<'reminders/list'>
          const items = await this.reminders()
          return { items: agent === undefined ? items : items.filter(r => r.agent === agent) }
        },
        'reminders/remove': async params => {
          const { id } = params as RequestParams<'reminders/remove'>
          const schedule = this.schedule()
          const entry = (await schedule?.catalog())?.find(e => e.id === id)
          if (schedule === undefined || entry === undefined) throw new RpcError(ErrorCode.InvalidParams, '没有这个提醒（可能已经到点或删掉了）')
          const result = await schedule.edit({ id, action: 'delete' })
          if (result.deleted !== true && result.code !== 'schedule_not_found') throw new RpcError(ErrorCode.InternalError, `没删掉这个提醒（${result.code ?? '原因不明'}），再试一次`)
          return {}
        },
      },
    }), 'adg-gateway capability agents')
    // A reminder set, come or removed (dsh's schedule service): the 定时 tab reads them again.
    ctx.on('schedule/changed' as never, (() => this.broadcast('reminders/changed', {})) as never)

    // Archived sessions (dsh's workspace registry keeps the set; its own page shares it).
    ctx.inject(['workspaceController'], scoped => {
      const workspace = scoped.workspaceController
      const publish = (ids: readonly string[]) => {
        this.archived = new Set(ids)
        this.broadcast('sessions/archived', { sessionIds: [...ids] })
      }
      scoped.effect(() => {
        const controller = new AbortController()
        void (async () => {
          for (let attempt = 0; !controller.signal.aborted; attempt++) {
            try {
              for await (const frame of workspace.follow(controller.signal)) {
                if (frame.type === 'baseline') publish(frame.value.archivedSessionIds)
                else if (frame.type === 'archived') publish(frame.archivedSessionIds)
              }
            } catch { /* restarted below */ }
            await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** attempt)))
          }
        })()
        return () => controller.abort()
      }, 'adg-gateway archive follow')
      const archiveError = (error: unknown): Error => {
        const text = error instanceof Error ? error.message : String(error)
        return new Error(/session-active/.test(text) ? '这个会话还在运行（或有后台任务、定时），先停止再归档' : text)
      }
      scoped.effect(() => this.registry.register({
        id: 'archive',
        version: 1,
        methods: {
          'sessions/archived': () => ({ sessionIds: [...this.archived] }),
          'sessions/archive': async params => {
            const { sessionId } = params as RequestParams<'sessions/archive'>
            try {
              const value = await workspace.archiveSession({ sessionId: sessionId as never })
              publish(value.archivedSessionIds)
              return { sessionIds: [...value.archivedSessionIds] }
            } catch (error) { throw archiveError(error) }
          },
          'sessions/unarchive': async params => {
            const { sessionId } = params as RequestParams<'sessions/unarchive'>
            const value = await workspace.unarchiveSession({ sessionId: sessionId as never })
            publish(value.archivedSessionIds)
            return { sessionIds: [...value.archivedSessionIds] }
          },
        },
      }), 'adg-gateway capability archive')
    })

    // Images in sessions, for the UI to show (dsh keeps them by reference only).
    ctx.inject(['attachments'], scoped => {
      scoped.effect(() => this.registry.register({
        id: 'attachments',
        version: 1,
        methods: {
          'attachments/image': async params => {
            const p = params as RequestParams<'attachments/image'>
            const stored = await scoped.attachments.readImage({ attachmentId: p.attachmentId, mediaType: p.mediaType, bytes: p.bytes, width: p.width, height: p.height } as never)
            return { mediaType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
          },
          'attachments/file': async params => readImageFile((params as RequestParams<'attachments/file'>).path, this.workspace),
        },
      }), 'adg-gateway capability attachments')
    })

    // The agent's skills, for people to look at (packs, game packs, the app's own, the user's folders).
    ctx.inject(['skills'], scoped => {
      const info = (s: SkillSummary): SkillInfo => ({
        name: s.name,
        description: s.description,
        ...(s.whenToUse === undefined ? {} : { whenToUse: s.whenToUse }),
        source: s.source,
        provider: s.provider,
        ...(s.path === undefined ? {} : { path: s.path }),
        modelInvocable: s.invocation.modelInvocable,
        userInvocable: s.invocation.userInvocable,
        ...ownerInfo(this.skillScope.ownerOf(s.name)),
        ...(this.savedSkills?.registered.has(s.name) === true ? { removable: true } : {}),
        ...(this.skillScope.kindOf(s.name) === undefined ? {} : { kind: this.skillScope.kindOf(s.name)! }),
        ...this.skillScope.packOf(s.name),
      })
      const saved = () => {
        if (this.savedSkills === undefined) throw new RpcError(ErrorCode.InvalidParams, '这里没有可以写的技能文件夹')
        return this.savedSkills
      }
      const options = (signal: AbortSignal) => ({ ...(this.workspace === undefined ? {} : { cwd: this.workspace }), signal })
      // A conversation turning to a game: the page it is open on offers that game's packs.
      scoped.effect(() => this.skillScope.onFocus((sessionId, focus) => {
        if (this.isOwn(sessionId)) this.broadcast('skills/focused', { sessionId, scripts: [...focus.scripts], games: [...focus.games] })
      }), 'adg-gateway skill focus')
      scoped.effect(() => this.registry.register({
        id: SKILLS_CAPABILITY,
        version: 1,
        methods: {
          // Not the names taken over so nobody sees dsh's skill of that name (skill-scope.ts SHADOWED_SKILLS).
          'skills/list': async (_params, call) => ({ skills: (await scoped.skills.list(options(call.signal))).filter(s => s.invocation?.modelInvocable !== false || s.invocation?.userInvocable !== false).map(info) }),
          'skills/get': async (params, call) => {
            const { name } = params as RequestParams<'skills/get'>
            const skill = await scoped.skills.get(name, options(call.signal))
            if (skill === undefined) throw new RpcError(ErrorCode.NotFound, `no skill ${name}`)
            return { ...info(skill), content: skill.content }
          },
          'skills/focus': async params => {
            const focus = this.skillScope.focusOf((params as RequestParams<'skills/focus'>).sessionId)
            return { scripts: [...(focus?.scripts ?? [])], games: [...(focus?.games ?? [])] }
          },
          'skills/save': async params => {
            const p = params as RequestParams<'skills/save'>
            try {
              const { replaced } = await saveSkill(saved().deps, p)
              log.info(`skill ${replaced ? 'changed' : 'made'} on the 技能 page: ${p.name}`)
              return { name: p.name, replaced }
            } catch (error) {
              throw new RpcError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
            }
          },
          'skills/remove': async params => {
            const { name } = params as RequestParams<'skills/remove'>
            await saved().remove(name)
            return {}
          },
        },
      }), 'adg-gateway capability skills')
    })

    // Skill isolation: the app's script and game skills, each shown only to the sessions working on its script or game.
    ctx.inject(['skills'], scoped => {
      scoped.skills.registerProvider(control => this.skillScope.provider(control.invalidate) as never)
    })
    this.agentPart('adg-gateway skill_focus', agent => agent.tools.register(skillFocusTool(this.skillScope)))
    // A skill the user invokes by name (`/maa-daily`) brings what it belongs to into the session's focus,
    // before dsh's skill tool looks it up for that session. Prepended: this runs before the listeners after it.
    this.agentPart('adg-gateway skill focus hook', agent => agent.on('agent/pre-step' as never, (async (payload: PreStep & { messages?: readonly unknown[] }, next: () => Promise<PreStepDecision>) => {
      try {
        const owners = invokedSkills(payload.messages ?? []).map(name => this.skillScope.ownerOf(name)).filter(o => o !== undefined)
        if (owners.length > 0) {
          await this.skillScope.setFocus(payload.agent.session.id, { scripts: owners.flatMap(o => o.scripts ?? []), games: owners.flatMap(o => o.games ?? []) }, 'add')
        }
      } catch (error) {
        log.warn(`skill focus for ${payload.agent.session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return next()
    }) as never, true))

    // What the app is called, so the agent names it right (just before the reply style, which may give it a name of its own).
    this.agentPart('adg-gateway identity section', agent => agent.systemPrompt.section({ name: 'adg:identity', order: 10_090, interpolate: false, text: () => IDENTITY_PROMPT }))

    // Reminders that earlier parts may be out of date (time-context.ts): appended to the history, so the prompt cache keeps working.
    // Prepended, so the note goes in whatever other listeners do with the step's messages.
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    this.agentPart('adg-gateway stale-context hook', agent => agent.on('agent/pre-step' as never, (async (payload: PreStep, next: () => Promise<PreStepDecision>) => {
      const decision = await next()
      if (decision.kind !== 'enter' || payload.signal.aborted) return decision
      try {
        const session = payload.agent.session
        const note = timeNote(timeFacts(session.seq, seq => session.eventAt(seq)), Date.now(), payload.step, timeZone)
        return note === undefined ? decision : { ...decision, messages: [...decision.messages, timeMessage(note)] }
      } catch (error) {
        log.warn(`stale-context reminder for ${payload.agent.session.id}: ${error instanceof Error ? error.message : String(error)}`)
        return decision
      }
    }) as never, true))

    // The person's messages between the inbox and the log (queue.ts): listed as taken while a step is prepared, and,
    // after a turn that failed, handed to a new turn instead of waiting for the person to send something else.
    this.agentPart('adg-gateway taken input', scope => {
      const failed = new WeakSet<object>()
      const offs = [
        scope.on('agent/inbox/claimed' as never, (({ agent, message }: { agent: ResumableAgent; message: InboxMessage }) => {
          this.taken.take(agent.session.id, message)
        }) as never),
        scope.on('session/event' as never, ((session: { id: string }, event: { type?: unknown; data?: { id?: unknown } }) => {
          if (event.type === 'user/message' && typeof event.data?.id === 'string') this.taken.logged(session.id, event.data.id)
        }) as never),
        scope.on('agent/error' as never, (({ agent }: { agent: object }) => { failed.add(agent) }) as never),
        scope.on('agent/status' as never, (({ agent, status }: { agent: ResumableAgent; status: unknown }) => {
          if (status !== 'idle') return
          // After dsh's own idle bookkeeping (kick's finally), which may wake the agent itself.
          setTimeout(() => {
            if (!failed.delete(agent)) {
              if (agent.status === 'idle') this.taken.clear(agent.session.id)
              return
            }
            try {
              const handed = resumeAfterError(agent, this.taken)
              if (handed > 0) log.info(`gave ${handed} waiting message(s) of ${agent.session.id} to a new turn after its turn failed`)
            } catch (error) {
              log.warn(`could not hand the waiting messages of ${agent.session.id} to a new turn: ${error instanceof Error ? error.message : String(error)}`)
            }
          }, 0)
        }) as never),
      ]
      return () => { for (const off of offs) off() }
    })

    // 备用模型 (model-fallback.ts): a model that fails for want of balance, a Key, the model itself, goes on with the next of its list.
    const fallback = new ModelFallback({
      list: sub => this.agentModels.fallbacksOf(sub),
      route: selection => this.routeNames(selection),
      lost: sessionId => this.taken.lost(sessionId),
      isOwn: sessionId => this.isOwn(sessionId),
      preferred: agent => this.configuredModel(agent.session.id, agent.session.header?.origin === 'subagent'),
      log,
    })
    this.agentPart('adg-gateway model fallback', scope => {
      const offs = [
        scope.on('agent/request' as never, ((payload: { agent?: FallbackAgent }, next: () => unknown) => {
          if (payload.agent !== undefined) {
            fallback.requested(payload.agent.session.id)
            this.readCatalog(false)
          }
          return next()
        }) as never, true),
        scope.on('session/event' as never, ((session: { id: string }, event: { type?: unknown; data?: unknown }) => { fallback.logged(session.id, event) }) as never),
        scope.on('agent/error' as never, (({ agent, error }: { agent: FallbackAgent; error: unknown }) => { fallback.failed(agent, error) }) as never),
        scope.on('agent/status' as never, (({ agent, status }: { agent: FallbackAgent; status: unknown }) => { if (status === 'idle') fallback.idle(agent) }) as never),
        scope.on('agent/disposed' as never, (({ agent }: { agent: FallbackAgent }) => { fallback.forget(agent.session.id) }) as never),
      ]
      return () => { for (const off of offs) off() }
    })
    // A turn that failed is in the conversation, not in dsh's log: the error log has it too.
    this.agentPart('adg-gateway failed turns', scope => scope.on('agent/error' as never, (({ agent, error }: { agent: ResumableAgent; error: unknown }) => {
      if (!this.isOwn(agent.session.id)) return
      const code = (error as { code?: unknown } | null)?.code
      const words = error instanceof Error ? error.stack ?? error.message : String(error)
      errorLog.record('turn', `${this.specOf(agent.session.id)?.name ?? '子 agent'} ${agent.session.id}`, `${typeof code === 'string' ? `(${code}) ` : ''}${words}`)
    }) as never))
    // The services' and models' names the card shows, and which models can be used now.
    ctx.on('llm/adapters-updated' as never, (() => this.readCatalog(true)) as never)
    void this.agentModels.loaded.then(() => this.readCatalog(true))

    // The reply style (persona@1): one system-prompt section, read at every assembly, so a change applies from the next turn.
    if (config.dataDir !== undefined) {
      const persona = new PersonaStore(config.dataDir)
      const loaded = persona.load()
      const answer = () => {
        const agents = [MAIN_AGENT.id, ...this.roles.list().map(role => role.id)]
        return {
          ...persona.current,
          prompt: personaPrompt(persona.current.persona),
          prompts: Object.fromEntries(agents.map(id => [id, personaPrompt(personaOf(persona.current, id))])),
        }
      }
      ctx.effect(() => this.registry.register({
        id: PERSONA_CAPABILITY,
        version: 1,
        methods: {
          'persona/get': async () => { await loaded; return answer() },
          'persona/set': async params => { await loaded; await persona.set(params as RequestParams<'persona/set'>); return answer() },
        },
      }), 'adg-gateway capability persona')
      // Its section is each agent's own (narrow): after the harness's guidance, before the deployment suffix (10200).
      this.persona = persona
    }

    // 用量分析 (usage@1, usage.ts): each agent's tokens by hour and model, read from its conversations' trajectories.
    const liveModeUsage = this.liveModeUsage = new LiveModeUsage(config.dataDir === undefined ? undefined : join(config.dataDir, 'usage-live-mode.json'), { warn: message => log.warn(message) })
    ctx.effect(() => () => void liveModeUsage.flush(), 'adg-gateway live mode usage')
    const ledger = new UsageLedger({
      list: async signal => (await this.ctx.sessionController.list({}, signal)).items.map(s => ({
        id: String(s.sessionId),
        sub: s.origin === 'subagent',
        ...(s.parentSessionId === undefined ? {} : { parentId: String(s.parentSessionId) }),
        ...(typeof s.updatedAt === 'number' ? { updatedAt: s.updatedAt } : {}),
        title: ((s.projections?.values as { title?: unknown } | undefined)?.title as string | undefined) ?? null,
      })),
      read: (session, signal) => this.sessionEvents(session.id, 1_000_000, signal, -1, session.sub ? session.parentId : undefined),
      agentOf: (sessionId, title) => (this.isOwn(sessionId) ? this.homes.agentOf(sessionId) ?? this.roles.of(sessionId, title) ?? MAIN_AGENT.id : undefined),
      agents: () => [{ id: MAIN_AGENT.id, name: MAIN_AGENT.name }, ...this.roles.list().map(role => ({ id: role.id, name: role.name }))],
      liveMode: () => liveModeUsage.rows(),
      log,
    })
    const prices = new UsagePriceStore(config.dataDir === undefined ? undefined : join(config.dataDir, 'usage-prices.json'))
    ctx.effect(() => this.registry.register({
      id: USAGE_CAPABILITY,
      version: 1,
      methods: {
        'usage/report': async (params, call) => {
          const { since, until } = params as RequestParams<'usage/report'>
          return ledger.report({ since, until: until ?? Date.now() }, call.signal)
        },
        'usage/prices': async () => { await prices.loaded; return prices.current },
        'usage/prices/set': async params => { await prices.loaded; return prices.set(params as RequestParams<'usage/prices/set'>) },
      },
    }), 'adg-gateway capability usage')

    // Long-term memory (memory@1): who the user is and what was done, across conversations. Each agent's prompt
    // gets its part of it (narrow); the tools write it as the agents work; 设置 → 记忆 reads and changes it.
    if (config.dataDir !== undefined) {
      const memory = new MemoryStore(join(config.dataDir, 'memory.json'), () => this.broadcast('memory/changed', {}))
      const views = new MemoryViews(memory, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
      this.memoryViews = views
      // What the agents forgot to write, read back from a conversation once it is quiet (memory-auto.ts).
      const auto = new AutoMemory({
        store: memory,
        file: join(config.dataDir, 'memory-auto.json'),
        // Back to where it stopped (oldest unread first): nothing between is passed over.
        read: (sessionId, since, signal) => this.sessionEvents(sessionId, since.maxMessages, signal, since.after),
        agentOf: sessionId => {
          const spec = this.specOf(sessionId)
          return spec === undefined || spec.subAgentOf !== undefined ? undefined : { id: spec.id, name: this.persona?.of(spec.id).name ?? spec.name }
        },
        defaultModel: () => ctx.get('agentDefaultModel')?.currentSelection() as ModelSelection | undefined,
        complete: request => this.completeOnce(request),
        log,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(config.memoryIdleMs === undefined ? {} : { idleMs: config.memoryIdleMs }),
        // Low-context mode compacts all but the last hours: what is worth keeping must be read out first.
        forced: () => this.compaction?.state().settings.lowContext === true && this.compacts(),
      })
      ctx.effect(() => () => auto.dispose(), 'adg-gateway automatic memory')
      ctx.on('api-session/status', (sessionId, running) => { if (this.isOwn(sessionId)) auto.activity(sessionId, running) })
      ctx.effect(() => this.registry.register({
        id: MEMORY_CAPABILITY,
        version: 1,
        methods: {
          'memory/list': async () => { await memory.loaded; return { items: memory.list() } },
          'memory/add': async params => {
            const { kind, scope, text } = params as RequestParams<'memory/add'>
            try { return { item: await memory.add({ kind, scope, text, by: 'user' }) } } catch (error) { throw new RpcError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)) }
          },
          'memory/update': async params => {
            const { id, text, kind, scope } = params as RequestParams<'memory/update'>
            try { return { item: await memory.update(id, { text, ...(kind === undefined ? {} : { kind }), ...(scope === undefined ? {} : { scope }) }, 'user') } } catch (error) { throw new RpcError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)) }
          },
          'memory/remove': async params => ({ removed: await memory.remove((params as RequestParams<'memory/remove'>).id) }),
          'memory/auto/get': async () => { await auto.loaded; return { ...auto.settings, ...(auto.forced ? { forced: true } : {}) } },
          'memory/auto/set': async params => auto.setSettings(params as RequestParams<'memory/auto/set'>),
        },
      }), 'adg-gateway capability memory')
      for (const tool of memoryTools({
        store: memory,
        agentOf: sessionId => this.memoryOwner(sessionId),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        wrote: (sessionId, id, entry, seq) => views.wrote(sessionId, id, entry, seq),
      })) {
        this.agentPart(`adg-gateway ${tool.name}`, agent => agent.tools.register(tool))
      }
      // What changed in the memory since a conversation's prompt was pinned (memory-view.ts), as a note before the step:
      // appended after the step's messages, so the prompt and the provider's cache stay as they are; prepended, so it goes
      // in whatever other listeners do with the step's messages.
      this.agentPart('adg-gateway memory note hook', agent => agent.on('agent/pre-step' as never, (async (payload: PreStep, next: () => Promise<PreStepDecision>) => {
        const decision = await next()
        if (decision.kind !== 'enter' || payload.signal.aborted) return decision
        try {
          const note = views.note(payload.agent.session as ViewSession)
          return note === undefined ? decision : { ...decision, messages: [...decision.messages, note] }
        } catch (error) {
          log.warn(`memory note for ${payload.agent.session.id}: ${error instanceof Error ? error.message : String(error)}`)
          return decision
        }
      }) as never, true))
      // The words of its earlier conversations (history.ts): what compaction took out of the context is still in the log,
      // and summaries archived out of it are in summaries.jsonl (low-context.ts).
      const history = historyTools({
        agentOf: sessionId => this.memoryOwner(sessionId),
        sessions: (agent, signal) => this.sessionsOf(agent, signal),
        read: (sessionId, maxMessages, signal) => this.sessionEvents(sessionId, maxMessages, signal),
        memory: id => memory.get(id),
        archived: summariesReader(join(config.dataDir, SUMMARIES_FILE)),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
      for (const tool of history) this.agentPart(`adg-gateway ${tool.name}`, agent => agent.tools.register(tool))
      // A stretch of a conversation and the app's records of it, to a folder the user names (history-export.ts).
      const exporter = historyExportTool({
        agentOf: sessionId => this.memoryOwner(sessionId),
        nameOf: agent => (agent === MAIN_AGENT.id ? MAIN_AGENT.name : this.roles.spec(agent)?.name ?? agent),
        sessions: (agent, signal) => this.sessionsOf(agent, signal),
        read: (sessionId, maxMessages, signal) => this.sessionEvents(sessionId, maxMessages, signal),
        parts: () => [...this.exportParts],
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
      this.agentPart(`adg-gateway ${exporter.name}`, agent => agent.tools.register(exporter))
      // The lasting changes its sub-agents left for it to decide (changes.ts): made as the lead's own calls.
      const pending = pendingChangesTool({
        store: this.held,
        run: async (tool, args, exec) => {
          const definition = this.parts.definition(tool)
          if (definition === undefined) throw new Error(`${tool} 现在不可用（提供它的插件没有加载）`)
          return definition.execute(args, { ...(exec as object), name: tool, arguments: args } as never)
        },
        sameAgent: (a, b) => a === b || (this.memoryOwner(a) !== undefined && this.memoryOwner(a) === this.memoryOwner(b)),
      })
      this.agentPart(`adg-gateway ${pending.name}`, agent => agent.tools.register(pending))

      // What the user just said may touch kept entries the prompt has no room for (recall.ts): they come along, once.
      // Appended after the step's messages, so the prompt cache keeps working; prepended, so it sees the step's own messages.
      const recalled = new RecallLog()
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
      this.agentPart('adg-gateway recall hook', agent => agent.on('agent/pre-step' as never, (async (payload: PreStep, next: () => Promise<PreStepDecision>) => {
        const decision = await next()
        if (decision.kind !== 'enter' || payload.signal.aborted) return decision
        try {
          const sessionId = payload.agent.session.id
          const owner = this.memoryOwner(sessionId)
          const said = saidByUser(decision.messages)
          if (owner === undefined || said === '') return decision
          await memory.loaded
          const inView = views.inView(sessionId)
          const entries = recallFor(said, memory.visibleTo(owner), owner, { timeZone: zone, already: recalled.of(sessionId), ...(inView === undefined ? {} : { inView }) })
          if (entries.length === 0) return decision
          recalled.add(sessionId, entries.map(entry => entry.id))
          return { ...decision, messages: [...decision.messages, recallMessage(recallText(entries, owner, zone), entries.map(entry => entry.id))] }
        } catch (error) {
          log.warn(`memory recall for ${payload.agent.session.id}: ${error instanceof Error ? error.message : String(error)}`)
          return decision
        }
      }) as never, true))
    }

    // Automatic compaction (compaction@1): dsh reads the same file when it starts, so a change applies after a restart.
    if (config.dataDir !== undefined) {
      const compaction = new CompactionStore(config.dataDir)
      this.compaction = compaction
      ctx.effect(() => this.registry.register({
        id: COMPACTION_CAPABILITY,
        version: 1,
        methods: {
          'compaction/get': () => ({ ...compaction.state(), available: this.compacts() }),
          'compaction/set': async params => ({ ...await compaction.set((params as RequestParams<'compaction/set'>).settings, this.outputLimit), available: this.compacts() }),
        },
      }), 'adg-gateway capability compaction')
    }

    // The window's own marks (uiState@1): kept here, since the desktop page's localStorage is new at every start.
    if (config.dataDir !== undefined) {
      const uiState = new UiStateStore(config.dataDir)
      ctx.effect(() => this.registry.register({
        id: UI_STATE_CAPABILITY,
        version: 1,
        methods: {
          'uiState/get': () => uiState.get(),
          'uiState/set': params => uiState.set((params as RequestParams<'uiState/set'>).values),
        },
      }), 'adg-gateway capability uiState')
    }

    // Skills the agent saved (the UI offers it after a new multi-step job): kept in this app's own data and
    // registered for its agents only, not in a skill folder other agents on the machine read.
    if (config.skillsDir !== undefined) {
      const dir = config.skillsDir
      let savedSkills: { registered: Map<string, () => void>; register(name?: string): Promise<void> } | undefined
      const deps: SkillSaveDeps = {
        dir,
        taken: async () => (await ctx.get('skills')?.list({ ...(this.workspace === undefined ? {} : { cwd: this.workspace }) }) ?? []).filter(s => savedSkills?.registered.has(s.name) !== true).map(s => s.name),
        saved: async name => { await savedSkills?.register(name); this.broadcast('skills/changed', {}) },
      }
      ctx.inject(['skills'], scoped => {
        const registered = new Map<string, () => void>()
        const register = async (name?: string) => {
          for (const skill of await userSkills(dir)) {
            if (name !== undefined && skill.name !== name) continue
            registered.get(skill.name)?.()
            try {
              registered.set(skill.name, this.skillScope.register({ name: skill.name, description: skill.description, content: skill.content, source: 'custom', path: skill.path, resourceBase: { kind: 'directory', path: dirname(skill.path) }, ...(skill.owner === undefined ? {} : { owner: skill.owner }) }))
            } catch (error) {
              log.warn(`saved skill ${skill.name} not registered: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
        void register().catch(error => log.warn(`saved skills not loaded: ${String(error)}`))
        scoped.effect(() => () => { for (const dispose of registered.values()) dispose(); registered.clear() }, 'adg-gateway saved skills')
        savedSkills = { registered, register }
        this.savedSkills = {
          registered, deps,
          remove: async name => {
            if (!(await removeSkill(dir, name))) throw new RpcError(ErrorCode.InvalidParams, `「${name}」不是这里存的技能，删不了`)
            registered.get(name)?.()
            registered.delete(name)
            log.info(`skill deleted on the 技能 page: ${name}`)
            this.broadcast('skills/changed', {})
          },
        }
        scoped.effect(() => () => { this.savedSkills = undefined }, 'adg-gateway saved skills api')
      })
      const save = skillSaveTool(deps)
      this.agentPart('adg-gateway skill_save', agent => agent.tools.register({ ...save, execute: async (args, exec) => { await this.guardTool(exec); return save.execute(args, exec) } }))
    }

    // Session list deltas come from the controller's own lifecycle events (a shared dsh's other chats are not this app's).
    ctx.on('api-session/added', summary => {
      if (this.isOwn(summary.sessionId)) this.broadcast('sessions/changed', { kind: 'upsert', item: toSessionItem(summary, (id, title) => this.roles.of(id, title), id => this.roles.requestedBy(id), id => this.homes.agentOf(id)) })
    })
    ctx.on('api-session/removed', sessionId => {
      if (this.isOwn(sessionId)) this.broadcast('sessions/changed', { kind: 'removed', sessionId })
    })
    ctx.on('api-session/status', (sessionId, running) => {
      if (this.isOwn(sessionId)) this.broadcast('sessions/changed', { kind: 'upsert', item: { id: sessionId, running } })
    })
    ctx.on('api-session/activity', (sessionId, updatedAt) => {
      if (this.isOwn(sessionId)) this.broadcast('sessions/changed', { kind: 'upsert', item: { id: sessionId, updatedAt } })
    })
    ctx.on('api-session/error', (sessionId, message) => {
      if (this.isOwn(sessionId)) this.broadcast('session/error', { sessionId, message })
    })

    // Titles change through projections, so follow the host-wide control stream.
    ctx.effect(() => {
      const controller = new AbortController()
      void this.followTitles(controller.signal, log)
      return () => controller.abort()
    }, 'adg-gateway title feed')

    const staticDir = config.staticDir ?? (existsSync(join(BUNDLED_UI, 'index.html')) ? BUNDLED_UI : undefined)

    // Under dsh's own web server, at /adg/: its login guards the page and the socket, so no token (the dsh plugin).
    // A dsh before 0.3 does not check a route's login itself, and passes no peer: nobody gets in there.
    ctx.inject(['webServer'], scoped => {
      const web = scoped.get('webServer' as never) as unknown as WebServerSlice
      scoped.effect(() => web.register({
        kind: 'prefix',
        path: MOUNT,
        auth: 'required',
        handler: (req, res, peer) => {
          if (peer === undefined) {
            res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('请从 dsh 的界面打开')
            return
          }
          serveMounted(staticDir, req, res)
        },
      }), 'adg-gateway mount')
      scoped.effect(() => web.registerUpgrade({
        path: `${MOUNT}/rpc`,
        auth: 'required',
        handler: (req, socket, head, peer) => {
          if (peer === undefined) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            return
          }
          this.sockets.upgrade(req, socket, head)
        },
      }), 'adg-gateway mount socket')
      log.info(`UI under dsh's web server at ${MOUNT}/`)
    })

    ctx.effect(() => () => {
      for (const peer of this.peers) peer.close()
      this.peers.clear()
      void this.sockets.close()
    }, 'adg-gateway sockets')

    if (config.listen === false) return
    const token = config.token ?? keptToken(config.dataDir, log)
    ctx.effect(async () => {
      const server = await startServer({
        host: config.host ?? '127.0.0.1',
        port: config.port ?? 3290,
        token,
        ...(staticDir === undefined ? {} : { staticDir }),
        trustedHosts: config.trustedHosts ?? [],
        sockets: this.sockets,
      })
      const host = (config.host ?? '127.0.0.1').includes(':') ? `[${config.host}]` : (config.host ?? '127.0.0.1')
      this.url = `http://${host}:${server.port}/?token=${token}`
      // stderr, like the launcher's own URL line: stdout may belong to another protocol.
      process.stderr.write(`adg gateway: ${this.url}
`)
      if (config.openBrowser === true) openInBrowser(this.url, log)
      log.info(`protocol endpoint: ws://${host}:${server.port}/rpc?token=${token}`)
      return () => server.close()
    }, 'adg-gateway server')
  }

  /** One protocol client's socket, from the own port or dsh's web server. */
  private accept(socket: WebSocket, validateResults: boolean, log: ReturnType<Context['logger']>): void {
    const peer = new Peer(socket, {
      registry: this.registry,
      validateResults,
      log,
      onInitialized: ready => {
        for (const request of this.approvals.open()) if (this.isOwn(request.sessionId)) ready.notify('approval/requested', request)
        for (const request of this.questions.open()) if (this.isOwn(request.sessionId)) ready.notify('question/requested', request)
      },
    })
    this.peers.add(peer)
    socket.on('message', (data, isBinary) => {
      if (!isBinary) peer.receive(data.toString())
    })
    socket.on('close', () => {
      this.peers.delete(peer)
      peer.close()
    })
    socket.on('error', error => log.warn(`socket error: ${error.message}`))
  }

  /**
   * Is work of this conversation's task still going elsewhere: a sub-agent of
   * it working, or work it handed to a colleague not back yet? Low-context mode
   * (low-context.ts) compacts only once there is none.
   */
  workPending(sessionId: string): boolean {
    for (const agent of this.agents.values()) {
      const header = agent.session.header
      if (header?.origin === 'subagent' && header.parentSession === sessionId && (agent as { status?: string }).status === 'running') return true
    }
    return (this.handOffDesk as { waitingOn?(sessionId: string): boolean } | undefined)?.waitingOn?.(sessionId) === true
  }

  /** Is this one of the app's sessions? Every session is, unless the dsh is shared (Config.shared). */
  isOwn(sessionId: string): boolean {
    if (!this.shared || this.own.has(sessionId)) return true
    // A sub-agent is its parent's.
    const parent = this.agents.get(sessionId)?.session.header?.parentSession
    return parent !== undefined && this.own.has(parent)
  }

  /** What a new session of the app's is created with besides its folder: its agent preset when the dsh is shared. */
  sessionPreset(): { agentPreset?: string } {
    return this.shared ? { agentPreset: AGENT_PRESET } : {}
  }

  /**
   * A role agent (roles.ts), from the plugin that does its work: its sessions
   * are listed under it. Call in an effect; returns how to take it back.
   */
  role(spec: RoleSpec): () => void {
    const dispose = this.roles.register(spec)
    // Its sessions' agents already running (resumed before the plugin loaded, or the role changed) get narrowed now.
    for (const agent of this.agents.values()) if (this.roles.tagged(agent.session.id) === spec.id || agent.session.header?.origin === 'subagent') this.narrow(agent)
    return () => {
      dispose()
      // Taken back: its agents still running get their tools back (or the role that replaced it).
      for (const [agent, held] of this.narrowed) if (held.spec === spec) this.narrow(agent)
    }
  }

  /** Every model that can be used now, by service: dsh's `modelController`, looked up when asked (it mounts with dsh's settings pages). */
  private modelCatalog(): ReturnType<ModelController['catalog']> {
    const models = this.ctx.get('modelController')
    return models === undefined ? Promise.reject(new Error('dsh 的模型目录还没有加载好，稍后再试')) : models.catalog()
  }

  /** Is this tool kept from an agent (its role, 设置 → 权限)? The app's root tool registries ask (tool-registry.ts). */
  hidesTool(agent: unknown, tool: string): boolean {
    return this.narrowed.get(agent as LiveAgent)?.hides(tool) === true
  }

  /**
   * Narrow a role session's agent to its role: hide the app's tools the role
   * does not keep (tool-registry.ts leaves them out), and add its duty to its
   * system prompt. The duty is registered on the agent's own scope, so other
   * agents are untouched and it goes with the agent. A session of the app's not (yet) tagged is the main agent's
   * (MAIN_AGENT); a shared dsh's other chats are left as they are.
   */
  private narrow(agent: LiveAgent): void {
    const spec = this.specOf(agent.session.id)
    const held = this.narrowed.get(agent)
    // Its one conversation is for deciding and summing up. Another of its sessions is a one-off: nothing to keep clear.
    const home = this.homes.agentOf(agent.session.id) !== undefined
    // 设置 → 权限 areas set to 不允许: their tools are not offered at all, so no agent plans around calling them.
    const deniedTools = this.permissions.deniedTools()
    const denied = deniedTools.join(',')
    if (held?.spec === spec && held?.home === home && held?.denied === denied) return
    held?.dispose()
    this.narrowed.delete(agent)
    if (spec === undefined) return
    const disposers: (() => void)[] = []
    // Asked at every step, so a tool registered later is judged too.
    const hides = (tool: string) => deniedTools.includes(tool) || hiddenTools(spec, this.parts.tools, [tool], home).length > 0
    try {
      const tools = agent.ctx.tools
      // Its registry already leaves these out; this says why, should a call to one still come through.
      disposers.push(tools.guard(exec => {
        if (exec.name === 'wait_agent') return '子任务的终态会自动送达。已收到交付通知就直接处理结果；只剩未交付的任务时结束本轮。'
        if (deniedTools.includes(exec.name)) return `用户在「设置 → 权限」里把「${areaOf(exec.name)?.title ?? exec.name}」设成了不允许。${REFUSAL_RULE}`
        if (hides(exec.name)) return home && handsOn(exec.name) ? HANDS_ON_REFUSAL(exec.name) : `${spec.name}不能用 ${exec.name}`
        return undefined
      }))
      // Handed work by another agent, it asks that agent: a question put to the person from here is one 助手 never hears of.
      if (spec.subAgentOf === undefined) {
        disposers.push(tools.guard(exec => (exec.name === 'ask_user_question' ? (this.handOffDesk as { askRefusal?(sessionId: string): string | undefined } | undefined)?.askRefusal?.(agent.session.id) : undefined)))
      }
    } catch (error) {
      this.log.warn(`tools of the ${spec.name} agent (${agent.session.id}): ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      // Every agent, sub-agents too: the app's own program, data and settings are not theirs (the guard refuses those writes).
      const duty = [spec.duty, APP_FILES_RULE, REFUSAL_RULE, spec.subAgentOf === undefined ? ROLE_CLOSING : undefined].filter(text => text !== undefined && text !== '').join('\n\n')
      const text = spec === MAIN_AGENT ? () => `${mainDuty(this.roles.members(), this.ctx.get('computerUse' as never) !== undefined && !deniedTools.includes('cua'))}\n\n${APP_FILES_RULE}\n\n${REFUSAL_RULE}` : () => duty
      // After the app's identity, before the reply style.
      disposers.push(agent.ctx.systemPrompt.section({ name: 'adg:role', order: 10_095, interpolate: false, text }))
      // What it remembers of the user (memory.ts): a sub-agent reads its lead's, and leaves the writing to it.
      // Pinned for the conversation, so a change to the memory leaves the prompt as it is (memory-view.ts).
      const views = this.memoryViews
      if (views !== undefined) {
        const owner = memoryOwnerOf(spec)
        disposers.push(agent.ctx.systemPrompt.section({ name: 'adg:memory', order: 10_098, interpolate: false, text: () => views.section(agent as unknown as ViewAgent, owner, spec.subAgentOf) }))
      }
      // A sub-agent answers its parent alone, and its answer is data: no team, no reply style.
      if (spec.subAgentOf === undefined) {
        const persona = this.persona
        const known = (member: { readonly id: string; readonly name: string; readonly description: string }) => ({ ...member, alias: persona?.of(member.id).name })
        disposers.push(agent.ctx.systemPrompt.section({ name: 'adg:team', order: 10_096, interpolate: false, text: () => teamPrompt(spec, known(MAIN_AGENT_MEMBER), this.roles.members().map(known), { browser: this.parts.tools.has('browser_navigate') }) }))
        if (persona !== undefined) disposers.push(agent.ctx.systemPrompt.section({ name: 'adg:persona', order: 10_100, interpolate: false, text: () => personaPrompt(persona.of(spec.id)) }))
      }
    } catch (error) {
      this.log.warn(`duty of the ${spec.name} agent (${agent.session.id}): ${error instanceof Error ? error.message : String(error)}`)
    }
    this.narrowed.set(agent, { spec, home, denied, hides, dispose: () => { for (const dispose of disposers) dispose() } })
  }

  /**
   * Note that the app refused an agent's call (the guard's blocks; the gateway notes its own):
   * @returns what to add to the refusal, saying what to do now (refusals.ts).
   */
  refused(exec: { readonly name: string; readonly arguments?: unknown; readonly agent?: unknown }, kind: RefusalKind, reason: string): string {
    const sessionId = (exec.agent as { session?: { id?: string } } | undefined)?.session?.id
    if (sessionId === undefined) return ''
    const note = this.refusals.record(sessionId, { kind, tool: exec.name, ...(exec.arguments === undefined ? {} : { args: exec.arguments }), reason })
    this.log.info(`refused ${exec.name} in ${sessionId}: ${kind} (${this.refusals.count(sessionId)} this turn)`)
    return note
  }

  /** An agent's own conversations (not its sub-agents'), newest first. */
  private async sessionsOf(agent: string, signal: AbortSignal): Promise<{ id: string; title: string | null; updatedAt?: number }[]> {
    const { items } = await this.ctx.sessionController.list({}, signal)
    return items
      .filter(s => s.origin !== 'subagent' && this.isOwn(String(s.sessionId)) && this.memoryOwner(String(s.sessionId)) === agent)
      .map(s => ({ id: String(s.sessionId), title: ((s.projections?.values as { title?: unknown } | undefined)?.title as string | undefined) ?? null, ...(typeof s.updatedAt === 'number' ? { updatedAt: s.updatedAt } : {}) }))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  /**
   * A session's records as protocol events, oldest first, back to about
   * `maxMessages` messages (history.ts), or only as far back as the record
   * after `stopAt` when that comes first (automatic memory, memory-auto.ts).
   * A sub-agent's needs its parent (`parentId`).
   */
  private async sessionEvents(sessionId: string, maxMessages: number, signal: AbortSignal, stopAt = -1, parentId?: string): Promise<SessionEvent[]> {
    const controller = new AbortController()
    const stop = () => controller.abort()
    signal.addEventListener('abort', stop, { once: true })
    // dsh reaches a sub-agent's log only through its parent.
    const address = parentId === undefined
      ? { kind: 'session', sessionId: sessionId as never } as const
      : { kind: 'subagent', parentSessionId: parentId as never, childSessionId: sessionId as never, mode: 'unknown' } as const
    const PAGE = 400
    try {
      const iterator = this.ctx.sessionController.follow({ address, maxMessages: Math.min(PAGE, maxMessages) }, controller.signal)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done === true || first.value.type !== 'snapshot') return []
      const snapshot = first.value
      let events = convertRecords(snapshot.records)
      let more = snapshot.hasMore
      for (let read = PAGE; more && read < maxMessages && events.length > 0 && events[0]!.seq > stopAt; read += PAGE) {
        const page = await this.ctx.sessionController.page({ address, throughSeq: snapshot.cursor, beforeSeq: events[0]!.seq, maxMessages: PAGE }, controller.signal)
        events = [...convertRecords(page.records), ...events]
        more = page.hasMore
      }
      return events
    } finally {
      signal.removeEventListener('abort', stop)
      controller.abort()
    }
  }

  /** One model call outside any conversation, for its text (dsh's llm service). */
  /**
   * Something an agent writes for the user in one model call, outside any
   * conversation (the daily report): who it is, what it remembers, its reply
   * style and its model, no tools. No session is made, so none is left
   * behind and nothing is handed back to its own conversation to summarize again.
   * @throws Error when the agent is unknown or no model is set.
   */
  async writeAs(agentId: string, prompt: string, signal: AbortSignal): Promise<string> {
    const spec = agentId === MAIN_AGENT.id ? MAIN_AGENT : this.roles.spec(agentId)
    if (spec === undefined) throw new Error(`没有这个 agent：${agentId}`)
    const selection = this.agentModel(agentId) ?? (this.ctx.get('agentDefaultModel')?.currentSelection() as ModelSelection | undefined)
    if (selection === undefined) throw new Error('还没有设置模型')
    const system = [
      `你是 MultiGameAssistant（多游戏助手）的「${spec.name}」agent。这一次只写一段给用户看的文字：不调用工具，不提问，直接给出正文。`,
      spec === MAIN_AGENT ? '' : spec.duty ?? '',
      this.memoryViews?.current(agentId) ?? '',
      this.persona === undefined ? '' : voicedPrompt(personaPrompt(this.persona.of(agentId))),
    ].filter(part => part !== '').join('\n\n')
    return (await this.completeOnce({ selection, system, prompt, signal })).trim()
  }

  private async completeOnce(request: { selection: ModelSelection; system: string; prompt: string; signal: AbortSignal }): Promise<string> {
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('no model service')
    const { provider, model, reasoningEffort } = request.selection
    let text = ''
    for await (const chunk of llm.stream({
      provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as never }),
      system: request.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
      maxTokens: 4000,
      signal: request.signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) throw new Error(chunk.reason.failure.message)
    }
    return text
  }

  /** Whose memory an agent in this session reads and writes: its own agent's (a sub-agent's lead's); none for other chats. */
  private memoryOwner(sessionId: string): string | undefined {
    return this.leadOf(sessionId)
  }

  /**
   * The lead agent a session's agent is, or works for: its role's id (`main`
   * for 助手), and for a sub-agent its lead's. What a tool reads to know whose
   * hands it is in (only 编排's save pipelines outright). Undefined for chats
   * that are not the app's.
   */
  leadOf(sessionId: string): string | undefined {
    const spec = this.specOf(sessionId)
    return spec === undefined ? undefined : memoryOwnerOf(spec)
  }

  /** The conversation that opened this sub-agent; undefined for any other session. */
  parentSession(sessionId: string): string | undefined {
    const header = this.agents.get(sessionId)?.session.header
    return header?.origin === 'subagent' ? header.parentSession : undefined
  }

  /** The agent working in a session, as other agents address it. A sub-agent is nobody to them. */
  agentOfSession(sessionId: string): { id: string; name: string } | undefined {
    const owner = this.appChildren.has(sessionId) ? this.parentSession(sessionId) : undefined
    const spec = this.specOf(owner ?? sessionId)
    return spec === undefined || spec.subAgentOf !== undefined ? undefined : { id: spec.id, name: spec.name }
  }

  /**
   * Tell the UI that an agent set a timed task (schedule_task_save, whose
   * value carries the task) or a reminder for itself (schedule_create, found
   * again among the reminders by its words). Only the app's own agents: a
   * shared dsh's other chats are nothing of ours.
   */
  private async announceSchedule(exec: AgentToolCall, value: unknown): Promise<void> {
    if (exec.agent === undefined) return
    const spec = this.specOf(exec.agent.session.id)
    if (spec === undefined) return
    const by = spec.subAgentOf === undefined ? spec.id : spec.id.replace(/:sub$/, '')
    if (exec.name === 'schedule_task_save') {
      const task = (value as { task?: { id: string; agent: string; title: string; schedule: PipelineSchedule } } | null)?.task
      if (task === undefined) return
      this.broadcast('schedule/agentSet', { kind: 'task', id: task.id, by, agent: task.agent, title: task.title, when: timetableText(task.schedule), changed: typeof exec.arguments['id'] === 'string' })
      return
    }
    const prompt = typeof exec.arguments['prompt'] === 'string' ? exec.arguments['prompt'] : ''
    const reminder = (await this.reminders().catch(() => [])).find(r => r.prompt === prompt)
    this.broadcast('schedule/agentSet', {
      kind: 'reminder',
      ...(reminder === undefined ? {} : { id: reminder.id }),
      by,
      agent: reminder?.agent ?? by,
      title: reminder?.title ?? (prompt.split('\n')[0] ?? '').slice(0, 40),
      when: reminder === undefined ? '' : reminder.rule === '一次' ? `一次 · ${new Date(reminder.next).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : reminder.rule,
      changed: false,
    })
  }

  /**
   * What an agent in this session is: its role, 助手 for the app's other
   * sessions, and for a sub-agent, its parent's made into a sub-agent's.
   * A shared dsh's other chats, and their sub-agents, are nothing of ours.
   */
  /**
   * A sub-agent's call that makes a lasting change (DECISION_AREAS) its brief does not allow: held
   * for its lead instead of made, and the sub-agent told so in place of the result (changes.ts).
   * @returns the result to give, or undefined to make the call.
   */
  private holdForLead(exec: { name: string; agent?: { session: { id: string } }; arguments: Record<string, unknown> }): unknown {
    const sessionId = exec.agent?.session.id
    if (sessionId === undefined) return undefined
    const area = decisionOf(exec.name, exec.arguments)
    if (area === undefined || this.specOf(sessionId)?.subAgentOf === undefined) return undefined
    if (this.grantsOf(sessionId).has(area.id)) return undefined
    const lead = this.parentSession(sessionId)
    if (lead === undefined) return undefined
    const change = this.held.hold({ tool: exec.name, args: exec.arguments, area, from: sessionId, lead })
    this.log.info(`held ${change.id} for ${lead}: ${exec.name} from ${sessionId}`)
    const text = heldNote(change)
    return { isError: false, value: { held: change.id, kind: area.title, summary: change.summary, note: text }, content: [{ type: 'text', text }] }
  }

  /**
   * What a sub-agent's brief lets it change itself: its first message from its parent (source
   * `user`), not dsh's notes before it (the working directory it starts in, the runtime context…).
   */
  private grantsOf(sessionId: string): Set<string> {
    const known = this.grants.get(sessionId)
    if (known !== undefined) return known
    const session = this.agents.get(sessionId)?.session as { seq?: number; eventAt?(seq: number): TimedEvent | undefined } | undefined
    let granted = new Set<string>()
    for (let seq = 0; session?.eventAt !== undefined && seq <= (session.seq ?? 0) && seq <= 200; seq++) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const kind = (event.data as { source?: { kind?: unknown } } | undefined)?.source?.kind
      if (kind !== undefined && kind !== 'user') continue
      granted = grantsIn(eventText(event))
      break
    }
    this.grants.set(sessionId, granted)
    while (this.grants.size > 500) this.grants.delete(this.grants.keys().next().value!)
    return granted
  }

  private specOf(sessionId: string): RoleSpec | undefined {
    const header = this.agents.get(sessionId)?.session.header
    if (header?.origin === 'subagent' && header.parentSession !== undefined) {
      const parent = this.specOf(header.parentSession)
      if (parent === undefined) return undefined
      if (parent.subAgentOf !== undefined) return parent
      if (this.appChildren.has(sessionId)) {
        let assigned = this.assignedSpecs.get(parent)
        if (!assigned) {
          const child = subAgentSpec(parent)
          const tools = new Set(['agent_message', 'ask_user_question', ...(parent.id === 'intervene' ? ['intervention_done'] : [])])
          assigned = { ...child, hide: (child.hide ?? []).filter(name => !tools.has(name)),
            duty: child.duty?.replace('你问不了用户，也不能交给别的 agent：缺什么就写进回复，由「' + parent.name + '」去问。', '需要补充信息时通过当前委派线索联系发起方；直接由软件发起的任务可以询问用户。') ?? '' }
          this.assignedSpecs.set(parent, assigned)
        }
        return assigned
      }
      let child = this.subAgentSpecs.get(parent)
      if (child === undefined) this.subAgentSpecs.set(parent, child = subAgentSpec(parent))
      return child
    }
    const role = this.roles.tagged(sessionId)
    return role === undefined ? (this.isOwn(sessionId) ? MAIN_AGENT : undefined) : this.roles.spec(role)
  }

  /**
   * Resolves once the agent is done with what it has running: idle, with no
   * sub-agent still working and no reply to one still to come. A parent waiting
   * on sub-agents ends its turn, so a turn's end does not say the work is over.
   * The check is dsh's own for a host waiting on an agent: idle, children
   * joined, and nothing new in the session across that.
   */
  async settled(sessionId: string, signal: AbortSignal): Promise<void> {
    const subagents = (this.ctx.get as (name: string) => unknown)('subagents') as SubagentService | undefined
    const stopped = new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
    for (;;) {
      if (signal.aborted) return
      const agent = this.agents.get(sessionId)
      if (agent === undefined) return
      await Promise.race([agent.whenIdle?.(), stopped])
      if (signal.aborted) return
      const before = agent.session.seq
      const joined = await Promise.race([subagents?.waitForTreeWork(agent) ?? false, stopped.then(() => false)])
      await Promise.race([agent.whenIdle?.(), stopped])
      if (!joined && agent.session.seq === before) return
    }
  }

  promptChild(request: ChildPrompt, signal: AbortSignal): Promise<{ messageId: string }> {
    const service = (this.ctx.get as (name: string) => unknown)('subagents') as SubagentService | undefined
    if (!service) throw new Error('原生子代理服务未加载')
    return service.prompt(request, signal)
  }

  /** App actions are addressed to an agent's home. dsh owns child membership, model selection, settlement and parent delivery. */
  async runChild(owner: string, childId: string, title: string, instruction: string, signal: AbortSignal, images: readonly Buffer[] = []): Promise<string> {
    if (!this.homes.agentOf(owner)) throw new Error('任务必须从助手的主对话派发')
    const service = (this.ctx.get as (name: string) => unknown)('subagents') as SubagentService | undefined
    if (!service) throw new Error('原生子代理服务未加载')
    const resolved = await this.ctx.sessionController.resolveAgent(owner as never)
    if (!('agent' in resolved)) throw new Error('无法恢复负责这项任务的主助手')
    const parent = resolved.agent
    signal.throwIfAborted()
    const ptc = this.compaction?.state().settings.ptcSubagents ?? true
    this.appChildren.add(childId)
    try {
      const activation = await service.startActivation({
        provider: 'spawn', parent, childId, label: title,
        ...(ptc ? { agentPreset: this.shared ? 'mga-ptc' : 'ptc' } : {}),
        prompt: [{ type: 'text', text: instruction }, ...images.map(png => ({ type: 'image', mediaType: 'image/png', data: png.toString('base64') }))],
        delivery: 'parent', signal,
      })
      let stopping: Promise<void> | undefined
      const cancel = () => { stopping ??= activation.dispose(); void stopping.catch(() => {}) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (signal.aborted) { cancel(); signal.throwIfAborted() }
        // A waking turn consumes all next-step context but only one next-turn message.
        // Leave that turn for the native settlement, which carries the child's result.
        await parent.send({
          id: randomUUID(), role: 'user',
          content: [{ type: 'text', text: `（你负责的子任务：${title}）\n已将下列指令派给你的子 agent「${activation.name}」。它会直接向你交付结果。结论会自动送达：收到后按下面的完成标准核对它带回的证据，再汇报。等待期间可以处理其他消息，无需轮询或重复派发。\n\n${instruction}` }],
          source: { kind: 'adg-task-dispatched', form: 'notice', summary: title, childId },
        } as never, 'next-step', false)
        const result = await activation.result
        signal.throwIfAborted()
        if (result.stopReason === 'aborted' || result.stopReason === 'interrupted') throw new DOMException(result.diagnostic || '子任务已停止', 'AbortError')
        if (result.stopReason !== 'completed') throw new Error(result.diagnostic || `子任务中断（${result.stopReason}）`)
        const answer = result.output.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n').trim()
        if (!answer) throw new Error('子代理结束时没有交回结论')
        return answer
      } catch (error) {
        cancel()
        throw error
      } finally {
        signal.removeEventListener('abort', cancel)
        await stopping
      }
    } finally {
      this.appChildren.delete(childId)
      const child = this.agents.get(childId)
      if (child) this.narrow(child)
    }
  }

  stopSubAgent(sessionId: string): void {
    const parent = this.agents.get(sessionId)?.session.header?.parentSession
    if (parent === undefined) return
    ;((this.ctx.get as (name: string) => unknown)('subagents') as SubagentService | undefined)?.interrupt(sessionId, { kind: 'user' })
  }

  /** Stop the sub-agents working under this session's agent (a hand-off called off stops them with it). */
  stopSubAgents(sessionId: string): void {
    for (const agent of this.agents.values()) {
      if (this.appChildren.has(agent.session.id) || agent.session.header?.parentSession !== sessionId || agent.session.header.origin !== 'subagent') continue
      try { this.stopSubAgent(agent.session.id) } catch (error) { this.log.warn(`stopping sub-agent ${agent.session.id}: ${error instanceof Error ? error.message : String(error)}`) }
    }
  }

  /** dsh's schedule service (schedule_create's reminders), when loaded. */
  schedule(): ScheduleService | undefined {
    return (this.ctx.get as (name: string) => unknown)('schedule') as ScheduleService | undefined
  }

  /** The reminders the agents set for themselves, soonest first (reminders.ts). */
  async reminders(): Promise<AgentReminder[]> {
    const entries = await this.schedule()?.catalog().catch(() => []) ?? []
    return remindersOf(entries, sessionId => this.homes.agentOf(sessionId) ?? this.roles.of(sessionId, undefined) ?? MAIN_AGENT.id)
  }

  /** The model set for an agent's own conversations; undefined: the default model (助手's always, and any agent not set). */
  agentModel(agentId: string): ModelSelection | undefined {
    if (agentId === MAIN_AGENT.id || this.roles.spec(agentId) === undefined) return undefined
    return this.agentModels.of(agentId)
  }

  /**
   * Read the model catalog again for the fallback card's names and which
   * fallback models can be used; `force` false: at most once a minute. Never throws.
   */
  private readCatalog(force: boolean): void {
    if (this.catalogReading || (!force && Date.now() - this.catalogReadAt < 60_000)) return
    this.catalogReading = true
    this.catalogReadAt = Date.now()
    void this.modelCatalog()
      .then(catalog => {
        this.catalogNames = new Map(catalog.groups.map(g => [g.id, { name: g.name, models: new Map(g.models.map(m => [m.id, m.name])) }]))
      })
      .catch(error => this.log.warn(`reading the model catalog for the fallback models: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.catalogReading = false })
  }

  /** A model's service and model names; undefined: the catalog was read and has no such model now. */
  private routeNames(selection: { provider: string; model: string }): { providerName: string; modelName: string } | undefined {
    if (this.catalogNames === undefined) return { providerName: selection.provider, modelName: selection.model }
    const group = this.catalogNames.get(selection.provider)
    const model = group?.models.get(selection.model)
    return group === undefined || model === undefined ? undefined : { providerName: group.name, modelName: model }
  }

  /** The model an agent's sub-agents are given: theirs, else every sub-agent's; undefined: whatever the agent is using. */
  subAgentModel(agentId: string): ModelSelection | undefined {
    return this.agentModels.subOf(agentId)
  }

  /** The model an agent's own conversations use now: its own, else the default. */
  private effectiveModel(agentId: string): ModelSelection | undefined {
    return this.agentModel(agentId) ?? this.ctx.get('agentDefaultModel')?.currentSelection() as ModelSelection | undefined
  }

  /**
   * The model 设置 → 模型 gives a session now: its agent's (or the default) for an agent's own conversation,
   * the sub-agent model for a sub-agent. undefined: none of its own (a sub-agent working with its agent's
   * model, a session given a model through `session/selectModel`).
   */
  private configuredModel(sessionId: string, sub: boolean): ModelSelection | undefined {
    if (this.ownModel.has(sessionId)) return undefined
    if (sub) {
      const spec = this.specOf(sessionId)
      return spec?.subAgentOf === undefined ? undefined : this.subAgentModel(memoryOwnerOf(spec))
    }
    return this.effectiveModel(this.homes.agentOf(sessionId) ?? this.roles.of(sessionId, undefined) ?? MAIN_AGENT.id)
  }

  /**
   * 设置 → 模型 alone decides an agent's model: an agent's own conversation whose model is not the one set
   * there (picked in the conversation before, a fallback left over) goes back to it as its agent loads,
   * before its first step. Sub-agents are routed apart (routeSubAgent). Never throws.
   */
  private alignModel(agent: LiveAgent): void {
    if (agent.model === undefined || agent.session.header?.origin === 'subagent' || !this.isOwn(agent.session.id)) return
    const wanted = this.configuredModel(agent.session.id, false)
    const current = agent.model.current()
    if (wanted === undefined || (current !== undefined && sameChoice(current, wanted))) return
    try {
      agent.model.select({ provider: wanted.provider, model: wanted.model, ...(wanted.reasoningEffort === undefined ? {} : { reasoningEffort: wanted.reasoningEffort }) })
      this.log.info(`${agent.session.id}: back on the model set in 设置 → 模型 (${wanted.provider}/${wanted.model})`)
    } catch (error) {
      this.log.warn(`${agent.session.id}: could not put it on ${wanted.provider}/${wanted.model}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Give a new session of an agent's its model, when that is not the default (which it has already). */
  async applyAgentModel(sessionId: string, agentId: string): Promise<void> {
    const model = this.agentModel(agentId)
    if (model === undefined) return
    await this.selectSessionModel(sessionId, model).catch(error => this.log.warn(`giving ${sessionId} the model of ${agentId}: ${error instanceof Error ? error.message : String(error)}`))
  }

  /**
   * Choose a session's model for that session alone. dsh's own choice also
   * saves it as the default model, which would hand one agent's model (or a
   * pick in one conversation) to every new session: the default is put back as
   * it was. One choice at a time, so each finds the default as the person set it.
   */
  selectSessionModel(sessionId: string, selection: ModelSelection): Promise<ModelSelection> {
    return this.oneModelChoice(async () => {
      const defaults = this.ctx.get('agentDefaultModel')
      const before = defaults?.currentSelection()
      const { selected } = await this.ctx.sessionController.selectModel({ sessionId: sessionId as never, ...selection } as never)
      if (defaults !== undefined && before !== undefined && !sameRoute(before, selected)) await defaults.saveSelection(before)
      return { provider: selected.provider, model: selected.model, ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: String(selected.reasoningEffort) }) }
    })
  }

  private oneModelChoice<T>(choose: () => Promise<T>): Promise<T> {
    const result = this.modelChoices.then(choose)
    this.modelChoices = result.catch(() => {})
    return result
  }

  /** After a model setting changed: these agents' one conversations switch at their next request. Never throws. */
  private async refreshHomes(agentIds: readonly string[]): Promise<void> {
    await this.homes.loaded.catch(() => {})
    for (const agentId of new Set(agentIds)) {
      const sessionId = this.homes.get(agentId)
      const model = this.effectiveModel(agentId)
      if (sessionId === undefined || this.archived.has(sessionId) || model === undefined) continue
      await this.selectSessionModel(sessionId, model).catch(error => this.log.warn(`switching the model of ${agentId}'s conversation: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  /**
   * A sub-agent works with its agent's sub-agent model when one is set
   * (agent-models.ts); else dsh gives it its parent's. The choice is made as
   * the sub-agent is created (agent.model, as dsh's own model choice is), so its
   * steps use that model from the first and its system prompt names it. A model
   * that cannot be resolved is tried against the configured child fallback list.
   */
  private async routeSubAgent(agent: LiveAgent): Promise<void> {
    if (agent.session.header?.origin !== 'subagent' || !this.isOwn(agent.session.id)) return
    const spec = this.specOf(agent.session.id)
    if (spec?.subAgentOf === undefined) return
    const model = this.subAgentModel(memoryOwnerOf(spec))
    if (model === undefined) return
    const llm = this.ctx.get('llm')
    if (llm === undefined || agent.model === undefined) throw new Error('子代理模型服务尚未就绪')
    const tried = new Set<string>()
    for (const route of [model, ...this.agentModels.fallbacksOf(true)]) {
      const key = `${route.provider}/${route.model}`
      if (tried.has(key)) continue
      tried.add(key)
      try {
        await llm.resolveCallConfig(route as never, AbortSignal.timeout(10_000))
        agent.model.select({ provider: route.provider, model: route.model, ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) })
        return
      } catch (error) {
        this.log.warn(`子代理模型 ${key} 无法使用：${String(error)}`)
      }
    }
    throw new Error(`子代理模型均不可用：${[...tried].join('、')}`)
  }

  /** Why a model chosen for this layer will not do: it cannot see images and the work there looks at screenshots. */
  private async visionWarning(model: ModelSelection, target: AgentModelTarget): Promise<{ warning?: string }> {
    // Sub-agents take the screenshots; an agent handed images with its work (干预's incidents) is shown them itself.
    const handed = target.sub !== true && target.agentId !== undefined ? this.roles.spec(target.agentId) : undefined
    if (target.sub !== true && handed?.handedImages !== true) return {}
    const info = await this.ctx.get('llm')?.resolveModelInfo(model.provider, model.model, AbortSignal.timeout(10_000)).catch(() => undefined)
    if (info === undefined || info.inputModalities === undefined || info.inputModalities.includes('image')) return {}
    return { warning: target.sub === true
      ? `${model.model} 不能看图片：子 agent 要截图看画面时用不了它（干预、读游戏都要），换一个能看图的模型。`
      : `${model.model} 不能看图片：交给「${handed!.name}」的事带着截图，换一个能看图的模型。` }
  }

  /** Put a session the app opened under a role agent (`role`); `by`: who asked for its work (监控, 定时, 你, …). */
  async tagSession(sessionId: string, role: string, by?: string): Promise<void> {
    await this.roles.tag(sessionId, role, by)
    // Its agent came with the session, before the tag.
    const agent = this.agents.get(sessionId)
    if (agent !== undefined) this.narrow(agent)
    if (this.isOwn(sessionId)) this.broadcast('sessions/changed', { kind: 'upsert', item: { id: sessionId, role, ...(by === undefined ? {} : { requestedBy: by }) } })
  }

  /**
   * The agent's one conversation (homes.ts; `main`: 助手's): made the first
   * time it is asked for, and again when it was deleted or archived.
   * @throws Error for an agent that does not exist.
   */
  home(agentId: string): Promise<string> {
    const making = this.homeMaking.get(agentId)
    if (making !== undefined) return making
    const promise = this.makeHome(agentId).finally(() => this.homeMaking.delete(agentId))
    this.homeMaking.set(agentId, promise)
    return promise
  }

  private async makeHome(agentId: string): Promise<string> {
    await this.homes.loaded
    const role = agentId === MAIN_AGENT.id ? undefined : this.roles.spec(agentId)
    if (agentId !== MAIN_AGENT.id && role === undefined) throw new Error(`没有这个 agent：${agentId}`)
    const sessions = this.ctx.sessionController
    const kept = this.homes.get(agentId)
    if (kept !== undefined && !this.archived.has(kept)) {
      const there = await sessions.projections({ sessionId: kept as never }, AbortSignal.timeout(10_000)).catch(() => undefined)
      // Unreadable just now is not gone: keep it rather than start over.
      if (there !== null) return kept
    }
    const dir = this.workspaceDir()
    const created = await sessions.create({ ...(dir === undefined ? {} : { cwd: dir }), ...this.sessionPreset() })
    const sessionId = String(created.sessionId)
    await this.adopt(sessionId)
    await this.homes.set(agentId, sessionId)
    if (role !== undefined) {
      await this.tagSession(sessionId, role.id)
      await this.applyAgentModel(sessionId, role.id)
    }
    await sessions.rename({ sessionId: created.sessionId, title: role?.name ?? MAIN_AGENT.name }).catch(() => {})
    // Its agent may be there already, and it has just become that agent's one conversation.
    const live = this.agents.get(sessionId)
    if (live !== undefined) this.narrow(live)
    this.broadcast('sessions/changed', { kind: 'upsert', item: { id: sessionId, home: agentId } })
    this.log.info(`${role?.name ?? MAIN_AGENT.name}'s conversation: ${sessionId}${kept === undefined ? '' : ` (the one before, ${kept}, is gone)`}`)
    return sessionId
  }

  /**
   * Put a skill from elsewhere (a script's own skills) among this app's
   * skills (the skills folder, the 技能 page), for its agents at once.
   * @returns the name it was saved under; throws without a skills folder.
   */
  async importSkill(input: SkillImport): Promise<{ name: string; replaced: boolean }> {
    const saved = this.savedSkills
    if (saved === undefined) throw new Error('这里没有可以写的技能文件夹')
    const { name, replaced } = await importSkill(saved.deps, input)
    this.log.info(`skill ${replaced ? 'imported again' : 'imported'}: ${name} (${input.origin.kind}${typeof input.origin['script'] === 'string' ? ` ${input.origin['script']}` : ''})`)
    return { name, replaced }
  }

  /** The skills imported into this app's skills folder (`importSkill`), each with whether it was changed here since. */
  async importedSkills(): Promise<Array<ImportedSkill & { readonly changed: boolean }>> {
    const saved = this.savedSkills
    if (saved === undefined) return []
    const dir = saved.deps.dir
    return Promise.all((await importedSkills(dir)).map(async item => ({ ...item, changed: !(await importUnchanged(dir, item)) })))
  }

  /** Count a session the app just created as its own (session/created came before it was). */
  async adopt(sessionId: string): Promise<void> {
    if (!this.shared) return
    await this.own.add(sessionId)
    this.presetOf(sessionId)
    // The app's now: its agent is the main agent until it is given a role.
    const agent = this.agents.get(sessionId)
    if (agent !== undefined) this.narrow(agent)
  }

  /**
   * Give the app's agents something: a tool, a prompt section, a step hook.
   * With a dsh of its own, every agent gets it (the gateway's own scope takes
   * the parts, see the constructor); shared, the app's agent preset does
   * (agent.ts), so the person's other chats never see it. Belongs to the
   * calling plugin's fiber.
   *
   * Either way the part is registered from a scope that injects `tools` and
   * `systemPrompt` itself: called from another plugin, `this.ctx` is that
   * plugin's context, and an `inject` made on it cannot reach `tools`
   * (cordis: "cannot get property "tools" without inject").
   * @returns a disposer that takes it from the agents early.
   */
  agentPart(label: string, part: AgentPart): () => void {
    let dispose: () => void = () => {}
    this.ctx.effect(() => {
      dispose = this.parts.add(label, part)
      return dispose
    }, label)
    return () => dispose()
  }

  /** Add what a part of the app holds for a stretch of time to history_export (the runner's run logs). @returns the disposer. */
  exportPart(part: ExportPart): () => void {
    this.exportParts.add(part)
    return () => { this.exportParts.delete(part) }
  }

  /**
   * One of the app's general skills (a core skill every one of its sessions
   * sees). Shared, it goes through the skill scope, which shows it to the
   * app's sessions only; otherwise `register` registers it with dsh as usual.
   * @returns the disposer.
   */
  generalSkill(skill: ScopedSkillInput, register: () => () => void): () => void {
    return this.shared ? this.skillScope.register(skill) : register()
  }

  /** A preset's compaction group (low-context.ts) says whether dsh's compaction runs in it. @returns its disposer. */
  compactionScope(runs: () => boolean): () => void {
    this.compactionScopes.add(runs)
    return () => { this.compactionScopes.delete(runs) }
  }

  /** Whether dsh's compaction runs in the app's agents: not when another plugin of this dsh took it out of their presets. */
  private compacts(): boolean {
    const scopes = [...this.compactionScopes]
    return scopes.length === 0 || scopes.some(runs => runs())
  }

  /** The agent preset's scope (agent.ts) takes every part, and later ones. @returns its disposer. */
  attachAgentScope(scope: Context): () => void {
    return this.parts.attach(scope)
  }

  /**
   * Add a capability. The registration belongs to the calling plugin's fiber.
   * @returns a disposer that removes it early.
   */
  register(registration: CapabilityRegistration): () => void {
    let dispose: () => void = () => {}
    this.ctx.effect(() => {
      dispose = this.registry.register(registration)
      return dispose
    }, `adg-gateway capability ${registration.id}`)
    return () => dispose()
  }

  /** Tell every page what is offered now: for a plugin that added or removed a capability because the person asked for it. */
  capabilitiesChanged(): void {
    this.broadcast('capabilities/changed', { capabilities: this.offered() })
  }

  private offered(): Capability[] {
    return this.registry.list().filter(c => !c.id.startsWith('$'))
  }

  /**
   * Let another place answer approvals too (first answer wins). The
   * registration belongs to the calling plugin's fiber.
   */
  addApprovalAnswerer(answerer: ApprovalAnswerer): () => void {
    let dispose: () => void = () => {}
    this.ctx.effect(() => {
      dispose = this.approvals.addAnswerer(answerer)
      return dispose
    }, 'adg-gateway approval answerer')
    return () => dispose()
  }

  /** Answer an approval from an answerer. @returns false when it is unknown or already answered. */
  respondApproval(approvalId: string, decision: 'allow-once' | 'reject'): boolean {
    return this.approvals.respond(approvalId, decision)
  }

  /** Let another place answer the agent's questions too (first answer wins), on the caller's fiber. */
  addQuestionAnswerer(answerer: QuestionAnswerer): () => void {
    let dispose: () => void = () => {}
    this.ctx.effect(() => {
      dispose = this.questions.addAnswerer(answerer)
      return dispose
    }, 'adg-gateway question answerer')
    return () => dispose()
  }

  /** Answer a question from an answerer. @returns false when it is unknown or already answered. */
  respondQuestion(questionId: string, answers: readonly QuestionAnswerItem[]): boolean {
    return this.questions.respond(questionId, answers)
  }

  /** Send one notification to every initialized client. */
  /** Where sessions work when they do not say (the agent's own folder, never the app's). */
  /**
   * For this app's tools that wait (new-input.ts): a signal that aborts once
   * the calling agent has new input at its next step — the user's message
   * sent into the running turn above all — so the wait gives way to it, as
   * dsh's wait_agent does. Dispose it when the wait is over.
   */
  watchInput(exec: WaitingCall): InputWatch {
    return this.newInput.watch(exec)
  }

  /**
   * Called by this app's tools before they act (most of them never ask for
   * approval on their own): under 标准 an area set to 不允许 refuses, one set
   * to 先问我 asks the user through dsh's approval service. Full access lets
   * everything through.
   * @param what - what the call does, for the user asked about it.
   * @throws Error the agent reads, saying what the user set.
   */
  async guardTool(exec: { readonly name: string; readonly callId?: string; readonly agent?: unknown; readonly signal?: AbortSignal }, what?: string): Promise<void> {
    await this.permissionsReady
    const policy = this.permissions.policyFor(exec.name)
    const area = areaOf(exec.name)
    const sessionId = (exec.agent as { session?: { id?: string } } | undefined)?.session?.id
    if (policy === 'deny') {
      const text = `用户在「设置 → 权限」里把「${area?.title ?? exec.name}」设成了不允许，这个操作没有做。需要的话请用户去那里打开。`
      throw new Error(`${text}${this.refused(exec, 'not-allowed', text)}`)
    }
    if (policy !== 'ask') return
    if (exec.callId !== undefined && this.approvedCalls.has(exec.callId)) return
    if (sessionId !== undefined && this.refusals.declined(sessionId, exec.name, area?.id)) {
      const text = `用户这一轮已经拒绝过「${area?.title ?? exec.name}」，这次没有再问。`
      throw new Error(`${text}${this.refused(exec, 'user-declined', text)}`)
    }
    const approval = this.ctx.get('approval')
    if (approval === undefined || exec.agent === undefined) throw new Error(`「${area?.title ?? exec.name}」设成了先问用户，但现在没有可用的审批渠道`)
    // exec is the tool's run context (ToolRunContext): its agent and call id are what dsh's request takes.
    const request = { agent: exec.agent, toolName: exec.name, ...(exec.callId === undefined ? {} : { callId: exec.callId }), reason: `${what === undefined ? '' : `${what}。`}「${area?.title ?? exec.name}」设成了每次先问你`, ...(exec.signal === undefined ? {} : { signal: exec.signal }) }
    const outcome = await approval.request(request as Parameters<typeof approval.request>[0])
    // A rejection was noted where approvals are answered (approval/request): only the advice is added here.
    if (outcome !== 'allowed-once') throw new Error(outcome === 'rejected' ? `用户拒绝了这个操作。${sessionId === undefined ? '' : this.refusals.advice(sessionId)}` : `没有得到用户批准（${outcome}）`)
    if (exec.callId !== undefined) {
      this.approvedCalls.add(exec.callId)
      while (this.approvedCalls.size > 200) this.approvedCalls.delete(this.approvedCalls.values().next().value!)
    }
  }

  /** A model call of the live mode, for 设置 → 用量: it has no conversation to be read from. `input` with what came from the cache. */
  recordLiveModeUsage(model: Pick<ModelSelection, 'provider' | 'model'>, used: { readonly input: number; readonly output: number; readonly cached?: number; readonly reasoning?: number }): void {
    const cacheRead = Math.min(used.cached ?? 0, used.input)
    void this.liveModeUsage?.add({ at: Date.now(), provider: model.provider, model: model.model, input: used.input - cacheRead, output: used.output, cacheRead, cacheWrite: 0, reasoning: used.reasoning ?? 0 })
  }

  /** What 设置 → 权限 says about a tool now, for something the person starts themselves: `ask` is then answered already. */
  async toolPolicy(toolName: string): Promise<AreaPolicy> {
    await this.permissionsReady
    return this.permissions.policyFor(toolName)
  }

  /**
   * How to call a model of 设置 → 模型 directly, key included, for this app's plugins on the host only.
   * @returns undefined when it is not one of the routes there.
   */
  modelRoute(provider: string, model: string, effort?: string): Promise<ModelRoute | undefined> {
    return this.routeOf?.(provider, model, effort) ?? Promise.resolve(undefined)
  }

  workspaceDir(): string | undefined {
    return this.workspace
  }

  /** Is this session archived? (A chat-channel conversation then starts a new one.) */
  isArchived(sessionId: string): boolean {
    return this.archived.has(sessionId)
  }

  broadcast<M extends NotificationMethod>(method: M, params: NotificationParams<M>): void {
    for (const peer of this.peers) peer.notify(method, params)
  }

  private hasClients(): boolean {
    for (const peer of this.peers) if (peer.isInitialized) return true
    return false
  }

  private async followTitles(signal: AbortSignal, log: { warn(message: string): void }): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const frame of this.ctx.sessionController.control(signal)) {
          if (frame.type !== 'projection' || !this.isOwn(frame.sessionId)) continue
          // One frame per committed event, with every key it changed.
          const changed = new Map(frame.changes.map(change => [change.key, change.val]))
          if (changed.has('title')) {
            const value = changed.get('title')
            const title = typeof value === 'string' ? value : null
            this.broadcast('session/title', { sessionId: frame.sessionId, title })
            const role = this.roles.of(frame.sessionId, title)
            const home = this.homes.agentOf(frame.sessionId)
            this.broadcast('sessions/changed', { kind: 'upsert', item: { id: frame.sessionId, title, ...(role === undefined ? {} : { role }), ...(home === undefined ? {} : { home }) } })
          }
          if (changed.has('modelSelection')) this.broadcast('session/model', { sessionId: frame.sessionId, ...toSessionModel(changed.get('modelSelection')) })
          if (changed.has('inbox')) {
            const inbox = changed.get('inbox')
            if (toQueue(inbox).length === 0) this.inboxes.delete(frame.sessionId)
            else this.inboxes.set(frame.sessionId, inbox)
            this.broadcast('session/queue', { sessionId: frame.sessionId, items: toQueue(inbox, this.taken.items(frame.sessionId)) })
          }
          if (changed.has('contextPressure') || changed.has('contextBreakdown')) {
            // Either may change without the other; the meter needs both.
            const known = this.contexts.get(frame.sessionId) ?? {}
            const next = {
              ...known,
              ...(changed.has('contextPressure') ? { pressure: changed.get('contextPressure') } : {}),
              ...(changed.has('contextBreakdown') ? { breakdown: changed.get('contextBreakdown') } : {}),
            }
            this.contexts.set(frame.sessionId, next)
            this.broadcast('session/context', { sessionId: frame.sessionId, context: toContext(next.pressure, next.breakdown) ?? null })
          }
        }
      } catch (error) {
        if (signal.aborted) return
        log.warn(`title feed interrupted: ${error instanceof Error ? error.message : String(error)}`)
      }
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
}

export default AdgGateway
