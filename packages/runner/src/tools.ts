/**
 * Agent tools for running scripts. Running a library script's declared task is
 * what the user installed it for, so it needs no approval; what a task may
 * touch is fixed by its pack (config patches restored afterwards).
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { existsSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { guideView } from '@adg/pack-schema'
import { ScriptId } from '@adg/protocol'
import { z } from 'zod'
import { configStatus, importConfig, readConfig, writeConfig } from './config.ts'
import type { LibraryView, Runner } from './runs.ts'

export const TOOL_NAMES = {
  tasks: 'script_tasks',
  run: 'script_run',
  stop: 'script_stop',
  runs: 'script_runs',
  configGet: 'script_config_get',
  configSet: 'script_config_set',
  configStatus: 'script_config_status',
  configImport: 'script_config_import',
  settings: 'script_settings',
  choiceCreate: 'script_choice_create',
  runLog: 'script_run_log',
  profiles: 'script_profiles',
  gameLocate: 'game_locate',
  gamePathSet: 'game_path_set',
  launchSet: 'script_launch_set',
} as const

type LaunchMode = 'auto' | 'platform' | 'off'
const MODE_TEXT: Record<LaunchMode, string> = { auto: '自动（脚本自己不启动时由本应用启动）', platform: '总是由本应用启动', off: '不启动（交给脚本或用户）' }

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value ?? null)) as Json

/**
 * Task parameters arrive as name / value strings (a typed array, not a free
 * object: loose schemas make some models stall on whitespace); convert each
 * to the type the task declares.
 */
export function taskParams(pairs: readonly { name: string; value: string }[] | null | undefined, spec: Readonly<Record<string, { type: string }>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const { name, value } of pairs ?? []) {
    const type = spec[name]?.type
    out[name] = type === 'integer' || type === 'number' ? Number(value) : type === 'boolean' ? /^(true|1|是|yes)$/i.test(value.trim()) : value
  }
  return out
}

/** `value_json` is JSON text; text that is not JSON is taken as a string. */
export function parseValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Shared schema for name / value parameter lists. */
export const PARAMS_SCHEMA: JsonSchemaNode = {
  type: 'array',
  items: {
    type: 'object',
    properties: { name: { type: 'string', description: '参数名。' }, value: { type: 'string', description: '参数值（写成文字，数字和是否也一样，例如 "3"、"true"）。' } },
    required: ['name', 'value'],
    additionalProperties: false,
  },
} as JsonSchemaNode

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
  return parsed.data
}

function tool(spec: {
  name: string
  description: string
  properties: Record<string, JsonSchemaNode>
  required?: string[]
  timeoutMs?: number
  readOnly?: boolean
  kind: 'read' | 'execute' | 'other'
  title(args: Record<string, unknown>): string
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
}): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: { type: 'object', properties: spec.properties, ...(spec.required === undefined ? {} : { required: spec.required }), additionalProperties: false },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    timeoutMs: spec.timeoutMs ?? 60_000,
    isConcurrencySafe: () => spec.readOnly === true,
    execute: async (args, exec) => json(await spec.execute(args, exec)),
    presentCall: args => ({ card: 'generic', title: spec.title((args ?? {}) as Record<string, unknown>), kind: spec.kind }),
  }
}

const brief = (runner: Runner, runId: string, lines = 15) => {
  const info = runner.get(runId)
  return {
    run_id: info.id, script: info.scriptId, task: info.taskId, profile: info.profileName, state: info.state, outcome: info.outcome, params: info.params,
    resources: info.resources, tags: info.tags, warnings: info.warnings, exit_code: info.exitCode,
    last_lines: runner.logs(runId, lines).map(l => `[${l.source}] ${l.text}`),
  }
}

/** The longest script_runs waits for a run in one call (a longer run: call it again). */
export const MAX_WAIT_SECONDS = 3600

/** The slice of the runner a wait reads. */
export type RunWaiter = Pick<Runner, 'get' | 'finished' | 'successor' | 'held'>

export interface Waited {
  /** The run it ended on: the one asked for, or what replaced it when it was run again. */
  readonly runId: string
  /** The runs that replaced the one asked for, in order. */
  readonly followed: readonly string[]
  /** Not over yet when the time was up (or when the wait was cancelled). */
  readonly timedOut: boolean
  /** Paused while someone handles its problem: it does not end while they do, so this did not wait. */
  readonly paused: boolean
  /** Stopped early: new input (the user's message, above all) is waiting for the agent at its next step. */
  readonly newInput: boolean
  readonly ms: number
}

/**
 * Wait until a run is over: ended, and nobody still deciding whether it runs
 * again; a run that was run again is followed to the last one, as a pipeline
 * follows it. A run paused while its incident is handled ends only once that
 * is done, often by the very agent asking, so that one is answered at once.
 * @param signals.signal - cancels the wait (the tool call's own signal).
 * @param signals.input - aborts when new input waits for the agent (gateway watchInput): the wait gives way to it.
 */
export async function waitForRun(runner: RunWaiter, runId: string, ms: number, signals: { signal?: AbortSignal; input?: AbortSignal } = {}, now: () => number = Date.now): Promise<Waited> {
  const { signal, input } = signals
  const started = now()
  const followed: string[] = []
  let current = runId
  const TIMED_OUT = Symbol('timed out')
  const NEW_INPUT = Symbol('new input')
  const within = async <T>(promise: Promise<T>): Promise<T | typeof TIMED_OUT | typeof NEW_INPUT> => {
    if (input?.aborted === true) return NEW_INPUT
    const left = started + ms - now()
    if (left <= 0 || signal?.aborted === true) return TIMED_OUT
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    let onInput: (() => void) | undefined
    const stop = new Promise<typeof TIMED_OUT | typeof NEW_INPUT>(resolve => {
      timer = setTimeout(() => resolve(TIMED_OUT), left)
      onAbort = () => resolve(TIMED_OUT)
      onInput = () => resolve(NEW_INPUT)
      signal?.addEventListener('abort', onAbort, { once: true })
      input?.addEventListener('abort', onInput, { once: true })
    })
    try {
      return await Promise.race([promise, stop])
    } finally {
      clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      if (onInput !== undefined) input?.removeEventListener('abort', onInput)
    }
  }
  const result = (timedOut: boolean, paused = false, newInput = false): Waited => ({ runId: current, followed, timedOut, paused, newInput, ms: now() - started })
  for (;;) {
    if (runner.get(current).endedAt === undefined) {
      if (runner.held(current)) return result(false, true)
      const ended = await within(runner.finished(current))
      if (ended === NEW_INPUT) return result(false, false, true)
      if (ended === TIMED_OUT) return result(true)
    }
    const next = await within(runner.successor(current))
    if (next === NEW_INPUT) return result(false, false, true)
    if (next === TIMED_OUT) return result(true)
    if (next === undefined) return result(false)
    current = next.id
    followed.push(current)
  }
}

/** What the agent is told about a wait, beside the run's details. */
function waitedView(asked: string, waited: Waited) {
  const seconds = Math.round(waited.ms / 1000)
  const note = waited.newInput
    ? `等了 ${seconds} 秒，有新消息（用户或别的 agent 发来的）在等你，先停下来看它。下面是这次运行现在的状态；看完还要等它就再调用一次。`
    : waited.paused
    ? '这次运行暂停着，正在处理它出的问题（干预）：处理完之前它不会结束，所以没有等。'
    : waited.timedOut
      ? `等了 ${seconds} 秒还没结束${waited.runId === asked ? '' : '（这是重新运行的那次）'}；还要等就再调用一次。`
      : waited.followed.length > 0
        ? `运行被重新运行过 ${waited.followed.length} 次，下面是最后那次的结果。`
        : '运行已结束。'
  return { seconds, timed_out: waited.timedOut, paused: waited.paused, ...(waited.newInput ? { new_input: true } : {}), ...(waited.followed.length > 0 ? { restarted_as: waited.followed } : {}), note }
}

export function runnerTools(runner: Runner, config: {
  library: LibraryView
  dataDir: string
  profilesChanged?: (scriptId: string) => Promise<unknown>
  /** The gateway's watchInput: a wait gives way to new input for the agent. */
  watchInput?: (exec: ToolRunContext) => { readonly signal: AbortSignal; dispose(): void }
}): ToolDefinition[] {
  const id = { type: 'string', description: '脚本库里的脚本 id（script_list 可查）。' } as const
  const profile = { type: 'string', description: '用哪份配置（script_profiles 可查，写名字或 id）；不填就是脚本当前使用的那份。' } as const
  const Profile = z.string().trim().min(1).max(64).nullish()
  const ref = (value: string | null | undefined) => value ?? undefined
  return [
    tool({
      name: TOOL_NAMES.profiles,
      description: '一个脚本可以保存多份配置（例如两个账号、两套任务），每份都是本地配置副本，运行时选一份放进脚本。action：list 列出配置和当前使用的那份；save 另存一份新配置（from=copy 复制 profile 指定的那份，from=original 读取原项目现在的配置，from=folder 读取 dir 文件夹里的配置文件，例如另一份同样的脚本）；rename 改名；use 设为当前使用（不指定配置的运行都用它）；remove 删除（「默认」不能删）。删除、改名会影响用了这份配置的流水线，先征得用户同意。',
      properties: {
        id,
        action: { type: 'string', enum: ['list', 'save', 'rename', 'use', 'remove'] },
        profile: { type: 'string', description: 'rename / use / remove：哪份配置；save 且 from=copy：复制哪份（不填是当前那份）。' },
        name: { type: 'string', description: 'save / rename：新名字（1–30 字）。' },
        from: { type: 'string', enum: ['copy', 'original', 'folder'], description: 'save：新配置从哪里来，默认 copy。' },
        dir: { type: 'string', description: 'save 且 from=folder：放着配置文件的文件夹（和脚本目录同样的结构）。' },
      },
      required: ['id', 'action'],
      kind: 'other',
      title: a => `脚本配置：${String(a['id'] ?? '')} · ${String(a['action'] ?? '')}${a['name'] === undefined ? '' : ` ${String(a['name'])}`}`,
      execute: async args => {
        const a = parse(z.object({
          id: ScriptId, action: z.enum(['list', 'save', 'rename', 'use', 'remove']), profile: Profile,
          name: z.string().trim().min(1).max(30).nullish(), from: z.enum(['copy', 'original', 'folder']).nullish(), dir: z.string().trim().min(1).max(500).nullish(),
        }), args)
        const need = <T>(value: T | null | undefined, what: string): T => {
          if (value === undefined || value === null) throw new Error(`${a.action} 要填 ${what}`)
          return value
        }
        let result: unknown
        if (a.action === 'list') return runner.profiles.list(a.id)
        if (a.action === 'save') {
          const from = a.from ?? 'copy'
          const source = from === 'copy' ? { kind: 'copy' as const, profile: (await runner.profiles.resolve(a.id, ref(a.profile))).id } : from === 'original' ? { kind: 'original' as const } : { kind: 'folder' as const, dir: need(a.dir, 'dir') }
          result = await runner.createProfile(a.id, need(a.name, 'name'), source)
        } else if (a.action === 'rename') result = await runner.profiles.rename(a.id, need(a.profile, 'profile'), need(a.name, 'name'))
        else if (a.action === 'use') result = await runner.profiles.setCurrent(a.id, need(a.profile, 'profile'))
        else { await runner.removeProfile(a.id, need(a.profile, 'profile')); result = { removed: a.profile } }
        await config.profilesChanged?.(a.id)
        return { ok: true, result, profiles: await runner.profiles.list(a.id) }
      },
    }),
    tool({
      name: TOOL_NAMES.configGet,
      description: '读取脚本的一个配置文件——读的是 MultiGameAssistant 保存的本地配置副本（运行时用的就是它），不是原项目里的文件。只能是脚本包声明的配置文件。改设置前先读，弄清楚键的位置。',
      properties: { id, file: { type: 'string', description: '配置文件的相对路径，例如 config/gui.json。' }, profile },
      required: ['id', 'file'],
      readOnly: true,
      kind: 'read',
      title: a => `读取配置：${String(a['id'] ?? '')} / ${String(a['file'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, file: z.string().min(1).max(300), profile: Profile }), args)
        return readConfig(config.library, runner.profiles, a.id, a.file, ref(a.profile))
      },
    }),
    tool({
      name: TOOL_NAMES.configSet,
      description: '修改脚本配置里的一个值。改的是本地配置副本，原项目的配置不变（用户自己打开脚本时仍是它原来的设置）；下次通过 MultiGameAssistant 运行时生效。只能是脚本包声明的配置文件（JSON / YAML）。path 是键的数组，键里带点号时整体作为一个元素，例如 ["Configurations", "Default", "Start.RunDirectly"]；数组下标也写成文字，例如 "0"。value_json 是新值的 JSON 写法：字符串要带引号 "\"CE-6\""，数字 3，是否 true，对象 {"a":1}。修改前会自动备份。不要直接写脚本目录里的文件。',
      properties: {
        id,
        file: { type: 'string', description: '配置文件的相对路径。' },
        path: { type: 'array', items: { type: 'string' }, description: '键路径。' },
        value_json: { type: 'string', description: '新的值，JSON 写法。' },
        profile,
      },
      required: ['id', 'file', 'path', 'value_json'],
      kind: 'other',
      title: a => `修改配置：${String(a['id'] ?? '')} / ${String(a['file'] ?? '')}${a['profile'] === undefined ? '' : `（${String(a['profile'])}）`}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, file: z.string().min(1).max(300), path: z.array(z.string().min(1)).min(1).max(20), value_json: z.string().max(100_000), profile: Profile }), args)
        const target = await runner.profiles.resolve(a.id, ref(a.profile))
        const busy = runner.list(a.id).find(r => r.endedAt === undefined)
        if (busy?.kind === 'settings' && (busy.profile ?? 'default') === target.id) throw new Error(`${a.id} 的设置界面正开着（配置「${target.name}」）；用户关掉它时会把脚本里的设置存回这份配置并覆盖这次修改，请等它关闭后再改`)
        const result = await writeConfig(config.library, runner.profiles, config.dataDir, a.id, a.file, a.path, parseValue(a.value_json), Date.now(), target.id)
        return { ok: true, ...result, takesEffect: busy === undefined ? '下次运行' : '当前运行结束后的下一次运行' }
      },
    }),
    tool({
      name: TOOL_NAMES.configStatus,
      description: '查看脚本的一份本地配置副本：有哪些文件、什么时候从原项目导入的、原项目的配置在那之后有没有被用户改过（drift）。',
      properties: { id, profile },
      required: ['id'],
      readOnly: true,
      kind: 'read',
      title: a => `查看本地配置：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, profile: Profile }), args)
        return configStatus(config.library, runner.profiles, a.id, ref(a.profile))
      },
    }),
    tool({
      name: TOOL_NAMES.configImport,
      description: '用原项目当前的配置覆盖本地配置副本（例如用户在脚本自己的界面里改了设置，想让 MultiGameAssistant 也用上）。会丢掉本地副本里的修改，先征得用户同意再调用。',
      properties: { id, profile },
      required: ['id'],
      kind: 'other',
      title: a => `导入原项目设置：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, profile: Profile }), args)
        return { ok: true, imported: await importConfig(config.library, runner.profiles, a.id, ref(a.profile)) }
      },
    }),
    tool({
      name: TOOL_NAMES.settings,
      description: '打开脚本自己的设置界面让用户修改设置：先放入本地配置，用户关掉窗口后，把脚本保存的设置存回本地配置，并还原原项目的配置。用户说「我要改 MAA 的设置」「打开三月七设置一下」时使用。立即返回 run_id，用户关窗后才算结束。',
      properties: { id, profile },
      required: ['id'],
      kind: 'execute',
      title: a => `打开设置界面：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, profile: Profile }), args)
        return brief(runner, (await runner.settings(a.id, ref(a.profile))).id)
      },
    }),
    tool({
      name: TOOL_NAMES.tasks,
      description: '列出一个脚本能运行的任务：任务 id、名称、用户可能的说法、参数（类型、默认值、可选值；choices 是从脚本配置里读出的可选项，例如 MaaEnd 的实例名，canCreate 表示可以用 script_choice_create 新建）、占用的资源（desktop 抢占鼠标键盘、adb 使用模拟器）。运行前先调用它把用户的话对应到任务和参数。guide 为 true 时附上脚本包的使用说明（脚本页上给用户看的同一份）：功能怎么开启、配置文件的重要键和运行时临时改的键、首次设置、运行前检查、常见问题；用户问「怎么开启某功能」「这个设置是什么意思」「这个报错怎么办」时用。',
      properties: {
        id,
        profile: { ...profile, description: '可选项（choices）从哪份配置里读；不填是当前那份。' },
        guide: { type: 'boolean', description: '附上使用说明。' },
      },
      required: ['id'],
      readOnly: true,
      kind: 'read',
      title: a => `查看任务：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, profile: Profile, guide: z.boolean().nullish() }), args)
        const listed = { ...(await runner.tasks(a.id, ref(a.profile))), profiles: await runner.profiles.list(a.id) }
        const manifest = a.guide === true ? config.library.packOf(a.id)?.manifest : undefined
        if (manifest === undefined) return listed
        // The tasks are listed above already, with their choices read from the config.
        const { tasks: _tasks, packId: _packId, builtin: _builtin, ...guide } = guideView(manifest, { builtin: false })
        return { ...listed, guide }
      },
    }),
    tool({
      name: TOOL_NAMES.choiceCreate,
      description: '为任务参数新建一个选项，例如给 MaaEnd 新建一个 MXU 实例：复制一个现有的实例（结构和脚本自己写的一样），起一个新名字，保存在本地配置里。只在 script_tasks 里该参数带 canCreate 时可用。建好后用 script_config_set 改它的任务、或让用户「打开脚本修改设置」调整。',
      properties: {
        id,
        task: { type: 'string', description: '任务 id。' },
        param: { type: 'string', description: '参数名，例如 instance。' },
        name: { type: 'string', description: '新选项的名字，例如「MultiGameAssistant 模拟器」。' },
        profile,
      },
      required: ['id', 'task', 'param', 'name'],
      kind: 'other',
      title: a => `新建选项：${String(a['id'] ?? '')} / ${String(a['name'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, task: z.string().min(1), param: z.string().min(1), name: z.string().trim().min(1).max(40), profile: Profile }), args)
        return { ok: true, value: await runner.createChoice(a.id, a.task, a.param, a.name, ref(a.profile)) }
      },
    }),
    tool({
      name: TOOL_NAMES.run,
      description: '运行脚本的一个任务。会按脚本包修改它的配置（结束后还原）、需要时先启动模拟器、启动脚本并跟踪日志。默认启动后立即返回 run_id；wait 为 true 时等到结束再返回结果。同一个脚本、同一台模拟器或桌面鼠标键盘被占用时会拒绝运行。',
      properties: {
        id,
        task: { type: 'string', description: '任务 id（script_tasks 可查）。' },
        params: { ...PARAMS_SCHEMA, description: '任务参数，例如 [{"name":"stage","value":"1-7"}]；省略的参数用默认值。' },
        wait: { type: 'boolean', description: '等运行结束再返回（最长 3 小时）。' },
        repair_of: { type: 'string', description: '补偿某个已失败的运行时，传它的 run_id。沿用原参数和配置，重复请求返回同一补偿。' },
        profile: { ...profile, description: '用哪份配置运行（script_profiles 可查）；不填就是当前那份。用户说「用小号的配置」之类时填。' },
      },
      required: ['id', 'task'],
      timeoutMs: 3 * 60 * 60_000,
      kind: 'execute',
      title: a => `运行：${String(a['id'] ?? '')} / ${String(a['task'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ id: ScriptId, task: z.string().min(1).max(64), params: z.array(z.object({ name: z.string().min(1), value: z.string() })).max(40).nullish(), wait: z.boolean().nullish(), repair_of: z.string().min(1).nullish(), profile: Profile }), args)
        const spec = config.library.packOf(a.id)?.manifest.tasks.find(t => t.id === a.task)?.params ?? {}
        if (a.repair_of && (a.params?.length || a.profile)) throw new Error('补偿沿用原运行的参数和配置')
        const started = a.repair_of
          ? await runner.repair(a.repair_of, a.id, a.task)
          : await runner.start(a.id, a.task, taskParams(a.params, spec), { profile: ref(a.profile) })
        if (a.wait !== true || started.endedAt !== undefined) return brief(runner, started.id)
        const onAbort = () => void runner.stop(started.id)
        exec.signal.addEventListener('abort', onAbort, { once: true })
        try {
          await runner.finished(started.id)
        } finally {
          exec.signal.removeEventListener('abort', onAbort)
        }
        return brief(runner, started.id, 30)
      },
    }),
    tool({
      name: TOOL_NAMES.stop,
      description: '停止一个正在运行的任务（结束脚本进程并还原配置）。',
      properties: { run_id: { type: 'string', description: 'script_run 返回的 run_id。' } },
      required: ['run_id'],
      kind: 'other',
      title: a => `停止运行：${String(a['run_id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ run_id: z.string().min(1) }), args)
        await runner.stop(a.run_id)
        return brief(runner, a.run_id)
      },
    }),
    tool({
      name: TOOL_NAMES.runs,
      description: '查看最近的运行记录和它们最后几行日志；带 run_id 时返回这一次运行的详情和更多日志。要等一次运行（监控、流水线、重试或别的 agent 开的也行）结束，带上 run_id 和 wait_seconds：它会等到结束（被重新运行的话一直跟到最后那次）再返回，不要一遍遍查。',
      properties: {
        id: { ...id, description: '只看这个脚本的运行。' },
        run_id: { type: 'string', description: '查看这一次运行。' },
        wait_seconds: { type: 'integer', description: `和 run_id 一起用：最多等这么多秒（1–${MAX_WAIT_SECONDS}），运行结束就立刻返回。在 run_code 程序里调用时，不要超过那个程序自己的时限（默认 2 分钟，最长 10 分钟）。` },
      },
      readOnly: true,
      // The longest wait, and a little for the answer.
      timeoutMs: (MAX_WAIT_SECONDS + 60) * 1000,
      kind: 'read',
      title: a => (a['wait_seconds'] === undefined ? '查看运行记录' : `等运行结束：${String(a['run_id'] ?? '')}`),
      execute: async (args, exec) => {
        const a = parse(z.object({ id: ScriptId.nullish(), run_id: z.string().nullish(), wait_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).nullish() }), args)
        if (a.run_id !== undefined && a.run_id !== null) {
          if (a.wait_seconds === undefined || a.wait_seconds === null) return brief(runner, a.run_id, 80)
          const watch = config.watchInput?.(exec)
          const waited = await waitForRun(runner, a.run_id, a.wait_seconds * 1000, { signal: exec.signal, ...(watch === undefined ? {} : { input: watch.signal }) }).finally(() => watch?.dispose())
          return { ...brief(runner, waited.runId, 30), waited: waitedView(a.run_id, waited) }
        }
        if (a.wait_seconds !== undefined && a.wait_seconds !== null) throw new Error('wait_seconds 要和 run_id 一起用：先用 script_runs 找到要等的那次运行')
        return { runs: runner.list(a.id ?? undefined).slice(0, 10).map(r => brief(runner, r.id, 5)) }
      },
    }),
    tool({
      name: TOOL_NAMES.runLog,
      description: '读一次运行保存下来的完整日志（包括程序重启前的运行），用来排查问题：可以按文字或 /正则/ 搜索、只看错误或警告、从某一行开始往后翻。script_runs 只给最后几行，这里能看全部。日志按保留规则清理：每个脚本只留最近约 64 MiB（压缩后）的运行日志，一次运行的日志超过 64 MiB 时只留后面的部分，运行记录 30 天后删除。',
      properties: {
        run_id: { type: 'string', description: '运行 id（script_runs 或异常记录里有）。' },
        search: { type: 'string', description: '要找的文字，或 /正则/（不区分大小写）。' },
        levels: { type: 'array', items: { type: 'string', enum: ['error', 'warning', 'done', 'progress', 'info'] }, description: '只看这些级别（日志规则标出来的）。' },
        from_line: { type: 'integer', description: '从第几行开始往后看（1 开始）；不填就看最后的。' },
        limit: { type: 'integer', description: '最多返回几行，默认 120，最多 500。' },
      },
      required: ['run_id'],
      readOnly: true,
      kind: 'read',
      title: a => `查看运行日志：${String(a['run_id'] ?? '')}${a['search'] === undefined ? '' : ` · ${String(a['search'])}`}`,
      execute: async args => {
        const a = parse(z.object({
          run_id: z.string().min(1), search: z.string().nullish(), levels: z.array(z.enum(['error', 'warning', 'done', 'progress', 'info'])).nullish(),
          from_line: z.number().int().min(1).nullish(), limit: z.number().int().min(1).max(500).nullish(),
        }), args)
        const log = await runner.readLog(a.run_id, { search: a.search ?? undefined, levels: a.levels ?? undefined, fromLine: a.from_line ?? undefined, limit: a.limit ?? 120 })
        let info
        try { info = runner.get(a.run_id) } catch { info = undefined }
        return {
          run: info === undefined ? a.run_id : { id: info.id, script: info.scriptId, task: info.taskId, state: info.state, outcome: info.outcome, started: new Date(info.startedAt).toLocaleString('zh-CN', { hour12: false }) },
          total_lines: log.total, matched: log.matched, file: log.file,
          lines: log.lines.map(l => `${l.n} ${new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false })} [${l.source}]${l.level === undefined ? '' : `[${l.level}]`} ${l.text}`),
        }
      },
    }),
    tool({
      name: TOOL_NAMES.gameLocate,
      description: '找某个脚本要玩的 PC 游戏装在哪里：查正在运行的游戏、已安装程序（注册表）、开始菜单和桌面快捷方式、常见游戏目录。找不到时可以用文件搜索工具在用户说的位置或其他磁盘上找同名程序，再用 game_path_set 保存。',
      properties: { id },
      required: ['id'],
      readOnly: true,
      timeoutMs: 90_000,
      kind: 'read',
      title: a => `查找游戏位置：${String(a['id'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ id: ScriptId }), args)
        const found = await runner.locateGame(a.id, exec.signal)
        if (found.exe === undefined) return { error: '这个脚本包没有写游戏的进程名，先问用户游戏程序叫什么（或用 game_path_set 直接保存用户给的位置）' }
        return { looking_for: found.exe, candidates: found.candidates, current: (await runner.launch.get(a.id)).pcExe ?? null }
      },
    }),
    tool({
      name: TOOL_NAMES.gamePathSet,
      description: '保存某个脚本要玩的游戏在哪：PC 游戏程序的位置（path），或模拟器里用户装的那个版本的包名（android_package，例如 B服 com.hypergryph.arknights.bilibili；用 emulator_apps 查到的）。运行前由本应用启动、关闭游戏时用，游戏页的头像也用它。只在找到并确认后调用；path 必须是存在的 .exe。',
      properties: {
        id,
        path: { type: 'string', description: '游戏程序的完整路径，例如 D:\\Games\\Endfield\\Endfield.exe。' },
        android_package: { type: 'string', description: '模拟器里这个游戏的包名，例如 com.hypergryph.arknights。' },
      },
      required: ['id'],
      kind: 'other',
      title: a => `保存游戏位置：${String(a['path'] ?? a['android_package'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, path: z.string().trim().min(1).optional(), android_package: z.string().trim().regex(/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/, '安卓包名像 com.example.game').optional() }), args)
        if (a.path === undefined && a.android_package === undefined) throw new Error('写 path（PC 游戏程序）或 android_package（模拟器里的包名）')
        if (a.path === undefined) {
          const settings = await runner.launch.set(a.id, { androidPackage: a.android_package })
          return { saved: settings.androidPackage, note: '已保存，下次运行生效' }
        }
        const path = a.path.replace(/^"|"$/g, '')
        if (!isAbsolute(path) || !/\.exe$/i.test(path)) throw new Error('要填 .exe 程序的完整路径')
        if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`找不到 ${path}`)
        const settings = await runner.launch.set(a.id, { pcExe: path, ...(a.android_package === undefined ? {} : { androidPackage: a.android_package }) })
        return { saved: settings.pcExe, process: settings.pcProcess ?? basename(path), ...(settings.androidPackage === undefined ? {} : { android_package: settings.androidPackage }), note: '已保存，下次运行生效' }
      },
    }),
    tool({
      name: TOOL_NAMES.launchSet,
      description: '切换脚本的启动方式（脚本页「启动游戏」里的同样两项），可以自己决定，不用先问用户；改了什么在回复里说一句。background：要操作电脑桌面的任务连同游戏在后台桌面（Windows 子会话）里运行，不占用用户的鼠标键盘（用户正在用电脑、或任务和用户的操作抢鼠标时打开；后台桌面不能用或游戏在那里有问题时关掉）。mode：运行前由谁启动游戏——auto 脚本自己不会启动时由本应用启动，platform 总是由本应用启动（游戏没开时先打开），off 不启动（交给脚本或用户；脚本自己启动游戏却被重复启动时用）。下次运行生效；返回原来的设置，需要时可以改回。',
      properties: {
        id,
        background: { type: 'boolean', description: 'true 在后台桌面运行，false 在用户的桌面上运行（不改就不写）。' },
        mode: { type: 'string', enum: ['auto', 'platform', 'off'], description: '运行前由谁启动游戏（不改就不写）。' },
      },
      required: ['id'],
      kind: 'other',
      title: a => `切换启动方式：${String(a['id'] ?? '')}${a['background'] === true ? '，后台桌面' : a['background'] === false ? '，用户桌面' : ''}${typeof a['mode'] === 'string' ? `，${MODE_TEXT[a['mode'] as LaunchMode] ?? a['mode']}` : ''}`,
      execute: async args => {
        const a = parse(z.object({ id: ScriptId, background: z.boolean().nullish(), mode: z.enum(['auto', 'platform', 'off']).nullish() }), args)
        if (a.background == null && a.mode == null) throw new Error('写 background 或 mode（至少一个）')
        const view = await runner.launchView(a.id)
        const before = { background: view.settings.background === true, mode: view.settings.mode }
        const notes: string[] = []
        if (a.background != null && a.background !== before.background) {
          if (!view.uses.desktop) throw new Error('这个脚本没有要操作电脑桌面的任务：模拟器里的任务本来就不占用鼠标键盘，不用切换')
          if (a.background) {
            if (view.background?.support === 'no') throw new Error(`脚本包说明它在后台桌面不能用${view.background.note === undefined ? '' : `：${view.background.note}`}：保持在用户的桌面上运行`)
            const desk = await runner.backdeskStatus()
            if (desk === undefined || desk.state === 'unsupported') throw new Error(`这台电脑用不了后台桌面${desk?.text ? `（${desk.text}）` : ''}：保持在用户的桌面上运行`)
            if (desk.state === 'off') throw new Error('后台桌面还没开启：请用户在「设置 → 后台桌面」点「开启后台桌面」并自检一次，之后再切换')
            notes.push(view.background === undefined ? '脚本包还没说明它在后台桌面能不能用：这次运行后看看运行记录' : `脚本包说明它在后台桌面可以用${view.background.resolution === undefined ? '' : `（游戏要 ${view.background.resolution}，会自动调好）`}${view.background.note === undefined ? '' : `：${view.background.note}`}`)
          }
        }
        const settings = await runner.launch.set(a.id, { ...(a.background == null ? {} : { background: a.background }), ...(a.mode == null ? {} : { mode: a.mode }) })
        const after = { background: settings.background === true, mode: settings.mode }
        const changed = after.background !== before.background || after.mode !== before.mode
        return {
          now: { background: after.background, mode: after.mode, mode_text: MODE_TEXT[after.mode] },
          was: { background: before.background, mode: before.mode },
          ...(notes.length === 0 ? {} : { notes }),
          note: changed ? '已保存，下次运行生效（正在跑的这次不变）' : '本来就是这样，没有改',
        }
      },
    }),
  ]
}
