/**
 * Skill isolation (技能隔离): a skill that belongs to a script or a game is
 * read only where that script or game is being worked on.
 *
 * - Every skill the app registers says what it belongs to (`SkillOwner`): a
 *   script pack's SKILL.md its scripts, a game pack's guide its game, a skill
 *   from the skills repository what its index says, a saved skill what the
 *   agent said when saving it. Nothing: a general skill, seen everywhere.
 * - Every session has a focus: the scripts and games it is about. The app sets
 *   it when it starts a session for one (an intervention, a game's reading, a
 *   pack analysis); the agent sets it with `skill_focus` before working on one
 *   (it replaces the last, so switching scripts switches skills); a user who
 *   invokes such a skill by name (`/maa-daily`) adds its owner.
 * - A session sees the general skills and those of its focus; a script's focus
 *   also shows the skills of the game it plays. Both the catalog the agent is
 *   shown and the `skill` tool go through this, so a hidden skill cannot be
 *   loaded either. Lists without a session (the 技能 page) show everything.
 *
 * dsh asks skill providers per agent and caches the answer per agent; every
 * focus or skill change invalidates it, and dsh's catalog then tells the agent
 * the new list.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@adg/protocol/node'

export interface SkillOwner {
  /** Script ids and script pack ids. */
  readonly scripts?: readonly string[]
  /** Game ids or names. */
  readonly games?: readonly string[]
}

export interface ScriptRelations {
  /** Other ids the script goes by: its pack's. */
  readonly aliases: readonly string[]
  /** Game ids or names it plays. */
  readonly games: readonly string[]
}

export interface Focus {
  readonly scripts: readonly string[]
  readonly games: readonly string[]
}

export interface ScopedSkillInput {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly source: string
  readonly path?: string
  readonly resourceBase?: { kind: 'directory'; path: string }
  readonly owner?: SkillOwner
  /** The tool it is about: only agents that have it see the skill. */
  readonly tool?: string
  /** A script pack's SKILL.md or a game pack's guide (shown so on the 技能 page). */
  readonly kind?: 'script-pack' | 'game-pack'
  /** The script pack's id, and whether it is the user's own (deletable on the 技能 page). */
  readonly pack?: string
  readonly ownPack?: boolean
}

/** The part of dsh's skill provider contract used here. */
export interface SkillProvider {
  readonly name: string
  list(options: { scope?: unknown }): Promise<readonly unknown[]>
  get(candidate: { locator: unknown }): Promise<unknown>
}

const PROVIDER = 'adg'
/** Just ahead of dsh's rank for runtime-registered skills (250), which these replace: the app's own `computer-use` for dsh-cua's. */
const RANK = 249
const MAX_SESSIONS = 1000
const INVOCABLE = { modelInvocable: true, userInvocable: true } as const

/**
 * dsh's skills that reach the app's agents whatever its skill folders say (the preset reads none of
 * dsh's own: the agents get the app's skills only). Plugins register them themselves, at dsh's
 * bundled rank (600): the Windows sandbox its ACL repair (dsh-sandbox-windows-acl), dsh's web bundle
 * the Office authoring skills (dsh-skill-office), and advice on dsh's own plugins and pages, which these
 * agents cannot add. The app lists the same names at its own better rank
 * with invocation off, so they win and dsh's catalogs leave them out (skills no one may invoke). Only
 * for the app's sessions: a shared dsh's other chats keep them (`limitTo`).
 */
export const SHADOWED_SKILLS: readonly string[] = ['diagnose-windows-sandbox-acl', 'official-plugins', 'personalized-pages', 'office', 'office-docx', 'office-pptx', 'office-xlsx']
const OFF = { modelInvocable: false, userInvocable: false } as const

const norm = (value: string) => value.trim().toLowerCase()

export class SkillScope {
  readonly #skills = new Map<string, ScopedSkillInput>()
  readonly #focus = new Map<string, Focus>()
  /** The sessions that see the app's skills at all (a dsh shared with other work: the app's own); unset: every one. */
  #only: ((sessionId: string) => boolean) | undefined
  #parentOf: (sessionId: string) => string | undefined = () => undefined
  #has: (agent: unknown, tool: string) => boolean = () => true
  readonly #file: string | undefined
  #invalidate: () => void = () => {}
  #relations: (scriptId: string) => ScriptRelations = () => ({ aliases: [], games: [] })
  #gameOf: (key: string) => string | undefined = () => undefined
  #loaded: Promise<void>
  #saving = Promise.resolve()

  readonly log: { warn(message: string): void }

  constructor(dataDir: string | undefined, log: { warn(message: string): void }) {
    this.log = log
    this.#file = dataDir === undefined ? undefined : join(dataDir, 'skill-focus.json')
    this.#loaded = this.#load()
  }

  /** @returns the provider to hand to dsh's `skills.registerProvider`, given its invalidation. */
  provider(invalidate: () => void): SkillProvider {
    this.#invalidate = invalidate
    return {
      name: PROVIDER,
      list: async options => {
        await this.#loaded
        const session = sessionOf(options.scope)
        if (session !== undefined && this.#only?.(session) === false) return []
        const focus = this.focusOf(session)
        const [own, useless] = partition([...this.#skills.values()], skill => session === undefined || skill.tool === undefined || this.#has(options.scope, skill.tool))
        return [
          ...own.filter(skill => focus === undefined || this.visible(skill.owner, focus)).map(candidate),
          // Its name stays taken: dsh may have a skill of that name on the same tool.
          ...[...useless.map(skill => skill.name), ...SHADOWED_SKILLS.filter(name => !this.#skills.has(name))].map(shadow),
        ]
      },
      get: async ({ locator }) => (typeof locator === 'string' ? undefined : definition(locator as ScopedSkillInput)),
    }
  }

  /** A sub-agent works on what its parent is working on, until it says otherwise. */
  inheritFrom(parentOf: (sessionId: string) => string | undefined): void {
    this.#parentOf = parentOf
  }

  /** Whether an agent has a tool (`ScopedSkillInput.tool`). */
  toolsOf(has: (agent: unknown, tool: string) => boolean): void {
    this.#has = has
  }

  /** Show the app's skills only to some sessions; lists without a session still show them all. */
  limitTo(only: (sessionId: string) => boolean): void {
    this.#only = only
    this.#invalidate()
  }

  /**
   * What else a script in a focus stands for: its pack's id (the pack's skill
   * names that), and the games it plays, whose skills it sees too.
   */
  resolveScripts(resolve: (scriptId: string) => ScriptRelations): void {
    this.#relations = resolve
    this.#invalidate()
  }

  /**
   * Which game a key names (its id, name or an alias): its id; undefined when no game is known by it.
   * A skill saved for `starrail` then shows where the focus says 星铁, or 崩坏：星穹铁道 (as a script's
   * pack names the game it plays). Called again when the games change.
   */
  resolveGames(gameOf: (key: string) => string | undefined): void {
    this.#gameOf = gameOf
    this.#invalidate()
  }

  /**
   * Add a skill; the first one of a name wins.
   * @returns the disposer, or a no-op when the name is taken.
   */
  register(skill: ScopedSkillInput): () => void {
    if (this.#skills.has(skill.name)) {
      this.log.warn(`skill "${skill.name}" ignored because it is already registered`)
      return () => {}
    }
    this.#skills.set(skill.name, skill)
    this.#invalidate()
    return () => {
      if (this.#skills.get(skill.name) !== skill) return
      this.#skills.delete(skill.name)
      this.#invalidate()
    }
  }

  ownerOf(name: string): SkillOwner | undefined {
    return this.#skills.get(name)?.owner
  }

  kindOf(name: string): ScopedSkillInput['kind'] {
    return this.#skills.get(name)?.kind
  }

  packOf(name: string): { pack?: string; ownPack?: boolean } {
    const skill = this.#skills.get(name)
    return { ...(skill?.pack === undefined ? {} : { pack: skill.pack }), ...(skill?.ownPack === true ? { ownPack: true } : {}) }
  }

  /** A session's focus; undefined: no session (everything shows). A session never focused shows the general skills only. */
  focusOf(sessionId: string | undefined): Focus | undefined {
    if (sessionId === undefined) return undefined
    const parent = this.#parentOf(sessionId)
    return this.#focus.get(sessionId) ?? (parent === undefined ? undefined : this.#focus.get(parent)) ?? { scripts: [], games: [] }
  }

  /**
   * Set (`replace`) or widen a session's focus.
   * @returns the focus now.
   */
  async setFocus(sessionId: string, focus: Partial<Focus>, mode: 'replace' | 'add' = 'replace'): Promise<Focus> {
    await this.#loaded
    const before = mode === 'add' ? this.#focus.get(sessionId) : undefined
    const merged: Focus = {
      scripts: unique([...(before?.scripts ?? []), ...(focus.scripts ?? [])]),
      games: unique([...(before?.games ?? []), ...(focus.games ?? [])]),
    }
    this.#focus.delete(sessionId)
    this.#focus.set(sessionId, merged)
    while (this.#focus.size > MAX_SESSIONS) this.#focus.delete(this.#focus.keys().next().value!)
    this.#invalidate()
    this.#save()
    for (const listener of this.#focusListeners) listener(sessionId, merged)
    return merged
  }

  readonly #focusListeners = new Set<(sessionId: string, focus: Focus) => void>()

  /** Run `listener` after a session's focus is set (the page offers its games' packs). @returns the disposer. */
  onFocus(listener: (sessionId: string, focus: Focus) => void): () => void {
    this.#focusListeners.add(listener)
    return () => { this.#focusListeners.delete(listener) }
  }

  /** The skills a focus shows (general ones included). */
  skillsFor(focus: Focus): ScopedSkillInput[] {
    return [...this.#skills.values()].filter(skill => this.visible(skill.owner, focus))
  }

  visible(owner: SkillOwner | undefined, focus: Focus): boolean {
    const scripts = owner?.scripts ?? []
    const games = owner?.games ?? []
    if (scripts.length === 0 && games.length === 0) return true
    const related = focus.scripts.map(s => this.#relations(s))
    const focusScripts = new Set([...focus.scripts, ...related.flatMap(r => r.aliases)].map(norm))
    if (scripts.some(s => focusScripts.has(norm(s)))) return true
    // A game is the same game by its id, name or any alias.
    const game = (key: string) => norm(this.#gameOf(key) ?? key)
    const focusGames = new Set([...focus.games, ...related.flatMap(r => r.games)].map(game))
    return games.some(g => focusGames.has(game(g)))
  }

  async #load(): Promise<void> {
    if (this.#file === undefined) return
    try {
      const value = JSON.parse(await readFile(this.#file, 'utf8')) as { sessions?: Record<string, Partial<Focus>> }
      for (const [id, focus] of Object.entries(value.sessions ?? {})) {
        this.#focus.set(id, { scripts: strings(focus.scripts), games: strings(focus.games) })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log.warn(`skill focus not read: ${String(error)}`)
    }
  }

  #save(): void {
    const file = this.#file
    if (file === undefined) return
    this.#saving = this.#saving
      .then(() => writeFileAtomic(file, JSON.stringify({ sessions: Object.fromEntries(this.#focus) }, null, 1)))
      .catch(error => this.log.warn(`skill focus not saved: ${String(error)}`))
  }
}

/** The session an agent belongs to (dsh passes the viewing agent as the lookup's scope). */
function sessionOf(scope: unknown): string | undefined {
  const id = (scope as { session?: { id?: unknown } } | undefined)?.session?.id
  return typeof id === 'string' ? id : undefined
}

function candidate(skill: ScopedSkillInput) {
  return {
    name: skill.name,
    description: skill.description,
    invocation: INVOCABLE,
    source: skill.source,
    provider: PROVIDER,
    ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
    ...(skill.path === undefined ? {} : { path: skill.path }),
    rank: RANK,
    locator: skill,
  }
}

/** A name taken over so that nobody sees dsh's skill of that name (SHADOWED_SKILLS). */
function shadow(name: string) {
  return { name, description: '（这个软件不用这个技能）', invocation: OFF, source: 'adg', provider: PROVIDER, rank: RANK, locator: name }
}

function definition(skill: ScopedSkillInput) {
  return {
    name: skill.name,
    description: skill.description,
    invocation: INVOCABLE,
    source: skill.source,
    provider: PROVIDER,
    content: skill.content,
    ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
    ...(skill.path === undefined ? {} : { path: skill.path }),
  }
}

function partition<T>(values: readonly T[], keep: (value: T) => boolean): [T[], T[]] {
  return [values.filter(keep), values.filter(value => !keep(value))]
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>()
  return values.map(v => v.trim()).filter(v => v !== '' && !seen.has(norm(v)) && (seen.add(norm(v)), true))
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Skill names a user invoked by name in these messages (`/name`, as dsh's skill tool reads them). */
export function invokedSkills(messages: readonly unknown[]): string[] {
  const names: string[] = []
  for (const message of messages) {
    const m = message as { source?: { kind?: string }; content?: readonly { type?: string; text?: string }[] }
    if (m.source?.kind !== 'user') continue
    for (const block of m.content ?? []) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      for (const match of block.text.matchAll(/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)) {
        if (match[2] !== undefined && !names.includes(match[2])) names.push(match[2])
      }
    }
  }
  return names
}
