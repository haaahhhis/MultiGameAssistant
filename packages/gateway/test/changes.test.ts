import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DECISION_AREAS } from '@adg/protocol'
import { HELD_FOR_MS, HeldChanges, heldNote, pendingChangesTool, summarize } from '../src/changes.ts'

const area = (id: string) => DECISION_AREAS.find(a => a.id === id)!
const exec = (sessionId: string) => ({ callId: 'call-1', agent: { session: { id: sessionId } }, signal: new AbortController().signal }) as never

test('a held change keeps the call as made, and shows it in a line without the long texts', () => {
  const store = new HeldChanges(undefined)
  const pack = 'id: maa\n'.padEnd(5000, '#')
  const change = store.hold({ tool: 'pack_propose', args: { id: 'maa', manifest: pack }, area: area('scripts-install'), from: 'sub-1', lead: 'lead-1' })
  assert.equal(change.args['manifest'], pack, 'the whole pack is kept for applying')
  assert.match(change.summary, /^id=maa，manifest=「id: maa #+…」（5000 字）$/)
  assert.ok(change.summary.length < 120)
  assert.match(heldNote(change), new RegExp(`没有执行.*安装、更新、删除脚本，写脚本包.*${change.id}.*不要换别的办法`))
  assert.equal(summarize({ a: '', b: null, c: 1 }), 'c=1', 'empty arguments left out')
})

test('the lead sees, applies and drops what its sub-agents left; nobody else does', async () => {
  const store = new HeldChanges(undefined)
  const config = store.hold({ tool: 'script_config_set', args: { id: 'march7th', changes: { a: 1 } }, area: area('scripts-config'), from: 'sub-1', lead: 'lead-1' })
  const skill = store.hold({ tool: 'skill_save', args: { name: 'x' }, area: area('skills'), from: 'sub-1', lead: 'lead-1' })
  const other = store.hold({ tool: 'skill_save', args: { name: 'y' }, area: area('skills'), from: 'sub-9', lead: 'lead-9' })
  const ran: Array<{ tool: string; args: unknown; as: string }> = []
  const tool = pendingChangesTool({
    store,
    run: async (name, args, e) => {
      ran.push({ tool: name, args, as: (e as { agent: { session: { id: string } } }).agent.session.id })
      if (name === 'skill_save') throw new Error('用户拒绝了这个操作')
      return { ok: true }
    },
  })
  const listed = await tool.execute({ action: 'list' }, exec('lead-1')) as { waiting: Array<{ id: string; summary: string }> }
  assert.deepEqual(listed.waiting.map(c => c.id), [config.id, skill.id], 'its own, oldest first')
  const full = await tool.execute({ action: 'list', id: config.id }, exec('lead-1')) as { args: string }
  assert.match(full.args, /"changes"/)
  await assert.rejects(tool.execute({ action: 'apply', ids: [other.id] }, exec('lead-1')), /没有这些待定改动/, 'another lead\'s')

  const applied = await tool.execute({ action: 'apply', ids: [config.id, skill.id] }, exec('lead-1')) as { applied: Array<{ id: string; ok: boolean; result: string }> }
  assert.deepEqual(ran.map(r => [r.tool, r.as]), [['script_config_set', 'lead-1'], ['skill_save', 'lead-1']], 'made as the lead\'s own calls, in order')
  assert.deepEqual(ran[0]!.args, { id: 'march7th', changes: { a: 1 } })
  assert.deepEqual(applied.applied.map(r => [r.id, r.ok]), [[config.id, true], [skill.id, false]])
  assert.match(applied.applied[1]!.result, /用户拒绝/)
  assert.equal(store.get(config.id)!.state, 'applied')
  assert.equal(store.get(skill.id)!.state, 'failed')
  await assert.rejects(tool.execute({ action: 'apply', ids: [config.id] }, exec('lead-1')), /已经决定过了/)
  await tool.execute({ action: 'discard', ids: [skill.id], reason: '用户不要' }, exec('lead-1'))
  await assert.rejects(tool.execute({ action: 'apply', ids: [skill.id] }, exec('lead-1')), /已经决定过了/, 'a failed one can be dropped')

  await tool.execute({ action: 'discard', ids: [other.id], reason: '用户没要' }, exec('lead-9'))
  assert.equal(store.get(other.id)!.state, 'discarded')
  assert.deepEqual(await tool.execute({ action: 'list' }, exec('lead-9')), { waiting: [], note: '没有待定改动。' })
  await assert.rejects(tool.execute({ action: 'apply' }, exec('lead-1')), /apply 要写 ids/)
})

test('a change that failed when made stays with its lead, also over a restart, and can be made again', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-held-')), 'held-changes.json')
  const pack = { pack_id: 'maa-end', manifest: 'id: maa-end\n'.padEnd(5000, '#') }
  const first = new HeldChanges(file)
  const change = first.hold({ tool: 'pack_propose', args: pack, area: area('scripts-install'), from: 'sub-1', lead: 'lead-1' })
  const missing = pendingChangesTool({ store: first, run: async name => { throw new Error(`${name} 现在不可用（提供它的插件没有加载）`) } })
  type Applied = { applied: Array<{ ok: boolean; result: string }>; note?: string }
  const failed = await missing.execute({ action: 'apply', ids: [change.id] }, exec('lead-1')) as Applied
  assert.deepEqual(failed.applied.map(r => r.ok), [false])
  assert.match(failed.note!, /还留着.*再 apply.*用户拒绝的.*不要再 apply/)
  await first.saved()

  const store = new HeldChanges(file)
  const ran: unknown[] = []
  const tool = pendingChangesTool({ store, run: async (_name, args) => { ran.push(args); return { ok: true } } })
  const listed = await tool.execute({ action: 'list' }, exec('lead-1')) as { waiting: Array<{ id: string; failed?: string }>; note?: string }
  assert.deepEqual(listed.waiting.map(c => [c.id, c.failed]), [[change.id, 'pack_propose 现在不可用（提供它的插件没有加载）']], 'listed with why it failed')
  assert.match(listed.note!, /内容没有丢/)
  const again = await tool.execute({ action: 'apply', ids: [change.id] }, exec('lead-1')) as Applied
  assert.deepEqual(again.applied.map(r => r.ok), [true])
  assert.equal(again.note, undefined)
  assert.deepEqual(ran, [pack], 'the whole pack, as the sub-agent wrote it')
  assert.deepEqual(await tool.execute({ action: 'list' }, exec('lead-1')), { waiting: [], note: '没有待定改动。' })
  await store.saved()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [], 'made: no longer kept')
})

test('a lead\'s other conversation of the same agent sees them too', async () => {
  const store = new HeldChanges(undefined)
  const change = store.hold({ tool: 'skill_save', args: {}, area: area('skills'), from: 's', lead: 'home-old' })
  const tool = pendingChangesTool({ store, run: async () => 'ok', sameAgent: (a, b) => a.startsWith('home') && b.startsWith('home') })
  const listed = await tool.execute({ action: 'list' }, exec('home-new')) as { waiting: Array<{ id: string }> }
  assert.deepEqual(listed.waiting.map(c => c.id), [change.id])
})

test('what is still to decide survives a restart, for a week', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-held-')), 'held-changes.json')
  let now = 1_000_000
  const store = new HeldChanges(file, () => now)
  const kept = store.hold({ tool: 'skill_save', args: { name: 'a' }, area: area('skills'), from: 's', lead: 'l' })
  const done = store.hold({ tool: 'skill_save', args: { name: 'b' }, area: area('skills'), from: 's', lead: 'l' })
  store.settle(done.id, 'applied', 'ok')
  await store.saved()
  assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as Array<{ id: string }>).map(c => c.id), [kept.id], 'decided ones are not kept')
  const again = new HeldChanges(file, () => now)
  assert.deepEqual(again.waiting('l').map(c => c.id), [kept.id])
  now += HELD_FOR_MS + 1
  assert.deepEqual(again.waiting('l'), [], 'gone after a week')
})
