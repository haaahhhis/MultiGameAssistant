import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { after } from 'node:test'
import { maskLog, maskSecrets } from '@adg/protocol'
import { aboutCapability } from '../src/about.ts'
import { ErrorLog } from '../src/error-log.ts'
import type { MethodContext } from '../src/registry.ts'

const made: string[] = []
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-errors-'))
  made.push(dir)
  return dir
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }) })

test('warnings and errors are kept in a file and are there after a restart; the same again soon after is only counted', () => {
  const dataDir = folder()
  const log = new ErrorLog({ dataDir })
  assert.equal(log.exporter.levels.default, 1, 'no info or debug lines')
  log.exporter.export({ ts: Date.UTC(2026, 11, 23), type: 'warn', name: 'adg-live', args: ['could not open %s', 'the window'] })
  const at = Date.now()
  for (let i = 0; i < 4; i++) {
    log.record('error', 'qqbot', 'connect ECONNREFUSED', at + i)
    log.record('warn', 'skills', 'ignored', at + i)
  }
  const written = () => readFileSync(join(dataDir, 'logs', 'errors.log'), 'utf8')
  assert.equal(written().split('ECONNREFUSED').length, 2, 'once, though something else came between')
  log.record('error', 'qqbot', 'connect ECONNREFUSED', at + 11 * 60_000)
  assert.match(written(), /ECONNREFUSED（之前又出现过 3 次）/)
  assert.match(log.text(), /同样的又出现了 3 次：warn skills ignored/)
  log.exporter.export({ ts: Date.now(), type: 'error', name: 'adg-gateway', args: [new Error('boom')] })
  const text = new ErrorLog({ dataDir, version: '2.3.6' }).text()
  assert.match(text, /版本：2\.3\.6/)
  assert.match(text, /2026-12-2\d \d\d:00:00 \[warn\] adg-live: could not open the window/)
  assert.match(text, /Error: boom\n\s+at /, 'with its stack')
})

test('the end of the service output is in it, whole lines, without tokens or colours', () => {
  const dataDir = folder()
  const outputFile = join(dataDir, 'dsh.log')
  writeFileSync(outputFile, `first line\n${'x'.repeat(250_000)}\n\u001b[31mred\u001b[0m\nadg gateway: http://127.0.0.1:3290/?token=abc123\n`)
  const text = new ErrorLog({ dataDir, outputFile }).text()
  assert.match(text, /完整日志/)
  assert.doesNotMatch(text, /first line|abc123|\u001b|x{10}/)
  assert.match(text, /\nred\nadg gateway: http:\/\/127\.0\.0\.1:3290\/\?token=\*\*\*/)
  assert.doesNotMatch(new ErrorLog({ dataDir, outputFile: join(dataDir, 'none.log') }).text(), /完整日志/)
})

test('without a folder, or with one that cannot be written, it still keeps them and never throws', () => {
  const inMemory = new ErrorLog({})
  inMemory.record('error', 'x', 'kept in memory')
  assert.match(inMemory.text(), /kept in memory/)
  assert.match(new ErrorLog({}).text(), /（没有记录到）/)
  const file = join(folder(), 'a-file')
  writeFileSync(file, '')
  const blocked = new ErrorLog({ dataDir: file })
  blocked.record('error', 'x', 'nowhere to write')
  assert.match(blocked.text(), /nowhere to write/)
})

test('a full file makes way for a new one', () => {
  const dataDir = folder()
  const log = new ErrorLog({ dataDir })
  log.record('error', 'x', 'old one')
  const file = join(dataDir, 'logs', 'errors.log')
  writeFileSync(file, 'y'.repeat(1_000_001))
  log.record('error', 'x', 'new one')
  assert.match(readFileSync(file, 'utf8'), /^\S+ \S+ \[error\] x: new one\n$/)
  assert.ok(existsSync(join(dataDir, 'logs', 'errors.old.log')))
})

test('an error nobody caught is written before the process ends, which it still does', () => {
  const dataDir = folder()
  const module = pathToFileURL(join(import.meta.dirname, '..', 'src', 'error-log.ts')).href
  const code = `const { ErrorLog } = await import(${JSON.stringify(module)}); new ErrorLog({ dataDir: ${JSON.stringify(dataDir)} }).watchProcess(); setTimeout(() => { throw new Error('nobody caught this') }, 1)`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: import.meta.dirname })
  assert.notEqual(run.status, 0)
  assert.match(readFileSync(join(dataDir, 'logs', 'errors.log'), 'utf8'), /\[fatal\] uncaughtException: Error: nobody caught this/)
})

test('keys in the forms logs have them, and account names in paths, are taken out', () => {
  const secret = 'Zx81kQ0vT5'
  for (const line of [
    `{"apiKey":"${secret}","model":"qwen"}`, `{ apiKey: '${secret}', model: 'qwen' }`, `"x-api-key": "${secret}"`, `Authorization: Bearer ${secret}`,
    `headers: { authorization: 'Bearer ${secret}' }`, `https://user:${secret}@relay.example/v1`, `https://x.example/v1beta?key=${secret}&alt=sse`,
    `Incorrect API key provided: ${secret}.`, `ws://127.0.0.1:3290/rpc?token=${secret}`, `DASHSCOPE_API_KEY=${secret}`, `密码是 ${secret}`,
    `0123456789abcdef0123456789abcdef.${secret}`, `sk-${secret}${secret}`,
  ]) assert.doesNotMatch(maskLog(line), new RegExp(secret), line)
  assert.equal(maskLog('at C:\\Users\\John Smith\\AppData\\Local\\x.js:3:1'), 'at C:\\Users\\…\\AppData\\Local\\x.js:3:1')
  assert.equal(maskLog('file:///C:/Users/me/a.js and "C:\\\\Users\\\\me\\\\b"'), 'file:///C:/Users/…/a.js and "C:\\\\Users\\\\…\\\\b"')
  assert.equal(maskLog('home C:/Users/me/AppData/Local/Temp/work/795788427442/Home'), 'home C:/Users/…/AppData/Local/Temp/work/795788427442/Home', 'a long path is not a key')
  assert.equal(maskLog('C:/keys/aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW/x, aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW'), 'C:/keys/***/x, ***')
  const plain = 'TypeError: Cannot read properties of undefined (reading \'kind\')\n    at ChatView (http://localhost:5173/src/plugins/chat/ChatView.tsx:45:17)'
  assert.equal(maskLog(plain), plain, 'an ordinary error stays whole')
  assert.equal(maskSecrets('commit 0d3fa795cbeb3c7dc2705cf57eaae57203e72ba1'), 'commit 0d3fa795cbeb3c7dc2705cf57eaae57203e72ba1')
})

test('about/errorLog answers the service\'s part', async () => {
  const method = aboutCapability({ errorLog: () => 'the log' }).methods['about/errorLog']!
  assert.deepEqual(await method({}, { signal: new AbortController().signal } as MethodContext), { text: 'the log' })
})
