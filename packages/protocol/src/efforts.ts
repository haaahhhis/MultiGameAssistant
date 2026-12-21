/**
 * Thinking levels (思考强度) a model route offers: OpenAI's `reasoning_effort`
 * levels under dsh's names. `off` sends no level at all, which for OpenAI's
 * GPT-5.1 and later means `none` and for DeepSeek means no thinking; `max`
 * is dsh's own top level, kept when a route declares it but not offered.
 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

/** Every level dsh knows, least to most thinking. */
const ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Levels in words; an unknown id shows as it is. */
export const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '不思考', none: '不思考', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最大',
}

/** Levels least to most thinking, unknown ones last. */
export function sortEfforts(efforts: readonly string[]): string[] {
  const rank = (e: string) => (ORDER.includes(e) ? ORDER.indexOf(e) : ORDER.length)
  return [...new Set(efforts)].sort((a, b) => rank(a) - rank(b))
}

/**
 * The levels a model offers when its 「思考」 switch is turned on: what
 * OpenAI documents for its own models (o-series low to high; GPT-5 minimal
 * to high; GPT-5.1 none to high; GPT-5.1-Codex-Max and GPT-5.2 on add
 * xhigh), every level for any other model. The person can take off a level
 * the model refuses.
 */
export function defaultEfforts(modelId: string): string[] {
  const name = (modelId.toLowerCase().split('/').pop() ?? '').trim()
  if (/^o\d/.test(name)) return ['low', 'medium', 'high']
  const gpt = /^gpt-(\d+)(?:\.(\d+))?/.exec(name)
  if (gpt !== null && Number(gpt[1]) >= 5) {
    const major = Number(gpt[1])
    const minor = gpt[2] === undefined ? 0 : Number(gpt[2])
    if (major === 5 && minor === 0) return name.includes('codex') ? ['low', 'medium', 'high'] : ['minimal', 'low', 'medium', 'high']
    if (major === 5 && minor === 1 && !name.includes('codex-max')) return ['off', 'low', 'medium', 'high']
    return ['off', 'low', 'medium', 'high', 'xhigh']
  }
  return [...THINKING_LEVELS]
}
