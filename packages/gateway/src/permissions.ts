/**
 * What the agent may do without asking (设置 → 权限). `standard` (default):
 * each area of what the agent can do (protocol AGENT_AREAS) follows its own
 * setting, dsh's commands in its sandbox unless 「运行命令、改文件」 is allowed.
 * `full`: no sandbox, every approval answered "allow" at once, the area
 * settings set aside but kept. @adg/guard's two rules (a script's files only
 * with its grant, the app's own folders read-only) hold either way. The last
 * auto-allowed actions are kept so the user can see what happened. Saved in
 * `<dataDir>/permissions.json`.
 */
import { readFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@adg/protocol/node'
import { AGENT_AREAS, AreaPolicy, areaOf, type PermissionMode, type PermissionsState } from '@adg/protocol'

/**
 * The dsh permission presets the app's sessions run with (packages/bundle/cordis.patch.yml, row
 * `permission`): `open`, no sandbox, approvals answered here (full access, or 「运行命令、改文件」 allowed);
 * `sandboxed` otherwise — dsh's own commands only ask when they leave the sandbox.
 */
export const PRESET = { open: 'full-access', sandboxed: 'workspace-write' } as const

const KEEP_RECENT = 50

export class Permissions {
  readonly #file: string | undefined
  #mode: PermissionMode = 'standard'
  #since: number | undefined
  #areas: Record<string, AreaPolicy> = {}
  #recent: PermissionsState['recent'] = []

  constructor(file: string | undefined) {
    this.#file = file
  }

  get mode(): PermissionMode {
    return this.#mode
  }

  async load(): Promise<void> {
    if (this.#file === undefined) return
    try {
      const saved = JSON.parse(await readFile(this.#file, 'utf8')) as { mode?: unknown; since?: unknown; areas?: unknown }
      if (saved.mode === 'full') this.#mode = 'full'
      if (typeof saved.since === 'number') this.#since = saved.since
      for (const [id, policy] of Object.entries((saved.areas ?? {}) as Record<string, unknown>)) {
        const parsed = AreaPolicy.safeParse(policy)
        if (parsed.success && parsed.data !== 'default' && AGENT_AREAS.some(a => a.id === id)) this.#areas[id] = parsed.data
      }
    } catch {
      // first start: standard
    }
  }

  async set(mode: PermissionMode, now = Date.now()): Promise<void> {
    if (mode !== this.#mode) this.#since = now
    this.#mode = mode
    await this.#save()
  }

  /** @throws Error for an area that does not exist. */
  async setArea(id: string, policy: AreaPolicy): Promise<void> {
    if (!AGENT_AREAS.some(a => a.id === id)) throw new Error(`没有这个权限范围：${id}`)
    if (policy === 'default') delete this.#areas[id]
    else this.#areas[id] = policy
    await this.#save()
  }

  /** Whether dsh's own commands run in its sandbox: under 标准, unless 「运行命令、改文件」 is allowed. */
  get sandboxed(): boolean {
    return this.#mode !== 'full' && this.#areas['shell'] !== 'allow'
  }

  /**
   * The policy for a tool as it applies now: `allow` for everything under full access; under 标准 its
   * area's, `default` when the area keeps the default (or the tool is in none).
   */
  policyFor(toolName: string): AreaPolicy {
    if (this.#mode === 'full') return 'allow'
    const area = areaOf(toolName)
    return area === undefined ? 'default' : this.#areas[area.id] ?? 'default'
  }

  /**
   * The app's tools in areas set to 不允许 (under 标准): hidden from every agent, so none plans around
   * calling them. Not dsh's own (shell): their setting applies only when they ask for approval.
   */
  deniedTools(): string[] {
    if (this.#mode === 'full') return []
    return AGENT_AREAS.filter(area => area.approvalOnly !== true && this.#areas[area.id] === 'deny').flatMap(area => area.tools).sort()
  }

  async #save(): Promise<void> {
    if (this.#file === undefined) return
    mkdirSync(dirname(this.#file), { recursive: true })
    await writeFileAtomic(this.#file, `${JSON.stringify({ mode: this.#mode, since: this.#since, areas: this.#areas }, null, 2)}\n`)
  }

  /** An approval answered "allow" because of full access or an area set to allow. */
  allowed(entry: PermissionsState['recent'][number]): void {
    this.#recent.unshift(entry)
    this.#recent.length = Math.min(this.#recent.length, KEEP_RECENT)
  }

  state(): PermissionsState {
    return { mode: this.#mode, ...(this.#since === undefined ? {} : { since: this.#since }), areas: { ...this.#areas }, recent: [...this.#recent] }
  }
}
