/**
 * The refusal brake: what an agent was refused this turn, so it does not go round trying again.
 *
 * Refused here means the app said no, not that a tool failed: 设置 → 权限 does not allow it, the
 * user said no to an approval, or the guard blocked a write to the app's own files. Without a
 * memory of that, an agent tries the same thing again, or another way to the same place (in one
 * log a sub-agent spent seven minutes writing scripts around the guard), and every try that asks
 * puts the same approval in front of the user again.
 *
 * Within one turn of a conversation (from the message that started it, a step numbered 1):
 * - an approval the user turned down is not asked again: the same tool, or one in the same
 *   设置 → 权限 area, is refused at once;
 * - the very same call (tool and arguments) refused before is refused at once, without running;
 * - after LIMIT refusals the turn's tool calls stop (ask_user_question still goes through): the
 *   agent says what it wanted, what stopped it and what the user can do.
 * The next turn starts clean: the user may have changed a setting or said to go ahead.
 */

/** Refusals in a turn after which its tool calls stop. */
export const LIMIT = 3

/** Still allowed once the turn's calls have stopped: asking the user what to do. */
const STILL_ALLOWED = new Set(['ask_user_question'])

export type RefusalKind = 'not-allowed' | 'user-declined' | 'blocked'

export interface Refusal {
  readonly kind: RefusalKind
  readonly tool: string
  /** The call's arguments, when known: the same call again is refused without running. */
  readonly args?: unknown
  /** 设置 → 权限 area (or the tool's own name) a declined approval covers. */
  readonly scope?: string
  /** Why, in the words the agent got. */
  readonly reason: string
}

interface Turn {
  readonly refusals: Refusal[]
  readonly declined: Set<string>
  readonly calls: Set<string>
}

/** The rule for agents' system prompts: what to do once refused. */
export const REFUSAL_RULE = `被拒绝的操作（「设置 → 权限」不允许、用户拒绝了、软件拦截了）不要换写法、换工具、写脚本或开子 agent 再试：同一轮里重复的会直接被拒绝，被拒绝 ${LIMIT} 次后这一轮不能再调用工具。直接告诉用户想做什么、被什么拦住、需要用户做什么。`

/** The line added to a refusal: what to do now. */
const NEXT = '不要换写法、换工具、写脚本或开子 agent 再试：告诉用户想做什么、被什么拦住、需要用户做什么。'

export class RefusalBrake {
  readonly #turns = new Map<string, Turn>()

  /** A session's new turn: what was refused before no longer stands. */
  newTurn(sessionId: string): void {
    this.#turns.delete(sessionId)
  }

  /** The session is gone. */
  forget(sessionId: string): void {
    this.#turns.delete(sessionId)
  }

  /**
   * Note a refusal. @returns what to add to the message the agent gets: what to do now, and,
   * once the turn has reached LIMIT, that its tool calls stop.
   */
  record(sessionId: string, refusal: Refusal): string {
    const turn = this.#turn(sessionId)
    turn.refusals.push(refusal)
    if (refusal.kind === 'user-declined') turn.declined.add(refusal.scope ?? refusal.tool)
    const key = callKey(refusal.tool, refusal.args)
    if (key !== undefined) turn.calls.add(key)
    return this.advice(sessionId)
  }

  /** What to add to a refusal already noted: what to do now, and whether the turn's calls have stopped. */
  advice(sessionId: string): string {
    const count = this.count(sessionId)
    return count >= LIMIT ? `${NEXT}${stopText(count)}` : NEXT
  }

  /** Did the user decline an approval for this tool or its area in this turn? Then it is not asked again. */
  declined(sessionId: string, tool: string, scope?: string): boolean {
    const turn = this.#turns.get(sessionId)
    return turn !== undefined && (turn.declined.has(tool) || (scope !== undefined && turn.declined.has(scope)))
  }

  /**
   * Before a call runs: the refusal it gets at once, if any — the turn's calls have stopped, or
   * this very call was refused before. Counted as a refusal itself.
   */
  before(sessionId: string, tool: string, args: unknown): string | undefined {
    const turn = this.#turns.get(sessionId)
    if (turn === undefined) return undefined
    if (turn.refusals.length >= LIMIT && !STILL_ALLOWED.has(tool)) {
      turn.refusals.push({ kind: 'blocked', tool, args, reason: 'stopped' })
      return stopText(turn.refusals.length)
    }
    const key = callKey(tool, args)
    if (key === undefined || !turn.calls.has(key)) return undefined
    const earlier = turn.refusals.find(r => callKey(r.tool, r.args) === key)
    const note = this.record(sessionId, { kind: 'blocked', tool, args, reason: 'repeated' })
    return `这一轮里同样的调用已经被拒绝过${earlier === undefined ? '' : `（${firstLine(earlier.reason)}）`}，这次没有执行，也没有再问用户。${note}`
  }

  /** How many refusals the session's turn has had. */
  count(sessionId: string): number {
    return this.#turns.get(sessionId)?.refusals.length ?? 0
  }

  #turn(sessionId: string): Turn {
    let turn = this.#turns.get(sessionId)
    if (turn === undefined) {
      turn = { refusals: [], declined: new Set(), calls: new Set() }
      this.#turns.set(sessionId, turn)
      // Sessions that never start another turn: the oldest go first.
      while (this.#turns.size > 500) this.#turns.delete(this.#turns.keys().next().value!)
    }
    return turn
  }
}

function stopText(count: number): string {
  return `这一轮已经被拒绝 ${count} 次，后面的工具调用都不会执行（ask_user_question 除外）：现在直接回复，说明想做什么、被什么拦住、需要用户做什么。用户回复后的下一轮可以再试。`
}

function callKey(tool: string, args: unknown): string | undefined {
  if (args === undefined) return undefined
  try {
    return `${tool} ${JSON.stringify(args)}`
  } catch {
    return undefined
  }
}

function firstLine(text: string): string {
  const line = text.split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}
