/**
 * @adg/gateway/tool-registry-ptc — the root tool registry of the preset the app's sub-agents run
 * (`ptc`): dsh's `run_code`, whose programs neither see nor can call what the gateway hides from the
 * agent. See tool-registry.ts.
 */
import type { Context } from '@deepseek-ai/cordis'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import type {} from './index.ts'
import { visibleTo } from './tool-registry.ts'

export const name = 'adg-tool-registry-ptc'
export const inject = ['tools', 'systemPrompt', 'ptcRuntime', 'adgGateway']

/** The program tool's name, dsh's own (it is reserved there). */
const RUN_CODE = 'run_code'

export function apply(ctx: Context): void {
  const gateway = ctx.adgGateway
  class Root extends PtcToolRegistry {
    /** What programs can call comes in here (`tools.setRoot`), so the declarations in the prompt leave the hidden ones out too. */
    override include(source: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
      return super.include(visibleTo((agent, tool) => gateway.hidesTool(agent, tool), source))
    }
  }
  new Root(ctx, { name: RUN_CODE, host: 'bound' }).mountRoot()
}
