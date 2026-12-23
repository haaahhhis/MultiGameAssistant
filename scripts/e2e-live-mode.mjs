#!/usr/bin/env node
/**
 * End-to-end check of 实时模式 (@adg/live, mode.ts) against a running host,
 * with no game and no API key: fakes of Gemini's Live API, of Qwen's realtime
 * service and of a model asked one request at a time (gemini-3.8-flash) hear a
 * tone as speech and answer with a click; a small window with one big button plays the game. Needs a Windows desktop nobody is
 * using: it takes the mouse for a few seconds.
 *
 * For each service: turn it on for the window (minimized the first time, as a
 * full-screen game is), speak, and the click lands on the button; the picture
 * that comes with the result shows it; speaking up lets go of a held key;
 * turned off, nothing of it is left.
 *
 *   DSH_HOME=<a scratch folder> ADG_GATEWAY_TOKEN=dev-token pnpm dev:host
 *   ADG_GATEWAY_TOKEN=dev-token pnpm e2e:live-mode [--keep <folder for the pictures>]
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fakeQuiet, fakeSpeech, startFakeChatVoice, startFakeGeminiVoice, startFakeQwenVoice } from '../packages/test-kit/lib/index.js'
import { senseLabels } from '../packages/live/lib/index.js'
import { connectGateway } from './lib/gateway.mjs'

const TITLE = `ADG E2E Live Mode ${process.pid}`
const dir = mkdtempSync(join(tmpdir(), 'adg-e2e-live-mode-'))
const shown = join(dir, 'shown'), clicked = join(dir, 'clicked')
const keep = process.argv.includes('--keep') ? process.argv[process.argv.indexOf('--keep') + 1] : undefined
if (keep !== undefined) mkdirSync(keep, { recursive: true })
writeFileSync(join(dir, 'window.ps1'), `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = '${TITLE}'; $form.ClientSize = New-Object System.Drawing.Size(640, 400); $form.StartPosition = 'CenterScreen'
$button = New-Object System.Windows.Forms.Button
$button.Text = 'GO'; $button.SetBounds(200, 120, 240, 160); $button.BackColor = 'Crimson'
$button.Add_Click({ [IO.File]::AppendAllText('${clicked}', 'x'); $button.BackColor = 'SeaGreen'; $button.Text = 'OK' })
$form.Controls.Add($button); $form.Add_Shown({ [IO.File]::WriteAllText('${shown}', 'x'); $form.WindowState = 'Minimized' })
[void]$form.ShowDialog()`)

const steps = []
const step = (name, detail = '') => { steps.push(name); console.log(`✔ ${name}${detail === '' ? '' : `: ${detail}`}`) }
const fail = message => { throw new Error(message) }
const until = async (what, check, ms = 20_000) => {
  for (const end = Date.now() + ms; ;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) fail(`timed out waiting for ${what}`)
    await delay(50)
  }
}

const SERVICES = [
  { name: 'Gemini', provider: 'adg-e2e-gemini-voice', model: 'gemini-live-1', start: startFakeGeminiVoice },
  { name: 'Qwen', provider: 'adg-e2e-qwen-voice', model: 'qwen3.8-omni-flash-realtime', start: startFakeQwenVoice },
  { name: 'Requests', provider: 'adg-e2e-chat-voice', model: 'gemini-3.8-flash', start: startFakeChatVoice },
]
const gateway = await connectGateway({ name: 'adg-e2e-live-mode' })
const { call: rpc } = gateway
const fakes = []
let window, before, beta
try {
  if (!gateway.capabilities.includes('beta')) fail('capability beta missing; rebuild and restart pnpm dev:host')
  // Off, it is not there; turned on in 设置 → 测试版功能, it is at once.
  beta = await rpc('beta/get', {})
  await rpc('beta/set', { ...beta, liveMode: false })
  const absent = await rpc('liveMode/get', {}).then(() => '', e => e.message)
  if (absent === '') fail('it answers while it is turned off')
  await rpc('beta/set', { ...beta, liveMode: true })
  step('turned off it is not there, turned on it is', absent)
  before = (await rpc('liveMode/get', {})).settings
  window = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'window.ps1')], { stdio: 'ignore', windowsHide: false })
  await until('the test window', () => existsSync(shown))

  for (const { name, provider, model, start } of SERVICES) {
    const turns = []
    // Each time it is spoken to: press the button; walk on until told otherwise; then nothing more.
    const answers = [
      { heard: '点一下按钮', say: '好的', call: { name: 'act', args: { picture: 1, commands: ['click 500 540'] } } },
      { say: '点到了' },
      { heard: '一直往前走', call: { name: 'act', args: { picture: 2, commands: ['hold w 5000'] } } },
      { heard: '停', say: '停下了' },
    ]
    const fake = await start({ key: 'fake-voice-key', model, sees: senseLabels, respond: turn => { turns.push(turn); return answers[turn.n] ?? {} } })
    fakes.push(fake)
    const { providers, revision } = await rpc('providers/list', {})
    await rpc('providers/save', { id: provider, create: !providers.some(p => p.id === provider), displayName: `ADG 模拟 ${name}`, api: 'openai-completions', baseURL: fake.baseURL, models: [{ id: model, input: ['text', 'image'] }], apiKey: 'fake-voice-key', expectedRevision: revision })
    await until(`the fake ${name} route`, () => rpc('liveMode/set', { model: { provider, model }, speak: true }).then(() => true, () => false))
    const { windows } = await rpc('liveMode/windows', {})
    const target = windows.find(w => w.title === TITLE) ?? fail('the test window is not in the list')
    const tried = await rpc('liveMode/test', {})
    if (!tried.ok) fail(`the test says: ${tried.text}`)
    const presses = existsSync(clicked) ? readFileSync(clicked).length : 0

    const began = Date.now()
    const on = await rpc('liveMode/start', { hwnd: target.hwnd })
    if (on.phase !== 'listening' || on.window !== TITLE) fail(`unexpected state: ${JSON.stringify(on)}`)
    step(`${name}: on, the window ${target.minimized ? 'opened from the taskbar' : 'in front'}`, `${Date.now() - began} ms`)

    /** As a microphone gives it: a piece each 80 ms. */
    const say = async (ms, after = 900) => { for (const data of [...fakeQuiet(160), ...fakeSpeech(ms), ...fakeQuiet(after)]) { void rpc('liveMode/audio', { data }); await delay(80) } }
    const spoken = Date.now()
    await say(800)
    await until('the button to be pressed', () => existsSync(clicked) && readFileSync(clicked).length > presses)
    await until('its answer to the result', () => turns.length >= 2)
    if (turns[1].by !== 'result' || !turns[1].text.includes('click 500 540 → sent')) fail(`unexpected result: ${JSON.stringify(turns[1])}`)
    for (const [i, { picture }] of turns.slice(0, 2).entries()) {
      if (picture === undefined || picture[0] !== 0xFF || picture[1] !== 0xD8) fail('it got no JPEG picture')
      if (keep !== undefined) writeFileSync(join(keep, `${name}-${i}.jpg`), picture)
    }
    step(`${name}: spoken to, it presses the button and sees what came of it`, `${Date.now() - spoken} ms from the first sound, pictures of ${turns.slice(0, 2).map(t => t.picture.length).join(' and ')} bytes`)

    await say(400)
    await until('it to hold the key', async () => (await rpc('liveMode/get', {})).phase === 'acting')
    const stopping = Date.now()
    for (const data of fakeSpeech(400)) { void rpc('liveMode/audio', { data }); await delay(80) }
    await until('it to let go', async () => (await rpc('liveMode/get', {})).phase !== 'acting', 2000)
    const stopped = Date.now() - stopping
    for (const data of fakeQuiet(900)) { void rpc('liveMode/audio', { data }); await delay(80) }
    await until('its answer', async () => (await rpc('liveMode/get', {})).log.some(e => e.text === '停下了'))
    step(`${name}: spoken to while it holds a key, it lets go`, `${stopped} ms after the first sound, of 5000`)

    // 设置 → 用量 has it on its own, under this model.
    const usage = await rpc('usage/report', { since: Date.now() - 3_600_000 })
    const mine = usage.rows.filter(r => r.agent === '#live-mode' && r.provider === provider && r.model === model)
    if (mine.length === 0 || mine.some(r => r.input <= 0) || !usage.agents.some(a => a.name === '实时模式')) fail(`its usage is not in the report: ${JSON.stringify(usage)}`)

    const off = await rpc('liveMode/stop', {})
    if (off.phase !== 'off' || off.ended !== undefined) fail(`unexpected state after turning it off: ${JSON.stringify(off)}`)
    if (fake.problems.length > 0) fail(`against the documentation: ${fake.problems.join('; ')}`)
    step(`${name}: off`, off.log.map(e => `${e.kind} ${e.text}`).join(' | '))
  }
  console.log(`\n${steps.length} steps passed`)
} catch (error) {
  console.error(`✖ ${error.message}`)
  process.exitCode = 1
} finally {
  await rpc('liveMode/stop', {}).catch(() => {})
  if (before !== undefined) await rpc('liveMode/set', { model: null, speak: before.speak }).catch(() => {})
  for (const { provider } of SERVICES) {
    const { providers, revision } = await rpc('providers/list', {}).catch(() => ({ providers: [] }))
    if (providers.some(p => p.id === provider)) await rpc('providers/remove', { id: provider, removeKey: true, expectedRevision: revision }).catch(() => {})
  }
  if (before?.model != null) await rpc('liveMode/set', before).catch(() => {})
  if (beta !== undefined) await rpc('beta/set', beta).catch(() => {})
  window?.kill()
  gateway.close()
  for (const fake of fakes) await fake.close()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)
