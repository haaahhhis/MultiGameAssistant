/**
 * Routines (日常 / 周常): what a game asks of the player again and again —
 * every day, every week, or once in each run of a recurring event (混沌回忆,
 * 卫戍协议). Game Packs list them; Script Packs list the ones their scripts
 * do, with how a run shows one was done: a log line, or a task that
 * succeeded. The game page ticks a routine off for the current day or week
 * when that happens, and it comes back at the game's reset.
 */
import { z } from 'zod'

const Id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and dashes')
const Regex = z.string().min(1).refine(value => { try { new RegExp(value); return true } catch { return false } }, 'invalid regular expression')

/**
 * `daily`: comes back at the game's daily reset; `weekly`: at its weekly
 * reset; `event`: once per run of the events whose names match `events`
 * (each run's own dates are the period).
 */
export const RoutinePeriod = z.enum(['daily', 'weekly', 'event'])
export type RoutinePeriod = z.infer<typeof RoutinePeriod>

const routineFields = {
  id: Id,
  name: z.string().trim().min(1),
  period: RoutinePeriod,
  description: z.string().trim().min(1).optional(),
  /**
   * Log lines that show it was done (regular expressions, tested on every
   * line of a run): in a Script Pack, that script's runs; in a Game Pack, the
   * runs of every script that plays the game.
   */
  log: z.union([Regex, z.array(Regex).min(1)]).optional(),
  /**
   * period=event: the data sites' events it is (their names, as regular
   * expressions). They are listed apart from the other events, as 周期玩法.
   */
  events: z.array(Regex).min(1).optional(),
}

function eventsNeeded(routine: { period: RoutinePeriod; events?: string[] | undefined }, issues: z.RefinementCtx): void {
  if (routine.period === 'event' && routine.events === undefined) issues.addIssue({ code: 'custom', path: ['events'], message: 'period event needs the events it is (their names)' })
}

/** A routine in a Game Pack (`routines:` in game.yaml). */
export const GameRoutine = z.object(routineFields).superRefine(eventsNeeded)
export type GameRoutine = z.infer<typeof GameRoutine>

/** A routine in a Script Pack (`routines:` in adg.script.yaml). */
export const ScriptRoutine = z.object({
  ...routineFields,
  /** This script's tasks: a run of one that succeeds did it. */
  tasks: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/)).min(1).optional(),
}).superRefine(eventsNeeded)
export type ScriptRoutine = z.infer<typeof ScriptRoutine>

/** When a game's week starts over: a weekday (1 Monday … 7 Sunday) and a time; the time defaults to the daily reset. */
export const WeeklyReset = z.object({
  day: z.number().int().min(1).max(7).default(1),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:mm').optional(),
})
export type WeeklyReset = z.infer<typeof WeeklyReset>

/** A routine's log patterns as a list. */
export function routineLogs(routine: { log?: string | readonly string[] | undefined }): string[] {
  return routine.log === undefined ? [] : typeof routine.log === 'string' ? [routine.log] : [...routine.log]
}
