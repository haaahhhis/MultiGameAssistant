#!/usr/bin/env node
/**
 * End-to-end check of dsh's computer use (`cua`) under the app's rules (@adg/intervene, cua.ts),
 * against a running host, with no API key: a fake model plays 干预助手 and its sub-agents, a small
 * program compiled here plays a script's launcher. Everything runs in the background: the mouse and
 * the keyboard are left alone.
 *
 * 1. 干预助手 itself is given neither the tool nor its instructions; its sub-agent is.
 * 2. The sub-agent opens the program: the question reaches the conversation it works for and names the
 *    program. Allowed, the program starts, its window is read, and its button is pressed.
 * 3. The next sub-agent of that conversation operates it without another question.
 * 4. 助手, asked for the same, has its own sub-agent do it, with a question in its own conversation; its
 *    sub-agent has no tools for game screens (`screen_tap`), and 助手 itself has no computer use.
 * 5. Another program, refused: it is not started, and the sub-agent reads why.
 * 6. 「操作屏幕和模拟器」 set to 不允许: a sub-agent has neither the tool nor its instructions.
 *
 *   DSH_HOME=<a scratch folder> ADG_GATEWAY_TOKEN=dev-token pnpm dev:host
 *   ADG_GATEWAY_TOKEN=dev-token pnpm e2e:computer-use
 *
 * Not from a folder labeled low-integrity (a checkout an agent's sandbox worked in): dsh's helper
 * starts from node_modules at that level and cannot operate other programs.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cscPath } from '../packages/intervene/lib/index.js'
import { startFakeLlm } from '../packages/test-kit/lib/index.js'
import { connectGateway, FAKE_MODEL, FAKE_PROVIDER, removeFakeProvider, saveFakeProvider } from './lib/gateway.mjs'

const RUN = `${process.pid}`
const dir = mkdtempSync(join(tmpdir(), 'adg-e2e-cua-'))
const pressed = join(dir, 'pressed'), started = join(dir, 'started')
const exe = join(dir, `AdgE2eLauncher${RUN}.exe`), other = join(dir, `AdgE2eOther${RUN}.exe`)
writeFileSync(join(dir, 'app.cs'), `using System; using System.IO; using System.Windows.Forms; using System.Diagnostics;
static class App {
  [STAThread] static void Main() {
    File.AppendAllText(@"${started}", Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName) + "\\n");
    var form = new Form { Text = "E2E 启动器 ${RUN}", Width = 420, Height = 240, StartPosition = FormStartPosition.Manual, Left = 40, Top = 40 };
    var button = new Button { Text = "开始运行", Left = 120, Top = 70, Width = 160, Height = 60 };
    button.Click += (s, e) => { File.AppendAllText(@"${pressed}", "x"); button.Text = "运行中"; };
    form.Controls.Add(button);
    Application.Run(form);
  }
}`)
execFileSync(cscPath(), ['/nologo', '/codepage:65001', '/target:winexe', `/out:${exe}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', join(dir, 'app.cs')], { stdio: 'pipe' })
copyFileSync(exe, other)

const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => p.text ?? '').join('') : '')
const toolsOf = body => (body.tools ?? []).map(t => t.function?.name ?? t.name)
const systemOf = body => (body.messages ?? []).filter(m => m.role === 'system').map(m => textOf(m.content)).join('\n')
const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const LEAD = `E2E-CUA-LEAD-${RUN}`, CHILD = `E2E-CUA-CHILD-${RUN}`

/**
 * What a sub-agent's program does: open the program, find its button, press it, read it again. In dsh's own
 * PTC preset `run_code` connects to `tools.cua` as the prompt says; in any other preset (the dsh plugin's)
 * `cua_run_code` runs a program with `cua` ready, and a PTC sub-agent calls it from `run_code`.
 */
const operate = (body, target) => {
  const bridge = /import\("(file:[^"]+bridge\.js)"\)/.exec(systemOf(body))?.[1]
  const description = 'Operate the launcher'
  if (bridge !== undefined) return call('run_code', { description, code: `var { connectCua } = await import(${JSON.stringify(bridge)});\nvar cua = connectCua(() => tools.cua);\n${steering(target)}` })
  const own = { description, code: steering(target) }
  if (toolsOf(body).includes('cua_run_code')) return call('cua_run_code', own)
  return call('run_code', { description, code: `inspect(await tools.cua_run_code(${JSON.stringify(own)}))` })
}
const steering = target => `var app = await cua.getApp(${JSON.stringify(target)});
var found;
for (let i = 0; i < 40 && found === undefined; i++) { found = (await app.getWindows()).find(w => w.title.includes(${JSON.stringify(RUN)})); if (found === undefined) await new Promise(r => setTimeout(r, 250)); }
var win = await app.getWindow(found.windowId);
var before = await win.getAccessibilityTree();
var line = before.split('\\n').find(l => l.includes('开始运行') || l.includes('运行中'));
var id = /\\d+(?:\\/-?\\d+)+/.exec(line)[0];
var done = await win.invoke(id);
inspect('E2E-TREE', line, 'E2E-DONE', JSON.stringify(done), await win.getAccessibilityTree());`

const children = new Map(), leads = new Map()
const llm = await startFakeLlm({
  models: [FAKE_MODEL],
  respond: body => {
    if (toolsOf(body).length === 0) return { text: '好的。' }
    const all = JSON.stringify(body.messages ?? [])
    const last = (body.messages ?? []).at(-1)
    const task = new RegExp(`${CHILD}-(\\w+)`).exec(all)?.[1]
    if (task !== undefined && !all.includes(LEAD)) {
      const seen = children.get(task) ?? { tools: toolsOf(body), system: systemOf(body) }
      children.set(task, seen)
      if (last?.role === 'tool') { seen.result = textOf(last.content); return { text: '结论：做完了' } }
      if (task === 'denied') return { text: '结论：没有这个工具' }
      return operate(body, task === 'refused' ? other : exe)
    }
    const asked = [...all.matchAll(new RegExp(`${LEAD}-(\\w+)`, 'g'))].at(-1)
    if (asked !== undefined) {
      if (!leads.has(asked[1])) leads.set(asked[1], { tools: toolsOf(body), system: systemOf(body) })
      if (last?.role === 'user' && !all.slice(asked.index).includes('"tool_calls"')) return call('subagent', { description: '操作启动器', prompt: `${CHILD}-${asked[1]} 点一下启动器里的「开始运行」` })
    }
    return { text: '好的。' }
  },
})

const steps = []
const step = (name, detail) => { steps.push(name); console.log(`✔ ${name}${detail === undefined ? '' : `: ${detail}`}`) }
const fail = message => { throw new Error(message) }
const until = async (what, probe, ms = 45_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(150)) {
    const value = await probe()
    if (value) return value
  }
  fail(`timed out waiting for ${what}`)
}
const lines = file => (existsSync(file) ? execFileSync(process.execPath, ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))', file], { encoding: 'utf8' }) : '')

const gateway = await connectGateway({ name: 'e2e-computer-use' })
const { call: rpc, waitFor } = gateway
let defaultBefore, permissionsBefore
try {
  await saveFakeProvider(rpc, `${llm.url}/v1`)
  defaultBefore = (await rpc('models/catalog', {})).default
  permissionsBefore = await rpc('permissions/get', {})
  await rpc('permissions/set', { mode: 'standard' })
  await rpc('permissions/area/set', { area: 'screen', policy: 'default' })
  // Programs run outside dsh's sandbox then, which on some folders cannot start them; the app's own questions stay.
  await rpc('permissions/area/set', { area: 'shell', policy: 'allow' })
  await until('the fake model as the default', () => rpc('models/setDefault', { provider: FAKE_PROVIDER, model: FAKE_MODEL }).then(() => true, () => false))
  const { sessionId } = await rpc('agents/home', { agentId: 'intervene' })
  const main = (await rpc('agents/home', { agentId: 'main' })).sessionId
  const ask = (task, session = sessionId) => rpc('session/prompt', { sessionId: session, requestId: `p-${task}-${Date.now()}`, text: `${LEAD}-${task} 帮我点一下启动器`, mode: 'queue' })
  const question = (ms = 45_000) => waitFor(m => m.method === 'approval/requested' && m.params.toolName === 'cua', 'the question about the program', ms)
  const about = system => system.includes('computer-use') || system.includes('connectCua')

  // 1-2. a new program: asked about, then operated
  const first = question()
  first.catch(() => {})
  await ask('open')
  const child = await until('the sub-agent', () => children.get('open'))
  const operates = lead => lead.tools.some(t => t.startsWith('cua')) || lead.system.includes('connectCua') || lead.system.includes('操作电脑上的程序（cua）')
  if (operates(leads.get('open'))) fail('干预助手 itself has computer use')
  if (!about(child.system) || !child.system.includes('操作电脑上的程序（cua）')) fail(`the sub-agent has no computer use; tools: ${child.tools.join(', ')}`)
  step('computer use is the sub-agent’s, not the home conversation’s')
  const asked = await Promise.race([first, until('a result before any question', () => child.result, 44_000).then(r => fail(`no question; the program said: ${r.slice(0, 900)}`))])
  if (asked.sessionId !== sessionId) fail('the question went to the sub-agent’s own conversation, which nobody has open')
  if (!asked.reason.includes(`AdgE2eLauncher${RUN}`)) fail(`the question does not name the program: ${asked.reason}`)
  if (lines(started) !== '') fail('the program was started before the answer')
  await rpc('approval/respond', { approvalId: asked.approvalId, decision: 'allow-once' })
  const result = await until('the sub-agent’s result', () => child.result)
  if (!existsSync(pressed)) fail(`the button was not pressed: ${result.slice(0, 900)}`)
  if (!result.includes('运行中')) fail(`the window read afterwards does not show it: ${result.slice(0, 900)}`)
  step('asked once, by name, in the conversation it works for; then started, read and pressed in the background', asked.reason)

  // 3. the same conversation, another sub-agent
  let again = false
  question(60_000).then(() => { again = true }, () => {})
  await ask('again')
  const second = await until('the second sub-agent’s result', () => children.get('again')?.result)
  if (again) fail('asked again for the same program')
  if (lines(pressed) !== 'xx') fail(`the second press did not come: ${second.slice(0, 900)}`)
  if (lines(started).trim().split('\n').length !== 1) fail('the program was started twice')
  step('the next sub-agent operates it without another question')

  // 4. 助手: ordinary programs are its own sub-agents' work
  const fromMain = question()
  fromMain.catch(() => {})
  await ask('main', main)
  const own = await fromMain
  if (own.sessionId !== main) fail('the question of 助手’s sub-agent is not in 助手’s conversation')
  await rpc('approval/respond', { approvalId: own.approvalId, decision: 'allow-once' })
  const ofMain = await until('the result of 助手’s sub-agent', () => children.get('main')?.result && children.get('main'))
  if (operates(leads.get('main'))) fail('助手 itself has computer use')
  if (!leads.get('main').system.includes('普通程序的窗口')) fail('助手 is not told that its sub-agents operate programs')
  if (/\bscreen_tap: /.test(ofMain.system) || ofMain.tools.includes('screen_tap')) fail('助手’s sub-agent has the tools for game screens')
  if (lines(pressed) !== 'xxx') fail(`助手’s sub-agent did not press the button: ${ofMain.result.slice(0, 900)}`)
  step('助手 has its own sub-agent operate a program, asked about in its conversation')

  // 5. refused
  const refusing = question()
  refusing.catch(() => {})
  await ask('refused')
  const no = await refusing
  if (!no.reason.includes(`AdgE2eOther${RUN}`)) fail(`the question names another program: ${no.reason}`)
  await rpc('approval/respond', { approvalId: no.approvalId, decision: 'reject' })
  const refused = await until('the refused sub-agent’s result', () => children.get('refused')?.result)
  if (!refused.includes('用户没有同意操作')) fail(`the sub-agent did not read why: ${refused.slice(0, 900)}`)
  if (lines(started).includes('Other')) fail('the refused program was started')
  step('refused: the program is not started, and the sub-agent reads why')

  // 6. not allowed at all
  await rpc('permissions/area/set', { area: 'screen', policy: 'deny' })
  await ask('denied')
  const denied = await until('the sub-agent without it', () => children.get('denied'))
  if (denied.system.includes('connectCua') || denied.system.includes('操作电脑上的程序（cua）') || /^ {2}cua(?:_run_code)?: /m.test(denied.system)) fail('不允许 leaves computer use in the sub-agent’s prompt')
  step('「操作屏幕和模拟器」 set to 不允许: no computer use')

  console.log(`\ncomputer use end-to-end OK (${steps.length} steps)`)
} catch (error) {
  console.error(`\n✘ failed after: ${steps.join(' → ') || 'nothing'}\n  ${error.message}`)
  process.exitCode = 1
} finally {
  for (const name of [exe, other]) try { execFileSync('taskkill', ['/F', '/IM', name.split('\\').at(-1)], { stdio: 'ignore' }) } catch { /* not running */ }
  if (permissionsBefore !== undefined) {
    for (const area of ['screen', 'shell']) await rpc('permissions/area/set', { area, policy: permissionsBefore.areas[area] ?? 'default' }).catch(() => {})
    await rpc('permissions/set', { mode: permissionsBefore.mode }).catch(() => {})
  }
  if (defaultBefore !== undefined) await rpc('models/setDefault', defaultBefore).catch(() => {})
  await removeFakeProvider(rpc)
  gateway.close()
  await llm.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}
process.exit(process.exitCode ?? 0)
