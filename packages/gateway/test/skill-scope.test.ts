import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { invokedSkills, SkillScope } from '../src/skill-scope.ts'

const quiet = { warn() {} }
const agentOf = (sessionId: string) => ({ session: { id: sessionId } })
type Listed = { name: string; rank: number; invocation: { modelInvocable: boolean } }
/** What an agent's catalog shows of the provider's list: the skills a model may invoke (dsh-tool-skill). */
const names = async (scope: SkillScope, invalidate: () => void, scopeKey?: unknown) =>
  ((await scope.provider(invalidate).list(scopeKey === undefined ? {} : { scope: scopeKey })) as Listed[]).filter(s => s.invocation.modelInvocable).map(s => s.name).sort()

test("dsh's own skills that bypass the skill folders are taken over, so no agent of the app sees them", async () => {
  const scope = new SkillScope(undefined, quiet)
  const provider = scope.provider(() => {})
  const listed = await provider.list({ scope: agentOf('s1') }) as Listed[]
  const acl = listed.find(s => s.name === 'diagnose-windows-sandbox-acl')
  assert.ok(acl !== undefined && acl.rank < 600, 'listed at a better rank than dsh\'s bundled one (600), so it wins')
  assert.deepEqual(acl.invocation, { modelInvocable: false, userInvocable: false }, 'and nobody may invoke it: the catalogs leave it out')
  assert.equal(await provider.get({ locator: acl.name } as never), undefined)
  scope.limitTo(session => session !== 'other-chat')
  assert.deepEqual(await provider.list({ scope: agentOf('other-chat') }), [], 'a shared dsh\'s other chats keep dsh\'s skills')
})

test('a skill about a tool is seen by the agents that have the tool; for the others its name stays taken', async () => {
  const scope = new SkillScope(undefined, quiet)
  scope.register({ name: 'computer-use', description: 'd', content: 'c', source: 'bundled', tool: 'cua' })
  scope.toolsOf((agent, tool) => tool === 'cua' && (agent as { session: { id: string } }).session.id === 'child')
  assert.deepEqual(await names(scope, () => {}, agentOf('child')), ['computer-use'])
  assert.deepEqual(await names(scope, () => {}, agentOf('home')), [])
  const listed = await scope.provider(() => {}).list({ scope: agentOf('home') }) as Listed[]
  assert.equal(listed.find(s => s.name === 'computer-use')?.invocation.modelInvocable, false, "dsh's skill of that name does not show either")
  assert.deepEqual(await names(scope, () => {}), ['computer-use'], 'the 技能 page lists it')
})

function skills(scope: SkillScope) {
  scope.register({ name: 'general-tips', description: 'd', content: 'c', source: 'custom' })
  scope.register({ name: 'maa-daily', description: 'd', content: 'c', source: 'custom', owner: { scripts: ['maa'] } })
  scope.register({ name: 'm7-daily', description: 'd', content: 'c', source: 'custom', owner: { scripts: ['march7th'] } })
  scope.register({ name: 'game-arknights', description: 'd', content: 'c', source: 'custom', owner: { games: ['arknights', '明日方舟'] } })
}

test('a session sees the general skills and those of its focus; a script brings its pack and game; a list without a session sees all', async () => {
  const scope = new SkillScope(undefined, quiet)
  let invalidated = 0
  const invalidate = () => { invalidated += 1 }
  scope.provider(invalidate)
  skills(scope)
  // The local import "my-maa" uses pack "maa", which plays 明日方舟.
  scope.resolveScripts(id => (id === 'my-maa' ? { aliases: ['maa'], games: ['明日方舟'] } : { aliases: [], games: [] }))

  assert.deepEqual(await names(scope, invalidate), ['game-arknights', 'general-tips', 'm7-daily', 'maa-daily'])
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), ['general-tips'], 'never focused: general only')

  const before = invalidated
  await scope.setFocus('s1', { scripts: ['my-maa'] })
  assert.ok(invalidated > before, 'a focus change invalidates the catalog')
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), ['game-arknights', 'general-tips', 'maa-daily'])

  await scope.setFocus('s1', { scripts: ['march7th'] })
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), ['general-tips', 'm7-daily'], 'replaced: MAA’s skills are gone')
  await scope.setFocus('s1', { games: ['ARKNIGHTS'] }, 'add')
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), ['game-arknights', 'general-tips', 'm7-daily'], 'added, game ids case-insensitive')
  assert.deepEqual(await names(scope, invalidate, agentOf('s2')), ['general-tips'], 'other sessions are untouched')
})

test('focus survives a restart; the first skill of a name wins and its disposer only removes itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-scope-'))
  const first = new SkillScope(dir, quiet)
  await first.setFocus('s1', { scripts: ['maa'] })
  await new Promise(resolve => setTimeout(resolve, 50))
  const second = new SkillScope(dir, quiet)
  skills(second)
  assert.deepEqual(await names(second, () => {}, agentOf('s1')), ['general-tips', 'maa-daily'])

  const dispose = second.register({ name: 'maa-daily', description: 'other', content: 'x', source: 'hub' })
  dispose()
  assert.equal(second.ownerOf('maa-daily')?.scripts?.[0], 'maa', 'the duplicate did not replace or remove the first')
})

test('a sub-agent works on what its parent is working on, until it says otherwise', async () => {
  const scope = new SkillScope(undefined, quiet)
  scope.inheritFrom(sessionId => (sessionId === 'child' ? 'lead' : undefined))
  await scope.setFocus('lead', { scripts: ['maa'] })
  assert.deepEqual(scope.focusOf('child')?.scripts, ['maa'])
  assert.deepEqual(scope.focusOf('other')?.scripts, [], 'nobody else\'s')
  await scope.setFocus('child', { scripts: ['other-script'] })
  assert.deepEqual(scope.focusOf('child')?.scripts, ['other-script'])
  assert.deepEqual(scope.focusOf('lead')?.scripts, ['maa'], 'and its own focus does not move its parent\'s')
})

test('skills a user invokes by name are read like dsh reads them', () => {
  const user = (text: string) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  assert.deepEqual(invokedSkills([user('/maa-daily 跑一下'), user('再用 /game-arknights'), { source: { kind: 'assistant' }, content: [{ type: 'text', text: '/m7-daily' }] }, user('a/b not-a-skill')]), ['maa-daily', 'game-arknights'])
})

test('a game is the same game by its id, name or alias: a skill saved for the id shows for the script that names the game', async () => {
  const scope = new SkillScope(undefined, quiet)
  const invalidate = () => {}
  scope.provider(invalidate)
  scope.register({ name: 'starrail-reading', description: 'd', content: 'c', source: 'custom', owner: { games: ['starrail'] } })
  scope.register({ name: 'zzz-tips', description: 'd', content: 'c', source: 'custom', owner: { games: ['绝区零'] } })
  // 三月七's pack names the game it plays by its name.
  scope.resolveScripts(id => (id === 'march7th' ? { aliases: ['march7th'], games: ['崩坏：星穹铁道'] } : { aliases: [], games: [] }))
  await scope.setFocus('s1', { scripts: ['march7th'] })
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), [], 'without the games known, the id and the name do not meet')

  const games: Record<string, string> = { starrail: 'starrail', '崩坏：星穹铁道': 'starrail', 星铁: 'starrail' }
  scope.resolveGames(key => games[key.trim().toLowerCase()])
  assert.deepEqual(await names(scope, invalidate, agentOf('s1')), ['starrail-reading'], 'the script’s game, named by name, is the skill’s, saved by id')
  await scope.setFocus('s2', { games: ['星铁'] })
  assert.deepEqual(await names(scope, invalidate, agentOf('s2')), ['starrail-reading'], 'an alias in the focus')
  await scope.setFocus('s3', { games: ['绝区零'] })
  assert.deepEqual(await names(scope, invalidate, agentOf('s3')), ['zzz-tips'], 'a game no pack knows still matches by its words')
})
