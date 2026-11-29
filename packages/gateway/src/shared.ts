/**
 * Sharing a dsh with the person's other work: the dsh plugin installed into a
 * profile of theirs (dsh desktop's own), where other chats run beside this
 * app's. Two pieces keep the app to its own:
 *
 * - `OwnSessions`: the sessions this app created (its chat, Feishu
 *   conversations, interventions), kept in `<dataDir>/own-sessions.json`.
 *   Approvals, questions, permission presets, the session list and its
 *   events only concern these.
 * - `AgentParts`: what the app gives its agents — tools, prompt sections,
 *   step hooks. Shared, they are registered by the agent preset's plugin
 *   (agent.ts) inside that preset, so only the app's sessions see them; a dsh
 *   of the app's own (the desktop app) registers them for every agent, as
 *   before.
 */
import { readFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { writeFileAtomic } from '@adg/protocol/node'

/** The agent preset the app's sessions run when the dsh is shared (the plugin's patch declares it). */
export const AGENT_PRESET = 'mga'

const MAX_KEPT = 5000

export class OwnSessions {
  readonly #file: string | undefined
  readonly #ids = new Set<string>()
  readonly loaded: Promise<void>

  constructor(file: string | undefined) {
    this.#file = file
    this.loaded = this.#load()
  }

  has(sessionId: string): boolean {
    return this.#ids.has(sessionId)
  }

  async add(sessionId: string): Promise<void> {
    await this.loaded
    if (this.#ids.has(sessionId)) return
    this.#ids.add(sessionId)
    while (this.#ids.size > MAX_KEPT) this.#ids.delete(this.#ids.values().next().value!)
    if (this.#file === undefined) return
    mkdirSync(dirname(this.#file), { recursive: true })
    await writeFileAtomic(this.#file, `${JSON.stringify([...this.#ids])}\n`)
  }

  async #load(): Promise<void> {
    if (this.#file === undefined) return
    try {
      const saved = JSON.parse(await readFile(this.#file, 'utf8')) as unknown
      if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string') this.#ids.add(id)
    } catch {
      // none yet
    }
  }
}

/**
 * Registers something on an agent scope (or the whole host) and returns how
 * to take it back: `scope => scope.tools.register(tool)`.
 */
export type AgentPart = (scope: Context) => () => void

/** The parts waiting for the agent preset's scopes, and the scopes that hold them. */
export class AgentParts {
  /** Tools the parts registered: the app's own, as opposed to dsh's (role agents are narrowed among these). */
  readonly tools = new Set<string>()
  readonly #parts = new Map<number, { readonly label: string; readonly part: AgentPart }>()
  readonly #definitions = new Map<string, ToolDefinitionLike>()
  readonly #scopes = new Map<Context, Map<number, () => void>>()
  #next = 0
  readonly #log: { warn(message: string): void }

  constructor(log: { warn(message: string): void }) {
    this.#log = log
  }

  /** @returns the disposer taking the part out of every scope. */
  add(label: string, part: AgentPart): () => void {
    const id = this.#next++
    this.#parts.set(id, { label, part })
    for (const [scope, held] of this.#scopes) this.#apply(scope, held, id, label, part)
    return () => {
      if (!this.#parts.delete(id)) return
      for (const held of this.#scopes.values()) {
        held.get(id)?.()
        held.delete(id)
      }
    }
  }

  /** Register every part on a scope, and later ones as they come. @returns the disposer. */
  attach(scope: Context): () => void {
    const held = new Map<number, () => void>()
    this.#scopes.set(scope, held)
    for (const [id, { label, part }] of this.#parts) this.#apply(scope, held, id, label, part)
    return () => {
      this.#scopes.delete(scope)
      for (const dispose of held.values()) dispose()
      held.clear()
    }
  }

  /** An app tool as a part registered it, to run a call held for a lead (changes.ts). */
  definition(name: string): ToolDefinitionLike | undefined {
    return this.#definitions.get(name)
  }

  #apply(scope: Context, held: Map<number, () => void>, id: number, label: string, part: AgentPart): void {
    try {
      const before = toolNames(scope)
      held.set(id, part(scope))
      for (const name of toolNames(scope)) if (!before.has(name)) this.tools.add(name)
      for (const definition of toolDefinitions(scope)) if (!before.has(definition.name)) this.#definitions.set(definition.name, definition)
    } catch (error) {
      this.#log.warn(`${label} not registered for the app's agents: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** The slice of a dsh tool definition a held call is run with. */
export interface ToolDefinitionLike {
  readonly name: string
  execute(args: unknown, exec: never): Promise<unknown>
}

/** The tool definitions a scope sees, the same views as toolNames. */
function toolDefinitions(scope: Context): ToolDefinitionLike[] {
  const found: ToolDefinitionLike[] = []
  for (const key of [undefined, scope]) {
    try {
      found.push(...(scope.tools.definitions(key) as unknown as ToolDefinitionLike[]))
    } catch {
      // as toolNames
    }
  }
  return found
}

/** The tools a scope sees: the global view and, where the registry knows the scope, its own. */
function toolNames(scope: Context): Set<string> {
  const names = new Set<string>()
  for (const key of [undefined, scope]) {
    try {
      for (const schema of scope.tools.schemas(key)) names.add(schema.name)
    } catch {
      // no tools service here, or a scope the registry does not key
    }
  }
  return names
}
