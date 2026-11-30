/**
 * Running pipelines. A node starts when every edge
 * into it is settled and satisfied (`success` / `failure` / `always`); an edge
 * that can no longer be satisfied skips the node. Script tasks whose
 * resources are busy wait ("等待资源：…") and start when the resource frees
 * up — drawing two desktop tasks in parallel simply makes them take turns.
 * A failed node is retried per its policy, then the pipeline carries on with
 * the other branches or stops. A run the monitor restarts (L0) is followed to
 * its replacement.
 *
 * Pure apart from the injected runner, chat and agent ports; tests drive it
 * with fake scripts.
 */
import { expandSlash, isMarker, taskMessage, type SlashSkill, type Pipeline, type PipelineNode, type PipelineRun, type PipelineTrigger, type NodeRun, type RunInfo } from '@adg/protocol'
import type { RoleSpec } from '@adg/gateway'
import type { Conversations } from '@adg/notify'
import { BusyError, type Runner } from '@adg/runner'
import { checkPipeline, nodeLabel, type CheckLibrary } from './check.ts'

export interface EngineNotice {
  readonly id: string
  readonly scope: 'pipeline'
  readonly title: string
  readonly text: string
  readonly severity: 'info' | 'success' | 'warning' | 'error'
  readonly actions?: readonly { id: string; label: string; style?: 'primary' | 'danger' | 'default' }[]
}

export interface EngineDeps {
  readonly runner: Pick<Runner, 'start' | 'check' | 'stop' | 'finished' | 'watch' | 'successor'> & Partial<Pick<Runner, 'held' | 'get' | 'closeGame'>>
  readonly library: CheckLibrary
  readonly notices: () => { send(notice: EngineNotice): Promise<readonly string[]>; update(id: string, patch: { done?: string }): Promise<void> } | undefined
  readonly conversations: () => (Conversations & Required<Pick<Conversations, 'prepareTask'>>) | undefined
  /** The skills an agent step can call with `/name` (none: only the app's commands expand). */
  readonly skills?: () => Promise<readonly SlashSkill[]>
  readonly emulators: () => { stop(index?: number): Promise<void> } | undefined
  readonly onRun: (run: PipelineRun) => void
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** How often waiting nodes try again besides when a run ends. @default 5000 */
  readonly retryWaitingMs?: number
  readonly log: { info(message: string): void; warn(message: string): void }
}

interface Active {
  /** Passed over because the run started from a later node. */
  readonly passed: ReadonlySet<string>
  run: PipelineRun
  pipeline: Pipeline
  controller: AbortController
  executing: Set<string>
  gates: Map<string, (decision: 'continue' | 'stop') => void>
  usedEmulator: boolean
  cancelReason?: string
  /** `user`: cancelled; `failure`: stopped because a node failed (the run counts as failed). */
  cancelKind?: 'user' | 'failure'
  /** Ending: closing the game or emulator before it says how it ended. */
  finishing?: boolean
  pumping: boolean
  again: boolean
  retryWaiting: boolean
  finished: Promise<PipelineRun>
  resolve: (run: PipelineRun) => void
}

/** `noRetry`: a run someone stopped on purpose (a person, the agent): the step is not tried again. */
type Outcome = { ok: true; detail?: string } | { ok: false; detail: string; stopPipeline?: boolean; noRetry?: boolean }

/**
 * The role agent pipelines belong to: it (and its sub-agents) makes and
 * changes them outright (`pipeline_save`, no draft for the user to confirm),
 * sets when they run and starts them, and it runs pipelines' agent steps.
 * Their sessions are listed under it.
 */
export const PIPELINE_ROLE: RoleSpec = {
  id: 'pipelines',
  name: '编排助手',
  description: '新建、修改流水线和它们的定时（直接保存生效），运行流水线；也做流水线里交给 agent 的步骤',
  handles: '流水线的事交给它：把几个脚本排成每天自动跑的流程，新建、修改流水线和它们的定时（直接保存生效），运行流水线、查运行状态。只是到点让某个 agent 做一件事的，用定时任务，不用流水线。',
  order: 40,
  titles: ['编排'],
  // Its own tool for pipelines is pipeline_save. The app's other agents hand pipeline work to it; drafting (pipeline_draft) is left to chats without it (a shared dsh's).
  tools: [
    'script_*', 'game_*', 'screen_*', 'window_*', 'emulator_*', 'monitor_incidents',
    'pipeline_save', 'pipeline_run', 'pipeline_status', 'pipeline_get', 'pipeline_list', 'schedule_set',
    // Timed tasks: what pipeline_save points to for "at this time, have an agent do one thing".
    'schedule_task_*', 'system_info', 'skill_focus', 'skill_save',
  ],
  duty: [
    '# 你的角色：编排',
    '流水线归你管：新建、修改流水线和它们的定时，运行流水线，也做流水线里交给 agent 的步骤。',
    '改流水线不用等用户审批或在「编排」页确认：用 pipeline_save 直接保存，新建的、用户保存过的都可以，保存后就生效；你开的子 agent 要直接保存，就在给它的 prompt 里加一行「允许直接做的改动：改流水线和定时」；没写的话，它保存时软件先记成待定改动交回给你，你用 pending_changes 决定。不要去改数据目录里的流水线文件，也不要因为「是用户保存过的」就退回去让用户自己在界面上改。',
    '改已有的流水线：先 pipeline_get 读出现在的定义，只动要改的地方，其余照原样写回；保存后看返回的 check 和定义，确认改动在、没有 error，再说改好了。定时用 schedule_set。',
    '改什么、要不要运行，按交给你这件事的人说的来：让改就改，没让运行就不运行。删掉节点、换掉任务这类会改变每天跑什么的改动，回复里写清楚改了哪里。',
    '消息是流水线交给你的一个步骤时：只做这一步说的事，做完就停；这一步没让你改的流水线和定时不要动。',
  ].join('\n'),
}

const UNATTENDED = new Set<PipelineTrigger['kind']>(['schedule', 'autostart', 'after'])

/** Said with every agent step: a pipeline may run with nobody there to answer. */
const NO_QUESTIONS = '（这是编排里的自动步骤，旁边可能没有人：不要用 ask_user_question 提问，按上面的要求自己做完；需要用户决定的事写进最后的回答里。）'

export class Engine {
  readonly #deps: EngineDeps
  readonly #now: () => number
  readonly #active = new Map<string, Active>()
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly #timer: ReturnType<typeof setInterval>
  readonly #unwatch: () => void
  readonly #ended = new Set<(run: PipelineRun) => void>()

  constructor(deps: EngineDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
    this.#sleep = deps.sleep ?? sleep
    // A run ending frees resources: waiting nodes may go now.
    this.#unwatch = deps.runner.watch({ state: run => { if (run.endedAt !== undefined) this.#pumpAll() } })
    this.#timer = setInterval(() => this.#pumpAll(), deps.retryWaitingMs ?? 5000)
    this.#timer.unref?.()
  }

  dispose(): void {
    clearInterval(this.#timer)
    this.#unwatch()
    for (const active of this.#active.values()) this.#cancel(active, '程序正在退出')
  }

  /** Called with every finished pipeline run (the scheduler chains "after" pipelines). */
  onEnded(listener: (run: PipelineRun) => void): () => void {
    this.#ended.add(listener)
    return () => { this.#ended.delete(listener) }
  }

  active(): PipelineRun[] {
    return [...this.#active.values()].map(a => structuredClone(a.run))
  }

  isRunning(pipelineId: string): boolean {
    return [...this.#active.values()].some(a => a.pipeline.id === pipelineId)
  }

  /**
   * Start a pipeline; returns at once with the run.
   * @throws Error when the check finds errors or the pipeline is already running.
   */
  start(pipeline: Pipeline, trigger: PipelineTrigger, options: { from?: string | undefined } = {}): PipelineRun {
    const check = checkPipeline(pipeline, this.#deps.library)
    const firstError = check.issues.find(i => i.level === 'error')
    if (firstError !== undefined) throw new Error(`流水线有问题，没有运行：${firstError.message}`)
    if (this.isRunning(pipeline.id)) throw new Error(`「${pipeline.name}」正在运行，等它结束再运行`)
    // Starting from a node: it and everything after it run; the rest is passed over, and counts as done for what follows.
    const fromNode = options.from === undefined ? undefined : pipeline.nodes.find(n => n.id === options.from)
    if (options.from !== undefined && fromNode === undefined) throw new Error(`流水线里没有节点 ${options.from}`)
    if (fromNode?.kind === 'end') throw new Error('不能从「结束」开始')
    const passed = new Set<string>()
    if (fromNode !== undefined && fromNode.kind !== 'start') {
      const keep = new Set([fromNode.id])
      for (let grew = true; grew;) {
        grew = false
        for (const e of pipeline.edges) if (keep.has(e.from) && !keep.has(e.to)) { keep.add(e.to); grew = true }
      }
      for (const n of pipeline.nodes) if (!keep.has(n.id) && n.kind !== 'end') passed.add(n.id)
    }
    const now = this.#now()
    const label = fromNode === undefined || passed.size === 0 ? undefined : nodeLabel(fromNode, this.#deps.library)
    const run: PipelineRun = {
      id: `pl-${new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`,
      pipelineId: pipeline.id, pipelineName: pipeline.name, trigger, state: 'running',
      ...(label === undefined ? {} : { from: fromNode!.id }),
      nodes: Object.fromEntries(pipeline.nodes.map(n => [n.id, (passed.has(n.id)
        ? { state: 'skipped', detail: `从「${label}」开始，没有运行`, runIds: [], attempts: 0 }
        : { state: 'pending', runIds: [], attempts: 0 }) satisfies NodeRun])),
      startedAt: now,
    }
    let resolve!: (run: PipelineRun) => void
    const finished = new Promise<PipelineRun>(r => { resolve = r })
    const active: Active = { run, pipeline, passed, controller: new AbortController(), executing: new Set(), gates: new Map(), usedEmulator: false, pumping: false, again: false, retryWaiting: false, finished, resolve }
    this.#active.set(run.id, active)
    this.#deps.log.info(`pipeline ${pipeline.id} started (${trigger.kind}) as ${run.id}`)
    this.#emit(active)
    this.#pump(active)
    return structuredClone(run)
  }

  /** Settles when the run ends. */
  finished(runId: string): Promise<PipelineRun> {
    const active = this.#active.get(runId)
    if (active === undefined) throw new Error(`没有正在进行的流水线运行 ${runId}`)
    return active.finished
  }

  cancel(runId: string, reason = '已取消'): void {
    const active = this.#active.get(runId)
    if (active === undefined) throw new Error(`没有正在进行的流水线运行 ${runId}`)
    this.#cancel(active, reason)
  }

  /** Answer a gate node. @throws Error when it is not waiting for an answer. */
  gate(runId: string, nodeId: string, decision: 'continue' | 'stop'): void {
    const answer = this.#active.get(runId)?.gates.get(nodeId)
    if (answer === undefined) throw new Error('这一步没有在等确认（可能已经回答过了）')
    answer(decision)
  }

  // ── scheduling nodes ──────────────────────────────────────────────────

  /** A run ended or the timer ticked: waiting nodes may try again. */
  #pumpAll(): void {
    for (const active of this.#active.values()) this.#pump(active, true)
  }

  #pump(active: Active, retryWaiting = false): void {
    if (active.pumping) { active.again = true; active.retryWaiting ||= retryWaiting; return }
    active.pumping = true
    active.retryWaiting ||= retryWaiting
    try {
      do {
        active.again = false
        const retry = active.retryWaiting
        active.retryWaiting = false
        this.#step(active, retry)
      } while (active.again)
    } finally {
      active.pumping = false
    }
  }

  #step(active: Active, retryWaiting: boolean): void {
    const { run, pipeline } = active
    if (run.state !== 'running') return
    for (const node of pipeline.nodes) {
      const state = run.nodes[node.id]!
      if ((state.state !== 'pending' && state.state !== 'waiting') || active.executing.has(node.id)) continue
      if (state.state === 'waiting' && !retryWaiting && active.cancelReason === undefined) continue
      if (active.cancelReason !== undefined) {
        this.#set(active, node.id, { state: 'cancelled', detail: active.cancelReason })
        continue
      }
      const incoming = pipeline.edges.filter(e => e.to === node.id)
      // 结束 waits for everything else, whatever its edges say; it is never skipped.
      if (node.kind === 'end' && pipeline.nodes.some(n => n.id !== node.id && !final(run.nodes[n.id]!.state))) continue
      if (incoming.some(e => !final(run.nodes[e.from]!.state))) continue
      if (node.waitForAll === true && waitsFor(pipeline, node.id).some(id => !final(run.nodes[id]!.state))) continue
      const blocked = node.kind === 'end' ? undefined : incoming.find(e => !active.passed.has(e.from) && !satisfied(e.when, run.nodes[e.from]!.state))
      if (blocked !== undefined) {
        const from = pipeline.nodes.find(n => n.id === blocked.from)!
        this.#set(active, node.id, { state: 'skipped', detail: `「${nodeLabel(from, this.#deps.library)}」${STATE_WORD[run.nodes[blocked.from]!.state]}，按连线条件跳过` })
        active.again = true
        continue
      }
      active.executing.add(node.id)
      void this.#runNode(active, node)
        .catch(error => this.#set(active, node.id, { state: 'failed', detail: message(error) }))
        .finally(() => {
          active.executing.delete(node.id)
          this.#pump(active)
        })
    }
    if (active.executing.size === 0 && pipeline.nodes.every(n => final(run.nodes[n.id]!.state))) {
      void this.#finish(active)
    }
  }

  async #runNode(active: Active, node: PipelineNode): Promise<void> {
    const state = active.run.nodes[node.id]!
    if (node.kind === 'script-task') {
      const { busy } = await this.#deps.runner.check(node.scriptId, node.taskId)
      if (busy !== undefined) {
        this.#set(active, node.id, { state: 'waiting', detail: `等待资源：${busy.resource}` })
        return
      }
    }
    this.#set(active, node.id, { state: 'running', attempts: state.attempts + 1, ...(state.startedAt === undefined ? { startedAt: this.#now() } : {}), detail: '' })
    let outcome: Outcome
    try {
      outcome = await this.#execute(active, node)
    } catch (error) {
      if (error instanceof BusyError) {
        // Someone took the resource between the check and the start: wait, and do not count the attempt.
        this.#set(active, node.id, { state: 'waiting', attempts: state.attempts - 1, detail: `等待资源：${error.resource}` })
        return
      }
      outcome = { ok: false, detail: message(error) }
    }
    if (active.cancelReason !== undefined) {
      this.#set(active, node.id, { state: 'cancelled', endedAt: this.#now(), detail: active.cancelReason })
      return
    }
    if (outcome.ok) {
      this.#set(active, node.id, { state: 'succeeded', endedAt: this.#now(), ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
      return
    }
    const policy = node.onFailure ?? active.pipeline.onFailure
    const attempts = active.run.nodes[node.id]!.attempts
    if (!outcome.stopPipeline && outcome.noRetry !== true && attempts <= policy.retries) {
      this.#set(active, node.id, { state: 'pending', detail: `第 ${attempts} 次失败（${outcome.detail}），重试` })
      return
    }
    this.#set(active, node.id, { state: 'failed', endedAt: this.#now(), detail: outcome.detail })
    if (outcome.stopPipeline) this.#cancel(active, '你选择了停止', 'failure')
    else if (policy.then === 'stop') this.#cancel(active, `「${nodeLabel(node, this.#deps.library)}」失败，按设置停止流水线`, 'failure')
  }

  async #execute(active: Active, node: PipelineNode): Promise<Outcome> {
    const signal = active.controller.signal
    switch (node.kind) {
      case 'script-task': {
        // Stopping the pipeline stops the run also while it is still starting (emulator, game): the run has no id here yet.
        let current: RunInfo = await this.#deps.runner.start(node.scriptId, node.taskId, node.params, { profile: node.profile, signal })
        // A run that failed as it started never ran — unless its problem is being handled (the monitor holds it, e.g. the
        // game could not be started over ADB): then, like a restart that has failed already by the time it is reached and
        // may have been restarted in turn (R1 → R2 failed → R3 succeeded), the chain is followed to its end.
        if (current.endedAt !== undefined && current.state === 'failed' && this.#deps.runner.held?.(current.id) !== true) {
          this.#addRun(active, node.id, current)
          return { ok: false, detail: current.outcome ?? '没有启动' }
        }
        for (;;) {
          this.#addRun(active, node.id, current)
          const ended = await this.#deps.runner.finished(current.id)
          // The monitor (or the agent, or the user) may still restart it: wait for that before going on.
          if (this.#deps.runner.held?.(current.id) === true) this.#set(active, node.id, { detail: '运行出了问题，正在处理：处理好、重新跑成功，或你选「重试」「忽略」之后再往下走' })
          const next = await this.#deps.runner.successor(current.id)
          if (next === undefined || active.cancelReason !== undefined) {
            if (ended.state === 'succeeded') return { ok: true, detail: ended.outcome ?? '成功' }
            // Stopped on purpose by someone else (「停止」 on its incident): not run again behind their back.
            return { ok: false, detail: ended.outcome ?? ended.state, ...(ended.halted === true ? { noRetry: true } : {}) }
          }
          current = next
        }
      }
      case 'agent': {
        const conversations = this.#deps.conversations()
        if (conversations === undefined) return { ok: false, detail: 'agent 现在不可用（会话服务没有加载）' }
        const title = node.title ?? active.pipeline.name
        const work = await conversations.prepareTask(PIPELINE_ROLE.id, title)
        // `/command` or `/skill` heads the step's instruction as in the chat box (protocol commands.ts).
        const prompt = node.prompt.trimStart().startsWith('/') ? expandSlash(node.prompt, await this.#deps.skills?.().catch(() => []) ?? []) : node.prompt
        const answer = await work.run(taskMessage(`流水线「${active.pipeline.name}」`, node.title ?? active.pipeline.name, `${prompt}\n\n${NO_QUESTIONS}`), signal)
        const clipped = answer.length > 300 ? `${answer.slice(0, 300)}…` : answer
        return answer.startsWith('（这一轮没有完成') ? { ok: false, detail: clipped } : { ok: true, detail: clipped }
      }
      case 'wait': {
        const ms = node.minutes !== undefined ? node.minutes * 60_000 : untilMs(node.until!, this.#now())
        this.#set(active, node.id, { detail: `等到 ${new Date(this.#now() + ms).toLocaleTimeString('zh-CN', { hour12: false })}` })
        await this.#sleep(ms, signal).catch(() => {})
        return { ok: true }
      }
      case 'notify': {
        const sink = this.#deps.notices()
        const legacyDaily = node.text === '四游戏日常跑完：方舟/终末地 → 星铁 → 鸣潮（星铁与鸣潮已改成串行，不再互相抢屏幕）'
        const text = legacyDaily ? this.#taskResults(active).join('\n') : node.text.replaceAll('{运行结果}', () => this.#taskResults(active).join('\n'))
        const reached = sink === undefined ? [] : await sink.send({ id: `pipeline:${active.run.id}:${node.id}`, scope: 'pipeline', title: active.pipeline.name, text, severity: 'info' })
        return { ok: true, detail: reached.length > 0 ? `已发送（${reached.join('、')}）` : '没有可用的消息渠道，未发送' }
      }
      case 'start':
        return { ok: true }
      case 'end': {
        const failed = active.pipeline.nodes.filter(n => active.run.nodes[n.id]!.state === 'failed').length
        return { ok: true, detail: failed > 0 ? `结束（${failed} 个失败）` : '全部完成' }
      }
      case 'gate': {
        const noticeId = `pipeline:${active.run.id}:${node.id}`
        const decision = new Promise<'continue' | 'stop'>(resolve => active.gates.set(node.id, resolve))
        this.#set(active, node.id, { detail: '等你确认（界面或飞书）' })
        const sink = this.#deps.notices()
        await sink?.send({
          id: noticeId, scope: 'pipeline', title: `${active.pipeline.name}：需要你确认`, text: node.text, severity: 'warning',
          actions: [{ id: 'continue', label: '继续', style: 'primary' }, { id: 'stop', label: '停止', style: 'danger' }],
        }).catch(() => {})
        const aborted = new Promise<'abort'>(resolve => signal.addEventListener('abort', () => resolve('abort'), { once: true }))
        const answer = await Promise.race([decision, aborted])
        active.gates.delete(node.id)
        void sink?.update(noticeId, { done: answer === 'continue' ? '已继续' : '已停止' }).catch(() => {})
        if (answer === 'continue') return { ok: true, detail: '已确认继续' }
        return { ok: false, detail: answer === 'stop' ? '你选择了停止' : '流水线已取消', stopPipeline: answer === 'stop' }
      }
    }
  }

  /**
   * A rerun of a step's run that ended while the pipeline is still going,
   * after the step had already given up on it (failed): recorded on that
   * step, as `Pipelines.recordRepair` does for a pipeline run that ended.
   * @returns the updated run, or undefined when no running pipeline's failed step ends with `retryOf`.
   */
  recordRepair(repair: RunInfo): PipelineRun | undefined {
    if (!repair.retryOf || repair.endedAt === undefined || (repair.state !== 'succeeded' && repair.state !== 'cancelled' && repair.state !== 'failed')) return
    for (const active of this.#active.values()) {
      const entry = Object.entries(active.run.nodes).find(([, node]) => node.state === 'failed' && node.runIds.at(-1) === repair.retryOf)
      if (entry === undefined) continue
      const [key, node] = entry
      this.#set(active, key, repairedNode(node, repair))
      return structuredClone(active.run)
    }
  }

  #addRun(active: Active, nodeId: string, run: RunInfo): void {
    const state = active.run.nodes[nodeId]!
    if (!state.runIds.includes(run.id)) this.#set(active, nodeId, { runIds: [...state.runIds, run.id] })
    if (run.resources.some(r => r.startsWith('adb:'))) active.usedEmulator = true
  }

  #cancel(active: Active, reason: string, kind: 'user' | 'failure' = 'user'): void {
    if (active.cancelReason !== undefined || active.run.state !== 'running') return
    active.cancelReason = reason
    active.cancelKind = kind
    active.controller.abort(new Error(reason))
    for (const node of active.pipeline.nodes) {
      const state = active.run.nodes[node.id]!
      if (state.state !== 'running') continue
      for (const runId of state.runIds) void this.#deps.runner.stop(runId, `流水线「${active.pipeline.name}」${reason}`).catch(() => {})
    }
    // Called off by the person: say at once that it is stopping, and what it is closing.
    if (kind === 'user') this.#emit(active)
    this.#pump(active)
  }

  /** While a called-off run closes the steps still going: which. */
  #stoppingText(active: Active): string {
    const going = active.pipeline.nodes.filter(n => active.run.nodes[n.id]?.state === 'running').map(n => `「${nodeLabel(n, this.#deps.library)}」`)
    return going.length === 0 ? '正在收尾…' : `正在结束${going.join('、')}的进程…`
  }

  #taskResults(active: Active): string[] {
    return active.pipeline.nodes.filter(node => node.kind === 'script-task' && !active.passed.has(node.id)).map(node => {
      const result = active.run.nodes[node.id]!
      const attempts = result.runIds.length > 1 ? `（共 ${result.runIds.length} 次运行）` : ''
      return `${nodeLabel(node, this.#deps.library)}：${STATE_WORD[result.state]}${attempts}`
    })
  }

  async #finish(active: Active): Promise<void> {
    const { run, pipeline } = active
    if (run.state !== 'running' || active.finishing === true) return
    active.finishing = true
    // Called off: still stopping while it closes what the run opened, and saying so.
    const closeGames = pipeline.closeGameAfter
    const closeEmulator = pipeline.stopEmulatorAfter && active.usedEmulator
    if (active.cancelKind === 'user') {
      if (closeGames) {
        run.stopping = '正在关闭游戏…'
        this.#emit(active)
        await this.#closeGames(active)
      }
      if (closeEmulator) {
        run.stopping = '正在关闭模拟器…'
        this.#emit(active)
        await this.#deps.emulators()?.stop().catch(error => this.#deps.log.warn(`stopping the emulator failed: ${message(error)}`))
      }
    }
    delete run.stopping
    const states = pipeline.nodes.filter(n => !isMarker(n) && !active.passed.has(n.id)).map(n => run.nodes[n.id]!.state)
    const count = (s: NodeRun['state']) => states.filter(x => x === s).length
    run.state = active.cancelKind === 'user' ? 'cancelled' : count('failed') > 0 ? 'failed' : 'succeeded'
    run.outcome = [
      `${count('succeeded')} 个成功`,
      ...(count('failed') > 0 ? [`${count('failed')} 个失败`] : []),
      ...(count('skipped') > 0 ? [`${count('skipped')} 个跳过`] : []),
      ...(count('cancelled') > 0 ? [`${count('cancelled')} 个取消`] : []),
    ].join('，') + (active.cancelReason === undefined ? '' : `（${active.cancelReason}）`)
      + (run.from === undefined ? '' : `；从「${nodeLabel(pipeline.nodes.find(n => n.id === run.from)!, this.#deps.library)}」开始`)
    run.endedAt = this.#now()
    this.#active.delete(run.id)
    this.#deps.log.info(`pipeline run ${run.id} ${run.state}: ${run.outcome}`)
    if (active.cancelKind !== 'user') {
      if (closeGames) await this.#closeGames(active)
      if (closeEmulator) await this.#deps.emulators()?.stop().catch(error => this.#deps.log.warn(`stopping the emulator failed: ${message(error)}`))
    }
    this.#emit(active)
    if (UNATTENDED.has(run.trigger.kind)) {
      const failed = pipeline.nodes.filter(n => run.nodes[n.id]!.state === 'failed').map(n => `✗ ${nodeLabel(n, this.#deps.library)}：${run.nodes[n.id]!.detail ?? ''}`)
      void this.#deps.notices()?.send({
        id: `pipeline:${run.id}:summary`, scope: 'pipeline', severity: run.state === 'succeeded' ? 'success' : 'warning',
        title: `${pipeline.name}：${run.state === 'succeeded' ? '已完成' : run.state === 'failed' ? '有失败' : '已取消'}`,
        text: [`${TRIGGER[run.trigger.kind]}运行，${run.outcome}`, `用时 ${Math.max(1, Math.round((run.endedAt - run.startedAt) / 60_000))} 分钟`, ...this.#taskResults(active), ...failed].join('\n'),
      }).catch(() => {})
    }
    const snapshot = structuredClone(run)
    active.resolve(snapshot)
    for (const listener of this.#ended) {
      try { listener(snapshot) } catch { /* the listener's problem */ }
    }
  }

  /** Close the games the run's script tasks played, where they played them (not in an emulator about to be shut down). */
  async #closeGames(active: Active): Promise<void> {
    const { runner } = this.#deps
    if (runner.get === undefined || runner.closeGame === undefined) return
    const games = new Map<string, { scriptId: string; where: 'emulator' | 'pc' }>()
    for (const node of active.pipeline.nodes) {
      if (node.kind !== 'script-task') continue
      for (const runId of active.run.nodes[node.id]!.runIds) {
        let resources: readonly string[]
        try { resources = runner.get(runId).resources } catch { continue }
        const where = resources.some(r => r.startsWith('adb:')) ? 'emulator' : resources.includes('desktop') ? 'pc' : undefined
        if (where === undefined || (where === 'emulator' && active.pipeline.stopEmulatorAfter)) continue
        games.set(`${node.scriptId} ${where}`, { scriptId: node.scriptId, where })
      }
    }
    for (const { scriptId, where } of games.values()) {
      try {
        const lines = await runner.closeGame(scriptId, where, AbortSignal.timeout(120_000))
        this.#deps.log.info(`closed the game of ${scriptId} (${where}): ${lines.join('; ')}`)
      } catch (error) {
        this.#deps.log.warn(`closing the game of ${scriptId} failed: ${message(error)}`)
      }
    }
  }

  #set(active: Active, nodeId: string, patch: Partial<NodeRun>): void {
    const current = active.run.nodes[nodeId]!
    const next: NodeRun = { ...current, ...patch }
    if (patch.detail === '') delete next.detail
    if (JSON.stringify(next) === JSON.stringify(current)) return
    active.run.nodes[nodeId] = next
    this.#emit(active)
  }

  #emit(active: Active): void {
    if (active.cancelKind === 'user' && active.finishing !== true && active.run.state === 'running') active.run.stopping = this.#stoppingText(active)
    this.#deps.onRun(structuredClone(active.run))
  }
}

/**
 * A failed step once a rerun of its last run has ended: the rerun is one of
 * its runs, and when it succeeded the step's work is done after all.
 */
export function repairedNode(node: NodeRun, repair: RunInfo): NodeRun {
  const state = repair.state as 'succeeded' | 'failed' | 'cancelled'
  return {
    ...node, runIds: [...node.runIds, repair.id], repair: { runId: repair.id, state, at: repair.endedAt! },
    ...(state === 'succeeded' ? { state: 'succeeded', detail: `重新运行后成功（${repair.id}）` } : {}),
  }
}

const TRIGGER: Readonly<Record<PipelineTrigger['kind'], string>> = { manual: '手动', schedule: '定时', autostart: '开机后', agent: 'agent ', after: '接续' }
const STATE_WORD: Readonly<Record<NodeRun['state'], string>> = {
  pending: '还没运行', waiting: '在等待', running: '在运行', succeeded: '成功了', failed: '失败了', skipped: '被跳过', cancelled: '被取消',
}

/**
 * What a "wait for all" node waits for: every node that is not after it and
 * is not 结束 — but not another "wait for all" node that is not before it,
 * or two such nodes side by side would wait for each other.
 */
export function waitsFor(pipeline: Pick<Pipeline, 'nodes' | 'edges'>, nodeId: string): string[] {
  const reach = (from: string, forward: boolean) => {
    const seen = new Set<string>()
    const todo = [from]
    while (todo.length > 0) {
      const id = todo.pop()!
      for (const e of pipeline.edges) {
        const [a, b] = forward ? [e.from, e.to] : [e.to, e.from]
        if (a === id && !seen.has(b)) { seen.add(b); todo.push(b) }
      }
    }
    return seen
  }
  const after = reach(nodeId, true)
  const before = reach(nodeId, false)
  return pipeline.nodes
    .filter(n => n.id !== nodeId && n.kind !== 'end' && !after.has(n.id) && (n.waitForAll !== true || before.has(n.id)))
    .map(n => n.id)
}

function final(state: NodeRun['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'skipped' || state === 'cancelled'
}

function satisfied(when: 'success' | 'failure' | 'always', state: NodeRun['state']): boolean {
  if (when === 'success') return state === 'succeeded'
  if (when === 'failure') return state === 'failed'
  return state === 'succeeded' || state === 'failed'
}

/** Milliseconds until the next local HH:MM (tomorrow when it has passed today). */
export function untilMs(clock: string, now: number): number {
  const [h, m] = clock.split(':').map(Number) as [number, number]
  const at = new Date(now)
  at.setHours(h, m, 0, 0)
  if (at.getTime() <= now) at.setDate(at.getDate() + 1)
  return at.getTime() - now
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
