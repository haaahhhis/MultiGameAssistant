#!/usr/bin/env node
/**
 * End-to-end check of 实时操作 (@adg/live) against a running host, with no
 * game and no API key: one fake model plays the agent, its sub-agent and the
 * video model; a small window with one big button plays the game. Needs a
 * Windows desktop nobody is using: it takes the mouse for a few seconds.
 *
 * 1. No video model chosen: the test on the settings page says what to set.
 * 2. Chosen: the model test shows it a clip and counts the frames it read, or
 *    five pictures when 画面怎么发 says so.
 * 3. A model named live on Google's kind of address (a fake Live API): the
 *    model test shows it three pictures over one connection.
 * 4. A sub-agent of 干预助手 calls screen_live: the video model gets a video
 *    and a picture, its click lands on the button, and the result comes back.
 *    dsh refuses a sub-agent's approvals without asking unless the gateway
 *    puts them right, so both kinds of sub-agent are worth a run:
 *    - as set up by default they run code, whose runner does not start under
 *      the sandbox in a checkout: under 完全访问, allowed at once;
 *    - with {"ptcSubagents":false} in <DSH_HOME>/adg/data/compaction.json
 *      before the host starts they call tools directly: under 标准, where the
 *      question must reach the conversation that opened the sub-agent.
 *
 *   DSH_HOME=<a scratch folder> ADG_GATEWAY_TOKEN=dev-token pnpm dev:host
 *   ADG_GATEWAY_TOKEN=dev-token pnpm e2e:live
 *
 * With --no-input it stops before step 4 and leaves the mouse alone.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startFakeGeminiLive, startFakeLlm } from '../packages/test-kit/lib/index.js'
import { connectGateway, FAKE_MODEL, FAKE_PROVIDER, removeFakeProvider, saveFakeProvider } from './lib/gateway.mjs'

const TITLE = `ADG E2E Live ${process.pid}`
// 干预助手 keeps one conversation, so earlier runs are still in it: each run is told by its own mark.
const LEAD = `E2E-LIVE-LEAD-${process.pid}`
const dir = mkdtempSync(join(tmpdir(), 'adg-e2e-live-'))
const shown = join(dir, 'shown'), clicked = join(dir, 'clicked')
writeFileSync(join(dir, 'window.ps1'), `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = '${TITLE}'; $form.ClientSize = New-Object System.Drawing.Size(640, 400); $form.StartPosition = 'CenterScreen'
$button = New-Object System.Windows.Forms.Button
$button.Text = 'GO'; $button.SetBounds(200, 120, 240, 160); $button.BackColor = 'Crimson'
$button.Add_Click({ [IO.File]::AppendAllText('${clicked}', 'x') })
$form.Controls.Add($button); $form.Add_Shown({ [IO.File]::WriteAllText('${shown}', 'x') })
[void]$form.ShowDialog()`)

const LIVE = { provider: 'adg-e2e-gemini', model: 'gemini-live-1' }
const input = !process.argv.includes('--no-input')
const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const flights = [], tests = []
let childTools, runsCode
const llm = await startFakeLlm({
  models: [FAKE_MODEL],
  respond: body => {
    const messages = body.messages ?? []
    const parts = Array.isArray(messages.at(-1)?.content) ? messages.at(-1).content : []
    if (parts.some(p => p.type === 'video_url') || parts.filter(p => p.type === 'image_url').length > 1) {
      const text = parts.find(p => p.type === 'text')?.text ?? ''
      // The model test: this one cannot read a video, so it says so.
      if (!text.startsWith('Goal:')) { tests.push(parts.map(p => p.type).join()); return { text: 'none' } }
      flights.push(parts.map(p => p.type))
      return { text: flights.length === 1 ? 'click 500 520\n' : 'done 按钮点到了\n' }
    }
    const all = JSON.stringify(messages)
    if (!Array.isArray(body.tools) || body.tools.length === 0) return { text: '好的。' }
    if (all.includes('E2E-LIVE-CHILD') && !all.includes('E2E-LIVE-LEAD')) {
      childTools ??= body.tools.map(t => t.function?.name ?? t.name)
      if (messages.at(-1)?.role === 'tool') return { text: `子任务结果：${JSON.stringify(messages.at(-1).content).slice(0, 1500)}` }
      const args = { goal: '点一下红色的 GO 按钮，点到就算完成', window: TITLE, seconds: 30 }
      return runsCode ? call('run_code', { description: 'Press the button', code: `console.log(JSON.stringify(await tools.screen_live(${JSON.stringify(args)})))`, timeoutMs: 60_000 }) : call('screen_live', args)
    }
    if (messages.at(-1)?.role === 'user' && all.includes(LEAD) && !all.slice(all.lastIndexOf(LEAD)).includes('"tool_calls"')) return call('subagent', { description: '实时操作', prompt: 'E2E-LIVE-CHILD 用实时操作点一下按钮' })
    return { text: '好的。' }
  },
})
// It cannot read the pictures, so it answers with what a glance at none of them would.
const live = await startFakeGeminiLive({ key: 'fake-live-key', model: LIVE.model, respond: () => ['done 0'] })
const gateway = await connectGateway({ name: 'adg-e2e-live' })
const { call: rpc, waitFor } = gateway
const steps = []
const step = (name, detail = '') => { steps.push(name); console.log(`✔ ${name}${detail === '' ? '' : `: ${detail}`}`) }
const fail = message => { throw new Error(message) }
const until = async (what, check, ms = 60_000) => {
  for (const end = Date.now() + ms; ;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) fail(`timed out waiting for ${what}`)
    await delay(200)
  }
}

let window, before, beta, modeBefore, defaultBefore
try {
  if (!gateway.capabilities.includes('beta')) fail('capability beta missing; rebuild and restart pnpm dev:host')
  // Turned on in 设置 → 测试版功能 for this run.
  beta = await rpc('beta/get', {})
  await rpc('beta/set', { ...beta, liveControl: true })
  before = await rpc('liveControl/get', {})
  modeBefore = (await rpc('permissions/get', {})).mode
  runsCode = (await rpc('compaction/get', {})).applied.ptcSubagents
  await rpc('permissions/set', { mode: runsCode ? 'full' : 'standard' })
  await saveFakeProvider(rpc, `${llm.url}/v1`)

  // 1. nothing chosen
  await rpc('liveControl/set', { model: null })
  const unset = await rpc('liveControl/test', {}).then(() => '', e => e.message)
  if (!unset.includes('设置 → 模型 → 实时操作')) fail(`unexpected answer without a model: ${unset}`)
  step('no video model chosen: says where to set it')

  // 2. a model that reads no video
  await rpc('liveControl/set', { model: { provider: FAKE_PROVIDER, model: FAKE_MODEL } })
  const tested = await until('the fake model route', () => rpc('liveControl/test', {}).catch(() => undefined))
  if (tested.ok || tested.seen !== 0 || tested.total < 10) fail(`unexpected model test: ${JSON.stringify(tested)}`)
  step('the model test shows a clip and finds that this model reads none of it', tested.text)

  await rpc('liveControl/set', { model: { provider: FAKE_PROVIDER, model: FAKE_MODEL }, send: 'pictures' })
  if ((await rpc('liveControl/get', {})).send !== 'pictures') fail('the choice of pictures was not kept')
  const onPictures = await rpc('liveControl/test', {})
  if (onPictures.ok || onPictures.total !== 5) fail(`unexpected test with pictures: ${JSON.stringify(onPictures)}`)
  if (tests.join(' ') !== `video_url,image_url,text ${'image_url,'.repeat(5)}text`) fail(`the model was shown ${tests.join(' ')}`)
  step('told to send pictures: it is shown five of them and no video', onPictures.text)

  // 3. a model on an open connection
  const { revision } = await rpc('providers/list', {})
  await rpc('providers/save', { id: LIVE.provider, create: true, displayName: 'ADG 模拟 Gemini', api: 'openai-completions', baseURL: live.baseURL, models: [{ id: LIVE.model, input: ['text', 'image'] }], apiKey: 'fake-live-key', expectedRevision: revision })
  await rpc('liveControl/set', { model: LIVE })
  const onLive = await until('the fake Live route', () => rpc('liveControl/test', {}).catch(() => undefined))
  if (onLive.ok || onLive.total !== 3) fail(`unexpected test of the Live model: ${JSON.stringify(onLive)}`)
  if (live.pictures.map(p => `${p.connection}${p.by}`).join() !== '0turn,0result,0result' || live.problems.length > 0) fail(`the Live connection was not used as it should be: ${JSON.stringify([live.pictures.map(p => [p.connection, p.by]), live.problems])}`)
  if (live.pictures.some(p => p.jpeg[0] !== 0xFF || p.jpeg[1] !== 0xD8)) fail('the Live model did not get JPEG pictures')
  await until('the Live connection to be closed', () => live.open() === 0, 5000)
  await rpc('liveControl/set', { model: { provider: FAKE_PROVIDER, model: FAKE_MODEL } })
  step('a Live model gets its pictures one after another over one connection, closed afterwards', onLive.text)

  // 4. a sub-agent flies it
  if (input) {
    window = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'window.ps1')], { stdio: 'ignore', windowsHide: false })
    await until('the test window', () => existsSync(shown))
    // 干预助手: its sub-agents work the screen (助手's own only look).
    defaultBefore = (await rpc('models/catalog', {})).default
    await until('the fake model as the default', () => rpc('models/setDefault', { provider: FAKE_PROVIDER, model: FAKE_MODEL }).then(() => true, () => false))
    const { sessionId } = await rpc('agents/home', { agentId: 'intervene' })
    const asking = waitFor(m => m.method === 'approval/requested' && m.params.toolName === 'screen_live', 'the question about screen_live', 60_000)
    asking.catch(() => {})
    await rpc('session/prompt', { sessionId, requestId: `p-${Date.now()}`, text: `${LEAD} 帮我点一下那个按钮`, mode: 'queue' })
    await until('the sub-agent', () => childTools)
    if (!childTools.includes(runsCode ? 'run_code' : 'screen_live')) fail(`the sub-agent cannot call screen_live; it has ${childTools.join(', ')}`)
    if (!runsCode) {
      const asked = await asking
      if (asked.sessionId !== sessionId) fail('the question went to the sub-agent’s own conversation, which nobody has open')
      if (!asked.reason.includes(TITLE) || !asked.reason.includes(FAKE_MODEL)) fail(`the question does not say what for: ${asked.reason}`)
      step('标准: the sub-agent’s question reaches the conversation that opened it', asked.reason)
      await rpc('approval/respond', { approvalId: asked.approvalId, decision: 'allow-once' })
    }
    await until('the click on the button', () => existsSync(clicked), 40_000)
    const result = await until('the result', () => llm.requests.map(r => JSON.stringify(r.messages ?? [])).find(m => m.includes('按钮点到了') && m.includes('outcome')), 40_000)
    if (flights[0]?.join() !== 'video_url,image_url,text') fail(`the video model got ${flights[0]}`)
    if (!/outcome[^a-z]+done/.test(result)) fail('the result did not say done')
    step(`${runsCode ? '完全访问, a sub-agent running code: allowed at once; ' : ''}the video model got a video and a picture; its click pressed the button; the sub-agent got the result`, `${flights.length} looks`)
  }

  console.log(`\nlive control end-to-end OK (${steps.length} steps)`)
} catch (error) {
  console.error(`\n✘ failed after: ${steps.join(' → ') || 'nothing'}\n  ${error.message}`)
  process.exitCode = 1
} finally {
  window?.kill()
  if (before !== undefined) await rpc('liveControl/set', before).catch(() => {})
  if (beta !== undefined) await rpc('beta/set', beta).catch(() => {})
  if (modeBefore !== undefined) await rpc('permissions/set', { mode: modeBefore }).catch(() => {})
  if (defaultBefore !== undefined) await rpc('models/setDefault', defaultBefore).catch(() => {})
  await removeFakeProvider(rpc)
  const left = await rpc('providers/list', {}).catch(() => undefined)
  if (left?.providers.some(p => p.id === LIVE.provider)) await rpc('providers/remove', { id: LIVE.provider, removeKey: true, expectedRevision: left.revision }).catch(() => {})
  gateway.close()
  await llm.close()
  await live.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
process.exit(process.exitCode ?? 0)
