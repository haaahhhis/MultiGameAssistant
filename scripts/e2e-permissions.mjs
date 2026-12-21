#!/usr/bin/env node
/**
 * End-to-end check of 设置 → 权限 against a running host, with a fake model:
 *
 * 1. 完全访问: a command that would escape the sandbox runs at once — the
 *    session has no sandbox, and no approval reaches the UI.
 * 2. 完全访问 covers the app's own confirmations too: running the help of a
 *    script without a built-in pack (normally asked first) is allowed at once
 *    and listed as auto-allowed.
 * 3. Back to 标准: the session is in the sandbox again, the escalated command
 *    asks first and runs once allowed.
 * 4. By area, in 游戏's conversation (game_record is its tool; 助手 only hands
 *    work out), under 标准: 「记录活动」 set to 不允许 hides and refuses
 *    game_record; set to 先问我, it asks (rejected here, nothing is written).
 *    Under 完全访问 the same 先问我 is set aside: game_record runs at once.
 *    Back under 标准, 「运行命令」 set to 允许 runs the escalated command
 *    without asking.
 *
 *   DSH_HOME=<a scratch folder> ADG_GATEWAY_TOKEN=dev-token pnpm dev:host
 *   ADG_GATEWAY_TOKEN=dev-token pnpm e2e:permissions
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startFakeLlm } from '../packages/test-kit/lib/index.js'
import { connectGateway, FAKE_MODEL, FAKE_PROVIDER, removeFakeProvider, saveFakeProvider } from './lib/gateway.mjs'

const SHELL = process.platform === 'win32' ? 'pwsh' : 'bash'
const ID = 'e2e-permissions-tool'
const dir = mkdtempSync(join(tmpdir(), 'adg-e2e-perm-'))
copyFileSync(process.execPath, join(dir, 'Tool.exe'))

const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const RECORD = { game: 'arknights', source: 'site', activities: [{ name: 'E2E 权限测试活动', ends_at: '2099/01/01 04:00' }] }
const command = marker => call(SHELL, { description: 'Print a marker', command: `echo ${marker}`, sandbox_permissions: 'danger-full-access', justification: 'e2e：权限检查' })
const llm = await startFakeLlm({
  models: [FAKE_MODEL],
  replies: [
    command('full-access-ok'), { text: '完全访问下运行了。' },
    call('script_help', { id: ID, exe: 'Tool.exe', args: ['--version'] }), { text: '看到了版本号。' },
    command('standard-ok'), { text: '确认后运行了。' },
    call('game_record', RECORD), { text: '被关掉了。' },
    call('game_record', RECORD), { text: '用户拒绝了。' },
    call('game_record', RECORD), { text: '记下了。' },
    command('area-allow-ok'), { text: '直接运行了。' },
  ],
  fallback: { text: '好的。' },
  scripted: body => Array.isArray(body.tools) && body.tools.length > 0,
})
const gateway = await connectGateway({ name: 'adg-e2e-permissions' })
const { call: rpc, waitFor } = gateway
const steps = []
const step = (name, detail = '') => { steps.push(name); console.log(`✔ ${name}${detail === '' ? '' : `: ${detail}`}`) }
const fail = message => { throw new Error(message) }
/** The tool result that followed a call of `name`. */
const resultOf = name => {
  const r = llm.requests.find(q => q.messages?.at(-1)?.role === 'tool' && JSON.stringify(q.messages.at(-2) ?? {}).includes(name))
  return r === undefined ? undefined : JSON.stringify(r.messages.at(-1))
}
const asked = []
let before
let areasBefore
try {
  if (!gateway.capabilities.includes('permissions')) fail('capability permissions missing; rebuild and restart pnpm dev:host')
  ;({ mode: before, areas: areasBefore } = await rpc('permissions/get', {}))
  await saveFakeProvider(rpc, `${llm.url}/v1`)
  await rpc('scripts/import', { path: dir, id: ID, name: 'E2E 权限假工具' })

  // 1. full access: no sandbox, no question
  await rpc('permissions/set', { mode: 'full' })
  const { sessionId } = await rpc('sessions/create', {})
  for (let i = 0; !(await rpc('session/selectModel', { sessionId, provider: FAKE_PROVIDER, model: FAKE_MODEL }).then(() => true, () => false)); i++) {
    if (i > 50) fail('the fake model route never appeared')
    await delay(200)
  }
  waitFor(m => m.method === 'approval/requested' && m.params.sessionId === sessionId, 'an approval', 300_000).then(p => asked.push(p), () => {})
  const prompt = text => rpc('session/prompt', { sessionId, requestId: `p-${Date.now()}`, text, mode: 'queue' })
  await prompt('运行一条命令')
  if (!(await waitUntil(() => resultOf(SHELL) !== undefined, 120_000))) fail('the command never ran')
  if (!resultOf(SHELL).includes('full-access-ok')) fail(`unexpected command result: ${resultOf(SHELL).slice(0, 300)}`)
  if (asked.length > 0) fail('full access still asked for approval')
  step('完全访问: a command escaping the sandbox ran without asking', 'full-access-ok')

  // 2. the app's own confirmation
  await prompt('看看这个工具的版本')
  if (!(await waitUntil(() => resultOf('script_help') !== undefined, 120_000))) fail('script_help never returned')
  const help = resultOf('script_help')
  if (!/v\d+\.\d+/.test(help)) fail(`script_help did not run: ${help.slice(0, 300)}`)
  const allowed = (await rpc('permissions/get', {})).recent
  const entry = allowed.find(r => r.toolName === 'script_help')
  if (entry === undefined) fail(`script_help is not in the auto-allowed list: ${JSON.stringify(allowed)}`)
  if (asked.length > 0) fail('full access still asked for approval')
  step('完全访问: the app’s own confirmation was allowed at once and listed', entry.reason ?? '')

  // 3. 标准: the sandbox again, the escalated command asks first
  await rpc('permissions/set', { mode: 'standard' })
  for (const area of ['game-records', 'shell']) await rpc('permissions/area/set', { area, policy: 'default' })
  const approval = waitFor(m => m.method === 'approval/requested' && m.params.sessionId === sessionId, 'the command\'s approval', 120_000)
  await prompt('再运行一条')
  const request = await approval
  await rpc('approval/respond', { approvalId: request.approvalId, decision: 'allow-once' })
  if (!(await waitUntil(() => llm.requests.some(r => JSON.stringify(r.messages?.at(-1) ?? {}).includes('standard-ok')), 120_000))) fail('the approved command never ran')
  step('标准: the escalated command asked first, then ran once allowed', request.toolName)

  // 4. by area, in 游戏's conversation
  const { sessionId: games } = await rpc('agents/home', { agentId: 'games' })
  await rpc('session/selectModel', { sessionId: games, provider: FAKE_PROVIDER, model: FAKE_MODEL })
  const promptGames = text => rpc('session/prompt', { sessionId: games, requestId: `p-${Date.now()}`, text, mode: 'queue' })
  const results = name => llm.requests.filter(q => q.messages?.at(-1)?.role === 'tool' && JSON.stringify(q.messages.at(-2) ?? {}).includes(name)).map(q => JSON.stringify(q.messages.at(-1)))
  await rpc('permissions/area/set', { area: 'game-records', policy: 'deny' })
  await promptGames('记一个活动')
  if (!(await waitUntil(() => results('game_record').length >= 1, 120_000))) fail('game_record never returned')
  // An area set to 不允许 hides its tools from the agents; a call made anyway is refused.
  if (!/设成了不允许|unknown tool/.test(results('game_record')[0])) fail(`game_record was not refused: ${results('game_record')[0].slice(0, 300)}`)
  step('不允许: game_record was hidden and refused')

  await rpc('permissions/area/set', { area: 'game-records', policy: 'ask' })
  const areaApproval = waitFor(m => m.method === 'approval/requested' && m.params.sessionId === games && m.params.toolName === 'game_record', 'the area approval', 120_000)
  await promptGames('再记一次')
  const areaRequest = await areaApproval
  await rpc('approval/respond', { approvalId: areaRequest.approvalId, decision: 'reject' })
  if (!(await waitUntil(() => results('game_record').length >= 2, 120_000))) fail('the second game_record never returned')
  if (!results('game_record')[1].includes('拒绝')) fail(`the rejected game_record did not say so: ${results('game_record')[1].slice(0, 300)}`)
  const written = (await rpc('games/list', {})).activities.some(a => a.name === 'E2E 权限测试活动')
  if (written) fail('a rejected game_record still wrote the event')
  step('先问我: asked under 标准; rejected, nothing written', areaRequest.reason ?? '')

  await rpc('permissions/set', { mode: 'full' })
  const fullAsked = []
  waitFor(m => m.method === 'approval/requested' && m.params.sessionId === games, 'an approval', 300_000).then(p => fullAsked.push(p), () => {})
  await promptGames('第三次记')
  if (!(await waitUntil(() => results('game_record').length >= 3, 120_000))) fail('the third game_record never returned')
  // It ran: written, or refused by the game library itself (a home without that game's pack), never by 设置 → 权限.
  if (/设成了|拒绝|unknown tool/.test(results('game_record')[2])) fail(`game_record was held back under 完全访问: ${results('game_record')[2].slice(0, 300)}`)
  const recorded = (await rpc('games/list', {})).activities.find(a => a.name === 'E2E 权限测试活动')
  if (recorded !== undefined) await rpc('games/activity/remove', { activityId: recorded.id })
  if (fullAsked.length > 0) fail('完全访问 still asked, the area being set to 先问我')
  const kept = (await rpc('permissions/get', {})).areas['game-records']
  if (kept !== 'ask') fail(`the area setting was not kept under 完全访问: ${kept}`)
  step('完全访问: 先问我 set aside, game_record ran at once; the setting kept')

  await rpc('permissions/set', { mode: 'standard' })
  await rpc('permissions/area/set', { area: 'shell', policy: 'allow' })
  // In a conversation of its own: an agent's one conversation has no commands, its sub-agents do.
  const shellAsked = []
  waitFor(m => m.method === 'approval/requested' && m.params.sessionId === sessionId, 'an approval', 300_000).then(p => shellAsked.push(p), () => {})
  await prompt('再运行一条命令')
  if (!(await waitUntil(() => shellAsked.length > 0 || llm.requests.some(r => JSON.stringify(r.messages?.at(-1) ?? {}).includes('area-allow-ok')), 120_000))) fail('the allowed command never ran')
  if (shellAsked.length > 0) fail('运行命令 set to 允许 still asked under 标准')
  step('允许: the escalated command ran without asking under 标准')

  console.log(`\npermissions end-to-end OK (${steps.length} steps); the fake model served ${llm.requests.length} requests`)
} catch (error) {
  console.error(`\n✘ failed after: ${steps.join(' → ') || 'nothing'}\n  ${error.message}`)
  process.exitCode = 1
} finally {
  if (before !== undefined) await rpc('permissions/set', { mode: before }).catch(() => {})
  for (const area of ['game-records', 'shell']) await rpc('permissions/area/set', { area, policy: areasBefore?.[area] ?? 'default' }).catch(() => {})
  for (const a of (await rpc('games/list', {}).catch(() => ({ activities: [] }))).activities) if (a.name === 'E2E 权限测试活动') await rpc('games/activity/remove', { activityId: a.id }).catch(() => {})
  await rpc('scripts/remove', { id: ID }).catch(() => {})
  await removeFakeProvider(rpc)
  gateway.close()
  await llm.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
// The watcher for an unexpected approval is still waiting: do not wait for it.
process.exit(process.exitCode ?? 0)

async function waitUntil(check, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await delay(300)
  }
  return false
}
