/**
 * L1 / L2: what L0 recovery could not settle goes to
 * the agent before it goes to the user.
 *
 *   1. In `act` mode the script is paused (its process tree suspended), so
 *      it and the agent never fight over the screen.
 *   2. An agent session "干预：…" gets the incident, the recent log and the
 *      screenshot. It looks (`screen_capture`), and in `act` mode acts on the
 *      paused run's screen (emulator or desktop); it may also update the
 *      script, stop or rerun it. It ends with `intervention_done`.
 *   3. resolved → the script is resumed; retry → the task runs again;
 *      give-up / timeout → the script stays paused and the user decides
 *      (UI or Feishu: carry on, run again, stop) — the agent's summary and
 *      its last screenshot go with the notice.
 *
 * The user may take over at any point: the agent session is stopped and the
 * script stays paused until they release it.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UPDATE_RULE, type Incident, type Intervention, type QuestionAnswerItem } from '@adg/protocol'
import type { RoleSpec } from '@adg/gateway'
import { finalText, type Conversations } from '@adg/notify'
import type { Runner } from '@adg/runner'
import { writeFileAtomic } from '@adg/protocol/node'
import type { RunWindow } from './hidden.ts'
import { fitPng } from './png.ts'

export interface InterventionDeps {
  readonly runner: Pick<Runner, 'get' | 'processId' | 'restart' | 'stop' | 'note'>
  /** Suspend or resume a process tree (the run's: it may be in the background desktop). @returns how many processes changed. */
  readonly suspend: (pid: number, resume: boolean, runId: string) => Promise<number>
  /**
   * Settle the incident the way a person would (the monitor's 重试 / 继续 /
   * 忽略), for a conclusion that comes after the intervention ended.
   * @returns false when it could not (then the run is restarted or resumed directly).
   */
  readonly settle?: (incidentId: string, action: 'retry' | 'resume' | 'resolve') => Promise<boolean>
  readonly conversations: () => Conversations | undefined
  /** The conversation that opened this sub-agent: its work on an intervention is that intervention's. */
  readonly parentOf?: (sessionId: string) => string | undefined
  /** Why the agent cannot look at screenshots now (no image-capable model), if so. */
  readonly visionProblem: () => Promise<string | undefined>
  /** Where the agent can act, in words, for the prompt (e.g. "模拟器 127.0.0.1:16384（target=emulator）"). */
  readonly describeTargets: (run: { resources: readonly string[]; background?: boolean | undefined }) => string
  /**
   * The run's windows on the desktop (its processes' and its game's), topmost
   * first, after bringing any out of sight (an error box behind another
   * window) to the front. Called before the script is paused: a paused window does not move.
   */
  readonly revealWindows?: (runId: string) => Promise<readonly RunWindow[]>
  readonly onChange: (intervention: Intervention) => void
  readonly dataDir: string
  readonly timeoutMs?: number
  readonly now?: () => number
  readonly log: { info(message: string): void; warn(message: string): void }
}

export interface Active {
  readonly id: string
  readonly runId: string | undefined
  readonly mode: 'diagnose' | 'act'
  /** Locks of the paused run the agent may act on (`desktop`, `adb:…`). */
  workerId?: string
  readonly allowedKeys: ReadonlySet<string>
  readonly controller: AbortController
  done?: { result: 'resolved' | 'retry' | 'give-up'; summary: string }
  lastShot?: Buffer
}

export interface Outcome {
  readonly state: Intervention['state']
  readonly summary: string
  readonly paused: boolean
  readonly image?: Buffer
  readonly sessionId?: string
}

/** The role agent that handles incidents: intervention sessions are listed under it. */
export const INTERVENE_ROLE: RoleSpec = {
  id: 'intervene',
  name: '干预助手',
  description: '脚本出错、卡住时处理',
  handles: '脚本运行中出错、卡住、超时时接手（通常是监控自动交给它）：看日志和画面，重跑、改配置、结束卡住的进程，只处理这一次事故。平时运行脚本、装脚本找「脚本助手」。',
  order: 10,
  titles: ['干预'],
  handedImages: true,
  // The screen, the script's run and its settings; no installing, games or pipelines.
  tools: [
    'screen_*', 'window_*', 'emulator_*', 'game_launch', 'game_close', 'game_locate',
    'script_runs', 'script_run_log', 'script_run', 'script_stop', 'script_tasks', 'script_help', 'script_changelog', 'script_update',
    'script_config_*', 'script_settings', 'script_profiles', 'script_env_check', 'script_env_fix',
    // The script's own MCP server, where it has one: its state and controls, more reliable than the screen.
    'script_mcp_*',
    'monitor_incidents', 'monitor_stall_*', 'intervention_done', 'system_info', 'skill_focus', 'skill_save',
  ],
  duty: [
    '# 你的角色：干预',
    '你是 MultiGameAssistant 的「干预助手」agent。脚本运行时出错、卡住或超时，软件把这次事故交给你：先看日志、进程和配置，能用命令或工具（重跑任务、更新脚本、改配置、结束卡住的进程）解决的就这样解决；只有日志说不清、必须看画面时才截图，在模拟器或窗口里点。脚本自带 MCP 服务时（script_mcp_list），先用它的工具查脚本的状态、停止或重试，比截图点击可靠。处理完调用 intervention_done。',
    '只处理这一次事故。不安装新脚本、不加游戏、不改流水线和定时；这些写进 intervention_done 的 summary 留给用户。问同事（agent_delegate）只在处理这次事故离不开它时才用：等它的时间也算在你的时限里。',
  ].join('\n'),
}

const KEEP = 100
/** Sessions whose latest screenshot is kept. */
const KEEP_SHOTS = 20
/**
 * The incident's screenshot goes into 干预's conversation no larger than this on its longer side: a whole
 * two-screen desktop is 4480 wide, 8 MB as PNG, kept in the conversation for good. Measured (kimi-k3
 * finding labelled buttons, 2026-12-02): a 4480×1440 desktop found 14 of 18 at full size, at 3200 and at
 * 2560, but 7 at 1920 and 3 at 1280 (small text no longer readable); a 2560×1440 emulator 18 at full size,
 * 17 at 1920, 13 at 1280. So only wider than this is shrunk. Clicks take their own screenshot
 * (screen_capture). The notice keeps the full picture for the person.
 */
export const HANDOFF_EDGE = 2560

/** The screenshot as 干预 is shown it. */
function overview(screenshot: Buffer): Buffer {
  try {
    return fitPng(screenshot, HANDOFF_EDGE).png
  } catch {
    return screenshot
  }
}
const UNATTENDED = '没有人在旁边回答（这是自动处理异常）。按你自己的判断继续；需要用户做的事写进 intervention_done 的 summary，然后调用 intervention_done。'

export class Interventions {
  readonly #deps: InterventionDeps
  readonly #now: () => number
  readonly #items: Intervention[] = []
  readonly #active = new Map<string, Active>()
  /** 干预's conversation → the interventions in it, in the order its turns run (one at a time). */
  readonly #bySession = new Map<string, string[]>()
  /** The latest screenshot of each recent session, for whoever wants to keep it as evidence. */
  readonly #shots = new Map<string, Buffer>()
  /** How long each run has been held paused: past pauses' `total`, and `since` while one is going on. */
  readonly #held = new Map<string, { total: number; since?: number | undefined }>()
  #seq = 0

  constructor(deps: InterventionDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
  }

  /**
   * How long interventions have held the run paused so far (the stretch going on included), and whether one is
   * now: the monitor counts neither as the script's quiet time nor its running time.
   */
  heldPaused(runId: string): { ms: number; now: boolean } {
    const held = this.#held.get(runId)
    if (held === undefined) return { ms: 0, now: false }
    return { ms: held.total + (held.since === undefined ? 0 : this.#now() - held.since), now: held.since !== undefined }
  }

  /** Every change to whether an intervention holds its run paused goes through here, so `heldPaused` keeps time. */
  #setPaused(item: Intervention, paused: boolean): void {
    item.paused = paused
    if (item.runId === undefined) return
    const held = this.#held.get(item.runId) ?? { total: 0 }
    const now = this.#now()
    if (paused) held.since ??= now
    else if (held.since !== undefined) {
      held.total += now - held.since
      held.since = undefined
    }
    this.#held.delete(item.runId)
    this.#held.set(item.runId, held)
    while (this.#held.size > KEEP) this.#held.delete(this.#held.keys().next().value!)
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.#file(), 'utf8')) as Intervention[]
      // Ones cut off by a restart: the agent is gone; the script was killed with the host.
      for (const item of saved) if (item.state === 'running') Object.assign(item, { state: 'failed', summary: item.summary ?? '程序退出时中断', paused: false, endedAt: item.endedAt ?? item.startedAt })
      this.#items.push(...saved.slice(-KEEP))
    } catch { /* none yet */ }
  }

  list(limit = 30): Intervention[] {
    return this.#items.slice(-limit).reverse()
  }

  get(id: string): Intervention {
    const item = this.#items.find(i => i.id === id)
    if (item === undefined) throw new Error(`没有干预记录 ${id}`)
    return item
  }

  /** The intervention a session is doing, for the screen tools' permissions: the first still going (its turn is the one running). */
  forSession(sessionId: string | undefined): Active | undefined {
    const ids = sessionId === undefined ? undefined : this.#bySession.get(sessionId) ?? this.#bySession.get(this.#deps.parentOf?.(sessionId) ?? sessionId)
    if (ids?.length !== 1) return undefined
    for (const id of ids) {
      const active = this.#active.get(id)
      if (active && (!active.workerId || active.workerId === sessionId || active.workerId === this.#deps.parentOf?.(sessionId!))) return active
    }
    return undefined
  }

  /**
   * The answer to a question the agent asks (ask_user_question) while handling
   * an incident: nobody may be there, and waiting for someone held the paused
   * script until the time limit.
   * @returns undefined when the session is not handling one.
   */
  unattended(sessionId: string, questions: readonly { id: string }[]): QuestionAnswerItem[] | undefined {
    if (this.forSession(sessionId) === undefined) return undefined
    return questions.map(q => ({ id: q.id, selected: [], custom: UNATTENDED }))
  }

  /** Interventions today (for the daily cap). */
  countToday(): number {
    const start = new Date(this.#now())
    start.setHours(0, 0, 0, 0)
    return this.#items.filter(i => i.startedAt >= start.getTime() && i.state !== 'failed').length
  }

  /** `intervention_done` from the agent. @throws Error when the session is not handling one. */
  async done(sessionId: string | undefined, result: 'resolved' | 'retry' | 'give-up', summary: string): Promise<string> {
    const active = this.forSession(sessionId)
    if (active !== undefined) {
      active.done = { result, summary }
      return result === 'give-up' ? '已记录，会把情况和你的说明发给用户。现在结束这一轮回复。' : '已记录，脚本会按你的结论继续。现在结束这一轮回复。'
    }
    // The intervention ended (timed out, handed to the user) but the agent kept at it in the same session.
    const item = sessionId === undefined ? undefined : [...this.#items].reverse().find(i => i.sessionId === sessionId)
    if (item === undefined) throw new Error('这个会话不是在处理异常。要重新运行任务用 script_run，要停止用 script_stop')
    return this.#late(item, result, summary)
  }

  /** A conclusion after the intervention ended: carry it out as the user's button would. */
  async #late(item: Intervention, result: 'resolved' | 'retry' | 'give-up', summary: string): Promise<string> {
    Object.assign(item, { summary, endedAt: this.#now() })
    if (result === 'give-up' || item.runId === undefined) {
      item.state = result === 'give-up' ? 'gave-up' : item.state
      this.#changed(item)
      return '已记录。'
    }
    const settle = (action: 'retry' | 'resume' | 'resolve') => item.incidentId === undefined || this.#deps.settle === undefined
      ? Promise.resolve(false)
      : this.#deps.settle(item.incidentId, action).catch(() => false)
    if (result === 'retry') {
      if (!(await settle('retry'))) await this.#deps.runner.restart(item.runId, `agent 处理后重新运行：${summary}`)
      item.state = 'retried'
      this.#setPaused(item, false)
      this.#changed(item)
      return '已经重新运行这个任务（异常也标为已处理）。现在结束这一轮回复。'
    }
    if (item.paused) {
      if (!(await settle('resume'))) await this.#resume(item)
      this.#setPaused(item, false)
    } else {
      await settle('resolve')
    }
    item.state = 'resolved'
    this.#changed(item)
    return '已记录，脚本继续运行。现在结束这一轮回复。'
  }

  rememberShot(sessionId: string | undefined, png: Buffer): void {
    const active = this.forSession(sessionId)
    if (active !== undefined) active.lastShot = png
    if (sessionId === undefined) return
    this.#shots.delete(sessionId)
    this.#shots.set(sessionId, png)
    while (this.#shots.size > KEEP_SHOTS) this.#shots.delete(this.#shots.keys().next().value!)
  }

  /** The latest screenshot taken in a session (the last few sessions only). */
  lastShot(sessionId: string): Buffer | undefined {
    return this.#shots.get(sessionId)
  }

  /** Hand an incident to the agent and wait for it to finish. Never throws. */
  async handle(incident: Incident, mode: 'diagnose' | 'act', screenshot: Buffer | undefined, related: readonly Incident[] = []): Promise<Outcome> {
    const now = this.#now()
    const item: Intervention = {
      id: `iv-${new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${(++this.#seq).toString(36)}`,
      incidentId: incident.id, runId: incident.runId, title: incident.title, mode, state: 'running', paused: false, startedAt: now,
    }
    this.#items.push(item)
    if (this.#items.length > KEEP) this.#items.splice(0, this.#items.length - KEEP)
    this.#changed(item)

    const finish = (state: Intervention['state'], summary: string, extra: Partial<Outcome> = {}): Outcome => {
      Object.assign(item, { state, summary, endedAt: this.#now() })
      this.#changed(item)
      return { state, summary, paused: item.paused, ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }), ...extra }
    }

    const problem = await this.#deps.visionProblem().catch(error => (error instanceof Error ? error.message : String(error)))
    if (problem !== undefined) return finish('failed', problem)
    const conversations = this.#deps.conversations()
    if (conversations === undefined) return finish('failed', 'agent 现在不可用（会话服务没有加载）')

    let run: ReturnType<InterventionDeps['runner']['get']> | undefined
    try { run = this.#deps.runner.get(incident.runId) } catch { run = undefined }
    const alive = run !== undefined && run.endedAt === undefined
    const windows = await this.#deps.revealWindows?.(incident.runId).catch(error => { this.#deps.log.warn(`listing the windows of ${incident.runId} failed: ${String(error)}`); return [] }) ?? []
    // Pause the script so it and the agent do not both drive the screen.
    if (mode === 'act' && alive) {
      const pid = this.#deps.runner.processId(incident.runId)
      if (pid !== undefined) {
        const changed = await this.#deps.suspend(pid, false, incident.runId).catch(error => { this.#deps.log.warn(`pausing ${incident.runId} failed: ${String(error)}`); return 0 })
        this.#setPaused(item, changed > 0)
        if (item.paused) this.#deps.runner.note(incident.runId, 'agent 正在处理异常，脚本已暂停')
      }
    }
    const active: Active = {
      id: item.id, runId: incident.runId, mode, controller: new AbortController(),
      // A run in the background desktop: the agent acts there (its lock, also for window tasks that hold none).
      allowedKeys: new Set(mode === 'act' && alive ? [...(run?.resources ?? []).filter(r => r === 'desktop' || r === 'backdesk' || r.startsWith('adb:')), ...(run?.background === true ? ['backdesk'] : [])] : []),
    }
    this.#active.set(item.id, active)

    let answer = ''
    const limitMs = this.#deps.timeoutMs ?? 15 * 60_000
    let worker: string | undefined
    const timeout = AbortSignal.timeout(limitMs)
    try {
      // Into 干预's conversation, as the monitor's; its reply goes on to 助手. It sees that script's skills (and its game's), not other scripts'.
      const focus = { scripts: [incident.scriptId] }
      const sessionId = await conversations.home(INTERVENE_ROLE.id)
      item.sessionId = sessionId
      this.#bySession.set(sessionId, [...(this.#bySession.get(sessionId) ?? []), item.id])
      this.#changed(item)
      const reply = await conversations.handOff({
        to: { id: INTERVENE_ROLE.id, name: INTERVENE_ROLE.name }, by: '监控', title: incident.title, focus, relay: true,
        onWorker: id => { worker = active.workerId = id; this.#bySession.set(id, [item.id]) },
        task: this.#prompt(incident, mode, item.paused, alive, { resources: run?.resources ?? [], background: run?.background }, windows, related),
        signal: AbortSignal.any([active.controller.signal, timeout]),
        ...(screenshot === undefined ? {} : { images: [overview(screenshot)] }),
      })
      answer = finalText(reply)
    } catch (error) {
      if (item.state === 'taken-over') return { state: 'taken-over', summary: item.summary ?? '你接管了', paused: item.paused }
      if (timeout.aborted && active.done === undefined) return finish('timeout', `agent 在 ${Math.round(limitMs / 60_000)} 分钟内没有处理完`, imageOf(active, screenshot))
      if (active.done === undefined) return finish('gave-up', `agent 处理时出错：${error instanceof Error ? error.message : String(error)}`, imageOf(active, screenshot))
    } finally {
      this.#active.delete(item.id)
      if (worker && worker !== item.sessionId) this.#bySession.delete(worker)
      if (item.sessionId !== undefined) {
        const left = (this.#bySession.get(item.sessionId) ?? []).filter(id => id !== item.id)
        if (left.length > 0) this.#bySession.set(item.sessionId, left)
        else this.#bySession.delete(item.sessionId)
      }
    }
    if (item.state === 'taken-over') return { state: 'taken-over', summary: item.summary ?? '你接管了', paused: item.paused }
    // Stopping the agent at the limit ends its turn without an error: the reply is just cut short.
    if (timeout.aborted && active.done === undefined) return finish('timeout', `agent 在 ${Math.round(limitMs / 60_000)} 分钟内没有处理完`, imageOf(active, screenshot))

    const done = active.done ??{ result: 'give-up' as const, summary: answer.slice(0, 600) || 'agent 没有给出结论' }
    if (done.result === 'resolved') {
      await this.#resume(item)
      return finish('resolved', done.summary)
    }
    if (done.result === 'retry') {
      try {
        await this.#deps.runner.restart(incident.runId, `agent 处理后重新运行：${done.summary}`)
        this.#setPaused(item, false)
        return finish('retried', done.summary)
      } catch (error) {
        return finish('gave-up', `${done.summary}（重新运行没有成功：${error instanceof Error ? error.message : String(error)}）`, imageOf(active, screenshot))
      }
    }
    return finish('gave-up', done.summary, imageOf(active, screenshot))
  }

  /** The user takes over: the agent stops; the script stays paused. */
  takeover(id: string): Intervention {
    const item = this.get(id)
    if (item.state !== 'running') throw new Error('这次干预已经结束了')
    Object.assign(item, { state: 'taken-over', summary: '你接管了，agent 已停止', endedAt: this.#now() })
    this.#active.get(id)?.controller.abort(new Error('用户接管'))
    this.#changed(item)
    return item
  }

  /**
   * The user stopped, reran, ignored or resumed the incident's run while the agent was on it — or it was settled
   * otherwise (`summary`), e.g. the task then ran through: the agent stops, or never starts if it was still waiting its turn.
   */
  cancel(incidentId: string, why: string, summary?: string): void {
    const item = this.#items.find(i => i.incidentId === incidentId && i.state === 'running')
    if (item === undefined) return
    // Settled while the agent is on it (most likely by its own rerun): it finishes in its own words.
    if (summary !== undefined && (this.#active.get(item.id)?.workerId || (item.sessionId !== undefined && this.#bySession.get(item.sessionId)?.[0] === item.id))) return
    Object.assign(item, { state: 'taken-over', summary: summary ?? `你已经点了「${why}」，agent 已停止`, endedAt: this.#now() })
    this.#active.get(item.id)?.controller.abort(new Error(`用户点了「${why}」`))
    this.#changed(item)
  }

  /** Done by hand (or after a give-up): resume, run again, or stop the script. */
  async release(id: string, then: 'resume' | 'restart' | 'stop'): Promise<Intervention> {
    const item = this.get(id)
    if (item.state === 'running') this.takeover(id)
    if (item.runId === undefined) return item
    if (then === 'resume') await this.#resume(item)
    else if (then === 'restart') { await this.#deps.runner.restart(item.runId, '处理完后重新运行', { byUser: true }); this.#setPaused(item, false) }
    else { await this.#deps.runner.stop(item.runId, '处理异常后停止'); this.#setPaused(item, false) }
    this.#changed(item)
    return item
  }

  /** Resume a run paused by an intervention (the "继续" button). @returns false when none paused it. */
  async resumeRun(runId: string): Promise<boolean> {
    const item = [...this.#items].reverse().find(i => i.runId === runId && i.paused)
    if (item === undefined) return false
    await this.#resume(item)
    this.#changed(item)
    return true
  }

  async #resume(item: Intervention): Promise<void> {
    if (!item.paused || item.runId === undefined) return
    const pid = this.#deps.runner.processId(item.runId)
    if (pid !== undefined) await this.#deps.suspend(pid, true, item.runId)
    this.#setPaused(item, false)
    try { this.#deps.runner.note(item.runId, '异常已处理，脚本继续运行') } catch { /* the run is gone */ }
  }

  #prompt(incident: Incident, mode: 'diagnose' | 'act', paused: boolean, alive: boolean, run: { resources: readonly string[]; background?: boolean | undefined }, windows: readonly RunWindow[] = [], related: readonly Incident[] = []): string {
    const targets = this.#deps.describeTargets(run)
    const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
    return [
      `自动脚本运行中出了问题，需要你看一下。（发现于 ${clock(incident.createdAt)}；你可能是排队之后才开始处理的。）`,
      `脚本与任务：${incident.scriptName} · ${incident.taskTitle}（脚本 id ${incident.scriptId}，运行 id ${incident.runId}）`,
      `问题：${incident.title}`,
      `详情：${incident.detail}`,
      '',
      '最近日志：',
      ...incident.lines.slice(-10),
      `（完整日志用 script_run_log 查看，run_id 是 ${incident.runId}，可以搜索文字或只看错误）`,
      '',
      '附图是发现问题时的截图（缩小过，用来看情况；要在画面上点时先用 screen_capture 截图，坐标以那张为准）。',
      ...windowLines(windows),
      ...(related.length === 0 ? [] : [
        '',
        '同时还开着这些异常，常常是同一个原因（游戏掉了登录、分辨率不对、网络、窗口被挡），一起看：',
        ...related.slice(0, 8).map(r => `- ${clock(r.createdAt)} ${r.title}（运行 ${r.runId}）：${r.detail.slice(0, 120)}`),
        '找到共同原因时一次处理好，在 summary 里说明也解决了哪些；这次只调用一次 intervention_done（针对上面这条）。',
      ]),
      '',
      ...(incident.kind === 'stalled' ? ['「可能卡住了」是按这个脚本多久没新日志判断的（默认 60 秒）。先用 monitor_stall_check 看它正常时的日志节奏：要是这只是它正常的安静期（还在加载、战斗、等待），用 monitor_stall_set 把它的卡住时间调到比正常最长的安静期长，再调用 intervention_done（resolved）让脚本继续；真卡住了才往下处理。', ''] : []),
      '第一步：先确认现在还需不需要处理。问题发现到现在可能已经过了一会儿，脚本可能自己恢复了（比如自己重启游戏改好了分辨率并跑完）、用户或别的 agent 可能已经处理过或重跑成功了。用 script_runs 看这个任务在这之后有没有成功的运行、这次运行现在的状态，再看进程和窗口；已经不需要处理就直接调用 intervention_done（resolved），summary 写「不需要处理」和依据，不要再去改设置或点画面。',
      '',
      mode === 'act'
        ? [
            alive ? (paused ? '脚本已经暂停，你操作时它不会动。' : '注意：脚本没能暂停，还在运行。') : '这次运行已经结束了。',
            '先从日志和附图判断原因：能用 retry、script_update 或改配置解决的，就直接这样做，不用去点画面。',
            `只有必须在画面上操作时：你可以操作 ${targets}。用 screen_capture 截图看清楚，再用 screen_tap / screen_swipe / screen_key / screen_type 操作，坐标用最新那张截图的像素坐标；需要确认结果时再截图，不用每步都截。`,
            '常见情况：游戏更新提示（点确认或更新，等它下载完）、网络错误（点重试）、公告或活动弹窗（关掉）、掉线需要重连（点重新连接）。脚本版本太旧导致识别失败时，可以用 script_update 更新脚本，然后选择 retry。',
            UPDATE_RULE,
          ].join('\n')
        : '这次只做诊断：可以用 screen_capture 截图查看，但不要点击或输入。说明原因和建议。',
      '不要修改脚本的文件；不要付费、不要输入密码或验证码（需要的话交给用户）。旁边可能没有人：不要用 ask_user_question 提问，需要用户做的写进 summary。',
      '',
      `需要自行补偿已失败的这次运行时，script_run 传 repair_of=${incident.runId}，让流水线关联补偿结果。已经成功补偿后用 resolved 交付。`,
      '最后必须调用 intervention_done：resolved（已经恢复，脚本可以继续）、retry（需要重新运行这个任务）或 give-up（处理不了）。summary 用一两句话写清楚原因、你做了什么、需要用户做什么。',
    ].join('\n')
  }

  #changed(item: Intervention): void {
    this.#deps.onChange(structuredClone(item))
    void this.#save()
  }

  async #save(): Promise<void> {
    try {
      await writeFileAtomic(this.#file(), JSON.stringify(this.#items))
    } catch (error) {
      this.#deps.log.warn(`saving interventions failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  #file(): string {
    return join(this.#deps.dataDir, 'intervene', 'interventions.json')
  }
}

/** The run's windows for the prompt: an error box is the first thing to read. */
function windowLines(windows: readonly RunWindow[]): string[] {
  if (windows.length === 0) return []
  const name = (s: RunWindow) => `「${s.window.title}」${s.window.dialog === true ? '（对话框）' : ''}${s.window.minimized ? '（最小化）' : s.covered ? '（被别的窗口挡住）' : ''}`
  const lines = [`这次运行在桌面上的窗口（从上到下）：${windows.slice(0, 12).map(name).join('、')}。`]
  if (windows.some(s => s.window.dialog === true)) lines.push('有对话框时多半就是报错或提示，先看清它写了什么。')
  if (windows.some(s => s.window.minimized || s.covered)) lines.push('被挡住或最小化的窗口在桌面截图里看不到：用 screen_capture（target=window，window 填它的标题）单独截它；对 window 目标点击、按键或输入在后台进行，不用先把它切到最前；没有反应时再设 real_input=true（会切到最前，用真的鼠标键盘）。')
  return lines
}

function imageOf(active: Active, fallback: Buffer | undefined): Partial<Outcome> {
  const image = active.lastShot ?? fallback
  return image === undefined ? {} : { image }
}
