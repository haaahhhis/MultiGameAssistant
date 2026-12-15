import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { LIMIT, REFUSAL_RULE, RefusalBrake } from '../src/refusals.ts'

test('a refusal says what to do instead of trying again; the same call again is refused without running', () => {
  const brake = new RefusalBrake()
  const args = { command: 'copy x C:\\data\\backdesk\\bin' }
  assert.equal(brake.before('s1', 'pwsh', args), undefined, 'nothing refused yet')
  const note = brake.record('s1', { kind: 'blocked', tool: 'pwsh', args, reason: '已拦截：这是 MultiGameAssistant 的数据和设置' })
  assert.match(note, /不要换写法、换工具、写脚本或开子 agent 再试/)
  const again = brake.before('s1', 'pwsh', { command: 'copy x C:\\data\\backdesk\\bin' })
  assert.match(again ?? '', /同样的调用已经被拒绝过（已拦截：这是 MultiGameAssistant 的数据和设置）/)
  assert.equal(brake.before('s1', 'pwsh', { command: 'dir' }), undefined, 'another call goes on')
  assert.equal(brake.before('s2', 'pwsh', args), undefined, 'another conversation is not affected')
  assert.equal(brake.count('s1'), 2, 'the repeat counts too')
})

test(`after ${LIMIT} refusals in a turn its tool calls stop, except asking the user; a new turn starts clean`, () => {
  const brake = new RefusalBrake()
  for (let i = 0; i < LIMIT - 1; i++) assert.doesNotMatch(brake.record('s', { kind: 'blocked', tool: 'pwsh', args: { i }, reason: 'x' }), /后面的工具调用都不会执行/)
  assert.match(brake.record('s', { kind: 'not-allowed', tool: 'script_install', reason: 'y' }), new RegExp(`已经被拒绝 ${LIMIT} 次，后面的工具调用都不会执行`))
  assert.match(brake.before('s', 'read', { path: 'a.txt' }) ?? '', /后面的工具调用都不会执行（ask_user_question 除外）/)
  assert.equal(brake.before('s', 'ask_user_question', { questions: [] }), undefined)
  brake.newTurn('s')
  assert.equal(brake.before('s', 'read', { path: 'a.txt' }), undefined)
  assert.equal(brake.count('s'), 0)
})

test('an approval the user declined is not asked again this turn: the tool, or any tool of its 设置 → 权限 area', () => {
  const brake = new RefusalBrake()
  brake.record('s', { kind: 'user-declined', tool: 'screen_tap', scope: 'screen', reason: '用户拒绝了' })
  assert.equal(brake.declined('s', 'screen_tap', 'screen'), true)
  assert.equal(brake.declined('s', 'screen_type', 'screen'), true, 'same area')
  assert.equal(brake.declined('s', 'script_install', 'scripts-install'), false)
  brake.record('s', { kind: 'user-declined', tool: 'pwsh', reason: '用户拒绝了' })
  assert.equal(brake.declined('s', 'pwsh'), true, 'a tool in no area, by its name')
  assert.equal(brake.declined('other', 'pwsh'), false)
  brake.newTurn('s')
  assert.equal(brake.declined('s', 'screen_tap', 'screen'), false, 'the user may have changed their mind')
})

test('the rule agents are given names the limit', () => {
  assert.match(REFUSAL_RULE, new RegExp(`被拒绝 ${LIMIT} 次后这一轮不能再调用工具`))
})
