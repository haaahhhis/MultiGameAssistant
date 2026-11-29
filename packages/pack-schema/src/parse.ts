import { parse as parseYaml, YAMLParseError } from 'yaml'
import { Guide, Launch, LogRule, Logs, ScriptManifest, Task } from './manifest.ts'
import { ScriptRoutine } from './routine.ts'

/** A manifest that failed to load, with every problem named by its path. */
export class PackError extends Error {
  readonly file: string
  readonly issues: readonly string[]

  constructor(file: string, issues: readonly string[]) {
    super(`${file}: ${issues.join('; ')}`)
    this.name = 'PackError'
    this.file = file
    this.issues = issues
  }
}

/**
 * Parse and validate `adg.script.yaml` text.
 * @param file - used in error messages only.
 * @throws PackError for YAML syntax errors and schema violations.
 */
export function parseManifest(text: string, file = 'adg.script.yaml'): ScriptManifest {
  let raw: unknown
  try {
    raw = parseYaml(text, { prettyErrors: true, maxAliasCount: 100 })
  } catch (error) {
    throw new PackError(file, [error instanceof YAMLParseError ? error.message.split('\n')[0]! : String(error)])
  }
  const parsed = ScriptManifest.safeParse(raw)
  if (!parsed.success) {
    throw new PackError(file, parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`))
  }
  return parsed.data
}

/**
 * Keys in `adg.script.yaml` text that the schema does not know, which parsing
 * drops without a word (a `troubleshooting:` at the top instead of under
 * `guide:` leaves the 脚本 page's 常见问题 empty): where each is, e.g.
 * `troubleshooting`, `guide.faq`, `tasks[2].timeout`. Unreadable YAML: none
 * (parseManifest says what is wrong with it).
 */
export function strayKeys(text: string): string[] {
  let raw: unknown
  try { raw = parseYaml(text, { maxAliasCount: 100 }) } catch { return [] }
  const out: string[] = []
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  const check = (value: unknown, shape: Record<string, unknown>, where: string) => {
    if (!isObject(value)) return
    for (const key of Object.keys(value)) if (!(key in shape)) out.push(where === '' ? key : `${where}.${key}`)
  }
  const each = (value: unknown, shape: Record<string, unknown>, where: string) => {
    if (Array.isArray(value)) value.forEach((item, i) => check(item, shape, `${where}[${i}]`))
  }
  check(raw, ScriptManifest.shape, '')
  if (!isObject(raw)) return out
  check(raw['guide'], Guide.shape, 'guide')
  check(raw['launch'], Launch.shape, 'launch')
  check(raw['logs'], Logs.shape, 'logs')
  if (isObject(raw['logs'])) each(raw['logs']['rules'], LogRule.shape, 'logs.rules')
  each(raw['tasks'], Task.shape, 'tasks')
  each(raw['routines'], ScriptRoutine.shape, 'routines')
  return out
}
