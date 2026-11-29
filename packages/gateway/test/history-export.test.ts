import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { freshFolder, historyExportTool, parseWhen, type ExportPart } from '../src/history-export.ts'
import { maskSecrets } from '../src/memory.ts'

const at = (h: number, m: number) => new Date(2026, 10, 29, h, m).getTime()
const NOW = at(15, 55)

test('times are read as the user writes them, in this machine’s zone', () => {
  assert.equal(parseWhen('2026-11-29 15:00', NOW), at(15, 0))
  assert.equal(parseWhen('2026/11/29 15:00', NOW), at(15, 0))
  assert.equal(parseWhen('15:00', NOW), at(15, 0), 'today')
  assert.equal(parseWhen('今天的 15:00', NOW), at(15, 0), 'as the model passed it on in the replay')
  assert.equal(parseWhen('今天15：00', NOW), at(15, 0))
  assert.equal(parseWhen('昨天 23:30', NOW), new Date(2026, 10, 28, 23, 30).getTime())
  assert.equal(parseWhen('2026-11-29T07:00:00Z', NOW), Date.UTC(2026, 10, 29, 7, 0))
  assert.throws(() => parseWhen('下午三点', NOW), /看不懂/)
})

test('secrets are masked, ids and hashes are not', () => {
  assert.equal(maskSecrets('密码是 hunter22，验证码：123456'), '密码是 ***，验证码：***')
  assert.equal(maskSecrets('key sk-abcdefghijklmnop1234 end'), 'key *** end')
  assert.equal(maskSecrets('token=ghp_abcdefghijklmnopqrstuvwxyz'), 'token=***')
  assert.equal(maskSecrets('aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA'), '***', 'a long random-looking string')
  const kept = 'session-2086e55a-6949-4ec7-911d-0a6af2802d5d 9db616145371ffe9a1b2c3d4e5f60718293a4b5c'
  assert.equal(maskSecrets(kept), kept)
})

test('an export never writes over another', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adg-export-'))
  assert.equal(await freshFolder(join(root, '15点后')), join(root, '15点后'))
  writeFileSync(join(root, '15点后', 'x.md'), 'x')
  assert.equal(await freshFolder(join(root, '15点后')), join(root, '15点后-2'))
  mkdirSync(join(root, 'empty'))
  assert.equal(await freshFolder(join(root, 'empty')), join(root, 'empty'), 'an empty folder is used as it is')
})

test('history_export: the stretch asked for, what the user saw, the parts’ records, in one call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adg-export-'))
  const user = (seq: number, time: number, text: string, kind = 'user', human = true) => ({ type: 'user/message', seq, time, origin: { kind, human }, content: [{ type: 'text', text }] })
  const agent = (seq: number, time: number, text: string) => ({ type: 'assistant/message', seq, time, content: [{ type: 'text', text }] })
  const events = [
    user(1, at(14, 30), '上午的事'),
    agent(2, at(15, 31), 'MAA 优化好了'),
    user(3, at(15, 31), '（「脚本」交回了…）', 'adg-handoff', false),
    user(4, at(15, 36), '<system-reminder>skills</system-reminder>', 'skill-catalog', false),
    user(5, at(15, 43), '帮我导出，密码是 hunter22'),
    { ...user(6, at(15, 44), '（压缩摘要）'), replacesHistory: true },
    agent(7, at(15, 44), '已开始导出'),
  ]
  const written: Array<{ since: number; until: number; dir: string }> = []
  const runs: ExportPart = {
    name: 'runs', title: '脚本运行日志',
    async write(range, dir, { mask }) {
      written.push({ ...range, dir })
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'run.log'), mask('token=ghp_abcdefghijklmnopqrstuvwxyz'))
      return { files: 1, summary: '1 次运行（三月七）' }
    },
  }
  const tool = historyExportTool({
    agentOf: id => (id === 's1' ? 'main' : undefined),
    nameOf: id => (id === 'main' ? '助手' : id),
    sessions: async () => [{ id: 's1', title: null }],
    read: async () => events as never,
    parts: () => [runs],
    now: () => NOW,
  })
  const exec = { agent: { session: { id: 's1' } }, signal: new AbortController().signal } as never
  const target = join(root, '15点后')
  const out = await tool.execute({ path: target, since: '2026-11-29 15:00' }, exec) as unknown as { folder: string; chat: { user: number; agent: number }; files: string[] }
  assert.equal(out.folder, target)
  assert.deepEqual(out.chat, { user: 1, agent: 2 })
  const chat = readFileSync(join(target, '聊天记录.md'), 'utf8')
  assert.ok(chat.includes('MAA 优化好了') && chat.includes('已开始导出') && chat.includes('### 助手 · 2026-11-29 15:44'), chat)
  assert.ok(!chat.includes('上午的事'), 'before the stretch')
  assert.ok(!chat.includes('交回了') && !chat.includes('skills') && !chat.includes('压缩摘要'), 'the app’s messages, the harness’s notes and summaries left out')
  assert.ok(chat.includes('密码是 ***') && !chat.includes('hunter22'), 'masked')
  assert.deepEqual(written.map(w => [w.since, w.until, w.dir]), [[at(15, 0), NOW, join(target, 'runs')]])
  assert.equal(readFileSync(join(target, 'runs', 'run.log'), 'utf8'), 'token=***', 'the parts mask too')
  const readme = readFileSync(join(target, 'README.md'), 'utf8')
  assert.ok(readme.includes('用户 1 条，助手 2 条') && readme.includes('脚本运行日志：1 次运行（三月七）（runs/，1 个文件）'), readme)

  const again = await tool.execute({ path: target, since: '15:00', with_agents: true, parts: [] }, exec) as unknown as { folder: string; chat: { app: number } }
  assert.equal(again.folder, `${target}-2`, 'the first export stays')
  assert.equal(again.chat.app, 1)
  assert.deepEqual(readdirSync(again.folder).sort(), ['README.md', '聊天记录.md'], 'parts: [] is the chat alone')
  await assert.rejects(tool.execute({ path: 'relative', since: '15:00' }, exec), /完整路径/)
  await assert.rejects(tool.execute({ path: target, since: '15:00', parts: ['pools'] }, exec), /没有这些记录/)
  await assert.rejects(tool.execute({ path: target, since: '15:00', session_id: 'someone-else' }, exec), /只能导出你自己的对话/)
})
