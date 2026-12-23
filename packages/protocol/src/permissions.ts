/**
 * `permissions@1`: what the agent may do without asking. `standard` (default):
 * each area of what the agent can do (edit pipelines, operate the screen,
 * install scripts…) follows its own setting — by default the tools ask when
 * something is risky (a repository no pack knows, the first screen operation,
 * a command leaving dsh's sandbox); or allowed without asking, asked every
 * time, not allowed. `full`: no sandbox and every approval allowed at once,
 * the area settings set aside (kept for when the mode goes back). Either way
 * the app holds the agent to two rules (@adg/guard): a script's own files
 * change only while the user granted it on the script's page, and the app's
 * own program, data and settings are read-only. Served by the gateway.
 */
import { z } from 'zod'

export const PERMISSIONS_CAPABILITY = 'permissions'

/** A saved `ask` (before 2026-12: a sandbox, every approval asked) is read as `standard`. */
export const PermissionMode = z.enum(['standard', 'full'])
export type PermissionMode = z.infer<typeof PermissionMode>

/** `default`: the tools ask when something is risky, dsh's commands in its sandbox. Under full access every area is allowed. */
export const AreaPolicy = z.enum(['default', 'allow', 'ask', 'deny'])
export type AreaPolicy = z.infer<typeof AreaPolicy>

export interface AgentArea {
  readonly id: string
  readonly title: string
  readonly description: string
  /** The agent tools in it. */
  readonly tools: readonly string[]
  /** dsh's own tools: the setting applies when they ask for approval (they do not always). */
  readonly approvalOnly?: boolean
}

/** Everything the agent can do on its own, by area (tool names as the agent sees them). */
export const AGENT_AREAS: readonly AgentArea[] = [
  { id: 'pipelines-edit', title: '编辑流水线和定时', description: '起草流水线，「编排助手」直接修改、保存流水线（pipeline_save），设定时间（schedule_set），以及 dsh 自己的定时任务。', tools: ['pipeline_draft', 'pipeline_save', 'schedule_set', 'schedule_create', 'schedule_edit'] },
  { id: 'run', title: '运行流水线和脚本', description: '启动、停止流水线和脚本任务，通过脚本自带的 MCP 服务操控脚本。', tools: ['pipeline_run', 'script_run', 'script_stop', 'script_mcp_call'] },
  { id: 'scripts-config', title: '改脚本配置', description: '修改脚本的配置副本、导入配置、新建选项、打开脚本自己的设置界面、设置游戏位置。', tools: ['script_config_set', 'script_config_import', 'script_choice_create', 'script_settings', 'game_path_set'] },
  { id: 'launch', title: '切换启动方式', description: '切换脚本在后台桌面还是你的桌面上运行、运行前由谁启动游戏（默认允许，子 agent 也能自己切换）。', tools: ['script_launch_set'] },
  { id: 'scripts-install', title: '安装、更新、删除脚本', description: '从 GitHub 安装、更新、删除脚本，运行脚本的安装程序，导入本地脚本，修复运行环境，写、改脚本包（pack_propose，直接生效）。', tools: ['script_install', 'script_update', 'script_remove', 'script_setup_run', 'script_import', 'script_env_fix', 'pack_propose'] },
  { id: 'screen', title: '操作屏幕和模拟器', description: '在游戏窗口或模拟器里点击、输入、按键、滑动、切换窗口，让看画面的模型连续操作，以及用 dsh 的电脑操作在后台操作电脑上的程序（每个程序第一次会先问你）。截图不算。', tools: ['screen_tap', 'screen_type', 'screen_key', 'screen_scroll', 'screen_swipe', 'screen_live', 'window_focus', 'cua', 'cua_run_code'] },
  { id: 'games', title: '启动、关闭游戏和模拟器', description: '打开、关掉游戏，启动、关闭、安装、设置模拟器，在后台桌面里打开、结束程序。', tools: ['game_launch', 'game_close', 'emulator_start', 'emulator_stop', 'emulator_install', 'emulator_configure', 'background_program_start', 'background_program_stop'] },
  { id: 'game-records', title: '记录活动、添加游戏', description: '把读到的活动写进日历，替你添加、修改或去掉活动，给新游戏建游戏包。', tools: ['game_record', 'game_activity_save', 'game_activity_remove', 'game_add'] },
  { id: 'skills', title: '保存技能', description: '把做法存成技能，以后的对话都会用到；把脚本自带的技能放进技能库。', tools: ['skill_save', 'script_skills_import'] },
  { id: 'web', title: '上网查资料', description: '读网页、搜索。', tools: ['web_fetch', 'web_search'] },
  { id: 'browser', title: '操作内置浏览器', description: '在内置浏览器里打开网页、点击、输入、按键、滚动、切换标签页（读页面和截图不算）。', tools: ['browser_navigate', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll', 'browser_tabs'] },
  { id: 'shell', title: '运行命令、改文件', description: 'dsh 自带的命令行和文件编辑。命令在沙箱里运行，只在越出沙箱请求确认时按这里的设置处理；设成「允许」时不用沙箱、直接运行。', tools: ['pwsh', 'bash', 'edit', 'write', 'apply_patch'], approvalOnly: true },
]

export function areaOf(toolName: string): AgentArea | undefined {
  return AGENT_AREAS.find(a => a.tools.includes(toolName))
}

/** A kind of lasting change: what a sub-agent does not make on its own (DECISION_AREAS). */
export interface DecisionArea {
  /** What a brief's grant line (BRIEF_ALLOW) and agent_delegate's `allow` name it by. */
  readonly id: string
  readonly title: string
  readonly tools: readonly string[]
}

/**
 * Lasting or irreversible changes. A sub-agent's call to one of these is held for its lead to
 * decide (the gateway's pending changes) unless its brief allows that kind; the leads make them
 * themselves. Talking to the user, delegating, timers and memory are not a sub-agent's at all
 * (roles.ts COORDINATION). Recording what was read (activities, notices, ticking a 日常 with its
 * evidence) is the work itself, not a decision.
 */
export const DECISION_AREAS: readonly DecisionArea[] = [
  { id: 'scripts-install', title: '安装、更新、删除脚本，写脚本包', tools: ['script_install', 'script_update', 'script_remove', 'script_setup_run', 'script_import', 'script_env_fix', 'pack_propose'] },
  { id: 'scripts-config', title: '改脚本配置', tools: ['script_config_set', 'script_config_import', 'script_choice_create', 'game_path_set', 'monitor_stall_set'] },
  { id: 'pipelines-edit', title: '改流水线和定时', tools: ['pipeline_save', 'schedule_set'] },
  { id: 'skills', title: '保存技能', tools: ['skill_save', 'script_skills_import', 'skill_hub_install'] },
  { id: 'games-setup', title: '添加游戏、加日常周常、删活动', tools: ['game_add', 'game_routine', 'game_activity_remove'] },
]

/** The kind of lasting change a call makes, if it makes one (game_routine only when it adds a 日常). */
export function decisionOf(toolName: string, args: unknown): DecisionArea | undefined {
  const area = DECISION_AREAS.find(a => a.tools.includes(toolName))
  if (area === undefined) return undefined
  if (toolName === 'game_routine') return (args as { action?: unknown } | null)?.action === 'add' ? area : undefined
  return area
}

export const PermissionsState = z.object({
  mode: PermissionMode,
  /** When the mode last changed. */
  since: z.number().optional(),
  /** Area id → policy; areas not listed are `default`. */
  areas: z.record(z.string(), AreaPolicy).default({}),
  /** Approvals answered "allow" by full access or an area set to allow, newest first (since the host started). */
  recent: z.array(z.object({
    at: z.number(),
    sessionId: z.string(),
    toolName: z.string(),
    reason: z.string().optional(),
  })),
})
export type PermissionsState = z.infer<typeof PermissionsState>

export const PermissionsRequests = {
  'permissions/get': {
    capability: PERMISSIONS_CAPABILITY,
    params: z.object({}),
    result: PermissionsState,
  },
  'permissions/set': {
    capability: PERMISSIONS_CAPABILITY,
    params: z.object({ mode: PermissionMode }),
    result: PermissionsState,
  },
  /** One area's policy. */
  'permissions/area/set': {
    capability: PERMISSIONS_CAPABILITY,
    params: z.object({ area: z.string(), policy: AreaPolicy }),
    result: PermissionsState,
  },
} as const

export const PermissionsNotifications = {
  /** The mode or an area changed, or something was allowed without asking. */
  'permissions/changed': PermissionsState,
} as const
