import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activityLabel, activityLine, activityOf, type ActivityFacts } from '../src/components/agentActivity.ts'

const idle: ActivityFacts = { turns: 0, subAgents: 0, handedTo: [], unread: false }

test('the rail: a turn running is 进行中, whether or not something came in', () => {
  assert.equal(activityOf({ ...idle, turns: 1 }), 'running')
  assert.equal(activityOf({ ...idle, turns: 1, unread: true }), 'running')
  assert.equal(activityLine({ ...idle, turns: 1 }), '正在处理…')
  assert.equal(activityLine({ ...idle, turns: 1, subAgents: 2 }), '正在处理…（2 个子任务）')
})

test('the rail: the turn ended but sub-agents or handed-on work still out is still 进行中', () => {
  assert.equal(activityOf({ ...idle, subAgents: 1, unread: true }), 'running')
  assert.equal(activityLine({ ...idle, subAgents: 1 }), '1 个子任务进行中…')
  assert.equal(activityOf({ ...idle, handedTo: ['游戏助手'], unread: true }), 'running')
  assert.equal(activityLine({ ...idle, handedTo: ['游戏助手', '脚本助手', '游戏助手'] }), '等游戏助手、脚本助手做完…')
  assert.equal(activityLabel({ ...idle, handedTo: ['游戏助手'] }), '进行中：等游戏助手做完')
})

test('the rail: everything ended with something new is 完成; once looked at, nothing', () => {
  const done = { ...idle, unread: true }
  assert.equal(activityOf(done), 'done')
  assert.equal(activityLine(done), undefined)
  assert.equal(activityLabel(done), '已完成，有新结果')
  assert.equal(activityOf(idle), 'idle')
})

test('the rail: the state turns from 进行中 to 完成 when the last turn ends', () => {
  const running: ActivityFacts = { turns: 1, subAgents: 0, handedTo: [], unread: true }
  assert.equal(activityOf(running), 'running')
  assert.equal(activityOf({ ...running, turns: 0 }), 'done')
})
