/**
 * @adg/gateway/tool-registry — the root tool registry of the app's `standard` agent preset: dsh's
 * native one, without what the gateway hides from an agent (`hidesTool`: its role, 设置 → 权限).
 *
 * dsh's `tools.restrict` leaves alone the tools on an agent's own scope, and dsh puts some there
 * itself: `subagent`, and computer use (`cua_run_code`), which it gives every agent. Filtered here,
 * they are neither offered nor callable. `tool-registry-ptc` is the same for the preset sub-agents run.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type {} from './index.ts'

export const name = 'adg-tool-registry'
export const inject = ['tools', 'adgGateway']

type Entries = Pick<ToolRegistry, 'get' | 'getAll'>

/** `source` as each agent of the app may see it. */
export function visibleTo(hides: (agent: unknown, tool: string) => boolean, source: Entries): Entries {
  return {
    get: (tool, scope) => (hides(scope, tool) ? undefined : source.get(tool, scope)),
    getAll: scope => source.getAll(scope).filter(tool => !hides(scope, tool.name)),
  }
}

export function apply(ctx: Context): void {
  const gateway = ctx.adgGateway
  const root = new NativeToolRegistry()
  const shown = visibleTo((agent, tool) => gateway.hidesTool(agent, tool), root)
  ctx.tools.setRoot({
    register: tool => root.register(tool),
    include: source => root.include(source),
    get: (tool, scope) => shown.get(tool, scope),
    getAll: scope => shown.getAll(scope),
  })
}
