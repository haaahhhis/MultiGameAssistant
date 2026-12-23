import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { areaOf } from '@adg/protocol'
import { Permissions } from '../src/permissions.ts'

test('under 标准 each area keeps its own policy, full access allows all and keeps them; saved and read back, unknown ones dropped', async () => {
  assert.equal(areaOf('pipeline_draft')?.id, 'pipelines-edit')
  assert.equal(areaOf('pipeline_save')?.id, 'pipelines-edit', 'what 编排 saves with is under the same setting')
  assert.equal(areaOf('screen_capture'), undefined, 'a screenshot is in no area')
  const file = join(mkdtempSync(join(tmpdir(), 'adg-perm-')), 'permissions.json')
  const permissions = new Permissions(file)
  await permissions.load()
  assert.equal(permissions.mode, 'standard')
  assert.equal(permissions.policyFor('script_install'), 'default')
  assert.equal(permissions.sandboxed, true, '标准: dsh\'s commands in its sandbox')
  await permissions.setArea('scripts-install', 'deny')
  await permissions.setArea('screen', 'ask')
  assert.equal(permissions.policyFor('script_update'), 'deny')
  assert.equal(permissions.policyFor('screen_tap'), 'ask')
  assert.equal(permissions.policyFor('game_record'), 'default')
  assert.deepEqual(permissions.deniedTools().includes('script_install'), true)

  await permissions.set('full', 1)
  for (const tool of ['script_update', 'screen_tap', 'game_record', 'pwsh', 'some_dsh_tool']) assert.equal(permissions.policyFor(tool), 'allow', `${tool} under full access`)
  assert.deepEqual(permissions.deniedTools(), [], 'nothing hidden under full access')
  assert.equal(permissions.sandboxed, false)
  assert.deepEqual(permissions.state().areas, { 'scripts-install': 'deny', screen: 'ask' }, 'the settings are kept for 标准')
  await assert.rejects(permissions.setArea('nope', 'allow'), /没有这个权限范围/)

  await permissions.setArea('screen', 'default')
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { mode: string; areas: Record<string, string> }
  assert.deepEqual(saved, { mode: 'full', since: 1, areas: { 'scripts-install': 'deny' } })

  writeFileSync(file, JSON.stringify({ mode: 'ask', areas: { web: 'allow', gone: 'deny', run: 'sometimes' } }))
  const again = new Permissions(file)
  await again.load()
  assert.deepEqual(again.state().areas, { web: 'allow' })
  assert.equal(again.mode, 'standard', 'the old 每次确认 is read as standard')
  assert.equal(again.policyFor('web_fetch'), 'allow')
  assert.equal(again.sandboxed, true)
  await again.setArea('shell', 'ask')
  assert.equal(again.sandboxed, true)
  await again.setArea('shell', 'allow')
  assert.equal(again.sandboxed, false, '运行命令 allowed: no sandbox')
})

test('areas set to 不允许 hide their tools from agents; dsh\'s own (shell) only refuse when they ask', async () => {
  const permissions = new Permissions(undefined)
  assert.deepEqual(permissions.deniedTools(), [])
  await permissions.setArea('launch', 'deny')
  assert.deepEqual(permissions.deniedTools(), ['script_launch_set'])
  await permissions.setArea('shell', 'deny')
  assert.deepEqual(permissions.deniedTools(), ['script_launch_set'], 'pwsh, bash, edit, write, apply_patch stay')
  await permissions.setArea('launch', 'ask')
  assert.deepEqual(permissions.deniedTools(), [])
  await permissions.setArea('screen', 'deny')
  for (const tool of ['screen_tap', 'cua', 'cua_run_code']) assert.ok(permissions.deniedTools().includes(tool), `${tool} operates the screen`)
})

test('switching how a script starts is its own area, allowed by default, and not a change a sub-agent hands to its lead', async () => {
  const { decisionOf } = await import('@adg/protocol')
  assert.equal(areaOf('script_launch_set')?.id, 'launch')
  assert.equal(new Permissions(undefined).policyFor('script_launch_set'), 'default')
  assert.equal(decisionOf('script_launch_set', { id: 'x', background: true }), undefined)
  assert.equal(areaOf('script_background_set'), undefined, 'the old switch is gone')
})
