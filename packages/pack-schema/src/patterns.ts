import type { ScriptManifest } from './manifest.ts'
import { routineLogs } from './routine.ts'

/**
 * Mistakes in a pack's log patterns that its schema lets through, found when
 * one is saved (pack_propose). Seen in real runs with a model writing a pack:
 * - `'\\| ERROR \\|'` in single-quoted YAML is the regex `\\| ERROR \\|` — a
 *   backslash, or " ERROR \", or nothing: it matches every line, so every line
 *   counted as an error, and `'\\[咖啡厅\\] 完成'` matched none;
 * - a warning the script retries itself (its README says so) wired to `stop`,
 *   which ends runs that would have finished.
 */
export function patternIssues(manifest: Pick<ScriptManifest, 'logs' | 'routines' | 'recovery'>): string[] {
  const issues: string[] = []
  const check = (where: string, pattern: string) => {
    let re: RegExp
    try { re = new RegExp(pattern) } catch { return }
    if (re.test('')) issues.push(`${where} 的「${pattern}」会匹配每一行（「|」两边有一边是空的？）`)
    else if (/\\\\[[\]().|*+?{}]/.test(pattern)) issues.push(`${where} 的「${pattern}」里反斜杠写了两次：单引号 YAML 里 \\[ 就是正则的 \\[，写成 \\\\[ 会去找一个反斜杠，日志里那一行就对不上了`)
  }
  manifest.logs?.rules.forEach((rule, i) => check(`logs.rules[${i}].match`, rule.match))
  manifest.routines?.forEach((routine, i) => { for (const p of routineLogs(routine)) check(`routines[${i}]（${routine.name}）.log`, p) })
  const warnings = new Set((manifest.logs?.rules ?? []).filter(r => r.level === 'warning' && r.tag !== undefined).map(r => r.tag!))
  const errors = new Set((manifest.logs?.rules ?? []).filter(r => r.level === 'error' && r.tag !== undefined).map(r => r.tag!))
  for (const [i, r] of (manifest.recovery ?? []).entries()) {
    if ((r.do === 'stop' || r.do === 'restart') && warnings.has(r.on) && !errors.has(r.on)) {
      issues.push(`recovery[${i}] 在警告「${r.on}」上 ${r.do}：警告多半是脚本自己会重试的情况，${r.do === 'stop' ? '停掉' : '重跑'}会打断本来能跑完的任务；只给确定跑不下去的错误（level: error）写，或者去掉这条`)
    }
  }
  return issues
}
