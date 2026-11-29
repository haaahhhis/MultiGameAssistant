import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseXml, readApkInfo, ResourceTable, Zip } from '../src/apk.ts'
import { compiledXml, memory, PNG, REF, resourceTable, sampleApk, STRING, zip } from './apk-fixture.ts'
import { deviceFile, DeviceApps, parsePackageList, rankApps, type ExecBuffer } from '../src/apps.ts'
import { findRunningEmulators } from '../src/detect.ts'
import type { Exec } from '../src/mumu.ts'

test('an APK gives its Chinese name and its sharpest bitmap icon', async () => {
  for (const options of [{}, { utf8Xml: true }, { sparse: true }]) {
    const info = await readApkInfo([await Zip.open(memory(sampleApk(options)))])
    assert.equal(info.label, '明日方舟')
    assert.equal(info.icon?.mediaType, 'image/png')
    assert.equal(info.icon?.data.subarray(4).toString(), 'xxxhdpi')
  }
})

test('compiled XML and the resource table read back as written', () => {
  const long = '一'.repeat(70)
  const xml = parseXml(compiledXml({ name: 'manifest', attrs: [{ name: 'label', id: 0x01010001, type: STRING, data: 0, raw: long }] }, true))
  assert.equal(xml[0]?.name, 'manifest')
  assert.equal(xml[0]?.attributes[0]?.raw, long)
  assert.equal(xml[0]?.attributes[0]?.id, 0x01010001)
  const table = new ResourceTable(resourceTable([[[{ type: REF, data: 0x7f010001 }], [{ type: STRING, string: long }]]]))
  assert.deepEqual(table.resolve(0x7f010000).map(v => v.string), [long])
})

test('an adaptive-only icon becomes an SVG of its colour and bitmap layers', async () => {
  const ICON = 0x7f010000
  const FG = 0x7f030000
  const BG = 0x7f040000
  const adaptive = compiledXml({ name: 'adaptive-icon', attrs: [], children: [
    { name: 'background', attrs: [{ name: 'drawable', id: 0x01010199, type: REF, data: BG }] },
    { name: 'foreground', attrs: [{ name: 'drawable', id: 0x01010199, type: REF, data: FG }] },
  ] })
  const manifest = compiledXml({ name: 'manifest', attrs: [], children: [{ name: 'application', attrs: [
    { name: 'label', id: 0x01010001, type: STRING, data: 0, raw: '原神' },
    { name: 'icon', id: 0x01010002, type: REF, data: ICON },
  ] }] })
  const arsc = resourceTable([
    [[{ density: 0xfffe, type: STRING, string: 'res/mipmap-anydpi-v26/ic_launcher.xml' }]],
    [[{ type: STRING, string: 'unused' }]],
    [[{ density: 480, type: STRING, string: 'res/drawable-xxhdpi/fg.webp' }]],
    [[{ type: 0x1d, data: 0xff112233 }]],
  ])
  const apk = zip([
    { name: 'AndroidManifest.xml', data: manifest },
    { name: 'resources.arsc', data: arsc, deflate: true },
    { name: 'res/mipmap-anydpi-v26/ic_launcher.xml', data: adaptive },
    { name: 'res/drawable-xxhdpi/fg.webp', data: Buffer.from('RIFFwebp') },
  ])
  const info = await readApkInfo([await Zip.open(memory(apk))])
  assert.equal(info.label, '原神')
  assert.equal(info.icon?.mediaType, 'image/svg+xml')
  const svg = info.icon!.data.toString()
  assert.match(svg, /<rect width="108" height="108" fill="rgba\(17,34,51,1\.000\)"\/>/)
  assert.match(svg, /href="data:image\/webp;base64,UklGRndlYnA="/)
  assert.match(svg, /viewBox="18 18 72 72"/)
})

test('a device file is read by whole dd blocks and sliced', async () => {
  const content = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251))
  const commands: string[] = []
  const exec: ExecBuffer = async (_adb, args) => {
    const command = args.at(-1)!
    commands.push(command)
    const m = /^dd if='([^']+)' bs=(\d+) skip=(\d+) count=(\d+) 2>\/dev\/null$/.exec(command)
    assert.ok(m, command)
    const bs = Number(m[2])
    return { code: 0, stdout: content.subarray(Number(m[3]) * bs, (Number(m[3]) + Number(m[4])) * bs), stderr: '' }
  }
  const file = deviceFile(exec, 'adb', '127.0.0.1:16384', "/data/app/~~a==/com.x-b==/base.apk", content.length)
  assert.deepEqual(await file.read(4090, 20), content.subarray(4090, 4110))
  assert.deepEqual(await file.read(9990, 10), content.subarray(9990, 10_000))
  assert.equal(commands[0], "dd if='/data/app/~~a==/com.x-b==/base.apk' bs=4096 skip=0 count=2 2>/dev/null")
})

test('installed apps read over adb are cached with their names and icons', async () => {
  const apk = sampleApk()
  const path = '/data/app/~~q1==/com.hypergryph.arknights.bilibili-Zx==/base.apk'
  const shell: string[] = []
  const exec: Exec = async (_adb, args) => {
    const command = args.slice(3).join(' ')
    shell.push(command)
    if (command === 'pm list packages -3 -f') return { code: 0, stdout: `package:${path}=com.hypergryph.arknights.bilibili\npackage:/data/app/com.android.calc-1/base.apk=com.android.calc\n`, stderr: '' }
    if (command.startsWith('stat -c')) return { code: 0, stdout: `${apk.length} ${path}\n`, stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  const execBuffer: ExecBuffer = async (_adb, args) => {
    const m = /skip=(\d+) count=(\d+)/.exec(args.at(-1)!)!
    return { code: 0, stdout: apk.subarray(Number(m[1]) * 4096, (Number(m[1]) + Number(m[2])) * 4096), stderr: '' }
  }
  const dir = mkdtempSync(join(tmpdir(), 'adg-apps-'))
  const apps = new DeviceApps(dir, exec, execBuffer)
  const listed = await apps.list('adb', '127.0.0.1:16384')
  assert.deepEqual(listed.map(a => [a.package, a.size]), [['com.hypergryph.arknights.bilibili', apk.length], ['com.android.calc', undefined]])
  const info = await apps.info('adb', '127.0.0.1:16384', listed[0]!)
  assert.equal(info?.label, '明日方舟')
  assert.equal(Buffer.from(info!.icon!.data, 'base64').subarray(4).toString(), 'xxxhdpi')
  // Kept on disk: read again without the device.
  const again = new DeviceApps(dir, async () => undefined, async () => undefined)
  assert.equal((await again.cached('com.hypergryph.arknights.bilibili'))?.label, '明日方舟')
  assert.equal(await apps.info('adb', '127.0.0.1:16384', listed[1]!), undefined)
})

test('the game is found by its known packages, their other builds and its name', () => {
  const arknights = {
    packages: [
      { package: 'com.hypergryph.arknights', client: '官服', source: '游戏资料' },
      { package: 'com.YoStarEN.Arknights', client: '国际服' },
    ],
    names: ['明日方舟', '方舟', 'Arknights'],
  }
  const apps = [
    { package: 'com.hypergryph.arknights.bilibili', apk: 'a', label: '明日方舟' },
    { package: 'com.hypergryph.endfield', apk: 'b', label: '明日方舟：终末地' },
    { package: 'com.android.calc', apk: 'c', label: '计算器' },
  ]
  const ranked = rankApps(apps, arknights)
  // Endfield has 「方舟」 in its name, but a package matched: name-only matches drop out.
  assert.deepEqual(ranked.map(c => [c.package, c.score, c.client]), [['com.hypergryph.arknights.bilibili', 90, 'B服']])

  const both = rankApps([...apps, { package: 'com.hypergryph.arknights', apk: 'd', label: '明日方舟' }], arknights)
  assert.deepEqual(both.map(c => [c.package, c.score, c.client]), [['com.hypergryph.arknights', 100, '官服'], ['com.hypergryph.arknights.bilibili', 90, 'B服']])

  // Known only by its name.
  const genshin = rankApps([{ package: 'com.miHoYo.ys.bilibili', apk: 'e', label: '原神' }, { package: 'com.x.helper', apk: 'f', label: '原神小助手' }], { packages: [], names: ['原神'] })
  assert.deepEqual(genshin.map(c => [c.package, c.score, c.client]), [['com.miHoYo.ys.bilibili', 90, 'B服']])
  // The reverse: the pack names a channel build, the official one is installed.
  const reverse = rankApps([{ package: 'com.miHoYo.hkrpg', apk: 'g' }], { packages: [{ package: 'com.miHoYo.hkrpg.bilibili' }], names: [] })
  assert.deepEqual(reverse.map(c => [c.package, c.score]), [['com.miHoYo.hkrpg', 80]])
  // 「明日方舟：终末地」 is also 「终末地」; plain 「明日方舟」 is not it.
  const endfield = rankApps(apps, { packages: [], names: ['明日方舟：终末地'] })
  assert.deepEqual(endfield.map(c => c.package), ['com.hypergryph.endfield'])
})

test('pm list packages -f lines split at the last =', () => {
  assert.deepEqual(parsePackageList('package:/data/app/~~AbC==/com.a.b-XyZ==/base.apk=com.a.b\r\npackage:/data/app/com.c-1.apk=com.c\nnoise\n'), [
    { package: 'com.a.b', apk: '/data/app/~~AbC==/com.a.b-XyZ==/base.apk' },
    { package: 'com.c', apk: '/data/app/com.c-1.apk' },
  ])
})

test('a running emulator\'s own adb.exe is found next to its process, as MAA does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adg-emu-'))
  mkdirSync(join(root, 'LDPlayer9'))
  writeFileSync(join(root, 'LDPlayer9', 'adb.exe'), '')
  mkdirSync(join(root, 'MuMuPlayer-12.0', 'nx_device', '12.0', 'shell'), { recursive: true })
  mkdirSync(join(root, 'MuMuPlayer-12.0', 'nx_main'))
  writeFileSync(join(root, 'MuMuPlayer-12.0', 'nx_main', 'adb.exe'), '')
  const exec: Exec = async (_file, args) => {
    assert.match(args.at(-1)!, /Get-Process -Name 'HD-Player','dnplayer'/)
    return { code: 0, stdout: JSON.stringify([
      { Name: 'dnplayer', Path: join(root, 'LDPlayer9', 'dnplayer.exe') },
      { Name: 'MuMuNxDevice', Path: join(root, 'MuMuPlayer-12.0', 'nx_device', '12.0', 'shell', 'MuMuNxDevice.exe') },
      { Name: 'Nox', Path: join(root, 'Nox', 'bin', 'Nox.exe') },
    ]), stderr: '' }
  }
  const found = await findRunningEmulators(exec)
  assert.deepEqual(found.map(f => [f.name, f.adb]), [
    ['雷电模拟器', join(root, 'LDPlayer9', 'adb.exe')],
    ['MuMu 模拟器', join(root, 'MuMuPlayer-12.0', 'nx_main', 'adb.exe')],
  ])
})

test('the service finds the game in the emulator, connecting first, and keeps its icon for later', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { AdgEmulators } = await import('../src/index.ts')
  const apk = sampleApk()
  const path = '/data/app/com.hypergryph.arknights.bilibili-1/base.apk'
  const calls: string[] = []
  let connected = false
  const exec: Exec = async (_file, args) => {
    calls.push(args.join(' '))
    if (args[0] === 'connect') { connected = true; return { code: 0, stdout: 'connected to 127.0.0.1:5555\n', stderr: '' } }
    if (args[2] === 'get-state') return connected ? { code: 0, stdout: 'device\n', stderr: '' } : { code: 1, stdout: '', stderr: "error: device '127.0.0.1:5555' not found" }
    const command = args.slice(3).join(' ')
    if (command === 'pm list packages -3 -f') return { code: 0, stdout: `package:${path}=com.hypergryph.arknights.bilibili\n`, stderr: '' }
    if (command.startsWith('stat -c')) return { code: 0, stdout: `${apk.length} ${path}\n`, stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const execBuffer: ExecBuffer = async (_adb, args) => {
    const m = /skip=(\d+) count=(\d+)/.exec(args.at(-1)!)!
    return { code: 0, stdout: apk.subarray(Number(m[1]) * 4096, (Number(m[1]) + Number(m[2])) * 4096), stderr: '' }
  }
  const dir = mkdtempSync(join(tmpdir(), 'adg-emu-apps-'))
  const ctx = new Context()
  class FakeDevice extends AdgEmulators {
    constructor(ctx: InstanceType<typeof Context>, config: { dataDir: string; sharedDir: string }) {
      super(ctx, config, exec, execBuffer)
    }
  }
  await ctx.plugin(FakeDevice, { dataDir: dir, sharedDir: dir })
  const emulators = ctx.get('adgEmulators') as unknown as InstanceType<typeof AdgEmulators>
  await emulators.configure({ manualAddress: '127.0.0.1:5555', adbPath: 'adb' })
  const found = await emulators.findApps({ packages: [{ package: 'com.hypergryph.arknights', client: '官服' }], names: ['明日方舟'] }, AbortSignal.timeout(5000))
  assert.equal(found.device, '手动配置的 ADB 地址')
  assert.equal(found.installed, 1)
  assert.deepEqual(found.candidates.map(c => [c.package, c.label, c.client, c.score]), [['com.hypergryph.arknights.bilibili', '明日方舟', 'B服', 90]])
  assert.equal(found.candidates[0]?.icon?.mediaType, 'image/png')
  assert.ok(calls.includes('connect 127.0.0.1:5555'))
  // Kept: the game page's avatar gets it without the device.
  const info = await emulators.appInfo('com.hypergryph.arknights.bilibili')
  assert.equal(info?.label, '明日方舟')
  assert.equal(await emulators.appInfo('com.not.installed'), undefined)
})

test('saving a pack looks only in an emulator that is already up', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { AdgEmulators } = await import('../src/index.ts')
  const calls: string[] = []
  const exec: Exec = async (file, args) => { calls.push([file, ...args].join(' ')); return undefined }
  const dir = mkdtempSync(join(tmpdir(), 'adg-emu-nostart-'))
  const ctx = new Context()
  class Off extends AdgEmulators {
    constructor(ctx: InstanceType<typeof Context>, config: { dataDir: string; sharedDir: string }) {
      super(ctx, config, exec, async () => undefined)
    }
  }
  await ctx.plugin(Off, { dataDir: dir, sharedDir: dir })
  const emulators = ctx.get('adgEmulators') as unknown as InstanceType<typeof AdgEmulators>
  await emulators.configure({ mumuManager: join(dir, 'MuMuManager.exe') })
  await assert.rejects(emulators.findApps({ packages: [], names: ['明日方舟'] }, AbortSignal.timeout(5000), undefined, { start: false }), /模拟器没有运行/)
  assert.ok(!calls.some(c => / control .* launch/.test(c)), 'nothing was started')
})
