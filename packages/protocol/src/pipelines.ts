/**
 * `pipelines@1`: pipelines (DAGs of script tasks and other steps), their
 * feasibility check and runs — served by `@adg/orchestrator`; `schedule@1`:
 * when pipelines run by themselves and what happens at logon — served by
 * `@adg/scheduler`.
 */
import { z } from 'zod'
import { ScriptId } from './scripts.ts'

export const PIPELINES_CAPABILITY = 'pipelines'
export const SCHEDULE_CAPABILITY = 'schedule'

export const PipelineId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, '小写字母、数字和短横线').max(64)
export const NodeId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/)
/** Local wall-clock time, 24-hour `HH:MM`. */
export const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间写成 HH:MM，例如 04:30')

/** What happens when a node fails: try again, then carry on with the other branches or stop the pipeline. */
export const FailurePolicy = z.object({
  retries: z.number().int().min(0).max(5).default(0),
  then: z.enum(['continue', 'stop']).default('continue'),
})
export type FailurePolicy = z.infer<typeof FailurePolicy>

const NodeBase = {
  id: NodeId,
  title: z.string().max(60).optional(),
  /** Canvas position. */
  position: z.object({ x: z.number(), y: z.number() }).optional(),
  onFailure: FailurePolicy.optional(),
  /**
   * Start only once every node not after this one has finished (succeeded,
   * failed or skipped), not just the ones whose edges lead here — a barrier
   * for parallel branches. Its own edges still decide whether it runs.
   */
  waitForAll: z.boolean().optional(),
}

export const PipelineNode = z.discriminatedUnion('kind', [
  /** A script's task with parameters (from its pack), run with one of the script's config profiles (default: its current one). */
  z.object({ ...NodeBase, kind: z.literal('script-task'), scriptId: ScriptId, taskId: z.string().min(1).max(64), params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}), profile: z.string().min(1).max(64).optional() }),
  /** A step in plain words for the agent, e.g. "检查活动还剩几天，快结束的发飞书提醒我". */
  z.object({ ...NodeBase, kind: z.literal('agent'), prompt: z.string().min(1).max(4000) }),
  /** Wait some minutes, or until a time of day. */
  z.object({ ...NodeBase, kind: z.literal('wait'), minutes: z.number().int().min(1).max(1440).optional(), until: ClockTime.optional() })
    .refine(n => (n.minutes === undefined) !== (n.until === undefined), '等待节点写分钟数或时间其中一个'),
  /** Send a message to the chat channels (Feishu). */
  z.object({ ...NodeBase, kind: z.literal('notify'), text: z.string().min(1).max(2000) }),
  /** Ask the user to continue or stop (UI or a Feishu card). */
  z.object({ ...NodeBase, kind: z.literal('gate'), text: z.string().min(1).max(2000) }),
  /**
   * Run another pipeline as one step: it succeeds when that run succeeds. Not
   * the pipeline itself, nor one that (through others) calls back to it, and
   * at most `MAX_PIPELINE_NESTING` deep (the check and the engine refuse).
   * The called one's own end settings (close games, emulator, power) are left
   * to the pipeline that called it.
   */
  z.object({ ...NodeBase, kind: z.literal('pipeline'), pipelineId: PipelineId }),
  /** Where the pipeline begins: done at once. */
  z.object({ ...NodeBase, kind: z.literal('start') }),
  /** Where it ends: reached once every other node has finished, whatever the edges into it say. */
  z.object({ ...NodeBase, kind: z.literal('end') }),
])
export type PipelineNode = z.infer<typeof PipelineNode>

/** How deep pipelines may call pipelines (A → B → C … counts the pipelines below A). */
export const MAX_PIPELINE_NESTING = 5

/** Start and end are markers, not steps: they are not counted in results. */
export function isMarker<N extends { kind: string }>(node: N): node is Extract<N, { kind: 'start' | 'end' }> {
  return node.kind === 'start' || node.kind === 'end'
}

/**
 * Give a pipeline its 开始 and 结束 nodes when it lacks them (older ones, agent
 * drafts): 开始 leads to every step nothing else leads to, and every step that
 * leads nowhere leads to 结束.
 */
export function withStartEnd<P extends { nodes: readonly PipelineNode[]; edges: readonly PipelineEdge[] }>(pipeline: P): P {
  const hasStart = pipeline.nodes.some(n => n.kind === 'start')
  const hasEnd = pipeline.nodes.some(n => n.kind === 'end')
  if (hasStart && hasEnd) return pipeline
  const steps = pipeline.nodes.filter(n => !isMarker(n))
  const ids = new Set(pipeline.nodes.map(n => n.id))
  const fresh = (base: string) => { let id = base; for (let i = 2; ids.has(id); i++) id = `${base}${i}`; ids.add(id); return id }
  const placed = steps.filter(n => n.position !== undefined).map(n => n.position!)
  const minX = Math.min(...placed.map(p => p.x))
  const maxX = Math.max(...placed.map(p => p.x))
  const midY = placed.length === 0 ? 40 : Math.round(placed.reduce((sum, p) => sum + p.y, 0) / placed.length)
  const nodes: PipelineNode[] = [...pipeline.nodes]
  const edges: PipelineEdge[] = [...pipeline.edges]
  if (!hasStart) {
    const id = fresh('start')
    nodes.unshift({ id, kind: 'start', ...(placed.length === 0 ? {} : { position: { x: minX - 240, y: midY } }) })
    for (const step of steps) if (!pipeline.edges.some(e => e.to === step.id)) edges.push({ from: id, to: step.id, when: 'success' })
  }
  if (!hasEnd) {
    const id = fresh('end')
    nodes.push({ id, kind: 'end', ...(placed.length === 0 ? {} : { position: { x: maxX + 300, y: midY } }) })
    for (const step of steps) if (!pipeline.edges.some(e => e.from === step.id)) edges.push({ from: step.id, to: id, when: 'always' })
  }
  return { ...pipeline, nodes, edges }
}

/** 0 = Sunday … 6 = Saturday, as in `PipelineSchedule.days`. */
export const Weekday = z.number().int().min(0).max(6)

/**
 * Days of the week an edge lets its node run: `only` these days, or every day
 * but these (`skip`). Judged by the day the run started (the computer's date).
 * On other days the node is skipped and what follows goes on as if it had run.
 */
export const EdgeWeekdays = z.object({
  mode: z.enum(['only', 'skip']),
  days: z.array(Weekday).min(1).max(7),
})
export type EdgeWeekdays = z.infer<typeof EdgeWeekdays>

export const PipelineEdge = z.object({
  from: NodeId,
  to: NodeId,
  /** Run `to` when `from` succeeded (default), failed, or either. */
  when: z.enum(['success', 'failure', 'always']).default('success'),
  /** Run `to` only on some days of the week, or skip it on some (absent: every day). Ignored on edges into 结束. */
  weekdays: EdgeWeekdays.optional(),
})
export type PipelineEdge = z.infer<typeof PipelineEdge>

/** Does the rule let its node run on this day (0 = Sunday)? */
export function weekdayAllows(rule: EdgeWeekdays | undefined, day: number): boolean {
  if (rule === undefined) return true
  return rule.mode === 'only' ? rule.days.includes(day) : !rule.days.includes(day)
}

/** 仅周一、三 / 周六、日跳过. */
export function weekdaysText(rule: EdgeWeekdays): string {
  const days = WEEK_ORDER.filter(d => rule.days.includes(d)).map(d => DAY_NAMES[d]).join('、')
  return rule.mode === 'only' ? `仅周${days}` : `周${days}跳过`
}

export const PipelineSchedule = z.object({
  enabled: z.boolean().default(false),
  times: z.array(ClockTime).max(12).default([]),
  /** 0 = Sunday … 6 = Saturday; empty = every day. */
  days: z.array(z.number().int().min(0).max(6)).max(7).default([]),
  /** A time missed by at most this many minutes (sleep, the computer was off) still runs. */
  catchUpMinutes: z.number().int().min(0).max(720).default(10),
  /** Also run when this other pipeline finishes successfully. */
  after: PipelineId.optional(),
})
export type PipelineSchedule = z.infer<typeof PipelineSchedule>

const DAY_NAMES = ['日', '一', '二', '三', '四', '五', '六']
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

/** A timetable in words: 每天 09:00 / 每周一、三 09:00、21:30 / 已暂停. */
export function timetableText(s: Pick<PipelineSchedule, 'enabled' | 'times' | 'days'> & { readonly after?: string | undefined }): string {
  if (!s.enabled) return '已暂停'
  if (s.times.length === 0) return s.after === undefined ? '没有设时间' : `「${s.after}」跑完后`
  const days = s.days.length === 0 || s.days.length === 7 ? '每天' : `每周${WEEK_ORDER.filter(d => s.days.includes(d)).map(d => DAY_NAMES[d]).join('、')}`
  return `${days} ${[...s.times].sort().join('、')}`
}

/**
 * An agent set a timed task (schedule_task_save) or a reminder for itself
 * (dsh's schedule_create) with its own tool, not the person on the 定时
 * page: the UI says so, with the way to the 定时 page.
 */
export const ScheduleAgentSet = z.object({
  kind: z.enum(['task', 'reminder']),
  /** The timed task's id (`tasks/list`) or the reminder's (`reminders/list`), when known. */
  id: z.string().optional(),
  /** Who set it (role id; `main`: 助手). */
  by: z.string(),
  /** Who is handed it when it comes. */
  agent: z.string(),
  title: z.string(),
  /** When, in words (每天 09:00, 一次 …); empty when not known. */
  when: z.string(),
  /** An existing one was changed, not a new one made. */
  changed: z.boolean(),
})
export type ScheduleAgentSet = z.infer<typeof ScheduleAgentSet>

/**
 * What the computer does once a pipeline has ended and nothing else is
 * running: after a countdown that can be cancelled (UI, Feishu). Not after a
 * run started by hand in the UI, nor one the user cancelled.
 */
export const PowerAction = z.enum(['none', 'sleep', 'hibernate', 'shutdown'])
export type PowerAction = z.infer<typeof PowerAction>

export const Pipeline = z.object({
  id: PipelineId,
  name: z.string().min(1).max(60),
  description: z.string().max(500).optional(),
  nodes: z.array(PipelineNode).max(60),
  edges: z.array(PipelineEdge).max(200).default([]),
  /** Node default when a node sets none. */
  onFailure: FailurePolicy.default({ retries: 0, then: 'continue' }),
  schedule: PipelineSchedule.default({ enabled: false, times: [], days: [], catchUpMinutes: 10 }),
  /** Shut the emulator down when the pipeline ends (if it used one). */
  stopEmulatorAfter: z.boolean().default(false),
  /** Close the games its script tasks played when the pipeline ends (PC programs, apps in the emulator). */
  closeGameAfter: z.boolean().default(false),
  /**
   * Sign the background desktop (后台桌面) out when the pipeline ends, if its script tasks ran there and
   * no other run uses it then: what still runs there (the game) ends with it. It signs in again by itself
   * the next time a script runs there. On by default: it was signed in for the pipeline's runs.
   */
  signOutBackdeskAfter: z.boolean().default(true),
  /** Then sleep, hibernate or shut down (see PowerAction). */
  powerAfter: PowerAction.default('none'),
  /** Written by the agent and not yet saved by the user: never runs on a schedule. */
  draft: z.boolean().optional(),
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
})
export type Pipeline = z.infer<typeof Pipeline>
export type PipelineInput = z.input<typeof Pipeline>

export const PipelineIssue = z.object({
  level: z.enum(['error', 'warning', 'info']),
  /** The node it is about, if any. */
  nodeId: z.string().optional(),
  message: z.string(),
})
export type PipelineIssue = z.infer<typeof PipelineIssue>

export const PipelineCheck = z.object({
  ok: z.boolean(),
  issues: z.array(PipelineIssue),
  /** Branches drawn in parallel that will take turns, and why. */
  serialized: z.array(z.object({ a: z.string(), b: z.string(), resource: z.string() })),
  /** Rough duration from the tasks' expected durations, when they say. */
  estimateMinutes: z.number().optional(),
})
export type PipelineCheck = z.infer<typeof PipelineCheck>

export const NodeRunState = z.enum(['pending', 'waiting', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'])
export type NodeRunState = z.infer<typeof NodeRunState>

export const NodeRun = z.object({
  state: NodeRunState,
  /** For people: what it waits for, how it ended. */
  detail: z.string().optional(),
  /** The outcome of an explicitly linked repair after the pipeline ended. */
  repair: z.object({ runId: z.string(), state: z.enum(['succeeded', 'failed', 'cancelled']), at: z.number() }).optional(),
  /** Script runs started for this node (retries add more). */
  runIds: z.array(z.string()),
  /** A 子流水线 node: the run of the pipeline it called (the last one, when retried). */
  pipelineRunId: z.string().optional(),
  attempts: z.number().int().min(0),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
})
export type NodeRun = z.infer<typeof NodeRun>

export const PipelineTrigger = z.object({
  /** `pipeline`: called by another pipeline's 子流水线 node (`detail`: that pipeline's name). */
  kind: z.enum(['manual', 'schedule', 'autostart', 'agent', 'after', 'pipeline']),
  detail: z.string().optional(),
})
export type PipelineTrigger = z.infer<typeof PipelineTrigger>

export const PipelineRun = z.object({
  id: z.string(),
  pipelineId: z.string(),
  pipelineName: z.string(),
  trigger: PipelineTrigger,
  /** Started from this node: it and what follows ran, the rest was passed over. */
  from: z.string().optional(),
  state: z.enum(['running', 'succeeded', 'failed', 'cancelled']),
  /** Being called off, while it closes what it started: what is being closed now, for people (正在结束「MAA · 日常」…). */
  stopping: z.string().optional(),
  nodes: z.record(z.string(), NodeRun),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  outcome: z.string().optional(),
})
export type PipelineRun = z.infer<typeof PipelineRun>

export const PipelineSummary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  nodes: z.number(),
  draft: z.boolean(),
  schedule: PipelineSchedule,
  /** The pipelines its 子流水线 nodes call (directly). */
  calls: z.array(z.string()).optional(),
  updatedAt: z.number().optional(),
  lastRun: PipelineRun.pick({ id: true, state: true, startedAt: true, endedAt: true }).optional(),
})
export type PipelineSummary = z.infer<typeof PipelineSummary>

/**
 * A timed task: at its times, one agent is handed one piece of work in plain
 * words (`「每天 9 点读一下活动」`) — no pipeline needed. The work lands in that
 * agent's one conversation; a role agent's reply goes back to 助手, who tells
 * the person if it matters (docs/design/agent-roles.md §11).
 */
export const AgentTaskId = z.string().regex(/^task-[a-z0-9]{4,24}$/)
export const AgentTask = z.object({
  id: AgentTaskId,
  /** The agent that does it: `main` (助手), a role agent, or one the person made. */
  agent: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(60),
  prompt: z.string().trim().min(1).max(4000),
  schedule: PipelineSchedule,
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
})
export type AgentTask = z.infer<typeof AgentTask>

export const AgentTaskRun = z.object({
  id: z.string(),
  taskId: z.string(),
  trigger: PipelineTrigger,
  state: z.enum(['running', 'done', 'failed']),
  /** The start of the agent's reply, or why it did not finish. */
  outcome: z.string().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
})
export type AgentTaskRun = z.infer<typeof AgentTaskRun>

export const ScheduleSettings = z.object({
  /** Start MultiGameAssistant when the user logs on to Windows (a Task Scheduler task). */
  autostart: z.boolean(),
  /** Pipelines run when the app starts (by hand or at logon). */
  autostartPipelines: z.array(PipelineId),
  /** Seconds to wait after a start at logon (network, desktop, drivers); a start by hand waits 10 s. */
  autostartDelaySeconds: z.number().int().min(0).max(1800),
  /** Skip an on-start pipeline that already ran today (a day starts at 4:00). */
  skipIfRanToday: z.boolean(),
  /** Run the on-start pipelines only on the app's first start of the day (a day starts at 4:00, as in the games). */
  firstStartOnly: z.boolean().default(false),
  /** Wake the computer from sleep (or hibernation) just before scheduled times (a Task Scheduler task). */
  wakeToRun: z.boolean().default(false),
  /** Seconds between announcing a sleep / hibernate / shutdown and doing it. */
  powerCountdownSeconds: z.number().int().min(10).max(600).default(60),
})
export type ScheduleSettings = z.infer<typeof ScheduleSettings>

/** Whose timetable an entry is on: the agent whose timed task it is; absent: a pipeline (编排's). */
const OnAgent = { agent: z.string().optional() }

export const ScheduleEntry = z.object({
  /** A pipeline's id, or `task:<id>` for a timed task. */
  pipelineId: z.string(),
  pipelineName: z.string(),
  ...OnAgent,
  /** The planned local slot, `YYYY-MM-DD HH:MM`. */
  slot: z.string(),
  at: z.number(),
  outcome: z.enum(['fired', 'missed', 'skipped', 'failed']),
  detail: z.string().optional(),
})
export type ScheduleEntry = z.infer<typeof ScheduleEntry>

export const PowerStatus = z.object({
  /** Sleep is held off while pipelines or scripts run. */
  awake: z.boolean(),
  /** A sleep / hibernate / shutdown on its way: `at` once counting down, absent while other tasks still run. */
  pending: z.object({ action: PowerAction.exclude(['none']), pipelineName: z.string(), at: z.number().optional() }).optional(),
})
export type PowerStatus = z.infer<typeof PowerStatus>

const ScheduleStatus = z.object({
  settings: ScheduleSettings,
  autostart: z.object({
    /** Only the desktop app can start itself at logon. */
    available: z.boolean(),
    registered: z.boolean(),
    detail: z.string().optional(),
  }),
  /** This start was an automatic one (at logon). */
  autostarted: z.boolean(),
  wake: z.object({
    /** Only the desktop app can register it (it is what the task starts). */
    available: z.boolean(),
    registered: z.boolean(),
    /** The next wake-up registered. */
    next: z.number().optional(),
    detail: z.string().optional(),
  }),
  power: PowerStatus,
  upcoming: z.array(z.object({ pipelineId: z.string(), pipelineName: z.string(), at: z.number(), ...OnAgent })),
  history: z.array(ScheduleEntry),
})

export const PipelineRequests = {
  'pipelines/list': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({}),
    result: z.object({ items: z.array(PipelineSummary) }),
  },
  'pipelines/get': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ id: PipelineId }),
    result: Pipeline,
  },
  /** Create or replace; saving clears `draft`. */
  'pipelines/save': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ pipeline: Pipeline }),
    result: z.object({ pipeline: Pipeline, check: PipelineCheck }),
  },
  'pipelines/remove': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ id: PipelineId }),
    result: z.object({}),
  },
  /** Check without saving. */
  'pipelines/check': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ pipeline: Pipeline }),
    result: PipelineCheck,
  },
  'pipelines/run': {
    capability: PIPELINES_CAPABILITY,
    /** `from`: start at this node (it and what follows run; the rest is passed over). */
    params: z.object({ id: PipelineId, from: NodeId.optional() }),
    result: PipelineRun,
  },
  'pipelines/cancel': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ runId: z.string() }),
    result: z.object({}),
  },
  'pipelines/runs': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ pipelineId: PipelineId.optional(), limit: z.number().int().min(1).max(100).optional() }),
    result: z.object({ items: z.array(PipelineRun) }),
  },
  /** Answer a gate node. */
  'pipelines/gate': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ runId: z.string(), nodeId: NodeId, decision: z.enum(['continue', 'stop']) }),
    result: z.object({}),
  },
  'schedule/status': {
    capability: SCHEDULE_CAPABILITY,
    params: z.object({}),
    result: ScheduleStatus,
  },
  'schedule/settings/set': {
    capability: SCHEDULE_CAPABILITY,
    params: ScheduleSettings.partial(),
    result: ScheduleStatus,
  },
  'schedule/power': {
    capability: SCHEDULE_CAPABILITY,
    params: z.object({}),
    result: PowerStatus,
  },
  /** Call off the sleep / hibernate / shutdown on its way. */
  'schedule/power/cancel': {
    capability: SCHEDULE_CAPABILITY,
    params: z.object({}),
    result: PowerStatus,
  },
  /** Timed tasks, each with its last run; `agent`: only that agent's. */
  'tasks/list': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ agent: z.string().optional() }),
    result: z.object({ items: z.array(AgentTask.extend({ lastRun: AgentTaskRun.optional() })) }),
  },
  /** Create (no `id`) or replace. */
  'tasks/save': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ task: AgentTask.extend({ id: AgentTaskId.optional() }) }),
    result: AgentTask,
  },
  'tasks/remove': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ id: AgentTaskId }),
    result: z.object({}),
  },
  /** Hand it to its agent now (not waiting for the reply). */
  'tasks/run': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ id: AgentTaskId }),
    result: AgentTaskRun,
  },
  'tasks/runs': {
    capability: PIPELINES_CAPABILITY,
    params: z.object({ id: AgentTaskId }),
    result: z.object({ items: z.array(AgentTaskRun) }),
  },
} as const

export const PipelineNotifications = {
  /** A pipeline was saved or removed. */
  'pipelines/changed': z.object({}),
  /** A pipeline run started or changed. */
  'pipelines/run': PipelineRun,
  'schedule/changed': z.object({}),
  /** A timed task was saved, removed, or one of its runs started or ended. */
  'tasks/changed': z.object({}),
  /** An agent set a timed task or a reminder with its tool (the 定时 page's own changes are not announced). */
  'schedule/agentSet': ScheduleAgentSet,
  /** Keeping awake started or stopped; a sleep / shutdown was asked for, began counting down, was cancelled or done. */
  'schedule/power': PowerStatus,
} as const
