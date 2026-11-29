import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { chooseAsset, expand, globToRegExp, versionOfTag } from '../src/match.ts'
import { PackError, parseManifest } from '../src/parse.ts'

const MAA = `
id: maa
name: MaaAssistantArknights
family: gui-config
source:
  github: MaaAssistantArknights/MaaAssistantArknights
  release:
    asset: 'MAA-v{version}-win-x64.zip'
install:
  requires:
    - kind: dotnet-desktop-runtime
      version: '>=8'
config:
  files:
    - path: config/gui.json
      format: json
detect:
  files: [MAA.exe, MaaCore.dll]
launch:
  exe: MAA.exe
tasks:
  - id: daily
    title: 日常
`

test('a manifest parses with defaults filled in', () => {
  const pack = parseManifest(MAA)
  assert.equal(pack.id, 'maa')
  assert.equal(pack.schema, 1)
  assert.equal(pack.source.release?.channel, 'stable')
  assert.deepEqual(pack.install.requires.map(r => r.kind), ['dotnet-desktop-runtime'])
  assert.equal(pack.config.files[0]?.format, 'json')
  assert.equal(pack.tasks.length, 1)
  assert.equal(pack.tasks[0]?.resources.input, 'none')
})

test('the smallest manifest is an id and a name', () => {
  const pack = parseManifest('id: tiny\nname: Tiny\n')
  assert.deepEqual(pack.install.requires, [])
  assert.deepEqual(pack.config.files, [])
})

test('schema and YAML errors name the file and every bad path', () => {
  assert.throws(() => parseManifest('id: Bad Id\nname: x\nconfig:\n  files:\n    - path: ../outside.json\n      format: json\n', 'packs/x/adg.script.yaml'), (error: unknown) => {
    assert.ok(error instanceof PackError)
    assert.match(error.message, /^packs\/x\/adg\.script\.yaml: /)
    assert.ok(error.issues.some(i => i.startsWith('id:')))
    assert.ok(error.issues.some(i => i.startsWith('config.files.0.path:')))
    return true
  })
  assert.throws(() => parseManifest('id: [unclosed\n'), PackError)
})

test('globs, templates and tags', () => {
  assert.ok(globToRegExp('MAA-v*-win-x64.zip').test('maa-v6.19.0-WIN-x64.zip'))
  assert.ok(!globToRegExp('MAA-v*-win-x64.zip').test('MAA-v6.19.0-win-x64.zip.sha256'))
  assert.equal(expand('MAA-v{version}-win-x64.zip', { version: '6.19.0' }), 'MAA-v6.19.0-win-x64.zip')
  assert.throws(() => expand('{versoin}', { version: '1' }), /unknown placeholder \{versoin\}/)
  assert.equal(versionOfTag('v6.19.0'), '6.19.0')
  assert.equal(versionOfTag('2026.10.1'), '2026.10.1')
})

const asset = (name: string, size = 1) => ({ name, size })

test('pack globs pick the asset, in order', () => {
  const assets = [asset('MAA-v6.19.0-linux-x86_64.tar.gz'), asset('MAA-v6.19.0-win-x64.zip'), asset('MAA-v6.19.0-win-arm64.zip')]
  const chosen = chooseAsset(assets, { globs: ['MAA-v{version}-win-x64.zip'], tag: 'v6.19.0' })
  assert.equal(chosen.asset?.name, 'MAA-v6.19.0-win-x64.zip')
  assert.equal(chooseAsset(assets, { globs: ['nothing-*.zip'] }).asset, undefined)
})

test('without globs the heuristic prefers this platform and architecture', () => {
  const pick = (...names: string[]) => chooseAsset(names.map(n => asset(n))).asset?.name
  assert.equal(pick('MAA-v6.19.0-macos-universal.dmg', 'MAA-v6.19.0-win-arm64.zip', 'MAA-v6.19.0-win-x64.zip', 'MAA-v6.19.0-linux-x86_64.tar.gz'), 'MAA-v6.19.0-win-x64.zip')
  assert.equal(pick('MaaEnd-win-x86_64-v1.2.0.zip', 'MaaEnd-linux-x86_64-v1.2.0.tar.gz', 'MaaEnd-android-v1.2.0.apk'), 'MaaEnd-win-x86_64-v1.2.0.zip')
  assert.equal(pick('Source code.zip', 'March7thAssistant_v2026.10.17.zip', 'March7thAssistant_v2026.10.17_full.zip', 'checksums.txt'), 'March7thAssistant_v2026.10.17_full.zip')
  assert.equal(pick('tool-update-patch.zip', 'tool-portable.zip'), 'tool-portable.zip')
  assert.equal(pick('app.AppImage', 'app.deb'), undefined, 'nothing for Windows')
  assert.equal(chooseAsset([]).asset, undefined)
})

const RUNNABLE = `
id: tool
name: Tool
launch:
  exe: tool.exe
  args: ['--quiet']
  stopAfterDone: true
tasks:
  - id: daily
    title: 日常
    params:
      stage: { type: string, default: '1-7' }
      medicine: { type: integer, default: 0, enum: [0, 1, 2, 3] }
      fast: { type: boolean, default: false }
    args: ['run', '--stage={stage}']
    patches:
      - file: config/gui.json
        set:
          - path: [Configurations, Default, Connect.Address]
            value: '{adb}'
          - path: [Configurations, Default, Medicine]
            value: '{medicine}'
    resources: { input: adb, emulator: mumu }
logs:
  sources:
    - path: debug/gui.log
  rules:
    - { match: '任务已全部完成', level: done }
`

test('runnable packs: tasks, patches, logs and resources validate', () => {
  const pack = parseManifest(RUNNABLE)
  assert.equal(pack.tasks[0]?.resources.input, 'adb')
  assert.equal(pack.tasks[0]?.success, 'exit-code')
  assert.equal(pack.launch?.stopGraceSeconds, 10)
  assert.equal(pack.logs.rules[0]?.level, 'done')
  assert.throws(() => parseManifest('id: x\nname: X\ntasks:\n  - { id: a, title: A }\n'), /tasks need a launch section/)
  assert.throws(() => parseManifest('id: x\nname: X\nlaunch: { exe: x.exe }\ntasks:\n  - { id: a, title: A }\n  - { id: a, title: B }\n'), /duplicate task id a/)
  assert.throws(() => parseManifest('id: x\nname: X\nlogs:\n  rules:\n    - { match: "(", level: done }\n'), /invalid regular expression/)
  assert.throws(() => parseManifest('id: x\nname: X\nlaunch: { exe: ../evil.exe }\n'), /inside the script directory/)
})

test('rendering fills defaults, coerces parameters and keeps types for whole placeholders', async () => {
  const { renderTask, TaskInputError } = await import('../src/render.ts')
  const pack = parseManifest(RUNNABLE)
  const run = renderTask(pack, 'daily', { stage: 'CE-6', medicine: '2' }, { adb: '127.0.0.1:16384' })
  assert.deepEqual(run.args, ['--quiet', 'run', '--stage=CE-6'])
  assert.deepEqual(run.params, { stage: 'CE-6', medicine: 2, fast: false })
  assert.deepEqual(run.patches[0]?.set.map(s => s.value), ['127.0.0.1:16384', 2])

  assert.throws(() => renderTask(pack, 'weekly'), /没有任务 weekly；可用任务：daily（日常）/)
  assert.throws(() => renderTask(pack, 'daily', { medicine: 9 }, { adb: 'x' }), /只能是：0、1、2、3/)
  assert.throws(() => renderTask(pack, 'daily', { colour: 'red' }, { adb: 'x' }), /没有参数 colour/)
  assert.throws(() => renderTask(pack, 'daily', { fast: 'yes' }, { adb: 'x' }), /true 或 false/)
  assert.throws(() => renderTask(pack, 'daily', {}, {}), (e: unknown) => e instanceof TaskInputError && /\{adb\}/.test(e.message))
})

test('recovery entries name a rule tag, stalled or failed; stallAfter is a duration', () => {
  const pack = parseManifest(`${MAA}logs:
  stallAfter: 8m
  rules:
    - { match: '重连失败', level: error, tag: adb-disconnected }
    - { match: '截图失败', level: warning }
recovery:
  - { on: adb-disconnected, do: reconnect-adb }
  - { on: adb-disconnected, do: restart, max: 2 }
  - { on: stalled, do: stop }
  - { on: warning, do: restart }
`)
  assert.deepEqual(pack.recovery.map(r => [r.on, r.do, r.max]), [['adb-disconnected', 'reconnect-adb', 1], ['adb-disconnected', 'restart', 2], ['stalled', 'stop', 1], ['warning', 'restart', 1]])
  assert.equal(pack.logs.stallAfter, '8m')
  assert.throws(() => parseManifest(`${MAA}recovery:\n  - { on: nope, do: restart }\n`), /recovery\.0\.on: no log rule has tag nope/)
  assert.throws(() => parseManifest(`${MAA}logs:\n  stallAfter: soon\n`), /stallAfter/)
})

test('equally good files that are different builds are offered, not guessed', () => {
  const tied = chooseAsset([asset('Tool-v2-win-x64-cpu.zip'), asset('Tool-v2-win-x64-gpu.zip'), asset('Tool-v2-linux.tar.gz')])
  assert.deepEqual(tied.alternatives?.map(a => a.name), ['Tool-v2-win-x64-cpu.zip', 'Tool-v2-win-x64-gpu.zip'])
  // The same package in two formats is no choice.
  const formats = chooseAsset([asset('Tool-v2-win-x64.zip'), asset('Tool-v2-win-x64.7z')])
  assert.equal(formats.alternatives, undefined)
  assert.equal(chooseAsset([asset('Tool-v2-win-x64.zip')]).alternatives, undefined)
})

test('keys the schema does not know are named, so a pack does not lose them without a word', async () => {
  const { strayKeys } = await import('../src/parse.ts')
  const text = [
    'id: maaend', 'name: MaaEnd', 'troubleshooting:', '  - { problem: x, fix: y }',
    'guide:', '  overview: 说明', '  faq: []',
    'tasks:', '  - { id: run, title: 运行, timeout: 3 }',
    'routines:', '  - { id: base, name: 基建, period: daily, logs: x }',
    'logs:', '  rules:', '    - { match: a, level: info, note: b }',
  ].join('\n')
  assert.deepEqual(strayKeys(text), ['troubleshooting', 'guide.faq', 'logs.rules[0].note', 'tasks[0].timeout', 'routines[0].logs'])
  assert.deepEqual(strayKeys('id: x\nname: x\nguide:\n  troubleshooting: []\n'), [])
  assert.deepEqual(strayKeys('{ not yaml'), [], 'unreadable: parseManifest says why')
})
