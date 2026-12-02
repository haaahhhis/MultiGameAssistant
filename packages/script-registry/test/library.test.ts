import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { EnvHost } from '@adg/installer'
import type { ScriptJob } from '@adg/protocol'
import { makeZip, startFakeGitHub, type FakeRelease } from '@adg/test-kit'
import { ScriptLibrary } from '../src/library.ts'
import { scriptTools, TOOL_NAMES } from '../src/tools.ts'

const PACK = `id: tool
name: Fake Tool
family: gui-config
source:
  github: Owner/Tool
  release:
    asset: 'Tool-v{version}-win-x64.zip'
install:
  requires:
    - kind: dotnet-desktop-runtime
      version: '>=8'
config:
  files:
    - path: config/*.json
      format: json
detect:
  files: [tool.exe, config]
`

const release = (version: string, day: number, extra: Record<string, string> = {}): FakeRelease => ({
  tag: `v${version}`,
  publishedAt: `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`,
  assets: [
    { name: `Tool-v${version}-win-x64.zip`, content: makeZip({ [`Tool-${version}/`]: '', [`Tool-${version}/tool.exe`]: `MZ ${version}`, [`Tool-${version}/config/gui.json`]: '{"default":true}', ...extra }) },
    { name: `Tool-v${version}-linux.tar.gz`, content: 'nope' },
  ],
})

const noDotnet: EnvHost = { exec: async () => undefined, exists: async () => false, listDir: async () => [], env: () => undefined }

async function setup(releases: FakeRelease[]) {
  const root = mkdtempSync(join(tmpdir(), 'adg-lib-'))
  const packs = join(root, 'packs')
  mkdirSync(join(packs, 'tool'), { recursive: true })
  writeFileSync(join(packs, 'tool', 'adg.script.yaml'), PACK)
  mkdirSync(join(packs, 'broken'))
  writeFileSync(join(packs, 'broken', 'adg.script.yaml'), 'id: other\nname: Mismatch\n')
  const github = await startFakeGitHub({ repos: { 'Owner/Tool': releases, 'Stranger/Thing': [{ tag: '1.0', assets: [{ name: 'thing-win64.zip', content: makeZip({ 'thing.exe': 'MZ' }) }] }] } })
  const jobs: ScriptJob[] = []
  const changed: (string | undefined)[] = []
  const library = new ScriptLibrary({
    toolsDir: join(root, 'tools'),
    dataDir: join(root, 'data'),
    packDirs: [packs],
    defaults: { apiBase: github.url },
    credential: async () => undefined,
    credentialConfigured: async () => false,
    envHost: noDotnet,
    onChanged: id => changed.push(id),
    onJob: job => jobs.push(job),
    log: { info() {}, warn() {} },
  })
  await library.start()
  return { root, github, library, jobs, changed }
}

test('install, and update with config carried over: the new version replaces the old, none is kept', async () => {
  const { root, github, library, jobs } = await setup([release('1.0.0', 1)])
  try {
    const list = library.list()
    assert.deepEqual(list.packs.find(p => p.id === 'tool')?.repo, 'Owner/Tool')
    assert.match(list.packs.find(p => p.id === 'broken')?.error ?? '', /must match its directory name/)

    const first = await library.install({ repo: 'Owner/Tool' }).done
    assert.equal(first.phase, 'done', first.error)
    assert.equal(first.version, '1.0.0')
    const phases = jobs.filter(j => j.id === first.id).map(j => j.phase)
    for (const phase of ['queued', 'resolving', 'downloading', 'extracting', 'checking', 'done']) assert.ok(phases.includes(phase as never), `saw ${phase}`)

    let info = library.get('tool')
    assert.equal(info.current, '1.0.0')
    assert.equal(info.dir, join(root, 'tools', 'tool', '1.0.0'))
    assert.equal(readFileSync(join(info.dir!, 'tool.exe'), 'utf8'), 'MZ 1.0.0', 'the archive root folder was lifted')
    assert.ok(!existsSync(join(root, 'tools', 'tool', '.downloads', 'Tool-v1.0.0-win-x64.zip')), 'the archive is removed after unpacking')
    assert.equal(info.env?.ok, false)
    assert.equal(info.env?.items[0]?.fix?.kind, 'installer')
    assert.equal(info.family, 'gui-config')

    // The user changes a setting; an update must keep it.
    writeFileSync(join(info.dir!, 'config', 'gui.json'), '{"mine":true}')
    assert.deepEqual(await library.update('tool').then(r => r.upToDate), true)

    github.close()
    const next = await startFakeGitHub({ repos: { 'Owner/Tool': [release('1.0.0', 1), release('1.1.0', 2), release('1.2.0', 3)] } })
    await library.setSettings({ apiBase: next.url })
    try {
      const update = await library.update('tool')
      assert.equal(update.upToDate, false)
      const job = update.upToDate ? undefined : await update.done
      assert.equal(job?.phase, 'done', job?.error)
      info = library.get('tool')
      assert.equal(info.current, '1.2.0')
      assert.equal(readFileSync(join(info.dir!, 'config', 'gui.json'), 'utf8'), '{"mine":true}', 'config carried over')
      assert.deepEqual(info.versions.map(v => v.version), ['1.2.0'])
      assert.ok(!existsSync(join(root, 'tools', 'tool', '1.0.0')), 'the version it replaced is deleted')

      // Installing 1.1.0 explicitly replaces 1.2.0 the same way.
      const third = await library.install({ repo: 'Owner/Tool', tag: 'v1.1.0' }).done
      assert.equal(third.phase, 'done', third.error)
      info = library.get('tool')
      assert.deepEqual(info.versions.map(v => v.version), ['1.1.0'])
      assert.ok(!existsSync(join(root, 'tools', 'tool', '1.2.0')), 'the version it replaced is deleted')
    } finally {
      await next.close()
    }

    // State survives a restart.
    const reopened = new ScriptLibrary({
      toolsDir: join(root, 'tools'), dataDir: join(root, 'data'), packDirs: [join(root, 'packs')],
      credential: async () => undefined, credentialConfigured: async () => false, envHost: noDotnet,
      onChanged() {}, onJob() {}, log: { info() {}, warn() {} },
    })
    await reopened.start()
    assert.equal(reopened.get('tool').current, '1.1.0')
  } finally {
    await github.close().catch(() => {})
  }
})

test('earlier versions and update backups kept by older versions of the app are deleted at start, the current one stays', async () => {
  const { root, github, library } = await setup([release('1.0.0', 1)])
  try {
    assert.equal((await library.install({ repo: 'Owner/Tool' }).done).phase, 'done')
    library.dispose()
    // As an older version left it: a previous version beside the current one, and an update backup.
    const old = join(root, 'tools', 'tool', '0.9.0')
    const backup = join(root, 'tools', 'tool', '.local-backup', '1')
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, 'tool.exe'), 'MZ 0.9.0')
    mkdirSync(join(backup, 'files'), { recursive: true })
    const file = join(root, 'data', 'scripts.json')
    const state = JSON.parse(readFileSync(file, 'utf8'))
    state.scripts[0].versions.push({ version: '0.9.0', dir: old, installedAt: 1 })
    state.scripts[0].backups = [{ dir: backup, to: '1.0.0', at: 1, added: [], saved: [] }]
    state.settings.keepVersions = 3
    writeFileSync(file, JSON.stringify(state))

    const reopened = new ScriptLibrary({
      toolsDir: join(root, 'tools'), dataDir: join(root, 'data'), packDirs: [join(root, 'packs')],
      credential: async () => undefined, credentialConfigured: async () => false, envHost: noDotnet,
      onChanged() {}, onJob() {}, log: { info() {}, warn() {} },
    })
    await reopened.start()
    assert.deepEqual(reopened.get('tool').versions.map(v => v.version), ['1.0.0'])
    for (let i = 0; i < 50 && (existsSync(old) || existsSync(backup)); i++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(!existsSync(old) && !existsSync(backup), 'their folders deleted')
    assert.ok(existsSync(join(root, 'tools', 'tool', '1.0.0', 'tool.exe')), 'the current version stays')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.scripts[0].backups, undefined)
    reopened.dispose()
  } finally {
    await github.close()
  }
})

test('one job per script, and failures name what was available', async () => {
  const { github, library } = await setup([{ tag: 'v2.0.0', assets: [{ name: 'Tool-v2.0.0-linux.tar.gz', content: 'x' }] }])
  try {
    const failed = await library.install({ repo: 'Owner/Tool' }).done
    assert.equal(failed.phase, 'failed')
    assert.match(failed.error ?? '', /没有文件匹配脚本包规则.*可选文件：Tool-v2\.0\.0-linux\.tar\.gz/)

    github.fault({ kind: 'status', status: 500 }, 1)
    const started = library.install({ repo: 'Owner/Tool' })
    assert.throws(() => library.install({ repo: 'Owner/Tool' }), /正在进行另一个任务/)
    assert.equal((await started.done).phase, 'failed')
  } finally {
    await github.close()
  }
})

test('local import recognizes the pack, never moves files, and remove never deletes them', async () => {
  const { root, github, library } = await setup([])
  try {
    const dir = join(root, 'My Tool')
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'tool.exe'), 'MZ')
    const info = await library.import({ path: dir })
    assert.equal(info.id, 'tool')
    assert.equal(info.packId, 'tool')
    assert.equal(info.source.kind, 'local')
    assert.equal(info.dir, dir)
    assert.ok(info.env !== undefined, 'the pack requirements were checked')
    assert.equal((await library.import({ path: dir })).id, 'tool', 'importing the same directory again returns the same entry')

    const other = join(root, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'run.bat'), '@echo off')
    const plain = await library.import({ path: other })
    assert.equal(plain.id, 'other')
    assert.equal(plain.packId, undefined)
    assert.deepEqual(plain.probe?.executables, ['run.bat'])

    assert.throws(() => library.install({ repo: 'Owner/Tool' }), /已被本地导入/)
    await assert.rejects(library.import({ path: join(root, 'missing') }), /不是一个存在的目录/)

    await library.remove('tool', true)
    assert.ok(existsSync(join(dir, 'tool.exe')), 'an imported directory is never deleted')
    assert.equal(library.list().scripts.some(s => s.id === 'tool'), false)
  } finally {
    await github.close()
  }
})

test('the install tool asks for approval only for repositories no built-in pack describes', async () => {
  const { github, library } = await setup([release('1.0.0', 1)])
  try {
    const asked: string[] = []
    const tools = scriptTools(library, async (_exec, reason) => { asked.push(reason) })
    const install = tools.find(t => t.name === TOOL_NAMES.install)!
    const exec = { signal: new AbortController().signal } as never

    const curated = await install.execute({ repo: 'Owner/Tool' }, exec) as { ok: boolean; version: string }
    assert.equal(curated.ok, true)
    assert.equal(asked.length, 0)

    const stranger = await install.execute({ repo: 'Stranger/Thing' }, exec) as { ok: boolean; script: string }
    assert.equal(stranger.ok, true)
    assert.equal(stranger.script, 'thing')
    assert.equal(asked.length, 1)
    assert.match(asked[0]!, /Stranger\/Thing/)

    const refusing = scriptTools(library, async () => { throw new Error('用户拒绝了这个操作') })
    await assert.rejects(refusing.find(t => t.name === TOOL_NAMES.install)!.execute({ repo: 'Stranger/Thing', id: 'thing2' }, exec), /用户拒绝/)
    assert.equal(library.list().scripts.some(s => s.id === 'thing2'), false)
  } finally {
    await github.close()
  }
})

test('after the tools folder moves, scripts in the former one keep working, move over with their next update, and are still pruned and removed', async () => {
  const { root, github, library } = await setup([release('1.0.0', 1)])
  const former = join(root, 'tools')
  const moved = join(root, 'install', 'scripts')
  try {
    assert.equal((await library.install({ repo: 'Owner/Tool' }).done).phase, 'done')
    writeFileSync(join(former, 'tool', '1.0.0', 'config', 'gui.json'), '{"mine":true}')
    mkdirSync(join(former, '_shared', 'platform-tools'), { recursive: true })
  } finally {
    await github.close()
  }
  const next = await startFakeGitHub({ repos: { 'Owner/Tool': [release('1.0.0', 1), release('1.1.0', 2), release('1.2.0', 3)] } })
  try {
    const reopened = new ScriptLibrary({
      toolsDir: moved, formerToolsDirs: [former], dataDir: join(root, 'data'), packDirs: [join(root, 'packs')],
      defaults: { apiBase: next.url },
      credential: async () => undefined, credentialConfigured: async () => false, envHost: noDotnet,
      onChanged() {}, onJob() {}, log: { info() {}, warn() {} },
    })
    await reopened.start()
    await reopened.setSettings({ apiBase: next.url })
    assert.equal(reopened.get('tool').dir, join(former, 'tool', '1.0.0'), 'an installed script stays where it is')
    assert.equal(reopened.sharedDir, join(former, '_shared'), 'adb fetched before the move is still used')
    assert.deepEqual(reopened.protectedDirs().slice(0, 2), [moved, former], 'the agent may change neither folder')

    const update = await reopened.update('tool')
    assert.equal(update.upToDate, false)
    if (!update.upToDate) assert.equal((await update.done).phase, 'done')
    const info = reopened.get('tool')
    assert.equal(info.dir, join(moved, 'tool', '1.2.0'), 'the new version goes to the new folder')
    assert.equal(readFileSync(join(info.dir!, 'config', 'gui.json'), 'utf8'), '{"mine":true}', 'its config came along')

    assert.equal((await reopened.install({ repo: 'Owner/Tool', tag: 'v1.1.0' }).done).phase, 'done')
    assert.ok(!existsSync(join(former, 'tool', '1.0.0')), 'a version in the former folder is deleted like any other once replaced')

    await reopened.remove('tool', true)
    assert.ok(!existsSync(join(former, 'tool')) && !existsSync(join(moved, 'tool')), 'removing deletes it from both folders')
  } finally {
    await next.close()
  }
})

test("the agent's own script pack can be deleted, and goes with the last script it describes; shipped ones stay", async () => {
  const root = mkdtempSync(join(tmpdir(), 'adg-own-pack-'))
  const own = join(root, 'data', 'packs', 'mine')
  mkdirSync(own, { recursive: true })
  writeFileSync(join(own, 'adg.script.yaml'), PACK.replace('id: tool', 'id: mine').replace('Owner/Tool', 'Owner/Mine'))
  mkdirSync(join(root, 'packs', 'tool'), { recursive: true })
  writeFileSync(join(root, 'packs', 'tool', 'adg.script.yaml'), PACK)
  const library = new ScriptLibrary({
    toolsDir: join(root, 'tools'), dataDir: join(root, 'data'), packDirs: [join(root, 'packs')],
    credential: async () => undefined, credentialConfigured: async () => false, envHost: noDotnet,
    onChanged() {}, onJob() {}, log: { info() {}, warn() {} },
  })
  await library.start()
  const packOf = (id: string) => library.list().packs.find(p => p.id === id)
  assert.deepEqual([packOf('mine')?.own, packOf('tool')?.own], [true, undefined])
  await assert.rejects(library.removePack('tool'), /软件自带/)

  // Two scripts with it: removing one keeps it, removing the last deletes it.
  for (const name of ['a', 'b']) mkdirSync(join(root, name), { recursive: true })
  const a = await library.import({ path: join(root, 'a'), id: 'a', packId: 'mine' })
  const b = await library.import({ path: join(root, 'b'), id: 'b', packId: 'mine' })
  await library.remove(a.id)
  assert.ok(existsSync(own), 'another script still uses it')
  await library.remove(b.id)
  assert.ok(!existsSync(own), 'gone with its last script')
  assert.equal(packOf('mine'), undefined)

  // Deleted by hand: the script it described stays, without it.
  mkdirSync(own, { recursive: true })
  writeFileSync(join(own, 'adg.script.yaml'), PACK.replace('id: tool', 'id: mine').replace('Owner/Tool', 'Owner/Mine'))
  await library.reloadPacks()
  const c = await library.import({ path: join(root, 'a'), id: 'c', packId: 'mine' })
  await library.removePack('mine')
  assert.ok(!existsSync(own))
  assert.equal(library.get(c.id).packId, undefined)
  library.dispose()
})
