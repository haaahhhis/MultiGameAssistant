#!/usr/bin/env node
/**
 * End-to-end check that the daily report is written in the 游戏 agent's reply
 * style, against a running host with a fake model.
 *
 * The report is a task the app hands to 游戏 (`prepareTask`): it runs as that
 * agent's child, and the prompt asks it to write 「按你的「回复风格」来」. This
 * checks that the reply style is in what the model is given for it.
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
let report

const llm = await startFakeLlm({
  models: [FAKE_MODEL],
  respond: body => {
    if (!Array.isArray(body.tools) || body.tools.length === 0) return { text: '模拟会话' }
    if (userOf(body).includes('写成今天发到飞书的日报正文')) {
      report = body
      return { text: `【E2E 测试游戏】\n日报正文（模拟）` }
    }
    return { text: '好的' }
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
let game
try {
  await saveFakeProvider(rpc, `${llm.url}/v1`)
  await rpc('persona/set', { persona: { style: 'default' }, agents: { games: { name: NAME, callUser: CALL, style: 'lively' } } })
  // 游戏's home on the fake model: the report runs as its child.
  // Right after the host starts the 游戏 role may not be there yet: its home is then 助手's.
  const main = (await rpc('agents/home', { agentId: 'main' })).sessionId
  let sessionId
  for (let i = 0; ; i++) {
    sessionId = (await rpc('agents/home', { agentId: 'games' })).sessionId
    if (sessionId !== main) break
    if (i > 60) fail('游戏 has no conversation of its own')
    await delay(500)
  }
  for (let i = 0; ; i++) {
    const ok = await rpc('session/selectModel', { sessionId, provider: FAKE_PROVIDER, model: FAKE_MODEL }).then(() => true, () => false)
    if (ok) break
    if (i > 60) fail('could not put 游戏 on the fake model')
    await delay(500)
  }
  // Something recent to report: an event that ends tomorrow.
  game = (await rpc('games/create', { name: 'E2E 测试游戏' })).game
  const now = Date.now()
  await rpc('games/activity/save', { game, name: '限时活动', startsAt: now - 3_600_000, endsAt: now + 30 * 3_600_000, todo: ['活动商店'] })
  await rpc('games/settings/set', { report: { ai: true, games: [game] } })

  const sent = await rpc('games/report/send', {})
  if (report === undefined) fail(`the agent was not asked to write the report; what went out:\n${sent.text}`)
  const system = systemOf(report)
  console.log(`✔ the report task reached the model (${system.length} characters of system prompt)`)
  console.log(`  what went out: ${sent.text.split('\n')[0]}…`)
  const has = { section: system.includes('# 回复风格'), name: system.includes(NAME), call: system.includes(CALL) }
  console.log(`  reply style in its system prompt: ${JSON.stringify(has)}`)
  if (!has.section || !has.name || !has.call) fail('the report was written without the 游戏 agent\'s reply style')
  console.log('✔ the report is written in the 游戏 agent\'s reply style')
} finally {
  if (game !== undefined) await rpc('games/remove', { game }).catch(() => {})
  await rpc('persona/set', { persona: { style: 'default' }, agents: {} }).catch(() => {})
  await removeFakeProvider(rpc)
  gateway.close()
  await llm.close()
}
