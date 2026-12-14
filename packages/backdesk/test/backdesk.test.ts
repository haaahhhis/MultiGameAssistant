import { strict as assert } from 'node:assert'
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { compileCSharp, decodePng, encodePng, WIN_CSHARP } from '@adg/intervene'
import { commandLine, quoteArg } from '../src/args.ts'
import { disconnectText, toCheck, unsupported, type RawCheck } from '../src/backdesk.ts'
import { BACKDESK_CS, BACKDESK_REFERENCES, BUILD_PLACEHOLDER } from '../src/native.ts'
import { RemoteChild } from '../src/remote-child.ts'
import { changedPixels, difference, hasContent } from '../src/selftest.ts'

const RAW: RawCheck = {
  edition: 'Professional', product: 'Windows 11 Pro', build: '22631.4317', version: '23H2', home: false, session: 1, remoteSession: false, elevated: false, integrity: 'medium',
  account: 'PC\\me', childSessionsApi: true, childSessionsEnabled: true, childSession: null, denyConnections: 1, denyConnectionsPolicy: null,
  hardwareGraphics: 1, suppressWhenMinimized: 2, limitBlankPasswordUse: 1, passwordLess: null, serviceDll: '%SystemRoot%\\System32\\termsrv.dll',
  termsrvNative: true, termService: 'Running', adapters: ['NVIDIA GeForce RTX 4060'], savedPassword: false, build_id: 'x',
}

test('the PC check in words, and what makes it unusable', () => {
  const check = toCheck(RAW)
  assert.equal(check.os, 'Windows 11 Pro 22631.4317（23H2）')
  assert.equal(check.connectionsDenied, true)
  assert.equal(check.drawsMinimized, true)
  assert.equal(check.hardwareGraphics, true)
  assert.equal(unsupported(check), undefined)
  assert.match(unsupported(toCheck({ ...RAW, home: true })) ?? '', /家庭版/)
  assert.match(unsupported(toCheck({ ...RAW, childSessionsApi: false })) ?? '', /1803/)
  assert.match(unsupported(toCheck({ ...RAW, integrity: 'low' })) ?? '', /低完整性/)
})

test('a failed sign-in says why, and that a refused saved password was deleted', () => {
  assert.equal(disconnectText({ event: 'rdp', state: 'disconnected', reason: 2055, signIn: 'Windows 说密码不对', passwordForgotten: true }),
    '登录后台桌面被 Windows 拒绝：Windows 说密码不对。保存的密码已删除，请在「设置 → 后台桌面」重新保存')
  assert.equal(disconnectText({ event: 'rdp', state: 'disconnected', reason: 516, extended: 0, text: 'Remote Desktop can\'t connect.' }),
    '后台桌面的连接断开了：Remote Desktop can\'t connect.（代码 516 / 0）')
})

test('arguments reach a program in the background desktop as spawn would pass them', { skip: process.platform !== 'win32' }, async () => {
  const args = ['plain', 'two words', '', 'quote"inside', 'trailing\\', 'C:\\path with space\\', 'a\\\\"b', '任务 中文', '\\\\server\\share']
  assert.equal(quoteArg('plain'), 'plain')
  assert.equal(quoteArg(''), '""')
  assert.equal(quoteArg('two words'), '"two words"')
  // What Windows gives the program back from our command line (as the helper starts it).
  const line = commandLine(['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args])
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [line], { windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'inherit'] })
    let text = ''
    child.stdout.on('data', chunk => { text += String(chunk) })
    child.once('exit', () => resolve(text))
    child.once('error', reject)
  })
  assert.deepEqual(JSON.parse(out), args)
  assert.equal(commandLine(['/d', '/c', '"a b"'], true), '/d /c "a b"')
})

test('a program in the background desktop as a child process: output, then exit; kill asks the helper', async () => {
  const killed: number[] = []
  const child = new RemoteChild(async pid => { killed.push(pid) })
  const events: string[] = []
  let out = ''
  child.stdout.on('data', chunk => { out += String(chunk) })
  child.once('spawn', () => events.push('spawn'))
  child.once('exit', code => events.push(`exit ${code}`))
  assert.equal(child.kill(), false, 'nothing to kill before it started')
  child.started(42)
  child.output('stdout', Buffer.from('hello\r\n'))
  assert.equal(child.kill(), true)
  assert.deepEqual(killed, [42])
  child.exited(3)
  child.output('stdout', Buffer.from('late'))
  child.exited(4)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['spawn', 'exit 3'])
  assert.equal(child.exitCode, 3)
  assert.equal(out, 'hello\r\n')

  const lost = new RemoteChild(async () => {})
  lost.started(1)
  lost.exited(null)
  assert.equal(lost.exitCode, -1, 'a program nothing more is known of no longer counts as running')
})

test('screenshots: a flat one has nothing on it; a change is measured in changed pixels', () => {
  const raster = (fill: (x: number, y: number) => number) => {
    const data = Buffer.alloc(40 * 30 * 4)
    for (let y = 0; y < 30; y++) for (let x = 0; x < 40; x++) data.writeUInt32BE(fill(x, y), (y * 40 + x) * 4)
    return encodePng({ width: 40, height: 30, data })
  }
  const black = raster(() => 0x000000ff)
  const text = raster((x, y) => (y > 10 && y < 14 && x % 3 === 0 ? 0x000000ff : 0xffffffff))
  const more = raster((x, y) => ((y > 10 && y < 14 && x % 3 === 0) || (y > 20 && y < 23) ? 0x000000ff : 0xffffffff))
  assert.equal(hasContent(black), false)
  assert.equal(hasContent(text), true)
  assert.equal(difference(text, text), 0)
  assert.ok(difference(text, more) > 0.05)
  // Two whole rows more are dark: 2 × 40 pixels, however big the picture (typing is judged by pixels, not share).
  assert.equal(changedPixels(text, more), 80)
  assert.equal(changedPixels(text, text), 0)
  assert.equal(changedPixels(text, encodePng({ width: 4, height: 4, data: Buffer.alloc(64) })), Infinity)
})

test('the helper compiles; checks the PC; answers in this session: hello, programs with their output and exit code, bad keys', { skip: process.platform !== 'win32', timeout: 240_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-bd-'))
  const exe = await compileCSharp({ sources: [WIN_CSHARP, BACKDESK_CS.replace(BUILD_PLACEHOLDER, 'testbuild')], target: 'winexe', references: BACKDESK_REFERENCES, dir, name: 'AdgBackdesk' })
  const check = await new Promise<RawCheck>((resolve, reject) => execFile(exe, ['-check'], { encoding: 'utf8' }, (error, stdout) => error === null ? resolve(JSON.parse(stdout) as RawCheck) : reject(error)))
  assert.equal(typeof check.childSessionsApi, 'boolean')
  assert.equal(check.build_id, 'testbuild')
  assert.ok(Array.isArray(check.adapters))

  const child = spawn(exe, ['-stdio'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const messages: Array<Record<string, unknown>> = []
  const waiters: Array<() => void> = []
  createInterface({ input: child.stdout }).on('line', line => { messages.push(JSON.parse(line) as Record<string, unknown>); for (const w of waiters.splice(0)) w() })
  const until = async (found: () => boolean) => { while (!found()) await new Promise<void>(resolve => waiters.push(resolve)) }
  const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`)
  try {
    await until(() => messages.some(m => m['ready'] === true))
    send({ id: 1, op: 'hello' })
    send({ id: 2, op: 'keys', keys: 'ctrl+nope' })
    send({ id: 3, op: 'spawn', file: `${process.env['SystemRoot']}\\System32\\cmd.exe`, arguments: '/d /c echo 后台 MGA& exit 5', cwd: process.env['SystemRoot'] })
    send({ id: 4, op: 'echo', text: '中文 ✓' })
    // No path: the picture comes back in the answer (the two sessions need not see the same folders).
    send({ id: 5, op: 'captureRect', x: 0, y: 0, width: 64, height: 48 })
    await until(() => [1, 2, 3, 4, 5].every(id => messages.some(m => m['id'] === id)) && messages.some(m => m['event'] === 'exit'))
    const reply = (id: number) => messages.find(m => m['id'] === id)!
    assert.equal((reply(1)['result'] as { build: string }).build, 'testbuild')
    assert.equal(reply(2)['ok'], false)
    assert.match(String(reply(2)['error']), /不认识的按键：nope/)
    const pid = reply(3)['result'] as number
    assert.ok(pid > 0)
    assert.equal(reply(4)['result'], '中文 ✓')
    if (reply(5)['ok'] === true) {
      const shot = reply(5)['result'] as { png: string }
      const picture = decodePng(Buffer.from(shot.png, 'base64'))
      assert.deepEqual([picture.width, picture.height], [64, 48])
    } else {
      // A session nobody is connected to (or locked) has no screen to grab: Windows says so, nothing else.
      assert.match(String(reply(5)['error']), /handle is invalid|句柄无效/i)
      t.diagnostic('this session has no screen now (disconnected or locked): the screenshot was not checked')
    }
    const out = Buffer.concat(messages.filter(m => m['event'] === 'out' && m['pid'] === pid).map(m => Buffer.from(String(m['data']), 'base64'))).toString('latin1')
    assert.ok(out.includes('MGA'), out)
    assert.equal(messages.find(m => m['event'] === 'exit' && m['pid'] === pid)!['code'], 5)
  } finally {
    child.stdin.end()
    child.kill()
  }
})
