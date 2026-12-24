#!/usr/bin/env node
/**
 * End-to-end check of the dsh plugin (dsh-multigameassistant) in a dsh of its own: the packed file is
 * installed the way a person does it (`dsh plugin add`) into an empty dsh home, dsh's web app is started,
 * and the app is opened under it at /adg/. A fake model, nothing outside temporary folders. Twice, side by
 * side: on its own, and with another plugin that compresses conversations itself and so switches dsh's
 * compaction off in every agent preset, this app's too (as billion-context does).
 *
 * 1. The plugin installs and dsh starts with it.
 * 2. Without dsh's sign-in neither the page nor its socket opens.
 * 3. Signed in, the page is served and the socket answers with the app's agents.
 * 4. An agent's conversation opens, and 设置 → 对话压缩 is told whether dsh's compaction runs.
 * 5. A sub-agent writes a script pack, which waits for its lead; the lead makes the change, and the pack is in use.
 * 6. /压缩 answers: with nothing to compact yet, or that another plugin took it over.
 *
 *   pnpm package:plugin && pnpm e2e:plugin [--tgz dist/plugin/dsh-multigameassistant.tgz] [--port 3390]
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { startFakeLlm } from '../packages/test-kit/lib/index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const tgz = resolve(option('--tgz') ?? join(root, 'dist', 'plugin', 'dsh-multigameassistant.tgz'))
const firstPort = Number(option('--port') ?? 3390)
if (!existsSync(tgz)) { console.error(`${tgz} is missing: run pnpm package:plugin first`); process.exit(1) }
const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const fail = message => { throw new Error(message) }

/** A plugin that compresses conversations itself: every preset's own compaction is switched off as dsh reads it. */
const TAKES_OVER = `export const name = 'e2e-takes-compaction-over'
export const inject = []
const own = ['@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact']
const without = rows => rows.map(row => own.includes(row?.name) ? { ...row, disabled: true } : Array.isArray(row?.config) ? { ...row, config: without(row.config) } : row)
export function apply(ctx) {
  ctx.on('internal/config', (_fiber, next) => {
    const config = next()
    return Array.isArray(config?.plugins) ? { ...config, plugins: without(config.plugins) } : config
  }, { global: true })
}
`

const SCRIPT = 'e2e-plugin-tool'
const PACK = {
  pack_id: SCRIPT, script_id: SCRIPT, summary: '根据目录写的脚本包。', docs: [], no_docs: '假工具没有文档：目录里只有一个启动文件。',
  manifest: `id: ${SCRIPT}
name: E2E 假工具
family: gui-config
detect:
  files: [run.cmd]
launch:
  exe: run.cmd
tasks:
  - id: daily
    title: 日常
    description: 跑一遍日常
    utterances: [跑日常]
    args: []
    success: exit-code
guide:
  overview: 端到端检查用的假工具：启动后马上结束。
`,
  skill: `---\nname: ${SCRIPT}\ndescription: E2E 假工具，用于端到端检查。\n---\n\n# E2E 假工具\n\n任务 daily：跑日常。\n`,
}

const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : '')
const use = (name, input) => ({ toolCalls: [{ name, arguments: input }] })
const until = async (what, probe, ms = 45_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(200)) {
    const value = await probe()
    if (value) return value
  }
  return fail(`timed out waiting for ${what}`)
}

/** The model's side: the lead starts a sub-agent, the sub-agent saves the pack, the lead makes the change held for it. */
function model(seen) {
  return body => {
    const tools = (body.tools ?? []).map(tool => tool.function?.name ?? tool.name)
    const messages = body.messages ?? [], all = JSON.stringify(messages), last = messages.at(-1)
    if (tools.length === 0) return { text: '好的。' }
    if (all.includes('SUB-TASK') && !all.includes('LEAD-TASK')) {
      if (last?.role === 'tool') { seen.sub = textOf(last.content); return { text: `需要决定的：${seen.sub.slice(0, 400)}` } }
      return tools.includes('pack_propose') ? use('pack_propose', PACK)
        : use('run_code', { description: '保存脚本包', code: `const saved = await tools.pack_propose(${JSON.stringify(PACK)}); inspect(typeof saved === 'string' ? saved : JSON.stringify(saved))` })
    }
    if (!all.includes('LEAD-TASK')) return { text: '好的。' }
    if (!all.includes('"tool_calls"')) return use('subagent', { description: '写脚本包', prompt: 'SUB-TASK 保存脚本包' })
    const made = messages.findLast(message => message.role === 'tool' && textOf(message.content).includes('"applied"'))
    if (made !== undefined) { seen.made = textOf(made.content); return { text: '好的。' } }
    const change = /c-[0-9a-f]{6}/.exec(all)?.[0]
    return change === undefined ? { text: '等子 agent。' } : use('pending_changes', { action: 'apply', ids: [change] })
  }
}

/** One dsh with the plugin. @returns what was checked, and why it stopped if it did. */
async function check({ label, port, takenOver }) {
  const work = mkdtempSync(join(tmpdir(), 'adg-e2e-plugin-'))
  const home = join(work, 'home'), tool = join(work, 'tool')
  mkdirSync(home); mkdirSync(tool)
  writeFileSync(join(tool, 'run.cmd'), '@exit /b 0\r\n')
  const env = { ...process.env, DSH_HOME: home }
  for (const key of Object.keys(env)) if (key.startsWith('ADG_')) delete env[key]
  const steps = []
  const step = name => { steps.push(name); console.log(`✔ [${label}] ${name}`) }

  const get = (path, headers) => new Promise((done, failed) => {
    request({ host: '127.0.0.1', port, path, headers }, res => {
      let body = ''
      res.setEncoding('utf8').on('data', d => { body += d }).on('end', () => done({ status: res.statusCode, body }))
    }).on('error', failed).end()
  })
  /** The status an upgrade ends with: 101 when the socket opens. */
  const upgrade = headers => new Promise(done => {
    const req = request({ host: '127.0.0.1', port, path: '/adg/rpc', headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } })
    req.on('upgrade', (_res, socket) => { socket.destroy(); done(101) }).on('response', res => { res.resume(); done(res.statusCode) }).on('error', error => done(error.message)).end()
  })

  const seen = {}
  let child, llm, ws, said = ''
  try {
    llm = await startFakeLlm({ models: ['fake-vision'], respond: model(seen) })
    await promisify(execFile)(process.execPath, [dsh, 'plugin', '--profile', 'web', 'add', tgz], { env, timeout: 150_000 })
    const patch = []
    if (takenOver) {
      writeFileSync(join(work, 'takes-over.mjs'), TAKES_OVER)
      writeFileSync(join(work, 'patch.yml'), `- insert:\n    - id: e2e-takes-compaction-over\n      name: '${pathToFileURL(join(work, 'takes-over.mjs')).href}'\n`)
      patch.push('--patch', join(work, 'patch.yml'))
    }
    child = spawn(process.execPath, [dsh, '--profile', 'web', ...patch, '--port', String(port), '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', d => { said += d })
    const link = await until('dsh to start', () => {
      if (child.exitCode !== null) fail('dsh did not start')
      return /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec(said)?.[0]
    }, 60_000)
    // The plugins mount just after the server listens.
    await until('the page', async () => (await get('/adg/', {})).status !== 404, 30_000)
    step('the packed plugin installs into an empty dsh, and dsh starts with it')

    const page = await get('/adg/', {}), socket = await upgrade({})
    if (page.status !== 401 || socket !== 401) fail(`without dsh's sign-in: the page answers ${page.status}, the socket ${socket} (expected 401)`)
    step('without dsh’s sign-in neither the page nor the socket opens')

    const signedIn = await fetch(link, { redirect: 'manual' })
    const cookie = signedIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const origin = new URL(link).origin
    const open = await get('/adg/', { cookie })
    if (open.status !== 200 || !open.body.includes('<div id="root"')) fail(`the page answers ${open.status}: ${open.body.slice(0, 200)}`)
    if (await upgrade({ cookie, origin: 'http://example.com' }) === 101) fail('a page of another site can open the socket')
    ws = new WebSocket(`${origin.replace('http', 'ws')}/adg/rpc`, { headers: { cookie, origin } })
    await new Promise((done, failed) => { ws.addEventListener('open', done, { once: true }); ws.addEventListener('error', () => failed(new Error('the socket does not open when signed in')), { once: true }) })
    const answers = new Map()
    let id = 0
    const rpc = (method, params) => new Promise((done, failed) => {
      answers.set(++id, message => (message.error === undefined ? done(message.result) : failed(new Error(message.error.message))))
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(String(data))
      if (answers.has(message.id)) { answers.get(message.id)(message); answers.delete(message.id) }
      else if (message.method === 'approval/requested') void rpc('approval/respond', { approvalId: message.params.approvalId, decision: 'allow-once' }).catch(() => {})
    })
    await rpc('initialize', { protocolVersion: 1, client: { name: 'e2e-plugin', version: '0' } })
    const agents = await rpc('roles/list', {})
    if (!(agents.items?.length > 0)) fail(`the app does not answer: ${JSON.stringify(agents).slice(0, 300)}`)
    step(`signed in, the page opens and the app answers (${agents.items.length} agents); another site’s page cannot reach it`)

    const { revision } = await rpc('providers/list', {})
    await rpc('providers/save', { id: 'adg-fake', create: true, displayName: '模拟', api: 'openai-completions', baseURL: `${llm.url}/v1`, models: [{ id: 'fake-vision', input: ['text', 'image'] }], apiKey: 'fake-key', expectedRevision: revision })
    await until('the model', () => rpc('models/setDefault', { provider: 'adg-fake', model: 'fake-vision' }).then(() => true, () => false))
    await rpc('permissions/area/set', { area: 'shell', policy: 'allow' })
    await rpc('scripts/import', { path: tool, id: SCRIPT, name: 'E2E 假工具' })
    const { sessionId } = await rpc('agents/home', { agentId: 'scripts' })
    const { available } = await rpc('compaction/get', {})
    if (available !== !takenOver) fail(`compaction/get says available: ${available}`)
    step(takenOver ? 'a conversation opens without dsh’s compaction, and 设置 → 对话压缩 is told so' : 'a conversation opens, with dsh’s compaction')

    await rpc('session/prompt', { sessionId, requestId: 'e2e-plugin-1', text: 'LEAD-TASK 给假工具写脚本包', mode: 'queue' })
    await until('the lead to make the change', () => seen.made !== undefined, 60_000).catch(error => fail(`${error.message}; the sub-agent read: ${seen.sub ?? '(nothing)'}`))
    if (!/待定改动 c-/.test(seen.sub)) fail(`the sub-agent's pack was not held for its lead: ${seen.sub.slice(0, 300)}`)
    if (!/"ok": ?true/.test(seen.made)) fail(`the lead could not make the change: ${seen.made.slice(0, 400)}`)
    const { packId } = await rpc('scripts/get', { id: SCRIPT })
    if (packId !== SCRIPT) fail(`the pack is not in use: ${packId}`)
    step('the pack a sub-agent wrote waits for its lead; the lead makes the change, and the pack is in use')

    // The agent may still be finishing its turn: /压缩 waits for it.
    const compacted = await until('/压缩', () => rpc('session/compact', { sessionId }).then(r => r.message, error => (/正在工作/.test(error.message) ? undefined : error.message)), 30_000)
    if (takenOver !== /别的插件接管/.test(compacted)) fail(`/压缩 answers: ${compacted}`)
    step(`/压缩 answers: ${compacted}`)
    return { label, steps: steps.length }
  } catch (error) {
    return { label, steps: steps.length, error: `after: ${steps.at(-1) ?? 'nothing'}\n  ${error.message}\n${said.slice(-1500)}` }
  } finally {
    ws?.close()
    if (child !== undefined && child.exitCode === null) {
      const gone = new Promise(r => child.once('exit', r))
      child.kill()
      await Promise.race([gone, delay(8000)])
    }
    await llm?.close()
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

const results = await Promise.all([
  check({ label: 'on its own', port: firstPort, takenOver: false }),
  check({ label: 'compaction taken over', port: firstPort + 1, takenOver: true }),
])
const failed = results.filter(result => result.error !== undefined)
for (const result of failed) console.error(`\n✘ [${result.label}] failed ${result.error}`)
if (failed.length === 0) console.log(`\nplugin end-to-end OK (${results.reduce((sum, result) => sum + result.steps, 0)} steps)`)
process.exit(failed.length === 0 ? 0 : 1)
