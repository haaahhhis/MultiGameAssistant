/**
 * Pending changes (待定改动): the lasting changes a sub-agent made a call for and the app held for
 * its lead instead of making (DECISION_AREAS in @adg/protocol: installing, removing, packs, script
 * settings, pipelines and their times, skills, games and 日常). The sub-agent does the work; whether
 * to make a change that stays, or cannot be taken back, is its lead's to decide, with the user when
 * the user has not said. A brief can let its sub-agent make some kinds itself (grantsIn).
 *
 * The call is kept as it was made, its arguments already checked by dsh, so the lead makes it with
 * one call of its own (`pending_changes` apply) without the arguments (a whole pack) passing through
 * its conversation; the tool then runs as the lead's, asking the user where 设置 → 权限 says so.
 *
 * A change that failed when its lead made it stays: the reason may lie outside the call (a plugin not
 * loaded, a file in use, the user away from the approval), and the call, a whole pack at times, is
 * only kept here. The lead makes it again or drops it.
 *
 * Kept in `<dataDir>/held-changes.json`; made or dropped ones and anything older than a week drop out.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DecisionArea } from '@adg/protocol'
import { writeFileAtomic } from '@adg/protocol/node'

export interface HeldChange {
  readonly id: string
  readonly tool: string
  readonly args: Record<string, unknown>
  /** Its kind (DECISION_AREAS id) and title. */
  readonly area: string
  readonly areaTitle: string
  /** Its arguments in a line, long texts cut. */
  readonly summary: string
  /** The sub-agent's conversation that made the call. */
  readonly from: string
  /** Its lead's conversation, where it is decided. */
  readonly lead: string
  readonly at: number
  readonly state: 'held' | 'applied' | 'discarded' | 'failed'
  /** What applying it returned, or why it failed or was dropped. */
  readonly outcome?: string
}

/** How long an undecided change waits. */
export const HELD_FOR_MS = 7 * 24 * 60 * 60_000
const MAX_KEPT = 300

/** Still the lead's to make or drop: not decided yet, or it failed when made. */
const open = (change: HeldChange): boolean => change.state === 'held' || change.state === 'failed'

export class HeldChanges {
  readonly #items = new Map<string, HeldChange>()
  readonly #file: string | undefined
  readonly #now: () => number
  #saving: Promise<void> = Promise.resolve()

  constructor(file: string | undefined, now: () => number = Date.now) {
    this.#file = file
    this.#now = now
    if (file === undefined) return
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (Array.isArray(saved)) for (const item of saved as HeldChange[]) if (typeof item?.id === 'string' && open(item)) this.#items.set(item.id, item)
    } catch {
      // none yet
    }
  }

  hold(input: { tool: string; args: Record<string, unknown>; area: DecisionArea; from: string; lead: string }): HeldChange {
    const change: HeldChange = {
      id: `c-${randomUUID().slice(0, 6)}`,
      tool: input.tool, args: input.args, area: input.area.id, areaTitle: input.area.title,
      summary: summarize(input.args), from: input.from, lead: input.lead, at: this.#now(), state: 'held',
    }
    this.#items.set(change.id, change)
    while (this.#items.size > MAX_KEPT) this.#items.delete(this.#items.keys().next().value!)
    this.#save()
    return change
  }

  /** The changes a lead's conversation (or another of the same agent's, `sameAgent`) still has to make or drop, oldest first. */
  waiting(lead: string, sameAgent: (a: string, b: string) => boolean = (a, b) => a === b): HeldChange[] {
    const since = this.#now() - HELD_FOR_MS
    return [...this.#items.values()].filter(c => open(c) && c.at >= since && sameAgent(c.lead, lead))
  }

  get(id: string): HeldChange | undefined {
    return this.#items.get(id)
  }

  /** Resolves once what was held or decided so far is on disk. */
  saved(): Promise<void> {
    return this.#saving
  }

  settle(id: string, state: 'applied' | 'discarded' | 'failed', outcome: string): void {
    const change = this.#items.get(id)
    if (change === undefined) return
    this.#items.set(id, { ...change, state, outcome })
    this.#save()
  }

  #save(): void {
    const file = this.#file
    if (file === undefined) return
    // Only what is still to make or drop is kept across restarts.
    const items = [...this.#items.values()].filter(open)
    this.#saving = this.#saving.then(async () => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFileAtomic(file, `${JSON.stringify(items)}\n`)
    }).catch(() => {})
  }
}

/** A call's arguments in a line: long texts and objects cut, so a pack's whole text does not come along. */
export function summarize(args: Record<string, unknown>): string {
  const short = (value: unknown): string => {
    if (typeof value === 'string') return value.length > 80 ? `「${value.slice(0, 60).replace(/\s+/g, ' ')}…」（${value.length} 字）` : value
    const json = JSON.stringify(value) ?? String(value)
    return json.length > 120 ? `${json.slice(0, 100)}…（${json.length} 字）` : json
  }
  const text = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${short(v)}`).join('，')
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

/** What the sub-agent is told in place of the call's result: done, from its side; decided above it. */
export function heldNote(change: HeldChange): string {
  return [
    `没有执行：这是要上级决定的改动（${change.areaTitle}），软件已经记成待定改动 ${change.id}。`,
    '不依赖它的部分接着做；依赖它的后续步骤先不做。交回时在「需要决定的」里写上这个编号、改什么、为什么。',
    '不要换别的办法去做（改文件、命令行、再调一次）：上级决定以后会替你执行。',
  ].join('')
}

export interface PendingDeps {
  readonly store: HeldChanges
  /** Make the call now, as the lead's (its own approvals apply). */
  readonly run: (tool: string, args: Record<string, unknown>, exec: Parameters<ToolDefinition['execute']>[1]) => Promise<unknown>
  /** Two conversations of the same agent (a lead's home replaced after a restart). */
  readonly sameAgent?: (a: string, b: string) => boolean
}

const Args = z.object({
  action: z.enum(['list', 'apply', 'discard']),
  ids: z.array(z.string().trim().min(1)).max(20).nullish(),
  id: z.string().trim().min(1).nullish(),
  reason: z.string().trim().max(500).nullish(),
})

/** What a lead is told of changes that failed. */
const FAILED_NOTE = '没有成功的还留着，内容没有丢：原因在内容以外的（插件没加载、文件被占用、没等到批准），排除后再 apply 一次；内容本身要改的，让子 agent 改好重新提交，再 discard 这一条；用户拒绝的，用户改口以前不要再 apply。'

const MAX_FULL = 20_000
const MAX_OUTCOME = 600

const render = (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }]
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const show = (value: unknown) => clip(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value), MAX_OUTCOME)

/** The lead's side: see the changes its sub-agents left to decide, make them, or drop them. */
export function pendingChangesTool(deps: PendingDeps): ToolDefinition {
  const sameAgent = deps.sameAgent ?? ((a, b) => a === b)
  return {
    name: 'pending_changes',
    description: [
      '待定改动：你的子 agent 要做、但要你决定的改动（安装、更新、删除脚本，写脚本包，改脚本配置，改流水线和定时，存技能，加游戏或日常周常），软件替它记下、没有执行；子 agent 交回时会在「需要决定的」里写上编号。',
      'action=list 列出还没决定的（带 id 看这一条的完整参数）；apply 按 ids 的顺序执行，结果逐条返回，没有成功的还留着、可以再 apply；discard 放弃，reason 写为什么。',
      '用户已经明确要这样改的（交给你的事就是这个），直接 apply；用户没说过的、收不回的（删脚本、删记录），先问用户；没人可问（软件自动交给你的事）时按你的判断，在结论里说明。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'apply', 'discard'], description: 'list 看；apply 执行；discard 放弃。' },
        ids: { type: 'array', items: { type: 'string' }, description: 'apply、discard：待定改动的编号（c-…）。' },
        id: { type: 'string', description: 'list：看这一条的完整参数（可选）。' },
        reason: { type: 'string', description: 'discard：为什么不做。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: {}, render },
    // Applying runs other tools one after another, in the order given.
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const parsed = Args.safeParse(args ?? {})
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const { action, ids, id, reason } = parsed.data
      const lead = (exec as { agent?: { session?: { id?: string } } }).agent?.session?.id
      if (lead === undefined) throw new Error('只能在会话里用')
      const mine = (change: HeldChange | undefined): change is HeldChange => change !== undefined && sameAgent(change.lead, lead)
      if (action === 'list') {
        if (id) {
          const change = deps.store.get(id)
          if (!mine(change)) throw new Error(`没有这一条待定改动：${id}`)
          return { id: change.id, state: change.state, tool: change.tool, kind: change.areaTitle, ...(change.state === 'failed' ? { failed: clip(change.outcome ?? '', MAX_OUTCOME) } : {}), args: clip(JSON.stringify(change.args, null, 1), MAX_FULL) }
        }
        const waiting = deps.store.waiting(lead, sameAgent)
        if (waiting.length === 0) return { waiting: [], note: '没有待定改动。' }
        return {
          waiting: waiting.map(c => ({ id: c.id, kind: c.areaTitle, tool: c.tool, summary: c.summary, ...(c.state === 'failed' ? { failed: clip(c.outcome ?? '', MAX_OUTCOME) } : {}) })),
          ...(waiting.some(c => c.state === 'failed') ? { note: FAILED_NOTE } : {}),
        }
      }
      if (!ids || ids.length === 0) throw new Error(`${action} 要写 ids`)
      const changes = ids.map(want => deps.store.get(want))
      const unknown = ids.filter((_, i) => !mine(changes[i]))
      if (unknown.length > 0) throw new Error(`没有这些待定改动：${unknown.join('、')}`)
      const decided = (changes as HeldChange[]).filter(c => !open(c))
      if (decided.length > 0) throw new Error(`这些已经决定过了：${decided.map(c => `${c.id}（${c.state}）`).join('、')}`)
      if (action === 'discard') {
        for (const change of changes as HeldChange[]) deps.store.settle(change.id, 'discarded', reason ?? '')
        return { discarded: ids }
      }
      const results: { id: string; tool: string; ok: boolean; result: string }[] = []
      for (const change of changes as HeldChange[]) {
        try {
          const value = await deps.run(change.tool, change.args, exec)
          deps.store.settle(change.id, 'applied', show(value))
          results.push({ id: change.id, tool: change.tool, ok: true, result: show(value) })
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error)
          deps.store.settle(change.id, 'failed', why)
          results.push({ id: change.id, tool: change.tool, ok: false, result: clip(why, MAX_OUTCOME) })
        }
      }
      return { applied: results, ...(results.some(r => !r.ok) ? { note: FAILED_NOTE } : {}) }
    },
    presentCall: args => {
      const a = (args ?? {}) as { action?: unknown; ids?: unknown }
      const ids = Array.isArray(a.ids) ? a.ids.join('、') : ''
      return { card: 'generic', title: a.action === 'apply' ? `执行待定改动：${ids}` : a.action === 'discard' ? `放弃待定改动：${ids}` : '看待定改动', kind: a.action === 'list' ? 'other' : 'execute' }
    },
  }
}
