/**
 * Request and notification catalog for protocol v1.
 *
 * Every method names the capability that serves it. A client calls only the
 * methods whose capability `initialize` reported; a UI plugin declares the
 * capabilities it needs and is enabled only when all are present.
 */
import { z } from 'zod'
import { LiveAttempt, LiveFrame, SessionEvent } from './events.ts'
import { BackdeskNotifications, BackdeskRequests } from './backdesk.ts'
import { EmulatorNotifications, EmulatorRequests } from './emulators.ts'
import { PackNotifications, PackRequests } from './packs.ts'
import { GuardNotifications, GuardRequests } from './guard.ts'
import { MonitorNotifications, MonitorRequests } from './monitor.ts'
import { NotifyNotifications, NotifyRequests } from './notify.ts'
import { PipelineNotifications, PipelineRequests } from './pipelines.ts'
import { InterveneNotifications, InterveneRequests } from './intervene.ts'
import { BetaNotifications, BetaRequests } from './beta.ts'
import { LiveControlNotifications, LiveControlRequests } from './live-control.ts'
import { LiveModeNotifications, LiveModeRequests } from './live-mode.ts'
import { GamesNotifications, GamesRequests } from './games.ts'
import { PermissionsNotifications, PermissionsRequests } from './permissions.ts'
import { QuestionsNotifications, QuestionsRequests } from './questions.ts'
import { InstancesNotifications, InstancesRequests } from './instances.ts'
import { SkillsNotifications, SkillsRequests } from './skills.ts'
import { SkillHubNotifications, SkillHubRequests } from './skillhub.ts'
import { PersonaRequests } from './persona.ts'
import { UsageRequests } from './usage.ts'
import { CompactionRequests } from './compaction.ts'
import { UiStateRequests } from './ui-state.ts'
import { MemoryNotifications, MemoryRequests } from './memory.ts'
import { RunNotifications, RunRequests } from './runs.ts'
import { ScriptNotifications, ScriptRequests } from './scripts.ts'

export const PROTOCOL_VERSION = 1

/** Capability ids served by the built-in gateway. Plugins may add more. */
export const BuiltinCapability = {
  sessions: 'sessions',
  chat: 'chat',
  models: 'models',
  approval: 'approval',
  credentials: 'credentials',
  providers: 'providers',
  about: 'about',
} as const

/** Credential reference name, e.g. `DEEPSEEK_API_KEY` (same grammar as dsh). */
export const CredentialRef = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'credential names use letters, digits and underscores')

/** What a UI may know about a credential: never its value. */
export const CredentialInfo = z.object({
  configured: z.boolean(),
  /** Layer supplying the value, e.g. the launch environment or the stored file. */
  source: z.string().optional(),
  /** False when a read-only layer (the launch environment) shadows the reference. */
  writable: z.boolean(),
})
export type CredentialInfo = z.infer<typeof CredentialInfo>

/** Credential read by the built-in DeepSeek model provider. */
export const DEEPSEEK_API_KEY = 'DEEPSEEK_API_KEY'

export const Capability = z.object({
  id: z.string(),
  version: z.number().int().positive(),
})
export type Capability = z.infer<typeof Capability>

export const SessionItem = z.object({
  id: z.string(),
  title: z.string().nullable(),
  updatedAt: z.number(),
  running: z.boolean(),
  /** True when the session has no turn yet. */
  blank: z.boolean(),
  /** Whether a live agent currently owns the session. */
  live: z.boolean(),
  cwd: z.string().optional(),
  parentId: z.string().optional(),
  origin: z.enum(['subagent']).optional(),
  /** The role agent the session belongs to (`roles/list`); absent: the main agent's (the person's own chats, chat channels). */
  role: z.string().optional(),
  /** Who asked for a role agent's work, in words: 监控, 定时, 你, 流水线「…」. */
  requestedBy: z.string().optional(),
  /** The agent whose one conversation this is (`main` for 助手, else its role id); absent: an earlier conversation. */
  home: z.string().optional(),
})
export type SessionItem = z.infer<typeof SessionItem>

/**
 * A role agent: a kind of work the app hands to an agent of its own
 * (handling an incident, reading games, installing scripts), registered by
 * the plugin that does it. Its sessions are listed under it, apart from the
 * person's own chats.
 */
export const Role = z.object({
  id: z.string(),
  /** Its name in the session list, e.g. 干预. */
  name: z.string(),
  /** What it does, in a sentence. */
  description: z.string(),
  /** Position in the list (smaller first). */
  order: z.number(),
})
export type Role = z.infer<typeof Role>

/** The main agent's name: the app's own (it was 助手). */
export const MAIN_AGENT_NAME = 'MultiGameAssistant'

/**
 * What the agents were called before 2026-11-30, by id: memories, old threads
 * and the user may still use them, so a name given to agent_delegate or a
 * timed task finds the agent by either.
 */
export const FORMER_AGENT_NAMES: Readonly<Record<string, string>> = {
  main: '助手', games: '游戏', scripts: '脚本', pipelines: '编排', intervene: '干预',
}

/** Is `wanted` this agent: its id, its name, or what it was called before? */
export function isAgentNamed(agent: { readonly id: string; readonly name: string }, wanted: string): boolean {
  return wanted === agent.id || wanted === agent.name || wanted === FORMER_AGENT_NAMES[agent.id]
}

/**
 * A message sent while the agent was busy, still waiting in the session's
 * queue: `next-turn` starts a turn once the current one ends; `next-step` goes
 * into the running turn at its next step (「插入当前轮次」). `taken`: the agent
 * has taken it for a step that is still being prepared, and it is not in the
 * conversation's events yet (a chat shows it as sent, not as waiting).
 */
export const QueuedPrompt = z.object({
  /** Queue item id (for `session/queue/update`). */
  id: z.string(),
  /** The `requestId` it was sent with, when it came from a client. */
  requestId: z.string().optional(),
  text: z.string(),
  images: z.number().int().optional(),
  placement: z.enum(['next-turn', 'next-step', 'taken']),
})
export type QueuedPrompt = z.infer<typeof QueuedPrompt>

/**
 * How full the model's context is for the session's next request (dsh's
 * token meter: its `contextPressure` and `contextBreakdown` projections).
 * Known once a request has reported its usage; the breakdown is an estimate.
 */
export const SessionContext = z.object({
  contextWindow: z.number().int().positive(),
  usedTokens: z.number().int().nonnegative(),
  breakdown: z.object({
    systemTokens: z.number().int().nonnegative(),
    toolsTokens: z.number().int().nonnegative(),
    messageTokens: z.number().int().nonnegative(),
  }).optional(),
})
export type SessionContext = z.infer<typeof SessionContext>

export const SessionHeader = z.object({
  id: z.string(),
  createdAt: z.number(),
  cwd: z.string().optional(),
  parentId: z.string().optional(),
  agentPreset: z.string().optional(),
})
export type SessionHeader = z.infer<typeof SessionHeader>

export const ModelSelection = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string().optional(),
})
export type ModelSelection = z.infer<typeof ModelSelection>

/**
 * 备用模型: when a model fails with an error another model would not have
 * (余额不足, Key 无效, the model gone, the service down after its retries), the
 * agent goes on with the next model of its list, and its conversation shows a
 * card saying so. `agents`: every agent's own conversations (助手 and the role
 * agents); `subAgents`: every sub-agent. Tried in order, after the one that failed.
 */
export const ModelFallbacks = z.object({
  agents: z.array(ModelSelection),
  subAgents: z.array(ModelSelection),
})
export type ModelFallbacks = z.infer<typeof ModelFallbacks>

/**
 * Which model each agent works with (设置 → 模型). Each layer follows the one
 * above until it is set: an agent's own conversations the default model (助手's
 * own); its sub-agents `subAgentsOf`, then `subAgents`, then whatever the
 * agent that opened them is using.
 */
export const AgentModels = z.object({
  /** Role agents' own models, by agent id. */
  agents: z.record(z.string(), ModelSelection),
  /** Every agent's sub-agents. */
  subAgents: ModelSelection.nullable(),
  /** One agent's sub-agents, by agent id (`main`: 助手's). */
  subAgentsOf: z.record(z.string(), ModelSelection),
  /** The fallback lists; absent from a gateway that has none. */
  fallbacks: ModelFallbacks.optional(),
})
export type AgentModels = z.infer<typeof AgentModels>

/**
 * `agents`: each agent's one conversation, the work they hand each other and
 * the reminders they set themselves (docs/design/agent-roles.md §10).
 */
export const AGENTS_CAPABILITY = 'agents'

/**
 * Work one agent handed another (docs/design/agent-roles.md §10): 助手's
 * `agent_delegate`, or the app's own (监控 → 干预). It goes into the other
 * agent's conversation as a message, and that agent's reply comes back into
 * `fromSession` as a message. Only the messages cross; each keeps its own steps.
 */
export const ThreadMessage = z.object({
  /** Who said it, by name. */
  from: z.string(),
  /** `question` waits for an answer; `update` only informs, and reaches the other side at once; `done` is the conclusion. */
  kind: z.enum(['question', 'answer', 'update', 'done']),
  text: z.string(),
  at: z.number(),
})
export type ThreadMessage = z.infer<typeof ThreadMessage>

export const HandOff = z.object({
  id: z.string(),
  /** What the two have said since the work was handed over (docs/design/agent-roles.md §14.3). */
  messages: z.array(ThreadMessage).optional(),
  /** The agents the work has passed through, first asker first (ids); a chain does not come back on itself. */
  chain: z.array(z.string()).optional(),
  /** The hand-off this one was opened from inside of. */
  parent: z.string().optional(),
  /** The conversation that asked, where the reply goes back. */
  fromSession: z.string(),
  /** 助手's `agent_delegate` call that asked; absent: the app asked (`by`). */
  callId: z.string().optional(),
  /** Who asked, in words: 助手, 监控. */
  by: z.string(),
  /** The agent it went to (role id) and its conversation. */
  to: z.string(),
  toSession: z.string(),
  isolated: z.boolean().optional(),
  ownerSession: z.string().optional(),
  title: z.string(),
  task: z.string(),
  expecting: z.string().optional(),
  /** `waiting`: the agent doing it asked something and waits for the answer. */
  state: z.enum(['running', 'waiting', 'done', 'failed']),
  /** Its reply; for a failure, why. */
  reply: z.string().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
})
export type HandOff = z.infer<typeof HandOff>

/**
 * A reminder an agent set for itself in its conversation (dsh's
 * schedule_create): when due, it arrives there as a message and the agent
 * acts on it. Shown with the agent's timed tasks (定时).
 */
export const AgentReminder = z.object({
  id: z.string(),
  /** The agent whose conversation it is in (role id; `main`: 助手). */
  agent: z.string(),
  sessionId: z.string(),
  title: z.string(),
  /** What the agent is to do when it comes. */
  prompt: z.string(),
  /** When, in words: 一次 / 每天 09:00 / 每周一、三 09:00 / 每 2 小时 / cron …. */
  rule: z.string(),
  repeats: z.boolean(),
  /** Next time it comes (epoch ms). */
  next: z.number(),
})
export type AgentReminder = z.infer<typeof AgentReminder>

export const ModelCatalog = z.object({
  default: ModelSelection,
  groups: z.array(z.object({
    id: z.string(),
    name: z.string(),
    models: z.array(z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      efforts: z.array(z.object({ id: z.string(), name: z.string() })),
      defaultEffort: z.string().optional(),
    })),
  })),
  failures: z.array(z.object({ id: z.string(), name: z.string(), message: z.string() })),
})
export type ModelCatalog = z.infer<typeof ModelCatalog>

/** The session's durable model choice: what the last request used and what the next one will use. */
export const SessionModel = z.object({
  lastUsed: ModelSelection.nullable(),
  next: ModelSelection.nullable(),
})
export type SessionModel = z.infer<typeof SessionModel>

/**
 * Wire protocols a custom provider route can speak. These are the three
 * dsh's pi-ai adapter both serves and can list models for.
 */
export const ProviderApi = z.enum(['openai-completions', 'openai-responses', 'anthropic-messages'])
export type ProviderApi = z.infer<typeof ProviderApi>

/**
 * Route id: a settings key and the stem of its credential name, so it starts
 * with a letter (credential names cannot start with a digit).
 */
export const ProviderId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'use lowercase letters, digits and single hyphens, starting with a letter')

export const ProviderModel = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  input: z.array(z.enum(['text', 'image'])).optional(),
  /** Selectable thinking levels (efforts.ts: off, minimal … xhigh); absent = not declared. */
  efforts: z.array(z.string().min(1)).optional(),
})
export type ProviderModel = z.infer<typeof ProviderModel>

/** One provider route stored in the user's settings. */
export const ProviderProfile = z.object({
  id: z.string(),
  displayName: z.string(),
  /** Wire protocol; a catalog route may leave it to the catalog. */
  api: z.string().optional(),
  baseURL: z.string().optional(),
  models: z.array(ProviderModel),
  /** Credential reference the route reads its key from. */
  apiKeyRef: z.string().optional(),
  credential: CredentialInfo.optional(),
  /** False when the route narrows a provider dsh ships a catalog for. */
  declared: z.boolean(),
  /** Whether the route is currently registered and serving requests. */
  active: z.boolean(),
  /** Configuration diagnostic reported by the adapter. */
  error: z.string().optional(),
})
export type ProviderProfile = z.infer<typeof ProviderProfile>

/** What the DeepSeek account holds, as its balance API reports it; amounts stay the API's decimal strings. */
export const ProviderBalance = z.object({
  /** False when the balance is too low for API calls. */
  available: z.boolean(),
  balances: z.array(z.object({
    currency: z.string(),
    total: z.string(),
    granted: z.string(),
    toppedUp: z.string(),
  })),
})
export type ProviderBalance = z.infer<typeof ProviderBalance>

/** Base64 characters per image (≈2.6 MB decoded); four fit in one 16 MiB frame. */
export const MAX_IMAGE_BASE64 = 3_500_000

/** An image sent with a prompt: base64 bytes without the `data:` prefix. */
export const PromptImage = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  data: z.string().min(1).max(MAX_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'base64 without a data: prefix'),
  name: z.string().max(200).optional(),
})
export type PromptImage = z.infer<typeof PromptImage>

/** One release's notes, as its GitHub Release page says (the 「下载」 section left out). */
export const ReleaseNote = z.object({
  version: z.string(),
  /** The release's own title, when it has one. */
  title: z.string().optional(),
  publishedAt: z.string().optional(),
  /** Its page on GitHub. */
  url: z.string(),
  /** Markdown. */
  body: z.string(),
})
export type ReleaseNote = z.infer<typeof ReleaseNote>

const Empty = z.object({})
const Accepted = z.object({ accepted: z.literal(true) })

/** Request method name → params and result schemas, plus its capability. */
export const Requests = {
  'initialize': {
    capability: null,
    params: z.object({
      protocolVersion: z.number().int(),
      client: z.object({ name: z.string(), version: z.string() }),
    }),
    result: z.object({
      protocolVersion: z.number().int(),
      server: z.object({ name: z.string(), version: z.string(), dsh: z.string().optional() }),
      capabilities: z.array(Capability),
    }),
  },
  'sessions/list': {
    capability: 'sessions',
    params: Empty,
    result: z.object({ items: z.array(SessionItem) }),
  },
  'sessions/create': {
    capability: 'sessions',
    /**
     * `focus`: the scripts and games the conversation is about; it sees their skills (技能隔离).
     * `role`: a role agent's session (`roles/list`), listed under it and created with the role agents' model.
     */
    params: z.object({ cwd: z.string().optional(), focus: z.object({ scripts: z.array(z.string()).optional(), games: z.array(z.string()).optional() }).optional(), role: z.string().optional() }),
    result: z.object({ sessionId: z.string() }),
  },
  /** What each session last said: the agent's last reply as one shortened line (null: none yet), for the agent roster and task cards. */
  'sessions/lastReplies': {
    capability: 'sessions',
    params: z.object({ sessionIds: z.array(z.string()).max(60) }),
    result: z.object({ items: z.array(z.object({ sessionId: z.string(), text: z.string().nullable() })) }),
  },
  /** The role agents (their sessions carry `role`). */
  'roles/list': {
    capability: 'sessions',
    params: Empty,
    result: z.object({ items: z.array(Role) }),
  },
  /**
   * The agent's one conversation (`main`: 助手's), made the first time it is asked for, or again when it was deleted.
   * `focus`: scripts and games added to what it is about (as `sessions/create`'s); it sees their skills.
   */
  'agents/home': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ agentId: z.string(), focus: z.object({ scripts: z.array(z.string()).optional(), games: z.array(z.string()).optional() }).optional() }),
    result: z.object({ sessionId: z.string() }),
  },
  /** Work handed from or to this conversation, newest last. */
  'handoffs/list': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ sessionId: z.string() }),
    result: z.object({ items: z.array(HandOff) }),
  },
  /** Stop a sub-agent's current work (the parent's own turn goes on). */
  'subagents/stop': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ sessionId: z.string() }),
    result: Accepted,
  },
  /** One hand-off, for the page that shows what the two agents said. */
  /** All that two agents have said to each other, oldest first: one conversation, whatever each thread was about. */
  'handoffs/between': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ a: z.string(), b: z.string() }),
    result: z.object({ items: z.array(HandOff) }),
  },
  'handoffs/get': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ id: z.string() }),
    result: HandOff,
  },
  /** Reminders the agents set for themselves, soonest first; `agent`: one agent's. */
  'reminders/list': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ agent: z.string().optional() }),
    result: z.object({ items: z.array(AgentReminder) }),
  },
  'reminders/remove': {
    capability: AGENTS_CAPABILITY,
    params: z.object({ id: z.string() }),
    result: z.object({}),
  },
  'sessions/rename': {
    capability: 'sessions',
    params: z.object({ sessionId: z.string(), title: z.string().min(1) }),
    result: z.object({ title: z.string() }),
  },
  'session/open': {
    capability: 'sessions',
    params: z.object({
      sessionId: z.string(),
      /** Upper bound on user/assistant messages in the opening window. */
      maxMessages: z.number().int().positive().optional(),
    }),
    result: z.object({
      subscriptionId: z.string(),
      header: SessionHeader,
      /** Inclusive durable cut of the opening window; pass as `throughSeq` to history. */
      cursor: z.number(),
      events: z.array(SessionEvent),
      hasMore: z.boolean(),
      title: z.string().nullable(),
      live: LiveAttempt.nullable(),
      /** Messages still waiting in the queue. */
      queue: z.array(QueuedPrompt).optional(),
      /** How full the model's context is; absent until a request reported its usage. */
      context: SessionContext.optional(),
    }),
  },
  'session/close': {
    capability: 'sessions',
    params: z.object({ subscriptionId: z.string() }),
    result: Empty,
  },
  'session/history': {
    capability: 'sessions',
    params: z.object({
      sessionId: z.string(),
      throughSeq: z.number(),
      beforeSeq: z.number(),
      maxMessages: z.number().int().positive().optional(),
    }),
    result: z.object({ events: z.array(SessionEvent), hasMore: z.boolean() }),
  },
  'session/prompt': {
    capability: 'chat',
    params: z.object({
      sessionId: z.string(),
      /** Client-minted id; retrying with the same id never enqueues twice. */
      requestId: z.string(),
      text: z.string(),
      mode: z.enum(['queue', 'steer']),
      /** Images with the text (the model must accept images). */
      images: z.array(PromptImage).max(4).optional(),
    }).refine(p => p.text.trim() !== '' || (p.images?.length ?? 0) > 0, '消息是空的'),
    result: Accepted,
  },
  'session/cancel': {
    capability: 'chat',
    params: z.object({ sessionId: z.string() }),
    result: Accepted,
  },
  /**
   * Replace the older part of the conversation with a summary (dsh's `/compact`).
   * The agent loses the details in it: ask the person first. Only while the agent is idle.
   */
  'session/compact': {
    capability: 'chat',
    params: z.object({ sessionId: z.string() }),
    result: z.object({ compacted: z.boolean(), message: z.string() }),
  },
  /** A waiting message: put it into the running turn now (`steer`), or take it back (`remove`). */
  'session/queue/update': {
    capability: 'chat',
    params: z.object({ sessionId: z.string(), itemId: z.string(), action: z.enum(['steer', 'remove']) }),
    result: Accepted,
  },
  /** The bytes of an image in a session (a screenshot a tool took, an image the user sent). */
  'attachments/image': {
    capability: 'attachments',
    params: z.object({ attachmentId: z.string(), mediaType: z.string(), bytes: z.number(), width: z.number(), height: z.number() }),
    result: z.object({ mediaType: z.string(), data: z.string() }),
  },
  /**
   * The bytes of an image file on the gateway's computer that a reply shows
   * (`![…](C:\…\shot.png)`) or links to; a relative path is in the agents'
   * workspace. Image files only (png, jpg, gif, webp, bmp), up to 25 MB.
   */
  'attachments/file': {
    capability: 'attachments',
    params: z.object({ path: z.string().min(1) }),
    result: z.object({ mediaType: z.string(), data: z.string(), path: z.string() }),
  },
  /**
   * Open a file or folder dialog on the gateway's computer (Windows), for
   * pages without the desktop app's: a game's program, a script folder.
   * `path` is absent when the dialog was closed.
   */
  'files/pick': {
    capability: 'files',
    params: z.object({
      kind: z.enum(['file', 'folder']),
      title: z.string().max(200).optional(),
      defaultPath: z.string().max(1000).optional(),
      filterName: z.string().max(60).optional(),
      extensions: z.array(z.string().regex(/^\w+$/)).max(20).optional(),
    }),
    result: z.object({ path: z.string().optional() }),
  },
  /** Archived sessions: hidden from the session list, kept, restorable. */
  'sessions/archived': {
    capability: 'archive',
    params: Empty,
    result: z.object({ sessionIds: z.array(z.string()) }),
  },
  'sessions/archive': {
    capability: 'archive',
    params: z.object({ sessionId: z.string() }),
    result: z.object({ sessionIds: z.array(z.string()) }),
  },
  'sessions/unarchive': {
    capability: 'archive',
    params: z.object({ sessionId: z.string() }),
    result: z.object({ sessionIds: z.array(z.string()) }),
  },
  /** Model for new sessions (and new chat-channel conversations). */
  'models/setDefault': {
    capability: 'model-default',
    params: ModelSelection,
    result: Empty,
  },
  /** Which model each agent and its sub-agents use; what is not set follows the layer above (AgentModels). */
  'models/agentModels': {
    capability: 'agent-models',
    params: Empty,
    result: AgentModels,
  },
  /**
   * Set one layer (null: follow the one above again): an agent's own model (`agentId`; 助手's is the default
   * model, set with models/setDefault), its sub-agents' (`agentId` and `sub`), or every sub-agent's (`sub` alone).
   * The agent's own conversation switches at its next request. `warning`: the model cannot see images, and the
   * agent's work looks at screenshots.
   */
  'models/setAgentModel': {
    capability: 'agent-models',
    params: z.object({ agentId: z.string().optional(), sub: z.boolean().optional(), model: ModelSelection.nullable() }),
    result: z.object({ warning: z.string().optional() }),
  },
  /** Set one fallback list (ModelFallbacks): the agents' (`sub` false) or the sub-agents'. Empty: no fallback. */
  'models/setFallbacks': {
    capability: 'agent-models',
    params: z.object({ sub: z.boolean(), models: z.array(ModelSelection) }),
    result: Empty,
  },
  'models/catalog': {
    capability: 'models',
    params: Empty,
    result: ModelCatalog,
  },
  'session/selectModel': {
    capability: 'models',
    params: ModelSelection.extend({ sessionId: z.string() }),
    result: z.object({ selected: ModelSelection }),
  },
  'session/model': {
    capability: 'models',
    params: z.object({ sessionId: z.string() }),
    result: SessionModel,
  },
  'approval/respond': {
    capability: 'approval',
    params: z.object({
      approvalId: z.string(),
      decision: z.enum(['allow-once', 'reject']),
    }),
    result: Empty,
  },
  'credentials/describe': {
    capability: 'credentials',
    params: z.object({ refs: z.array(CredentialRef).min(1).max(64) }),
    result: z.object({ items: z.record(z.string(), CredentialInfo) }),
  },
  'credentials/set': {
    capability: 'credentials',
    /** The value travels client → host only; no method ever returns it. */
    params: z.object({ ref: CredentialRef, value: z.string().min(1).max(4096) }),
    result: Empty,
  },
  'credentials/unset': {
    capability: 'credentials',
    params: z.object({ ref: CredentialRef }),
    result: Empty,
  },
  /**
   * Which build serves this host, for 设置 → 关于: `plugin` is the dsh plugin package (dsh-multigameassistant),
   * with its version; anything else (the desktop app, a checkout) says so through its own means.
   */
  'about/info': {
    capability: 'about',
    params: Empty,
    result: z.object({ edition: z.enum(['plugin', 'other']), version: z.string().optional() }),
  },
  /**
   * The plugin package's newest release on GitHub, if newer than this one (a pre-release only for a
   * pre-release). `onNpm`: npm already serves it under the plugin's name (a release is live there only
   * once approved); undefined when npm could not be asked. `notes`: what each release from this one up
   * to it brings (its GitHub Release text), newest first. Only the plugin package checks here.
   */
  'about/checkUpdate': {
    capability: 'about',
    params: Empty,
    result: z.object({
      current: z.string(),
      latest: z.object({ version: z.string(), prerelease: z.boolean(), notesUrl: z.string(), onNpm: z.boolean().optional(), notes: z.array(ReleaseNote).optional() }).optional(),
      checkedAt: z.number(),
    }),
  },
  /**
   * The agent service's part of 设置 → 关于 「导出报错日志」, as text for people: its build and system, the warnings
   * and errors it kept, and the end of its output. Keys, tokens and account names are taken out; no conversations.
   */
  'about/errorLog': {
    capability: 'about',
    params: Empty,
    result: z.object({ text: z.string() }),
  },
  'providers/list': {
    capability: 'providers',
    params: Empty,
    result: z.object({
      providers: z.array(ProviderProfile),
      /** Pass back as `expectedRevision` so a concurrent edit is refused rather than overwritten. */
      revision: z.number(),
      writable: z.boolean(),
      protocols: z.array(ProviderApi),
      /** Every route id already in use, custom or shipped. */
      taken: z.array(z.string()),
    }),
  },
  'providers/discover': {
    capability: 'providers',
    params: z.object({
      /** Existing route being edited; lets the host use its stored key and headers. */
      provider: z.string().optional(),
      baseURL: z.url({ protocol: /^https?$/ }).optional(),
      api: ProviderApi.optional(),
      /** Used for this one request only; never stored. */
      apiKey: z.string().min(1).max(4096).optional(),
    }),
    result: z.object({ models: z.array(ProviderModel) }),
  },
  'providers/balance': {
    capability: 'providers',
    params: z.object({ provider: z.string().min(1) }),
    /** Null when the route is not served by DeepSeek's own API or has no key; a failed query is an error, never a zero. */
    result: z.object({ balance: ProviderBalance.nullable() }),
  },
  'providers/save': {
    capability: 'providers',
    params: z.object({
      id: ProviderId,
      /** True for a new route: refused when the id is taken. */
      create: z.boolean(),
      displayName: z.string().max(80).optional(),
      api: ProviderApi,
      baseURL: z.url({ protocol: /^https?$/ }),
      models: z.array(ProviderModel).min(1),
      /** Stored under the route's credential reference; omitted keeps the current key. */
      apiKey: z.string().min(1).max(4096).optional(),
      expectedRevision: z.number().optional(),
    }),
    result: z.object({ revision: z.number(), apiKeyRef: z.string().optional() }),
  },
  'providers/remove': {
    capability: 'providers',
    params: z.object({
      id: z.string().min(1),
      /** Also delete the stored key the route referenced. */
      removeKey: z.boolean().optional(),
      expectedRevision: z.number().optional(),
    }),
    result: z.object({
      revision: z.number(),
      /** True when the route was the default for new sessions and the default fell back to the profile's own. */
      defaultReset: z.boolean(),
    }),
  },
  ...ScriptRequests,
  ...RunRequests,
  ...GuardRequests,
  ...EmulatorRequests,
  ...BackdeskRequests,
  ...PackRequests,
  ...MonitorRequests,
  ...NotifyRequests,
  ...PipelineRequests,
  ...InterveneRequests,
  ...BetaRequests,
  ...LiveControlRequests,
  ...LiveModeRequests,
  ...GamesRequests,
  ...PermissionsRequests,
  ...QuestionsRequests,
  ...InstancesRequests,
  ...SkillsRequests,
  ...SkillHubRequests,
  ...PersonaRequests,
  ...UsageRequests,
  ...CompactionRequests,
  ...UiStateRequests,
  ...MemoryRequests,
} as const

export const SessionsChanged = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('upsert'), item: SessionItem.partial().extend({ id: z.string() }) }),
  z.object({ kind: z.literal('removed'), sessionId: z.string() }),
])
export type SessionsChanged = z.infer<typeof SessionsChanged>

export const ApprovalRequested = z.object({
  approvalId: z.string(),
  sessionId: z.string(),
  toolName: z.string(),
  callId: z.string().optional(),
  reason: z.string().optional(),
  /** Localized presentation text keyed by locale (always has `en`). */
  displayReason: z.record(z.string(), z.string()).optional(),
})
export type ApprovalRequested = z.infer<typeof ApprovalRequested>

/** Notification method name → params schema. */
export const Notifications = {
  /** What the server offers changed while connected (a feature was turned on or off): all of it, as `initialize` gives it. */
  'capabilities/changed': z.object({ capabilities: z.array(Capability) }),
  'sessions/changed': SessionsChanged,
  'session/event': z.object({ subscriptionId: z.string(), event: SessionEvent }),
  'session/live': z.object({ subscriptionId: z.string(), frame: LiveFrame }),
  'session/closed': z.object({ subscriptionId: z.string(), reason: z.string() }),
  'session/title': z.object({ sessionId: z.string(), title: z.string().nullable() }),
  'session/error': z.object({ sessionId: z.string(), message: z.string() }),
  /** A session's waiting messages changed (sent, inserted, taken back, or admitted). */
  'session/queue': z.object({ sessionId: z.string(), items: z.array(QueuedPrompt) }),
  /** How full a session's context is changed (a request reported its usage, or the conversation was compacted). */
  'session/context': z.object({ sessionId: z.string(), context: SessionContext.nullable() }),
  'approval/requested': ApprovalRequested,
  'approval/resolved': z.object({ approvalId: z.string(), outcome: z.string() }),
  /** A stored credential changed (set, unset, or edited on disk). Never carries the value. */
  'credentials/changed': z.object({ ref: z.string() }),
  /** The archived set changed (here or in dsh's own page). */
  'sessions/archived': z.object({ sessionIds: z.array(z.string()) }),
  /** The role agents changed (a plugin loaded or unloaded); the whole list. */
  'roles/changed': z.object({ items: z.array(Role) }),
  /** A hand-off started or ended. */
  'handoffs/changed': z.object({ item: HandOff }),
  /** A reminder was set, came, or was removed. */
  'reminders/changed': z.object({}),
  /** Provider routes or their models changed; re-read `providers/list` and `models/catalog`. */
  'providers/changed': z.object({}),
  /** Someone set an agent's or sub-agents' model. */
  'models/agentModelsChanged': AgentModels,
  /** A session's model selection changed. */
  'session/model': SessionModel.extend({ sessionId: z.string() }),
  ...ScriptNotifications,
  ...SkillHubNotifications,
  ...SkillsNotifications,
  ...RunNotifications,
  ...GuardNotifications,
  ...EmulatorNotifications,
  ...BackdeskNotifications,
  ...PackNotifications,
  ...MonitorNotifications,
  ...NotifyNotifications,
  ...PipelineNotifications,
  ...InterveneNotifications,
  ...BetaNotifications,
  ...LiveControlNotifications,
  ...LiveModeNotifications,
  ...GamesNotifications,
  ...PermissionsNotifications,
  ...QuestionsNotifications,
  ...InstancesNotifications,
  ...MemoryNotifications,
} as const

export type RequestMethod = keyof typeof Requests
/** Params as a client writes them. */
export type RequestInput<M extends RequestMethod> = z.input<(typeof Requests)[M]['params']>
/** Params as a server handler receives them, after validation. */
export type RequestParams<M extends RequestMethod> = z.infer<(typeof Requests)[M]['params']>
export type RequestResult<M extends RequestMethod> = z.infer<(typeof Requests)[M]['result']>
export type NotificationMethod = keyof typeof Notifications
export type NotificationParams<M extends NotificationMethod> = z.infer<(typeof Notifications)[M]>

/** Standard and protocol-specific JSON-RPC error codes. */
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** `initialize` has not completed on this connection. */
  NotInitialized: -32002,
  /** The upstream host rejected the operation; `data.code` carries its code. */
  HostError: -32010,
  /** The referenced subscription, approval, or session does not exist. */
  NotFound: -32011,
} as const
