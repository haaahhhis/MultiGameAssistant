/**
 * `usage@1`: how many tokens each agent used, and when (设置 → 用量), read
 * from the conversations' trajectories: every model call a session logged —
 * its replies, failed attempts that still reported usage, compaction
 * summaries — with the service and model that answered it. A sub-agent's
 * calls count for the agent that opened it (`sub`). The live mode
 * (`live-mode@1`) has no conversation: its calls are written down as they
 * happen, and are rows of `LIVE_MODE_USAGE`. Costs come from the
 * prices set here per model (per million tokens) and are worked out where
 * they are shown. Served by the gateway.
 */
import { z } from 'zod'

export const USAGE_CAPABILITY = 'usage'

/** Who the live mode's rows are of; no agent has such an id. */
export const LIVE_MODE_USAGE = '#live-mode'

/** One hour of one agent's calls to one model: its own conversation's, or its sub-agents' (`sub`). */
export const UsageRow = z.object({
  /** The hour's start, epoch ms. */
  hour: z.number(),
  agent: z.string(),
  sub: z.boolean(),
  provider: z.string(),
  model: z.string(),
  calls: z.number(),
  /** Input tokens not read from the cache (dsh-llm TokenUsage: billed input = input + cacheRead + cacheWrite). */
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  /** Part of `output`, when the service says. */
  reasoning: z.number(),
})
export type UsageRow = z.infer<typeof UsageRow>

export const UsageReport = z.object({
  since: z.number(),
  until: z.number(),
  rows: z.array(UsageRow),
  /** The agents, as the user calls them; and the live mode, when it was used in the stretch. */
  agents: z.array(z.object({ id: z.string(), name: z.string() })),
  /** Conversations read for this stretch. */
  sessions: z.number(),
  /** Conversations still being read (the first report reads them all): ask again shortly. */
  pending: z.number(),
  /** Model calls in the stretch that reported no usage: not counted. */
  missing: z.number(),
})
export type UsageReport = z.infer<typeof UsageReport>

/** What a model costs, per million tokens; the cache prices default to the input price. */
export const ModelPrice = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
})
export type ModelPrice = z.infer<typeof ModelPrice>

export const UsagePrices = z.object({
  /** What the prices are in: ¥, $… */
  currency: z.string().max(8),
  /** By `provider/model`. */
  models: z.record(z.string(), ModelPrice),
})
export type UsagePrices = z.infer<typeof UsagePrices>

/** The key a model's price is kept under. */
export const priceKey = (provider: string, model: string) => `${provider}/${model}`

/** What some tokens cost at a price (per million). */
export function costOf(tokens: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>, price: ModelPrice): number {
  return (tokens.input * price.input + tokens.output * price.output
    + tokens.cacheRead * (price.cacheRead ?? price.input) + tokens.cacheWrite * (price.cacheWrite ?? price.input)) / 1_000_000
}

export const UsageRequests = {
  /** Usage in `[since, until)` (until: now), by hour, agent and model. */
  'usage/report': {
    capability: USAGE_CAPABILITY,
    params: z.object({ since: z.number(), until: z.number().optional() }),
    result: UsageReport,
  },
  'usage/prices': {
    capability: USAGE_CAPABILITY,
    params: z.object({}),
    result: UsagePrices,
  },
  'usage/prices/set': {
    capability: USAGE_CAPABILITY,
    params: UsagePrices,
    result: UsagePrices,
  },
} as const
