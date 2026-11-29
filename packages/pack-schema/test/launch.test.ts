import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isScriptLauncher, launchCommand } from '../src/launch.ts'

test('programs start as they are; batch files through cmd.exe, PowerShell scripts through powershell.exe', () => {
  assert.deepEqual(launchCommand('C:\\x\\a.exe', ['--help'], 'win32'), { file: 'C:\\x\\a.exe', args: ['--help'], verbatim: false })
  assert.deepEqual(launchCommand('/opt/x/run.sh', ['daily'], 'linux'), { file: '/opt/x/run.sh', args: ['daily'], verbatim: false })
  // Only Windows needs cmd.exe for a .bat.
  assert.equal(launchCommand('run.bat', [], 'linux').file, 'run.bat')
  const bat = launchCommand('C:\\My Scripts\\启动.BAT', ['daily'], 'win32', 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(bat.file, 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(bat.verbatim, true)
  assert.deepEqual(bat.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(bat.args[3], '"C:\\My^ Scripts\\启动.BAT ^"daily^""')
  assert.deepEqual(launchCommand('tools\\start.ps1', ['-Task', 'daily'], 'win32').args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'tools\\start.ps1', '-Task', 'daily'])
  assert.equal(isScriptLauncher('a\\启动.bat'), true)
  assert.equal(isScriptLauncher('run.CMD'), true)
  assert.equal(isScriptLauncher('BlueDaily.exe'), false)
})

test('a batch launcher hands its program the arguments as they were, and none of them starts another command', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adg launch '))
  try {
    const bat = join(dir, '启动 脚本.bat')
    const out = join(dir, 'argv.json')
    // What a real launcher does (「启动.bat」 → python main.py %*): hand everything to its program.
    await writeFile(bat, `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.env.OUT, JSON.stringify(process.argv.slice(1)))" %*\r\nexit /b 7\r\n`)
    const args = ['daily', 'two words', '50%', '%PATH%', 'a&b', 'x & echo hacked > pwned.txt', '(1) | ^<2>', '中文 参数']
    const command = launchCommand(bat, args, 'win32', process.env['ComSpec'])
    const code = await new Promise<number | null>(resolve => {
      execFile(command.file, [...command.args], { cwd: dir, env: { ...process.env, OUT: out }, windowsVerbatimArguments: command.verbatim }, error => {
        resolve(error === null ? 0 : (error as { code?: number }).code ?? null)
      })
    })
    assert.equal(code, 7, 'the batch file\'s own exit code comes back')
    assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), args)
    await assert.rejects(readFile(join(dir, 'pwned.txt')), 'no second command ran')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a double quote or line break is refused for a batch file, which cannot pass it on safely', () => {
  assert.throws(() => launchCommand('run.bat', ['x" & calc & "'], 'win32'), /双引号或换行.*run\.bat/)
  assert.throws(() => launchCommand('C:\\a\\run.cmd', ['a\r\nb'], 'win32'), /双引号或换行/)
  // A program parses its own command line: a quote is fine there.
  assert.deepEqual(launchCommand('a.exe', ['say "hi"'], 'win32').args, ['say "hi"'])
})
