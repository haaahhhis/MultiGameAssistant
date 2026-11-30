#!/usr/bin/env node
/**
 * End-to-end check of the daily report, against a running host with a fake
 * model: it is written by 游戏助手 in one model call — its reply style in the
 * system prompt, no tools — and leaves no conversation behind; 游戏助手's own
 * conversation gets no turn from it, and the report is a card there (a notice
 * for `games`), not in MultiGameAssistant's.
 *
 *   DSH_HOME=<a scratch folder> ADG_GATEWAY_TOKEN=dev-token pnpm dev:host
 *   DSH_HOME=<same> ADG_GATEWAY_TOKEN=dev-token pnpm e2e:report-style
 */
import { setTimeout as delay } from 'node:timers/promises'
import { startFakeLlm } from '../packages/test-kit/lib/index.js'
import { connectGateway, FAKE_MODEL, FAKE_PROVIDER, removeFakeProvider, saveFakeProvider } from './lib/gateway.mjs'

const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => p.text ?? '').join('') : '')
const systemOf = body => (body.messages ?? []).filter(m => m.role === 'system').map(m => textOf(m.content)).join('\n')
const userOf = body => (body.messages ?? []).filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n')

const NAME = '派蒙'
const CALL = '旅行者'
const WRITTEN = '【E2E 测试游戏】旅行者，限时活动明天就结束啦（模拟）'
const reports = []
const others = []

const llm = await startFakeLlm({
  models: [FAKE_MODEL],
  respond: body => {
    if (userOf(body).includes('写成今天发到飞书的日报正文')) {
      reports.push(body)
      return { text: WRITTEN }
    }
    others.push(body)
    return { text: Array.isArray(body.tools) && body.tools.length > 0 ? '好的' : '模拟会话' }
  },
})

const connect = async () => {
  for (let i = 0; ; i++) {
    try { return await connectGateway() } catch (error) {
      if (i > 90) throw error
      await delay(1000)
    }
  }
}
const gateway = await connect()
const { call: rpc } = gateway
const fail = message => { throw new Error(message) }
const ok = (what, detail = '') => console.log(`✔ ${what}${detail === '' ? '' : `: ${detail}`}`)
let game
try {
  await saveFakeProvider(rpc, `${llm.url}/v1`)
  await rpc('persona/set', { persona: { style: 'default' }, agents: { games: { name: NAME, callUser: CALL, style: 'lively' } } })
  // Right after the host starts the 游戏助手 role may not be there yet: its home is then MultiGameAssistant's.
  const main = (await rpc('agents/home', { agentId: 'main' })).sessionId
  let home
  for (let i = 0; ; i++) {
    home = (await rpc('agents/home', { agentId: 'games' })).sessionId
    if (home !== main) break
    if (i > 60) fail('游戏助手 has no conversation of its own')
    await delay(500)
  }
  // 游戏助手's own model is the fake one (the report is written with it); its conversation too.
  for (let i = 0; ; i++) {
    const set = await rpc('models/setAgentModel', { agentId: 'games', model: { provider: FAKE_PROVIDER, model: FAKE_MODEL } }).then(() => true, () => false)
    if (set && await rpc('session/selectModel', { sessionId: home, provider: FAKE_PROVIDER, model: FAKE_MODEL }).then(() => true, () => false)) break
    if (i > 60) fail('could not put 游戏助手 on the fake model')
    await delay(500)
  }
  // Something recent to report: an event that ends tomorrow.
  game = (await rpc('games/create', { name: 'E2E 测试游戏' })).game
  const now = Date.now()
  await rpc('games/activity/save', { game, name: '限时活动', startsAt: now - 3_600_000, endsAt: now + 30 * 3_600_000, todo: ['活动商店'] })
  await rpc('games/settings/set', { report: { ai: true, games: [game] } })

  const before = new Set((await rpc('sessions/list', {})).items.map(s => s.id))
  const sent = await rpc('games/report/send', {})
  if (reports.length === 0) fail(`游戏助手 was not asked to write the report; what went out:\n${sent.text}`)
  if (reports.length > 1) fail(`the report was written ${reports.length} times`)
  const [report] = reports
  const system = systemOf(report)
  if (Array.isArray(report.tools) && report.tools.length > 0) fail(`the report call had tools: ${report.tools.map(t => t.function?.name ?? t.name).join(', ')}`)
  ok('written in one model call, without tools')
  const has = { section: system.includes('# 回复风格'), name: system.includes(NAME), call: system.includes(CALL), role: system.includes('「游戏助手」') }
  if (Object.values(has).includes(false)) fail(`the report was not written as 游戏助手 in its reply style: ${JSON.stringify(has)}`)
  ok('as 游戏助手, in its reply style', JSON.stringify(has))
  if (sent.text !== WRITTEN) fail(`what went out is not what 游戏助手 wrote: ${sent.text}`)
  ok('what went out is what it wrote')

  // Nothing left behind, and nothing for 游戏助手's conversation to summarize again.
  await delay(3000)
  const made = (await rpc('sessions/list', {})).items.filter(s => !before.has(s.id))
  if (made.length > 0) fail(`the report left conversations behind: ${made.map(s => `${s.id} ${s.title ?? ''}`).join('; ')}`)
  ok('no conversation left behind')
  const homeTurns = others.filter(body => userOf(body).includes('日报'))
  if (homeTurns.length > 0) fail(`游戏助手's conversation was given the report again: ${userOf(homeTurns[0]).slice(0, 200)}`)
  ok('游戏助手\'s conversation was not asked to summarize it again')

  // The card: a notice for 游戏助手's conversation.
  const notice = (await rpc('notify/notices', {})).items.findLast(n => n.id.startsWith('games-report:'))
  if (notice === undefined) fail('no notice was kept for the report')
  if (notice.agent !== 'games') fail(`the report's card is for ${notice.agent ?? 'MultiGameAssistant'}, not 游戏助手`)
  if (notice.text !== WRITTEN) fail('the card does not show what was written')
  ok('shown as a card in 游戏助手\'s conversation', notice.title)
} finally {
  if (game !== undefined) await rpc('games/remove', { game }).catch(() => {})
  await rpc('persona/set', { persona: { style: 'default' }, agents: {} }).catch(() => {})
  await rpc('models/setAgentModel', { agentId: 'games', model: null }).catch(() => {})
  await removeFakeProvider(rpc)
  gateway.close()
  await llm.close()
}
