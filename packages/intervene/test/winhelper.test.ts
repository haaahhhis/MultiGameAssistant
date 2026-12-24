import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { errorLines, WinHelper } from '../src/winhelper.ts'

// Compiles and runs the real helper. Clicking and capturing need an interactive
// desktop, so they are checked on a real machine.
test('the Windows helper compiles, answers, keeps Unicode, lists windows, and suspends and resumes a process tree', { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  const helper = new WinHelper()
  let child: ReturnType<typeof spawn> | undefined
  try {
    assert.equal(await helper.call('ping'), 'pong')
    assert.equal(await helper.call('echo', { text: '任务出错：更新弹窗 ✓' }), '任务出错：更新弹窗 ✓')
    assert.ok(Array.isArray(await helper.windows()))
    await assert.rejects(helper.call('keys', { keys: 'ctrl+nope' }), /不认识的按键：nope/)

    // A child that prints a tick every 50 ms stops ticking while suspended.
    child = spawn(process.execPath, ['-e', 'setInterval(() => process.stdout.write("."), 50)'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let ticks = 0
    child.stdout!.on('data', chunk => { ticks += String(chunk).length })
    // Node can take seconds to start on a busy machine: wait for the first tick.
    for (let waited = 0; ticks === 0 && waited < 15_000; waited += 100) await delay(100)
    assert.ok(ticks > 0, 'the child never ticked')
    assert.ok((await helper.call<number>('suspend', { pid: child.pid, resume: false })) >= 1)
    await delay(300)
    const frozen = ticks
    await delay(700)
    assert.ok(ticks - frozen <= 1, `ticked ${ticks - frozen} times while suspended`)
    await helper.call('suspend', { pid: child.pid, resume: true })
    await delay(600)
    assert.ok(ticks > frozen + 3, 'ticks again after resume')
  } finally {
    // Also when an assertion failed: a child left suspended keeps the test run from ending.
    if (child?.pid !== undefined) await helper.call('suspend', { pid: child.pid, resume: true }).catch(() => {})
    child?.kill()
    helper.dispose()
  }
})

test('the helper is compiled once into the cache folder; later starts only load it', { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'adg-wh-cache-'))
  for (let round = 0; round < 2; round++) {
    const helper = new WinHelper({ cacheDir })
    try {
      assert.equal(await helper.call('ping'), 'pong')
    } finally {
      helper.dispose()
    }
    assert.deepEqual(readdirSync(cacheDir).filter(f => f.endsWith('.dll')).length, 1)
  }
})

test('a helper that cannot start says why, not where in the script', () => {
  const stderr = [
    'Add-Type : 拒绝访问。',
    '所在位置 C:\\Temp\\helper.ps1:5 字符: 1',
    '+ Add-Type -TypeDefinition $env:ADG_WIN_CS -ReferencedAssemblies System.Drawing',
    '+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~',
    '    + CategoryInfo          : NotSpecified: (:) [Add-Type], Win32Exception',
    '    + FullyQualifiedErrorId : System.ComponentModel.Win32Exception,Microsoft.PowerShell.Commands.AddTypeCommand',
  ].join('\r\n')
  assert.equal(errorLines(stderr), 'Add-Type : 拒绝访问。')
})

/** A window off every screen that never takes the focus; it writes what it receives. */
const FORM = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class Quiet : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get { return true; } } [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr window, int how); }'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Say($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
$f = New-Object Quiet; $f.Text = $env:ADG_TEST_TITLE; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point -30000, -30000; $f.ClientSize = New-Object Drawing.Size 400, 300
$b = New-Object Windows.Forms.Button; $b.SetBounds(10, 10, 100, 40); $b.Add_Click({ Say 'button' })
$t = New-Object Windows.Forms.TextBox; $t.SetBounds(150, 20, 200, 20); $t.Add_TextChanged({ Say ('text ' + $t.Text) })
$p = New-Object Windows.Forms.Panel; $p.SetBounds(10, 100, 380, 180)
$p.Add_MouseDown({ Say ('down ' + $_.Button + ' ' + $_.X + ',' + $_.Y) }); $p.Add_MouseUp({ Say ('up ' + $_.X + ',' + $_.Y) }); $p.Add_MouseDoubleClick({ Say 'double' }); $p.Add_MouseWheel({ Say ('wheel ' + $_.Delta) })
$f.Controls.AddRange(@($b, $t, $p)); $f.Add_Shown({ [void][Quiet]::ShowWindow($f.Handle, 8); Say ('ready ' + $f.Handle + ' ' + $f.PointToScreen((New-Object Drawing.Point 0, 0)).X + ' ' + $f.PointToScreen((New-Object Drawing.Point 0, 0)).Y) })
[Windows.Forms.Application]::Run($f)
`

test('helper: a window behind the others is clicked, dragged, scrolled and typed into without the pointer or the focus', { skip: process.platform !== 'win32' }, async () => {
  const helper = new WinHelper()
  // The process is started hidden (no console flashes up), so the window shows itself.
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(FORM, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, ADG_TEST_TITLE: 'adg-test-background' } })
  const said: string[] = []
  createInterface({ input: child.stdout! }).on('line', line => said.push(line))
  const until = async (line: string | RegExp) => {
    for (let i = 0; i < 400; i++) {
      const at = said.findIndex(s => typeof line === 'string' ? s === line : line.test(s))
      if (at >= 0) return said.splice(0, at + 1)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`the window never said ${line}; it said ${JSON.stringify(said)}`)
  }
  try {
    const [, handle, left, top] = (await until(/^ready /)).at(-1)!.split(' ')
    const hwnd = Number(handle), x = Number(left), y = Number(top)
    await helper.call('postClick', { hwnd, x: x + 50, y: y + 30, button: 'left', double: false })
    await until('button')
    await helper.call('postClick', { hwnd, x: x + 30, y: y + 150, button: 'left', double: true })
    assert.deepEqual((await until('double')).filter(s => s.startsWith('down')).slice(0, 1), ['down Left 20,50'])
    await helper.call('postClick', { hwnd, x: x + 30, y: y + 150, button: 'right', double: false })
    await until('down Right 20,50')
    await helper.call('postDrag', { hwnd, x1: x + 30, y1: y + 150, x2: x + 130, y2: y + 170, ms: 60 })
    await until('up 120,70')
    await helper.call('postClick', { hwnd, x: x + 200, y: y + 30, button: 'left', double: false })
    await helper.call('postType', { hwnd, text: '你好 ab' })
    await until('text 你好 ab')
    await helper.call('postKeys', { hwnd, keys: 'backspace' })
    await until('text 你好 a')
    await helper.call('postKeys', { hwnd, keys: 'f' })
    await until('text 你好 af')
    await assert.rejects(helper.call('postClick', { hwnd, x: x + 50, y: y - 10, button: 'left', double: false }), /标题栏或边框.*real_input=true/)
    assert.notEqual(await helper.call('foreground'), hwnd, 'the front window stays the person\'s')
    child.kill()
    await new Promise(resolve => child.once('close', resolve))
    await assert.rejects(helper.call('postClick', { hwnd, x: x + 50, y: y + 30, button: 'left', double: false }), /窗口已经关掉了/)
  } finally {
    child.kill()
    helper.dispose()
  }
})
