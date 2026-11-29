import { strict as assert } from 'node:assert'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseManifest } from '../src/parse.ts'
import { patternIssues } from '../src/patterns.ts'

const PACK = (rules: string, rest = '') => parseManifest(`
id: bluedaily
name: BlueDaily
launch:
  exe: runtime/node.exe
  args: [bluedaily.mjs]
tasks:
  - { id: daily, title: 日常, args: [daily] }
logs:
  sources:
    - stdout: true
  rules:
${rules}
${rest}`, 'bluedaily/adg.script.yaml')

test('what a model wrote for an unknown script on 2026-11-29 is caught: every line an error, no line a 日常, stop on a retry', () => {
  // Single-quoted YAML, backslashes doubled as if it were a JSON string.
  const issues = patternIssues(PACK(String.raw`    - { match: '全部任务完成', level: done }
    - { match: '\\| ERROR \\|', level: error, tag: task-error }
    - { match: '\\| WARNING \\|', level: warning, tag: recognize-retry }`, String.raw`recovery:
  - { on: recognize-retry, do: stop }
routines:
  - { id: cafe, name: 咖啡厅, period: daily, log: '\\[咖啡厅\\] 完成' }`))
  assert.equal(issues.length, 4, issues.join('\n'))
  assert.match(issues[0]!, /logs\.rules\[1\]\.match.*会匹配每一行/)
  assert.match(issues[1]!, /logs\.rules\[2\]\.match.*会匹配每一行/)
  assert.match(issues[2]!, /routines\[0\]（咖啡厅）\.log.*反斜杠写了两次/)
  assert.match(issues[3]!, /recovery\[0\].*recognize-retry.*stop/)
})

test('the same pack written right has no issues', () => {
  const pack = PACK(String.raw`    - { match: '全部任务完成', level: done }
    - { match: '\| ERROR \|', level: error, tag: task-error }
    - { match: '\| WARNING \|', level: warning, tag: recognize-retry }`, String.raw`recovery:
  - { on: task-error, do: restart }
routines:
  - { id: cafe, name: 咖啡厅, period: daily, log: ['\[咖啡厅\] 完成', '咖啡厅.*已完成'] }`)
  assert.deepEqual(patternIssues(pack), [])
  // And it finds what the script prints.
  assert.ok(new RegExp(pack.logs!.rules[1]!.match).test('2026-11-28 21:07:02 | ERROR | [悬赏通缉] 识别关卡超时 3 次，放弃'))
  assert.ok(!new RegExp(pack.logs!.rules[1]!.match).test('2026-11-29 17:53:19 | INFO | BlueDaily 1.4.2 开始：daily'))
  assert.ok(new RegExp((pack.routines[0]!.log as string[])[0]!).test('2026-11-29 17:53:20 | INFO | [咖啡厅] 完成'))
})

test('the official packs pass', async () => {
  const root = join(import.meta.dirname, '..', '..', 'packs', 'packs')
  for (const id of await readdir(root)) {
    const pack = parseManifest(await readFile(join(root, id, 'adg.script.yaml'), 'utf8'), `${id}/adg.script.yaml`)
    assert.deepEqual(patternIssues(pack), [], id)
  }
})
