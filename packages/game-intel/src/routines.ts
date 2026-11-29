/**
 * 日常 / 周常: each game's routines, put together from its Game Pack, the
 * Script Packs of the scripts that play it, and the user's own, and what is
 * done in the current period. A routine is ticked off by a script's log line
 * or a task that succeeded (the links), or by the user; it comes back at the
 * game's daily or weekly reset, or with the next run of its event.
 *
 * Kept in `<data dir>/games/routines.json`.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@adg/protocol/node'
import { routineLogs, type GameManifest, type ScriptManifest } from '@adg/pack-schema'
import type { Activity, GameRoutine } from '@adg/protocol'
import { z } from 'zod'
import { wallClock, zonedTime } from './time.ts'

// ── resets ──

function hm(at: string): [number, number] {
  const [h, m] = at.split(':').map(Number) as [number, number]
  return [h, m]
}

/** The last daily reset at or before `now`, and the next one after it. */
export function dailyPeriod(now: number, timeZone: string, reset: string): { start: number; end: number } {
  const [h, m] = hm(reset)
  const w = wallClock(now, timeZone)
  let start = zonedTime(w.year, w.month, w.day, h, m, timeZone)
  if (start > now) start = zonedTime(w.year, w.month, w.day - 1, h, m, timeZone)
  const s = wallClock(start, timeZone)
  return { start, end: zonedTime(s.year, s.month, s.day + 1, h, m, timeZone) }
}

/** The last weekly reset (weekday 1 Monday … 7 Sunday, at `at`) at or before `now`, and the next one. */
export function weeklyPeriod(now: number, timeZone: string, day: number, at: string): { start: number; end: number } {
  const [h, m] = hm(at)
  const w = wallClock(now, timeZone)
  const weekday = ((new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay() + 6) % 7) + 1
  const back = (weekday - day + 7) % 7
  let start = zonedTime(w.year, w.month, w.day - back, h, m, timeZone)
  if (start > now) start = zonedTime(w.year, w.month, w.day - back - 7, h, m, timeZone)
  const s = wallClock(start, timeZone)
  return { start, end: zonedTime(s.year, s.month, s.day + 7, h, m, timeZone) }
}

export function resetsOf(manifest: Pick<GameManifest, 'timezone' | 'dailyReset' | 'weeklyReset'>, now: number): { daily: { start: number; end: number }; weekly: { start: number; end: number } } {
  return {
    daily: dailyPeriod(now, manifest.timezone, manifest.dailyReset),
    weekly: weeklyPeriod(now, manifest.timezone, manifest.weeklyReset.day, manifest.weeklyReset.at ?? manifest.dailyReset),
  }
}

// ── putting them together ──

/** How a routine is ticked off by itself. */
export interface RoutineLink {
  /** The script whose runs count; undefined: any script that plays the game (a Game Pack's log patterns). */
  readonly script?: string
  readonly scriptName?: string
  readonly logs: readonly RegExp[]
  readonly tasks: readonly string[]
  /** For people: "MAA 日志「完成任务: 基建换班」". */
  readonly text: readonly string[]
}

export interface RoutineDef {
  readonly id: string
  readonly name: string
  readonly period: GameRoutine['period']
  readonly description?: string
  readonly from: string
  readonly events: readonly RegExp[]
  readonly links: RoutineLink[]
}

/** A pattern as people read it: `完成任务: ?(理智作战|刷理智)` → `完成任务: 理智作战 / 刷理智`. */
export function patternText(pattern: string): string {
  return pattern
    .replace(/\\([^a-zA-Z0-9])/g, '$1')
    .replace(/\\[dswbDSWB]/g, '')
    .replace(/\(\?[:=!]/g, '(')
    .replace(/\.\*\??|\.\+\??/g, '…')
    .replace(/[?*+^$]/g, '')
    .replace(/\|/g, ' / ')
    .replace(/[()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function compile(patterns: readonly string[]): RegExp[] {
  const out: RegExp[] = []
  for (const p of patterns) { try { out.push(new RegExp(p)) } catch { /* the schema checked it */ } }
  return out
}

export interface OwnRoutine { id: string; name: string; period: 'daily' | 'weekly'; at: number }

/**
 * A game's routines: its pack's first, then each script's (one the pack
 * already has adds only its links), then the user's own. Hidden ones are left out.
 */
export function gameRoutines(
  manifest: Pick<GameManifest, 'routines'>,
  scripts: ReadonlyArray<{ id: string; name: string; manifest: Pick<ScriptManifest, 'routines' | 'tasks'> | undefined }>,
  own: readonly OwnRoutine[],
  hidden: readonly string[],
): RoutineDef[] {
  const out = new Map<string, RoutineDef>()
  for (const r of manifest.routines) {
    if (out.has(r.id)) continue
    const logs = routineLogs(r)
    out.set(r.id, {
      id: r.id, name: r.name, period: r.period, ...(r.description === undefined ? {} : { description: r.description }), from: 'game',
      events: compile(r.events ?? []),
      links: logs.length === 0 ? [] : [{ logs: compile(logs), tasks: [], text: logs.map(p => `脚本日志「${patternText(p)}」`) }],
    })
  }
  for (const script of scripts) {
    for (const r of script.manifest?.routines ?? []) {
      const logs = routineLogs(r)
      const tasks = r.tasks ?? []
      const titles = tasks.map(t => script.manifest?.tasks.find(x => x.id === t)?.title ?? t)
      const link: RoutineLink = {
        script: script.id, scriptName: script.name, logs: compile(logs), tasks,
        text: [...logs.map(p => `${script.name} 日志「${patternText(p)}」`), ...(titles.length === 0 ? [] : [`${script.name}「${titles.join('」「')}」运行成功`])],
      }
      const known = out.get(r.id)
      if (known !== undefined) { if (link.text.length > 0) known.links.push(link); continue }
      out.set(r.id, {
        id: r.id, name: r.name, period: r.period, ...(r.description === undefined ? {} : { description: r.description }), from: `script:${script.id}`,
        events: compile(r.events ?? []),
        links: link.text.length === 0 ? [] : [link],
      })
    }
  }
  for (const r of own) if (!out.has(r.id)) out.set(r.id, { id: r.id, name: r.name, period: r.period, from: 'own', events: [], links: [] })
  return [...out.values()].filter(r => !hidden.includes(r.id))
}

/** period=event: its events still on, the running one first, then by start. */
export function routineEvents(def: RoutineDef, activities: readonly Activity[], now: number): Activity[] {
  if (def.period !== 'event' || def.events.length === 0) return []
  return activities
    .filter(a => def.events.some(re => re.test(a.name)) && (a.endsAt ?? Infinity) > now)
    .sort((a, b) => Number((b.startsAt ?? 0) <= now) - Number((a.startsAt ?? 0) <= now) || (a.startsAt ?? 0) - (b.startsAt ?? 0))
}

/** The current period's key: the last reset, or the running event's id (none running: no period). */
export function periodKey(def: RoutineDef, resets: ReturnType<typeof resetsOf>, events: readonly Activity[], now: number): { key: string; start: number; end?: number } | undefined {
  if (def.period === 'daily') return { key: `d:${resets.daily.start}`, start: resets.daily.start, end: resets.daily.end }
  if (def.period === 'weekly') return { key: `w:${resets.weekly.start}`, start: resets.weekly.start, end: resets.weekly.end }
  const running = events.find(a => (a.startsAt ?? 0) <= now)
  return running === undefined ? undefined : { key: `e:${running.id}`, start: running.startsAt ?? 0, ...(running.endsAt === undefined ? {} : { end: running.endsAt }) }
}

/**
 * A script pack's routines, with those of the official pack it is used
 * instead of (`over`): an agent that rewrote the pack (pack_propose) and left
 * them out, or wrote an older copy, does not take them away. Its own win,
 * gaining the official one's log patterns and tasks that it still has.
 */
export function withOfficialRoutines(mine: Pick<ScriptManifest, 'routines' | 'tasks'>, official: Pick<ScriptManifest, 'routines'> | undefined): Pick<ScriptManifest, 'routines' | 'tasks'> {
  if (official === undefined || official.routines.length === 0) return mine
  const taskIds = new Set(mine.tasks.map(t => t.id))
  const own = new Map(mine.routines.map(r => [r.id, r]))
  const routines = [...mine.routines.map(r => {
    const theirs = official.routines.find(o => o.id === r.id)
    if (theirs === undefined) return r
    const logs = [...new Set([...routineLogs(r), ...routineLogs(theirs)])]
    const tasks = [...new Set([...(r.tasks ?? []), ...(theirs.tasks ?? []).filter(t => taskIds.has(t))])]
    return { ...r, ...(logs.length === 0 ? {} : { log: logs }), ...(tasks.length === 0 ? {} : { tasks }), ...(r.events === undefined && theirs.events !== undefined ? { events: theirs.events } : {}) }
  })]
  for (const r of official.routines) {
    if (own.has(r.id)) continue
    const tasks = (r.tasks ?? []).filter(t => taskIds.has(t))
    const { tasks: _dropped, ...rest } = r
    routines.push(tasks.length === 0 ? rest : { ...rest, tasks })
  }
  return { tasks: mine.tasks, routines }
}

// ── what is done ──

const Done = z.object({
  key: z.string(),
  at: z.number(),
  by: z.enum(['log', 'task', 'agent', 'user']),
  detail: z.string().optional(),
  script: z.string().optional(),
  runId: z.string().optional(),
})
export type RoutineDone = z.infer<typeof Done>

const BookSchema = z.object({
  /** By game, then routine id: the last time it was done (only counts in its period). */
  done: z.record(z.string(), z.record(z.string(), Done)).default({}),
  /** The user's own, by game. */
  own: z.record(z.string(), z.array(z.object({ id: z.string(), name: z.string(), period: z.enum(['daily', 'weekly']), at: z.number() }))).default({}),
  /** Pack routines the user took off the page, by game. */
  hidden: z.record(z.string(), z.array(z.string())).default({}),
})
type Book = z.infer<typeof BookSchema>

export class RoutineBook {
  readonly #file: string
  #book: Book = { done: {}, own: {}, hidden: {} }

  constructor(dir: string) {
    this.#file = join(dir, 'routines.json')
  }

  async load(): Promise<void> {
    try { this.#book = BookSchema.parse(JSON.parse(await readFile(this.#file, 'utf8'))) } catch { /* first start, or unreadable */ }
  }

  async #save(): Promise<void> {
    await writeFileAtomic(this.#file, `${JSON.stringify(this.#book, null, 1)}\n`)
  }

  done(game: string, routine: string, key: string): RoutineDone | undefined {
    const d = this.#book.done[game]?.[routine]
    return d?.key === key ? d : undefined
  }

  /** Mark it done in the period `key`. @returns false when it already was (the first word stands). */
  async mark(game: string, routine: string, done: RoutineDone): Promise<boolean> {
    if (this.#book.done[game]?.[routine]?.key === done.key) return false
    ;(this.#book.done[game] ??= {})[routine] = done
    await this.#save()
    return true
  }

  async unmark(game: string, routine: string): Promise<void> {
    if (this.#book.done[game]?.[routine] === undefined) return
    delete this.#book.done[game]![routine]
    await this.#save()
  }

  own(game: string): OwnRoutine[] {
    return [...(this.#book.own[game] ?? [])]
  }

  async addOwn(game: string, name: string, period: 'daily' | 'weekly', at: number): Promise<OwnRoutine> {
    const list = (this.#book.own[game] ??= [])
    let n = list.length + 1
    while (list.some(r => r.id === `own-${n}`)) n++
    const routine = { id: `own-${n}`, name: name.trim(), period, at }
    list.push(routine)
    await this.#save()
    return routine
  }

  /** Delete the user's own (true), or hide a pack's (false). */
  async remove(game: string, routine: string): Promise<boolean> {
    const own = this.#book.own[game] ?? []
    if (own.some(r => r.id === routine)) {
      this.#book.own[game] = own.filter(r => r.id !== routine)
      delete this.#book.done[game]?.[routine]
      await this.#save()
      return true
    }
    const hidden = (this.#book.hidden[game] ??= [])
    if (!hidden.includes(routine)) hidden.push(routine)
    await this.#save()
    return false
  }

  hidden(game: string): string[] {
    return [...(this.#book.hidden[game] ?? [])]
  }

  async restore(game: string): Promise<void> {
    delete this.#book.hidden[game]
    await this.#save()
  }

  /** Forget a game (one made here that is deleted). */
  async forget(game: string): Promise<void> {
    delete this.#book.done[game]
    delete this.#book.own[game]
    delete this.#book.hidden[game]
    await this.#save()
  }
}
