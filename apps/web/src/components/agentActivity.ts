/**
 * Whether an agent's work is still going or has finished, as the rail shows
 * it (NavRail.tsx): 进行中 while a turn of its own runs, a sub-agent of its
 * is still out, or work it handed to another agent is not back yet; 完成
 * once all of that has ended with something you have not looked at yet;
 * otherwise nothing to show.
 */
export type Activity = 'running' | 'done' | 'idle'

export interface ActivityFacts {
  /** Its own conversations with a turn running now. */
  readonly turns: number
  /** Its sub-agents still working. */
  readonly subAgents: number
  /** The agents its handed-on work is still with, by name (one per hand-off). */
  readonly handedTo: readonly string[]
  /** Something came in since you last looked. */
  readonly unread: boolean
}

export function activityOf(facts: ActivityFacts): Activity {
  if (facts.turns > 0 || facts.subAgents > 0 || facts.handedTo.length > 0) return 'running'
  return facts.unread ? 'done' : 'idle'
}

/** What it is doing, in a few words, while it is going; undefined once it is not. */
export function activityLine(facts: ActivityFacts): string | undefined {
  if (facts.turns > 0) return facts.subAgents > 0 ? `正在处理…（${facts.subAgents} 个子任务）` : '正在处理…'
  if (facts.subAgents > 0) return `${facts.subAgents} 个子任务进行中…`
  if (facts.handedTo.length > 0) return `等${[...new Set(facts.handedTo)].join('、')}做完…`
  return undefined
}

/** For the entry's tooltip and screen readers. */
export function activityLabel(facts: ActivityFacts): string {
  const activity = activityOf(facts)
  return activity === 'running' ? `进行中：${activityLine(facts) ?? ''}`.replace(/…$/, '') : activity === 'done' ? '已完成，有新结果' : '空闲'
}
