import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GameManifest, GameRoutine, parseGameManifest, parseManifest, PoolSource, ScriptManifest } from '@adg/pack-schema'
import type { Activity } from '@adg/protocol'
import { dailyPeriod, gameRoutines, patternText, periodKey, resetsOf, RoutineBook, routineEvents, weeklyPeriod } from '../src/routines.ts'
import { parseHoyo, parsePools } from '../src/sources.ts'
import { poolSources, POOL_SOURCES } from '../src/sra-games.ts'
import { zonedTime } from '../src/time.ts'
import { gameTools, type GameToolDeps } from '../src/tools.ts'
import { fileURLToPath } from 'node:url'

const PACKS_DIR = fileURLToPath(new URL('../../packs/packs/', import.meta.url))
const GAMES_DIR = fileURLToPath(new URL('../../packs/games/', import.meta.url))

const TZ = 'Asia/Shanghai'
const at = (y: number, m: number, d: number, h: number, mi = 0) => zonedTime(y, m, d, h, mi, TZ)

test('the day starts over at the daily reset, the week on its weekday', () => {
  // 2026-11-29 is a Sunday.
  assert.deepEqual(dailyPeriod(at(2026, 11, 29, 9), TZ, '04:00'), { start: at(2026, 11, 29, 4), end: at(2026, 11, 30, 4) })
  assert.deepEqual(dailyPeriod(at(2026, 11, 29, 3, 59), TZ, '04:00'), { start: at(2026, 11, 28, 4), end: at(2026, 11, 29, 4) }, 'before 04:00 it is still yesterday')
  assert.deepEqual(weeklyPeriod(at(2026, 11, 29, 9), TZ, 1, '04:00'), { start: at(2026, 11, 23, 4), end: at(2026, 11, 30, 4) })
  assert.deepEqual(weeklyPeriod(at(2026, 11, 30, 3), TZ, 1, '04:00'), { start: at(2026, 11, 23, 4), end: at(2026, 11, 30, 4) }, 'Monday before the reset is last week')
  assert.deepEqual(weeklyPeriod(at(2026, 11, 30, 5), TZ, 1, '04:00'), { start: at(2026, 11, 30, 4), end: at(2026, 12, 7, 4) })
  assert.deepEqual(weeklyPeriod(at(2026, 12, 1, 12), TZ, 3, '05:00'), { start: at(2026, 11, 25, 5), end: at(2026, 12, 2, 5) }, 'a Wednesday reset')
  // Monday 04:30 in Tokyo is still Monday 03:30 in Shanghai: a new week in one, not yet in the other.
  const moment = Date.UTC(2026, 10, 29, 19, 30)
  assert.equal(weeklyPeriod(moment, 'Asia/Tokyo', 1, '04:00').start, zonedTime(2026, 11, 30, 4, 0, 'Asia/Tokyo'), 'in the game\'s own zone')
  assert.equal(weeklyPeriod(moment, TZ, 1, '04:00').start, at(2026, 11, 23, 4))
})

test('a game\'s routines: its pack\'s, then each script\'s (adding links to the same id), then the user\'s; hidden ones left out', () => {
  const game = GameManifest.parse({ id: 'ak', name: '明日方舟', routines: [{ id: 'base', name: '基建', period: 'daily' }, { id: 'annihilation', name: '剿灭作战', period: 'weekly' }] })
  const script = {
    routines: [
      { id: 'base', name: '基建换班', period: 'daily' as const, log: '完成任务: ?基建换班' },
      { id: 'sanity', name: '理智作战', period: 'daily' as const, log: '完成任务: ?(理智作战|刷理智)' },
      { id: 'award', name: '领取奖励', period: 'daily' as const, tasks: ['daily'] },
    ],
    tasks: [{ id: 'daily', title: '日常' }],
  } as unknown as Pick<ScriptManifest, 'routines' | 'tasks'>
  const defs = gameRoutines(game, [{ id: 'maa', name: 'MAA', manifest: script }], [{ id: 'own-1', name: '每日委托', period: 'daily', at: 0 }], ['annihilation'])
  assert.deepEqual(defs.map(d => [d.id, d.name, d.from]), [['base', '基建', 'game'], ['sanity', '理智作战', 'script:maa'], ['award', '领取奖励', 'script:maa'], ['own-1', '每日委托', 'own']])
  assert.deepEqual(defs[0]!.links.flatMap(l => l.text), ['MAA 日志「完成任务: 基建换班」'], 'the pack\'s name, the script\'s link')
  assert.deepEqual(defs[1]!.links.flatMap(l => l.text), ['MAA 日志「完成任务: 理智作战 / 刷理智」'])
  assert.deepEqual(defs[2]!.links.flatMap(l => l.text), ['MAA「日常」运行成功'])
  assert.ok(defs[1]!.links[0]!.logs.some(re => re.test('[2026-11-29 09:12:30][INF] 完成任务: 刷理智')))
  assert.equal(defs[3]!.links.length, 0, 'the user\'s own: by hand only')
  assert.equal(patternText('^差分宇宙固定次数.*已(全部)?完成$'), '差分宇宙固定次数…已全部完成')
})

test('a recurring event is done once per run: its period is the running run, none between runs', () => {
  const game = GameManifest.parse({ id: 'sr', name: '星铁', routines: [{ id: 'moc', name: '混沌回忆', period: 'event', events: ['^混沌回忆'] }] })
  const [def] = gameRoutines(game, [], [], [])
  const now = at(2026, 11, 29, 9)
  const ev = (id: string, startsAt: number, endsAt: number) => ({ id, game: 'sr', name: id, startsAt, endsAt, todo: [], done: [] }) as unknown as Activity
  const activities = [ev('混沌回忆•漆黑残响', at(2026, 12, 14, 4), at(2027, 1, 25, 4)), ev('混沌回忆•物竞天择', at(2026, 11, 2, 4), at(2026, 12, 14, 4)), ev('虚构叙事•取象为文', at(2026, 10, 19, 4), at(2026, 11, 30, 4))]
  const events = routineEvents(def!, activities, now)
  assert.deepEqual(events.map(a => a.id), ['混沌回忆•物竞天择', '混沌回忆•漆黑残响'], 'the running one first')
  const resets = resetsOf(game, now)
  assert.deepEqual(periodKey(def!, resets, events, now), { key: 'e:混沌回忆•物竞天择', start: at(2026, 11, 2, 4), end: at(2026, 12, 14, 4) })
  assert.equal(periodKey(def!, resets, events.slice(1), now), undefined, 'between runs there is nothing to do')
  assert.throws(() => GameRoutine.parse({ id: 'x', name: 'x', period: 'event' }), /events/)
})

test('the book: done counts only in its period, the first word stands, the user\'s own are kept, all through a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-routines-'))
  const book = new RoutineBook(dir)
  await book.load()
  assert.equal(await book.mark('ak', 'base', { key: 'd:1', at: 10, by: 'log', detail: '完成任务: 基建换班', script: 'MAA' }), true)
  assert.equal(await book.mark('ak', 'base', { key: 'd:1', at: 20, by: 'log' }), false, 'already done today')
  assert.equal(book.done('ak', 'base', 'd:1')?.at, 10)
  assert.equal(book.done('ak', 'base', 'd:2'), undefined, 'a new day: to do again')
  const own = await book.addOwn('ak', ' 每日委托 ', 'daily', 5)
  assert.deepEqual(own, { id: 'own-1', name: '每日委托', period: 'daily', at: 5 })
  assert.equal(await book.remove('ak', 'annihilation'), false, 'a pack\'s is hidden')
  const again = new RoutineBook(dir)
  await again.load()
  assert.equal(again.done('ak', 'base', 'd:1')?.detail, '完成任务: 基建换班')
  assert.deepEqual([again.own('ak').map(r => r.id), again.hidden('ak')], [['own-1'], ['annihilation']])
  await again.unmark('ak', 'base')
  assert.equal(again.done('ak', 'base', 'd:1'), undefined)
  assert.equal(await again.remove('ak', 'own-1'), true, 'the user\'s own is deleted')
  await again.restore('ak')
  assert.deepEqual([again.own('ak'), again.hidden('ak')], [[], []])
})

test('script packs: a routine names tasks that exist; the official packs\' log patterns match the scripts\' real lines', () => {
  const base = { id: 'x', name: 'x', launch: { exe: 'x.exe' }, tasks: [{ id: 'daily', title: '日常' }] }
  assert.throws(() => ScriptManifest.parse({ ...base, routines: [{ id: 'a', name: 'a', period: 'daily', tasks: ['weekly'] }] }), /no task weekly/)
  assert.throws(() => ScriptManifest.parse({ ...base, routines: [{ id: 'a', name: 'a', period: 'daily' }, { id: 'a', name: 'b', period: 'weekly' }] }), /duplicate routine id a/)
  const maa = parseManifest(readFileSync(join(PACKS_DIR, 'maa', 'adg.script.yaml'), 'utf8'))
  const ak = parseGameManifest(readFileSync(join(GAMES_DIR, 'arknights', 'game.yaml'), 'utf8'))
  const defs = gameRoutines(ak, [{ id: 'maa', name: 'MAA', manifest: maa }], [], [])
  const ticked = (line: string) => defs.filter(d => d.links.some(l => l.logs.some(re => re.test(line)))).map(d => d.id)
  // MaaWpfGui: CompleteTask ("完成任务: ") + the task's name in the queue.
  assert.deepEqual(ticked('[2026-11-29 09:12:30.123][INF] 完成任务: 基建换班'), ['base'])
  assert.deepEqual(ticked('完成任务: 理智作战 理智将在 11-29 18:00 回满。'), ['sanity'])
  assert.deepEqual(ticked('完成任务: 信用收支'), ['credit'])
  assert.deepEqual(ticked('开始任务: 基建换班'), [], 'starting is not done')
  assert.deepEqual(ticked('任务已全部完成！'), [])
  const m7 = parseManifest(readFileSync(join(PACKS_DIR, 'march7th', 'adg.script.yaml'), 'utf8'))
  const sr = parseGameManifest(readFileSync(join(GAMES_DIR, 'starrail', 'game.yaml'), 'utf8'))
  const srDefs = gameRoutines(sr, [{ id: 'march7th', name: '三月七', manifest: m7 }], [], [])
  assert.deepEqual(srDefs.find(d => d.id === 'memory-of-chaos')!.links.flatMap(l => l.tasks), ['forgottenhall'], 'the game pack\'s 周期玩法, ticked by the script\'s task')
  assert.ok(srDefs.find(d => d.id === 'echo-of-war')!.links[0]!.logs[0]!.test('12:01:02 | INFO | 历战余响本周奖励次数已用完'))
  assert.ok(srDefs.find(d => d.id === 'divergent')!.links[0]!.logs[0]!.test('差分宇宙固定次数（本周）已完成 3/3，跳过执行'))
})

test('banners from a wiki: PRTS\'s file pages are their own picture; placeholders and ended ones are left out', () => {
  const now = at(2026, 11, 29, 9)
  const ts = (y: number, m: number, d: number, h: number, mi: number) => ({ timestamp: String(Date.UTC(y, m - 1, d, h, mi) / 1000), raw: `1/${y}/${m}/${d}/${h}/${mi}/0/0` })
  const prts = POOL_SOURCES['ak']!.pools!
  const pools = parsePools({
    '文件:卫戍寻访01.JPG': { printouts: { 寻访名cn: ['卫戍寻访01'], 寻访开启时间cn: [ts(2026, 11, 8, 0, 0)], 寻访关闭时间cn: [ts(2026, 12, 1, 19, 59)], 出率提升干员: ['Mon3tr', '烛煌'] } },
    '文件:联合行动24.JPG': { printouts: { 寻访名cn: ['联合行动24'], 寻访开启时间cn: [ts(2026, 11, 15, 0, 0)], 寻访关闭时间cn: [ts(2026, 11, 28, 19, 59)], 出率提升干员: ['林'] } },
  }, prts, TZ, now)
  assert.deepEqual(pools, [{ page: '文件:卫戍寻访01.JPG', name: '卫戍寻访01', startsAt: Date.UTC(2026, 10, 8), endsAt: Date.UTC(2026, 11, 1, 19, 59), up: ['Mon3tr', '烛煌'] }])
  // A wiki with subobjects and server-time text.
  const sr = PoolSource.parse({ api: 'https://wiki.example/api.php', conditions: '[[分类:跃迁]]', title: '名称', type: '跃迁类型', start: '开始时间', end: '结束时间', dates: 'text', up: ['UP角色'] })
  const srPools = parsePools({
    '历史跃迁#角色跃迁099-1期': { printouts: { 名称: ['蝶立锋锷'], 跃迁类型: ['角色'], 开始时间: ['2026/11/11 11:00'], 结束时间: ['2026/12/02 14:59'], UP角色: ['黄泉', '{{{4星角色}}}', '佩拉'] } },
  }, sr, TZ, now)
  assert.deepEqual(srPools.map(p => [p.name, p.type, p.endsAt, p.up]), [['蝶立锋锷', '角色', at(2026, 12, 2, 14, 59), ['黄泉', '佩拉']]])
  // A date property holding server time as if UTC.
  const ys = PoolSource.parse({ api: 'https://wiki.example/api.php', conditions: '[[分类:祈愿]]', title: '名称', start: '开始时间', end: '结束时间', dates: 'local' })
  const ysPools = parsePools({ '往期祈愿#角色祈愿200期': { printouts: { 名称: ['x'], 结束时间: [ts(2026, 12, 15, 14, 59)] } } }, ys, TZ, now)
  assert.equal(ysPools[0]!.endsAt, at(2026, 12, 15, 14, 59))
})

test('the miHoYo calendar from ennead: open banners, the 5★ first, a weapon banner named for its first 5★', () => {
  const now = at(2026, 11, 29, 9)
  const pools = parseHoyo({ banners: [
    { id: 242, name: '角色活动祈愿', characters: [{ name: '叶洛亚', rarity: 4 }, { name: '兹白', rarity: 5, icon: 'https://act-webstatic.example/zibai.png' }], weapons: [], start_time: at(2026, 11, 24, 18) / 1000, end_time: at(2026, 12, 15, 14, 59) / 1000 },
    { id: 103, name: '', characters: [], light_cones: [{ name: '欢迎来到银河城', rarity: 5 }, { name: '宇宙市场趋势', rarity: 4 }], start_time: at(2026, 11, 11, 10) / 1000, end_time: at(2026, 12, 2, 11, 59) / 1000 },
    { id: 1, name: '旧的', characters: [{ name: 'x', rarity: 5 }], start_time: 1, end_time: at(2026, 11, 1, 0) / 1000 },
  ] }, now)
  assert.deepEqual(pools.map(p => [p.name, p.type, p.up, p.cover]), [
    ['欢迎来到银河城 武器', '武器 / 光锥', ['欢迎来到银河城', '宇宙市场趋势'], undefined],
    ['角色活动祈愿', undefined, ['兹白', '叶洛亚'], 'https://act-webstatic.example/zibai.png'],
  ])
  assert.throws(() => parseHoyo({ status: 'Not Found' }, now), /banners/)
})

test('a game reads its banners from the wiki for its SRA game, unless its pack names its own', () => {
  const ak = GameManifest.parse({ id: 'arknights', name: '明日方舟', sources: [{ id: 'sra', name: 'SRA', sra: { game: 'ak' } }] })
  assert.deepEqual(poolSources(ak).map(s => s.id), ['prts-pools'])
  assert.deepEqual(poolSources(GameManifest.parse({ id: 'sra-ys', name: '原神', sources: [{ id: 'sra', name: 'SRA', sra: { game: 'ys' } }] })).map(s => s.hoyo?.game), ['genshin'])
  const own = GameManifest.parse({ id: 'arknights', name: '明日方舟', sources: [{ id: 'sra', name: 'SRA', sra: { game: 'ak' } }, { id: 'mine', name: '我的', pools: { api: 'https://example.org/api.php', conditions: '[[x::+]]', start: 's', end: 'e' } }] })
  assert.deepEqual(poolSources(own).map(s => s.id), ['mine'])
  assert.deepEqual(poolSources(GameManifest.parse({ id: 'end', name: '终末地', sources: [{ id: 'sra', name: 'SRA', sra: { game: 'end' } }] })), [], '终末地: the SRA lists its banners')
  assert.throws(() => GameManifest.parse({ id: 'x', name: 'x', sources: [{ id: 's', name: 's', sra: { game: 'ak' }, pools: own.sources[1]!.pools }] }), /只能写一个/)
})

test('a pack an agent rewrote without routines keeps the official ones; its own win and gain the official patterns', async () => {
  const { withOfficialRoutines } = await import('../src/routines.ts')
  const official = parseManifest(readFileSync(join(PACKS_DIR, 'maa', 'adg.script.yaml'), 'utf8'))
  // The 脚本 agent's MAA pack of 2026-11-29 15:31: no routines; 15:54: its own 剿灭 without a log.
  const without = { tasks: official.tasks, routines: [] }
  assert.deepEqual(withOfficialRoutines(without, official).routines.map(r => r.id), official.routines.map(r => r.id))
  const theirs = { tasks: official.tasks, routines: [{ id: 'annihilation', name: '剿灭作战', period: 'weekly' as const, description: '本周剿灭的合成玉打满 1800' }] }
  const merged = withOfficialRoutines(theirs, official).routines
  const annihilation = merged.find(r => r.id === 'annihilation')!
  assert.equal(annihilation.description, '本周剿灭的合成玉打满 1800', 'the agent\'s words stay')
  assert.deepEqual(annihilation.log, ['本周剿灭已完成'], 'the official log pattern comes along')
  assert.ok(merged.some(r => r.id === 'base'))
  assert.equal(withOfficialRoutines(without, undefined), without, 'no official pack: as it is')
})

test('the real MAA and 三月七 lines of 2026-11-29 tick the right routines, a skip line ticks 剿灭', () => {
  const maa = parseManifest(readFileSync(join(PACKS_DIR, 'maa', 'adg.script.yaml'), 'utf8'))
  const ak = parseGameManifest(readFileSync(join(GAMES_DIR, 'arknights', 'game.yaml'), 'utf8'))
  const defs = gameRoutines(ak, [{ id: 'maa', name: 'MAA', manifest: maa }], [], [])
  const ticked = (line: string) => defs.filter(d => d.links.some(l => l.logs.some(re => re.test(line)))).map(d => d.id)
  assert.deepEqual(ticked('[2026-11-29 09:41:02.511][INF][TaskQueueViewModel] 完成任务: 基建换班'), ['base'])
  assert.deepEqual(ticked('[2026-11-29 09:33:20.104][INF][TaskQueueViewModel] 未在终端待办中找到剿灭入口，可能本周剿灭已完成，跳过剿灭'), ['annihilation'])
  assert.deepEqual(ticked('[2026-11-29 09:33:00.000][INF][TaskQueueViewModel] 开始任务: 理智作战'), [])
  const m7 = parseManifest(readFileSync(join(PACKS_DIR, 'march7th', 'adg.script.yaml'), 'utf8'))
  const sr = parseGameManifest(readFileSync(join(GAMES_DIR, 'starrail', 'game.yaml'), 'utf8'))
  const srDefs = gameRoutines(sr, [{ id: 'march7th', name: '三月七', manifest: m7 }], [], [])
  const training = srDefs.find(d => d.id === 'daily-training')!
  assert.ok(training.links[0]!.logs.some(re => re.test('10:08:41 | INFO | 每日实训已完成')))
  assert.ok(!training.links[0]!.logs.some(re => re.test('09:58:02 | ERROR | 每日实训未完成')))
})

test('a period starts at its reset: what ran before it does not count for it', () => {
  const game = GameManifest.parse({ id: 'ak', name: '明日方舟', routines: [{ id: 'base', name: '基建', period: 'daily' }, { id: 'ann', name: '剿灭', period: 'weekly' }] })
  const [daily, weekly] = gameRoutines(game, [], [], [])
  const now = at(2026, 11, 29, 16)
  const resets = resetsOf(game, now)
  assert.equal(periodKey(daily!, resets, [], now)!.start, at(2026, 11, 29, 4))
  assert.equal(periodKey(weekly!, resets, [], now)!.start, at(2026, 11, 23, 4))
})

test('the daily report says per game what 日常 and 周常 are still missing and when they reset', async () => {
  const { buildReport, routineLines } = await import('../src/report.ts')
  const now = at(2026, 11, 29, 9)
  const r = (id: string, period: 'daily' | 'weekly', done: boolean, resetsAt: number) => ({ id, name: id, period, from: 'game', links: [], resetsAt, ...(done ? { done: { at: now, by: 'log' as const } } : {}) })
  const game = { id: 'arknights', name: '明日方舟', timezone: TZ, routines: [r('基建换班', 'daily', true, at(2026, 11, 30, 4)), r('理智作战', 'daily', false, at(2026, 11, 30, 4)), r('剿灭作战', 'weekly', false, at(2026, 11, 30, 4))] }
  assert.deepEqual(routineLines(game, now), [
    '· 日常 1/2，还差：理智作战（11/30 04:00 重置）',
    '· ⚠ 周常 0/1，还差：剿灭作战（11/30 04:00 重置，还剩 19 小时）',
  ])
  const done = { ...game, routines: game.routines.map(x => ({ ...x, done: { at: now, by: 'log' as const } })) }
  assert.deepEqual(routineLines(done, now), ['· 日常 2/2 都做完了', '· 周常 1/1 都做完了'])
  const report = buildReport([game], [], { enabled: true, at: '09:00', games: [], soonDays: 3, ai: false }, now)
  assert.match(report.text, /【明日方舟】\n· 日常 1\/2，还差：理智作战/, 'a game with no events still gets its routines')
})

test('game_routine add: only an agent adds one (the page cannot); it needs a name and a period and is ticked by hand', async () => {
  const added: unknown[] = []
  const tools = gameTools({
    games: () => [{ id: 'ak', name: '明日方舟', aliases: [], timezone: TZ }],
    now: () => 0,
    addRoutine: async (game: string, name: string, period: 'daily' | 'weekly') => { added.push([game, name, period]); return { id: 'own-1', name, period, links: [], from: 'own' } },
  } as unknown as GameToolDeps)
  const routine = tools.find(t => t.name === 'game_routine')!
  await assert.rejects(routine.execute({ game: '明日方舟', action: 'add', name: '每日委托' }, {} as never), /period/)
  const out = await routine.execute({ game: '明日方舟', action: 'add', name: ' 每日委托 ', period: 'daily' }, {} as never) as unknown as { routine: { name: string; kind: string; auto: unknown } }
  assert.deepEqual(added, [['ak', '每日委托', 'daily']])
  assert.equal(out.routine.kind, '日常')
  assert.match(String(out.routine.auto), /只能手动勾/)
})
