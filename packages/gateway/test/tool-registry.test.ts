import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { visibleTo } from '../src/tool-registry.ts'

test("what is hidden from an agent is neither listed nor found, tools on the agent's own scope included", () => {
  const home = { id: 'home' }
  const child = { id: 'child' }
  const tools = new Map(['read', 'cua_run_code', 'subagent'].map(name => [name, { name } as ToolDefinition]))
  const shown = visibleTo((agent, tool) => agent === home && tool === 'cua_run_code', {
    get: name => tools.get(name),
    getAll: () => [...tools.values()],
  })
  assert.deepEqual(shown.getAll(home as never).map(t => t.name), ['read', 'subagent'])
  assert.equal(shown.get('cua_run_code', home as never), undefined)
  assert.equal(shown.getAll(child as never).length, 3)
  assert.equal(shown.get('cua_run_code', child as never)?.name, 'cua_run_code')
  assert.equal(shown.getAll(undefined as never).length, 3, 'no agent: nothing is hidden')
})
