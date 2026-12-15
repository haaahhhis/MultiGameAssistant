/**
 * Agent tools for pipelines. 编排 and its sub-agents save pipelines outright
 * (`pipeline_save`: new ones, and changes to saved ones); other agents draft
 * (`pipeline_draft`: the user saves it in the 编排 page before it runs on a
 * schedule). Running, reading status, and schedules set when the user asks
 * ("每天四点半跑").
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AgentTaskId, ClockTime, isAgentNamed, isMarker, MAIN_AGENT_NAME, Pipeline, PipelineId, PowerAction, withStartEnd, type PipelineInput, type PipelineRun } from '@adg/protocol'
import { systemInfo } from './system.ts'
import { PARAMS_SCHEMA, taskParams } from '@adg/runner'
import { z } from 'zod'
import type { CheckLibrary } from './check.ts'
import type { Engine } from './engine.ts'
import type { Pipelines } from './pipelines.ts'
import type { AgentTasks } from './tasks.ts'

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
    execute: async (args, exec) => JSON.parse(JSON.stringify(await spec.execute(args, exec) ?? null)) as never,
    presentCall: args => ({ card: 'generic', title: spec.title((args ?? {}) as Record<string, unknown>), kind: spec.kind }),
  }
}

const brief = (run: PipelineRun, pipelines: Pipelines) => {
  const pipeline = pipelines.has(run.pipelineId) ? pipelines.get(run.pipelineId) : undefined
  return {
    run_id: run.id, pipeline: run.pipelineName, state: run.state, outcome: run.outcome, trigger: run.trigger.kind,
    started: new Date(run.startedAt).toISOString(),
    nodes: Object.entries(run.nodes).map(([id, n]) => ({ id, title: pipeline?.nodes.find(x => x.id === id)?.title, state: n.state, detail: n.detail, runs: n.runIds, ...(n.pipelineRunId === undefined ? {} : { pipeline_run: n.pipelineRunId }) })),
  }
}

const DRAFT_HELP = `先按 pipeline-planning 技能：调用 system_info 看电脑带不带得动，默认一次只跑一个游戏（串行），串行的连线用 always，这样一个游戏失败不影响后面的。
流水线是一个 DAG：nodes 是步骤，edges 是先后关系（from 完成后才运行 to；同一个节点的多个下游并行）。
节点 kind（「开始」「结束」不用写，系统会加；从 pipeline_get 照抄时带着 start、end 和它们的连线也可以）：script-task（填 script_id、task_id、params，script_tasks 可查任务和参数；脚本存了多份配置时可以填 profile 选一份，script_profiles 可查，不填用脚本当前那份）、agent（填 prompt）、wait（填 minutes，或 until 写 HH:MM）、notify（填 text，发飞书）、gate（填 text，等用户确认）、pipeline（填 pipeline_id，把另一条已保存的流水线当成一步来跑，它成功这一步才算成功；不能调用自己，也不能调用会再调用回来的流水线，最多套 5 层）。
连线 when：success（默认）/ failure / always。连线还可以按星期限制下一步：only_days（只在这几天运行）或 skip_days（这几天跳过），0 周日 … 6 周六，按这次运行开始那天算；不运行的那天节点记为跳过，它后面的照常往下走（只在它失败时才走的连线不走）。失败处理：节点或整条流水线的 retries（重试次数）和 then（continue 继续其他分支 / stop 停止流水线），默认不重试、继续。
需要同一资源（桌面鼠标键盘、同一台模拟器、同一账号）的并行节点会自动排队，不用自己串起来；只在有真正的先后依赖时才连线。
例：MAA（模拟器）和三月七（桌面）并行，都完成后发飞书——nodes：maa（script-task，script_id maa，task_id daily）、m7（script-task，script_id march7th，task_id main）、done（notify，text「日常都跑完了」）；edges：maa→done（always）、m7→done（always）。`

/** Every field typed: a free-form object here makes some models stall emitting whitespace. */
const DRAFT_SCHEMA: Record<string, JsonSchemaNode> = {
  id: { type: 'string', description: '流水线 id：小写字母、数字、短横线，例如 daily-routine。' },
  name: { type: 'string', description: '给人看的名字。' },
  description: { type: 'string', description: '一句话说明（可选）。' },
  nodes: {
    type: 'array',
    description: '步骤。',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '节点 id（字母数字）。' },
        kind: { type: 'string', enum: ['script-task', 'agent', 'wait', 'notify', 'gate', 'pipeline', 'start', 'end'] },
        title: { type: 'string', description: '名称（可选）。' },
        script_id: { type: 'string', description: 'script-task：脚本 id。' },
        task_id: { type: 'string', description: 'script-task：任务 id。' },
        params: { ...PARAMS_SCHEMA, description: 'script-task：任务参数。' },
        profile: { type: 'string', description: 'script-task：用脚本的哪份配置（名字或 id，script_profiles 可查）；不填用当前那份。' },
        prompt: { type: 'string', description: 'agent：要 agent 做的事。可以用「/技能名 要做的事」开头，运行时让它先加载这个技能。' },
        minutes: { type: 'integer', description: 'wait：等几分钟。' },
        until: { type: 'string', description: 'wait：等到 HH:MM。' },
        text: { type: 'string', description: 'notify / gate：文字。' },
        pipeline_id: { type: 'string', description: 'pipeline：要调用的流水线 id（pipeline_list 可查），不能是自己。' },
        retries: { type: 'integer', description: '失败后重试几次（可选）。' },
        then: { type: 'string', enum: ['continue', 'stop'], description: '仍失败时（可选）。' },
        wait_for_all: { type: 'boolean', description: '等前面（不在它之后）的节点全部结束再开始，不只看连进来的线；用来让并行的几条分支汇合（可选）。' },
      },
      required: ['id', 'kind'],
      additionalProperties: false,
    },
  } as JsonSchemaNode,
  edges: {
    type: 'array',
    description: '先后关系。',
    items: {
      type: 'object',
      properties: {
        from: { type: 'string' }, to: { type: 'string' }, when: { type: 'string', enum: ['success', 'failure', 'always'] },
        only_days: { type: 'array', items: { type: 'integer' }, description: '只在这几天运行 to（0 周日 … 6 周六，可选）。' },
        skip_days: { type: 'array', items: { type: 'integer' }, description: '这几天跳过 to（0 周日 … 6 周六，可选；和 only_days 二选一）。' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  } as JsonSchemaNode,
  retries: { type: 'integer', description: '整条流水线的默认重试次数（可选）。' },
  then: { type: 'string', enum: ['continue', 'stop'], description: '整条流水线的默认失败处理（可选）。' },
  stop_emulator_after: { type: 'boolean', description: '结束后关闭模拟器（可选）。' },
  close_game_after: { type: 'boolean', description: '结束后关闭这些任务玩过的游戏（可选）。' },
  sign_out_backdesk_after: { type: 'boolean', description: '结束后注销后台桌面（可选，默认 true）：任务在后台桌面运行过、又没有别的运行在用时注销，里面还开着的程序（游戏）一起关掉；下次有脚本要在后台桌面运行时会自动登录。用户要运行完后台桌面留着时才设 false。' },
  power_after: { type: 'string', enum: ['none', 'sleep', 'hibernate', 'shutdown'], description: '结束后（且没有别的任务在跑时）电脑睡眠 / 休眠 / 关机，先倒计时、可以取消；界面里手动运行时不执行。只有用户明确要求时才设置（可选）。' },
}

const DraftArgs = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  nodes: z.array(z.object({
    id: z.string(),
    kind: z.enum(['script-task', 'agent', 'wait', 'notify', 'gate', 'pipeline', 'start', 'end']),
    title: z.string().nullish(),
    script_id: z.string().nullish(),
    task_id: z.string().nullish(),
    params: z.array(z.object({ name: z.string(), value: z.string() })).nullish(),
    profile: z.string().trim().min(1).max(64).nullish(),
    prompt: z.string().nullish(),
    minutes: z.number().int().nullish(),
    until: z.string().nullish(),
    text: z.string().nullish(),
    pipeline_id: z.string().nullish(),
    retries: z.number().int().nullish(),
    then: z.enum(['continue', 'stop']).nullish(),
    wait_for_all: z.boolean().nullish(),
  })).max(60),
  edges: z.array(z.object({
    from: z.string(), to: z.string(), when: z.enum(['success', 'failure', 'always']).nullish(),
    only_days: z.array(z.number().int().min(0).max(6)).nullish(),
    skip_days: z.array(z.number().int().min(0).max(6)).nullish(),
  }).refine(e => !(e.only_days?.length && e.skip_days?.length), 'only_days 和 skip_days 只能填一个')).max(200).nullish(),
  retries: z.number().int().nullish(),
  then: z.enum(['continue', 'stop']).nullish(),
  stop_emulator_after: z.boolean().nullish(),
  close_game_after: z.boolean().nullish(),
  sign_out_backdesk_after: z.boolean().nullish(),
  power_after: PowerAction.nullish(),
})

const given = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined

/** The flat tool arguments → a pipeline (parameter strings converted to each task's types). */
export function draftToPipeline(args: z.infer<typeof DraftArgs>, library: CheckLibrary): PipelineInput {
  return withStartEnd({
    id: args.id,
    name: args.name,
    ...(given(args.description) ? { description: args.description } : {}),
    nodes: args.nodes.map(n => {
      const base = {
        id: n.id,
        ...(given(n.title) ? { title: n.title } : {}),
        ...(given(n.retries) || given(n.then) ? { onFailure: { retries: n.retries ?? 0, then: n.then ?? 'continue' } } : {}),
        ...(n.wait_for_all === true ? { waitForAll: true } : {}),
      }
      switch (n.kind) {
        case 'script-task': {
          const scriptId = n.script_id ?? ''
          const taskId = n.task_id ?? ''
          const spec = library.packOf(scriptId)?.manifest.tasks.find(t => t.id === taskId)?.params ?? {}
          return { ...base, kind: 'script-task' as const, scriptId, taskId, params: taskParams(n.params, spec) as Record<string, string | number | boolean>, ...(given(n.profile) ? { profile: n.profile } : {}) }
        }
        case 'agent': return { ...base, kind: 'agent' as const, prompt: n.prompt ?? '' }
        case 'wait': return { ...base, kind: 'wait' as const, ...(given(n.until) ? { until: n.until } : { minutes: n.minutes ?? 1 }) }
        case 'notify': return { ...base, kind: 'notify' as const, text: n.text ?? '' }
        case 'gate': return { ...base, kind: 'gate' as const, text: n.text ?? '' }
        case 'pipeline': return { ...base, kind: 'pipeline' as const, pipelineId: n.pipeline_id ?? '' }
        case 'start': return { ...base, kind: 'start' as const }
        case 'end': return { ...base, kind: 'end' as const }
      }
    }),
    edges: (args.edges ?? []).map(e => ({
      from: e.from, to: e.to, when: e.when ?? 'success',
      ...(e.only_days?.length ? { weekdays: { mode: 'only' as const, days: [...new Set(e.only_days)].sort() } }
        : e.skip_days?.length ? { weekdays: { mode: 'skip' as const, days: [...new Set(e.skip_days)].sort() } } : {}),
    })),
    ...(given(args.retries) || given(args.then) ? { onFailure: { retries: args.retries ?? 0, then: args.then ?? 'continue' } } : {}),
    ...(given(args.stop_emulator_after) ? { stopEmulatorAfter: args.stop_emulator_after } : {}),
    ...(given(args.close_game_after) ? { closeGameAfter: args.close_game_after } : {}),
    ...(given(args.sign_out_backdesk_after) ? { signOutBackdeskAfter: args.sign_out_backdesk_after } : {}),
    ...(given(args.power_after) ? { powerAfter: args.power_after } : {}),
  })
}

/**
 * A change to a saved pipeline, from the tool's arguments: what they cannot
 * say stays as it was (when it runs, where its nodes sit on the canvas), and
 * so do the pipeline's own options they left out.
 */
export function changeOf(args: z.infer<typeof DraftArgs>, existing: Pipeline, library: CheckLibrary): PipelineInput {
  const next = draftToPipeline(args, library)
  // 开始 and 结束 keep their place too: found by kind, since the ones just added may be named differently.
  const placeOf = (node: PipelineInput['nodes'][number]) => existing.nodes.find(old => (isMarker(node) ? old.kind === node.kind : old.id === node.id))?.position
  return {
    ...next,
    nodes: next.nodes.map(node => {
      const position = placeOf(node)
      return position === undefined ? node : { ...node, position }
    }),
    ...(given(args.description) || existing.description === undefined ? {} : { description: existing.description }),
    ...(given(args.retries) || given(args.then) ? {} : { onFailure: existing.onFailure }),
    ...(given(args.stop_emulator_after) ? {} : { stopEmulatorAfter: existing.stopEmulatorAfter }),
    ...(given(args.close_game_after) ? {} : { closeGameAfter: existing.closeGameAfter }),
    ...(given(args.sign_out_backdesk_after) ? {} : { signOutBackdeskAfter: existing.signOutBackdeskAfter }),
    ...(given(args.power_after) ? {} : { powerAfter: existing.powerAfter }),
    schedule: existing.schedule,
  }
}

export function pipelineTools(pipelines: Pipelines, engine: Engine, library: CheckLibrary, system: () => Promise<unknown> = systemInfo): ToolDefinition[] {
  const id = { type: 'string', description: '流水线 id（pipeline_list 可查）。' } as const
  return [
    tool({
      name: 'pipeline_list',
      description: '列出已有的流水线（编排好的多脚本任务组合）：名称、节点数、定时设置、最近一次运行。用户说「跑一下每日日常」这类名字时先在这里找。',
      properties: {},
      readOnly: true,
      kind: 'read',
      title: () => '查看流水线',
      execute: async () => ({ pipelines: pipelines.list() }),
    }),
    tool({
      name: 'pipeline_get',
      description: '读取一条流水线的完整定义（节点、连线、失败策略、定时），以及运行前检查的结果（会排队的并行分支、预计时长）。',
      properties: { id },
      required: ['id'],
      readOnly: true,
      kind: 'read',
      title: a => `读取流水线：${String(a['id'] ?? '')}`,
      execute: async args => {
        const pipeline = pipelines.get(parse(z.object({ id: PipelineId }), args).id)
        return { pipeline, check: pipelines.check(pipeline) }
      },
    }),
    tool({
      name: 'pipeline_draft',
      description: `按用户的描述生成一条流水线草稿并保存（只是到点让某个 agent 做一件事、没有脚本步骤的，用 schedule_task_save 做成定时任务，不要做成流水线），用户会在「编排」页看到、可以拖拽修改；草稿可以立即用 pipeline_run 运行，但用户在界面里保存之前不会按定时运行。不能覆盖已经保存的流水线：要改那一条，用 agent_delegate 交给「编排助手」，它可以直接改好保存；要另起一条就换个 id。返回运行前检查的结果，有 error 要修正后重新提交。\n${DRAFT_HELP}`,
      properties: DRAFT_SCHEMA,
      required: ['id', 'name', 'nodes'],
      kind: 'other',
      title: a => `生成流水线草稿：${String(a['name'] ?? '')}`,
      execute: async args => {
        const draft = parse(Pipeline, draftToPipeline(parse(DraftArgs, args), library))
        const { pipeline, check } = await pipelines.save(draft, 'agent')
        const link = `#/p/pipelines/${encodeURIComponent(pipeline.id)}`
        return {
          ok: check.ok, id: pipeline.id, check, link,
          next: check.ok
            ? `告诉用户草稿已保存在「编排」页，可以直接运行或先看看；回复里附上链接 [在编排页打开](${link})。每天定时运行要在编排页保存后，在「定时与失败」里设置时间；开机自动运行在 [设置 → 定时与自启](#/settings/schedule)`
            : '修正 check.issues 里的 error 后重新提交',
        }
      },
    }),
    tool({
      name: 'pipeline_save',
      description: `保存一条流水线，直接生效，不用用户再确认：新建一条，或者按 id 修改已有的一条（用户保存过的、草稿都可以；草稿保存后就不再是草稿）。只是到点让某个 agent 做一件事、没有脚本步骤的，用 schedule_task_save 做成定时任务，不要做成流水线。
修改已有的：先 pipeline_get 读出现在的定义，在它上面改；nodes 和 edges 要写全，没写的节点和连线会被去掉，节点原有的 retries、then、wait_for_all 也要照样写上。定时（用 schedule_set 改）和节点在画布上的位置保持不变；description、retries、then、stop_emulator_after、close_game_after、sign_out_backdesk_after、power_after 没填的保持原值。正在运行的那一次不受影响，下一次运行用新的定义。
返回运行前检查的结果和保存后的定义；有 error 时也已经保存，但运行会被拒绝，要修正后重新提交。\n${DRAFT_HELP}`,
      properties: DRAFT_SCHEMA,
      required: ['id', 'name', 'nodes'],
      kind: 'other',
      title: a => `保存流水线：${String(a['name'] ?? '')}`,
      execute: async args => {
        const a = parse(DraftArgs, args)
        const existing = pipelines.has(a.id) ? pipelines.get(a.id) : undefined
        const input = parse(Pipeline, existing === undefined ? draftToPipeline(a, library) : changeOf(a, existing, library))
        const { pipeline, check } = await pipelines.save(input, 'orchestrator')
        const link = `#/p/pipelines/${encodeURIComponent(pipeline.id)}`
        return {
          ok: check.ok, id: pipeline.id, saved: existing === undefined ? 'created' : 'updated', pipeline, check, link,
          next: check.ok
            ? `已经保存并生效。回复里说清楚改了什么，附上链接 [在编排页打开](${link})；定时用 schedule_set 设置`
            : '已经保存，但 check.issues 里有 error，运行会被拒绝：修正后重新提交',
        }
      },
    }),
    tool({
      name: 'pipeline_run',
      description: '运行一条流水线。立即返回 run_id；wait 为 true 时等到结束（最长 6 小时）。同一条流水线正在运行时会拒绝。用户说「从某一步开始」「前面的已经跑过了」时用 from_node：这个节点和它后面的会运行，前面的不运行。',
      properties: { id, wait: { type: 'boolean', description: '等运行结束再返回。' }, from_node: { type: 'string', description: '从这个节点开始（节点 id，pipeline_get 可查）；不填就从头运行。' } },
      required: ['id'],
      timeoutMs: 6 * 60 * 60_000,
      kind: 'execute',
      title: a => `运行流水线：${String(a['id'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ id: PipelineId, wait: z.boolean().nullish(), from_node: z.string().nullish() }), args)
        const run = pipelines.run(a.id, { kind: 'agent' }, a.from_node ?? undefined)
        if (a.wait !== true) return brief(run, pipelines)
        const onAbort = () => { try { engine.cancel(run.id, 'agent 取消') } catch { /* already over */ } }
        exec.signal.addEventListener('abort', onAbort, { once: true })
        try {
          return brief(await engine.finished(run.id), pipelines)
        } finally {
          exec.signal.removeEventListener('abort', onAbort)
        }
      },
    }),
    tool({
      name: 'pipeline_status',
      description: '查看流水线的运行情况：每个节点的状态（等待资源、运行中、成功、失败、跳过）和对应的脚本运行 id（用 script_runs 看日志）。不带参数时列出最近的运行。',
      properties: { run_id: { type: 'string', description: 'pipeline_run 返回的 run_id。' }, id: { ...id, description: '只看这条流水线的运行。' } },
      readOnly: true,
      kind: 'read',
      title: () => '查看流水线运行',
      execute: async args => {
        const a = parse(z.object({ run_id: z.string().nullish(), id: PipelineId.nullish() }), args)
        const runs = pipelines.runs(a.id ?? undefined, a.run_id === undefined || a.run_id === null ? 5 : 100)
        if (a.run_id !== undefined && a.run_id !== null) {
          const run = runs.find(r => r.id === a.run_id)
          if (run === undefined) throw new Error(`没有流水线运行 ${a.run_id}`)
          return brief(run, pipelines)
        }
        return { runs: runs.map(r => brief(r, pipelines)) }
      },
    }),
    tool({
      name: 'schedule_set',
      description: '设置一条流水线的定时：每天（或指定星期几）的几个时间点自动运行；错过不超过 catch_up_minutes 分钟（电脑睡眠、刚开机）会补跑。用户说「每天四点半跑日常」时使用。草稿要保存后才会按定时运行（用户在「编排」页保存，或「编排助手」用 pipeline_save 保存）。',
      properties: {
        id,
        enabled: { type: 'boolean', description: '开启或关闭定时。' },
        times: { type: 'array', items: { type: 'string' }, description: '时间点，HH:MM，例如 ["04:30", "16:30"]。' },
        days: { type: 'array', items: { type: 'integer' }, description: '星期几：0 周日 … 6 周六；空数组表示每天。' },
        catch_up_minutes: { type: 'integer', description: '补跑宽限（分钟，默认 10）。' },
      },
      required: ['id'],
      kind: 'other',
      title: a => `设置定时：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: PipelineId, enabled: z.boolean().nullish(), times: z.array(ClockTime).max(12).nullish(), days: z.array(z.number().int().min(0).max(6)).nullish(), catch_up_minutes: z.number().int().min(0).max(720).nullish() }), args)
        const current = pipelines.get(a.id)
        const schedule = {
          ...current.schedule,
          ...(a.enabled == null ? {} : { enabled: a.enabled }),
          ...(a.times == null ? {} : { times: a.times }),
          ...(a.days == null ? {} : { days: a.days }),
          ...(a.catch_up_minutes == null ? {} : { catchUpMinutes: a.catch_up_minutes }),
        }
        const { pipeline } = await pipelines.save({ ...current, schedule }, current.draft === true ? 'agent' : 'user')
        return { ok: true, schedule: pipeline.schedule, note: pipeline.draft === true ? '这是草稿：保存后才会按定时运行（用户在「编排」页保存，或「编排助手」用 pipeline_save 保存）' : undefined }
      },
    }),
    tool({
      name: 'system_info',
      description: '查看这台电脑的配置和当前负载：CPU、内存、显卡（显存）、屏幕、系统盘剩余空间，以及「一次能跑几个游戏」的建议。编排多个游戏、判断能不能并行之前先调用；不需要 shell。',
      properties: {},
      readOnly: true,
      timeoutMs: 60_000,
      kind: 'read',
      title: () => '查看电脑配置',
      execute: () => system(),
    }),
  ]
}

/**
 * Timed tasks (tasks.ts): at set times, one agent is handed one piece of
 * work in plain words. For "每天九点读一下活动" — no pipeline needed.
 */
export function taskTools(tasks: AgentTasks, agents: () => readonly { readonly id: string; readonly name: string }[]): ToolDefinition[] {
  const agentOf = (wanted: string) => {
    if (isAgentNamed({ id: 'main', name: MAIN_AGENT_NAME }, wanted)) return 'main'
    const found = agents().find(a => isAgentNamed(a, wanted))
    if (found === undefined) throw new Error(`没有叫「${wanted}」的 agent；可以交给：${MAIN_AGENT_NAME}、${agents().map(a => a.name).join('、')}`)
    return found.id
  }
  return [
    tool({
      name: 'schedule_task_list',
      description: '列出定时任务（到点交给某个 agent 做的一件事）：哪个 agent、做什么、几点、上一次的结果。',
      properties: { agent: { type: 'string', description: '只看这个 agent 的（名字或 id）。' } },
      readOnly: true,
      kind: 'read',
      title: () => '查看定时任务',
      execute: async args => {
        const a = parse(z.object({ agent: z.string().nullish() }), args)
        return { tasks: tasks.list(a.agent == null ? undefined : agentOf(a.agent)) }
      },
    }),
    tool({
      name: 'schedule_task_save',
      description: '新建或修改一个定时任务：每天（或指定星期几）的几个时间点，把一段话交给一个 agent 去做，结果回到它的对话里，要紧的再由助手告诉用户。用户说「每天早上九点看看活动」「每周一提醒我…」这类只需要 agent 动手、不用跑脚本的事时用它，不要做成流水线。改已有的要带 id。',
      properties: {
        id: { type: 'string', description: '要修改的任务 id（schedule_task_list 可查）；新建不填。' },
        agent: { type: 'string', description: `谁来做：${MAIN_AGENT_NAME}，或某个 agent 的名字。` },
        title: { type: 'string', description: '一句话的名字，例如「看今天结束的活动」。' },
        prompt: { type: 'string', description: '交给它的话，写完整：要做什么、要交回什么。' },
        times: { type: 'array', items: { type: 'string' }, description: '时间点，HH:MM，例如 ["09:00"]。' },
        days: { type: 'array', items: { type: 'integer' }, description: '星期几：0 周日 … 6 周六；空数组表示每天。' },
        enabled: { type: 'boolean', description: '开启或暂停（默认开启）。' },
      },
      required: ['agent', 'title', 'prompt', 'times'],
      kind: 'other',
      title: a => `设置定时任务：${String(a['title'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: AgentTaskId.nullish(), agent: z.string(), title: z.string(), prompt: z.string(), times: z.array(ClockTime).min(1).max(12), days: z.array(z.number().int().min(0).max(6)).nullish(), enabled: z.boolean().nullish() }), args)
        const before = a.id == null ? undefined : tasks.get(a.id)
        if (a.id != null && before === undefined) throw new Error(`没有这个定时任务：${a.id}`)
        const agent = agentOf(a.agent)
        const task = await tasks.save({
          ...(a.id == null ? {} : { id: a.id }),
          agent, title: a.title, prompt: a.prompt,
          schedule: { ...(before?.schedule ?? { catchUpMinutes: 10 }), enabled: a.enabled ?? true, times: a.times, days: a.days ?? [] },
        })
        // Every timed task is on the one 定时 page; this one stands out there.
        const link = `#/schedule/${encodeURIComponent(task.id)}`
        return { ok: true, task, link, next: `告诉用户设好了；回复里附上链接 [查看定时任务](${link})` }
      },
    }),
    tool({
      name: 'schedule_task_remove',
      description: '删除一个定时任务。',
      properties: { id: { type: 'string', description: '任务 id（schedule_task_list 可查）。' } },
      required: ['id'],
      kind: 'other',
      title: a => `删除定时任务：${String(a['id'] ?? '')}`,
      execute: async args => {
        await tasks.remove(parse(z.object({ id: AgentTaskId }), args).id)
        return { ok: true }
      },
    }),
  ]
}
