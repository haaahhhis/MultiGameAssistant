#!/usr/bin/env node
/**
 * End-to-end check of the dsh plugin (dsh-multigameassistant) in a dsh of its own: the packed file is
 * installed the way a person does it (`dsh plugin add`) into an empty dsh home, dsh's web app is started,
 * and the app is opened under it at /adg/. No API key, nothing outside a temporary folder.
 *
 * 1. The plugin installs and dsh starts with it.
 * 2. Without dsh's sign-in neither the page nor its socket opens.
 * 3. Signed in, the page is served and the socket answers with the app's agents.
 *
 *   pnpm package:plugin && pnpm e2e:plugin [--tgz dist/plugin/dsh-multigameassistant.tgz] [--port 3390]
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const tgz = resolve(option('--tgz') ?? join(root, 'dist', 'plugin', 'dsh-multigameassistant.tgz'))
const port = Number(option('--port') ?? 3390)
if (!existsSync(tgz)) { console.error(`${tgz} is missing: run pnpm package:plugin first`); process.exit(1) }

const home = mkdtempSync(join(tmpdir(), 'adg-e2e-plugin-'))
const env = { ...process.env, DSH_HOME: home }
delete env.ADG_GATEWAY_PORT
const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const steps = []
const step = name => { steps.push(name); console.log(`✔ ${name}`) }
const fail = message => { throw new Error(message) }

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

let child, said = ''
try {
  execFileSync(process.execPath, [dsh, 'plugin', '--profile', 'web', 'add', tgz], { env, stdio: 'pipe', timeout: 120_000 })
  child = spawn(process.execPath, [dsh, 'web', '--port', String(port), '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', d => { said += d })
  let link
  for (const end = Date.now() + 60_000; link === undefined; await new Promise(r => setTimeout(r, 200))) {
    if (child.exitCode !== null || Date.now() > end) fail(`dsh did not start:\n${said.slice(-2000)}`)
    link = /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec(said)?.[0]
  }
  // The plugins mount just after the server listens.
  for (const end = Date.now() + 30_000; (await get('/adg/', {})).status === 404 && Date.now() < end;) await new Promise(r => setTimeout(r, 200))
  step('the packed plugin installs into an empty dsh, and dsh starts with it')

  const page = await get('/adg/', {}), socket = await upgrade({})
  if (page.status !== 401 || socket !== 401) fail(`without dsh's sign-in: the page answers ${page.status}, the socket ${socket} (expected 401)`)
  step('without dsh’s sign-in neither the page nor the socket opens')

  const signedIn = await fetch(link, { redirect: 'manual' })
  const cookie = signedIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const origin = new URL(link).origin
  const open = await get('/adg/', { cookie })
  if (open.status !== 200 || !open.body.includes('<div id="root"')) fail(`the page answers ${open.status}: ${open.body.slice(0, 200)}`)
  const foreign = await upgrade({ cookie, origin: 'http://example.com' })
  if (foreign === 101) fail('a page of another site can open the socket')
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/adg/rpc`, { headers: { cookie, origin } })
  await new Promise((done, failed) => { ws.addEventListener('open', done, { once: true }); ws.addEventListener('error', () => failed(new Error('the socket does not open when signed in')), { once: true }) })
  const answers = new Map()
  ws.addEventListener('message', ({ data }) => { const m = JSON.parse(String(data)); answers.get(m.id)?.(m) })
  const call = (id, method, params) => new Promise(done => { answers.set(id, done); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })) })
  const hello = await call(1, 'initialize', { protocolVersion: 1, client: { name: 'e2e-plugin', version: '0' } })
  const agents = await call(2, 'roles/list', {})
  ws.close()
  if (hello.error !== undefined || !(agents.result?.items?.length > 0)) fail(`the app does not answer: ${JSON.stringify(hello.error ?? agents).slice(0, 300)}`)
  step(`signed in, the page opens and the app answers (${agents.result.items.length} agents); another site’s page cannot reach it`)

  console.log(`\nplugin end-to-end OK (${steps.length} steps)`)
} catch (error) {
  console.error(`\n✘ failed after: ${steps.join(' → ') || 'nothing'}\n  ${error.message}`)
  process.exitCode = 1
} finally {
  if (child !== undefined && child.exitCode === null) {
    const gone = new Promise(r => child.once('exit', r))
    child.kill()
    await Promise.race([gone, new Promise(r => setTimeout(r, 8000))])
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
process.exit(process.exitCode ?? 0)
