/**
 * `compaction@1`: when dsh compacts a long conversation by itself. Compacting
 * replaces the older part with a summary the model writes, so the agent loses
 * its details; automatically it happens when the conversation fills
 * `threshold`% of the model's context window. Read when the agent service
 * starts (packages/bundle/cordis.patch.yml, row preset-standard): a change
 * applies after a restart, until then `applied` differs from `settings`.
 * Compacting by hand (session/compact) works either way.
 *
 * Low-context mode (`lowContext`) keeps the last 12 hours in the context: what
 * is older is compacted into the summary, and only once the agent's task is
 * over (its turn ends with nothing of it still going: no sub-agent, no
 * hand-off waiting for an answer). Never in the middle of a task, so the
 * model provider's prompt cache keeps working there. The exception is a turn
 * that starts after the conversation was quiet for over 4 hours: everything
 * before its first message is compacted first, so it starts from the summary.
 * When a task is over, long tool results are also trimmed to their head and
 * tail. Only what was compacted
 * leaves the agent's context; the agent reads it back with history_search /
 * history_read. It is read each time, so it applies at once.
 *
 * Archiving (`archiveDays`, only with low-context mode on): each stretch that
 * ages out is summarized once, on its own, instead of being folded into one
 * rolling summary; a summary whose conversation is older than that many days
 * then leaves the context too, replaced by a one-line pointer, and is kept in
 * `<dataDir>/summaries.jsonl`, where history_search finds it. Off (null): the
 * one rolling summary stays, as before.
 *
 * `ptcSubagents` (in the same file, for the same reason: what the agents cost)
 * starts sub-agents under dsh's ptc preset, read when the service starts.
 *
 * `available` in the answers: whether dsh's compaction runs in the app's
 * agents at all. False when another plugin of the same dsh took it over
 * (billion-context switches it off in every preset): these settings then do
 * nothing, and neither does session/compact.
 *
 * `summarizer` picks the model that writes the summaries (null: the
 * conversation's own), read when the service starts as well.
 */
import { z } from 'zod'

export const COMPACTION_CAPABILITY = 'compaction'

/** dsh's own default (dsh-compaction-basic). */
export const DEFAULT_COMPACTION_THRESHOLD = 80
/** Low: the system prompt and tools alone may come near it, and it compacts almost every step. */
export const MIN_COMPACTION_THRESHOLD = 5
/** dsh still keeps room for the reply: 100% compacts just before the context is full. */
export const MAX_COMPACTION_THRESHOLD = 100
/** Below this, compacting often: the settings page says so. */
export const LOW_COMPACTION_THRESHOLD = 30

/** Low-context mode: what is more recent than this stays word for word. */
export const LOW_CONTEXT_WINDOW_MS = 12 * 60 * 60_000

export const MIN_ARCHIVE_DAYS = 1
export const MAX_ARCHIVE_DAYS = 365
/** What the settings page offers. */
export const ARCHIVE_DAYS_CHOICES = [3, 7, 14, 30] as const
/** How the pointer that replaces archived summaries begins: what tells it from a summary. */
export const ARCHIVE_MARK = '（已归档）'

export const CompactionSettings = z.object({
  /** Compact by itself when the conversation is long; off: a too-long conversation fails until compacted by hand. */
  auto: z.boolean(),
  /** How full the context window gets before compacting, in percent. */
  threshold: z.number().int().min(MIN_COMPACTION_THRESHOLD).max(MAX_COMPACTION_THRESHOLD),
  /** Low-context mode: keep only the last 12 hours and the summary in the context. */
  lowContext: z.boolean(),
  /** With low-context mode: summaries of conversation older than this many days leave the context too; null: they stay. */
  archiveDays: z.number().int().min(MIN_ARCHIVE_DAYS).max(MAX_ARCHIVE_DAYS).nullable().default(null),
  /**
   * Sub-agents call their tools from a program (dsh's ptc preset, run_code): only what the program returns or
   * prints enters their conversation, so polling a run or reading a long log costs a few lines, not every result
   * at every step. Off: they run the standard preset, one tool call per step. Read when the agent service starts.
   */
  ptcSubagents: z.boolean().default(true),
  /**
   * The model that writes every summary (automatic, by hand, low-context mode); null: the model the conversation
   * is using (dsh's own choice). Another model reads the span without the conversation's prompt cache, and needs a
   * context window that holds it. `maxTokens`: the most the summary may be, the model's own output limit when its
   * route declares one (the host fills it in). Read when the agent service starts.
   */
  summarizer: z.object({
    provider: z.string().min(1).max(200),
    model: z.string().min(1).max(200),
    maxTokens: z.number().int().positive().optional(),
  }).nullable().default(null),
})
export type CompactionSettings = z.infer<typeof CompactionSettings>
/** What dsh asks a summary to fit in when nothing says less (dsh-compaction-basic's own default). */
export const SUMMARY_MAX_TOKENS = 65536

const State = z.object({ settings: CompactionSettings, applied: CompactionSettings, available: z.boolean() })

export const CompactionRequests = {
  'compaction/get': {
    capability: COMPACTION_CAPABILITY,
    params: z.object({}),
    result: State,
  },
  'compaction/set': {
    capability: COMPACTION_CAPABILITY,
    params: z.object({ settings: CompactionSettings }),
    result: State,
  },
} as const
