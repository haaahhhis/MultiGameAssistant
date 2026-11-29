/**
 * Agent tools for game information: which games there are and how to read
 * them, the event calendar, reading the data sites, recording what the agent
 * read in the game (or on a web page), and the daily report.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { OWN_SOURCE, SCREEN_SOURCE, type Activity, type GameInfo, type GameNotice, type GameRoutine } from '@adg/protocol'
import { z } from 'zod'
import { NoticeArticle } from '@adg/protocol'
import type { OwnPatch, ReadEvent, ReadNotice } from './calendar.ts'
import type { SitePool } from './sources.ts'
import { leftText, parseDateText, shortDate } from './time.ts'

import { gameOverview } from './web-delivery.ts'

export interface GameToolDeps {
  readonly games: () => GameInfo[]
  readonly activities: (game?: string) => Activity[]
  /** Announcements (version updates, long-term notices, news). */
  readonly notices: (game?: string) => GameNotice[]
  readonly recordNotices: (game: string, notices: readonly ReadNotice[]) => Promise<GameNotice[]>
  /** Banners the agent read on the web (kept apart from the data sites'). @returns how many are open now. */
  readonly recordPools: (game: string, pools: readonly SitePool[]) => Promise<number>
  /** A game's 日常 / 周常 this period, after reading the period's runs for them. */
  readonly routines: (game: string) => Promise<{ routines: GameRoutine[] }>
  /** Tick one off (with what the agent saw) or take it back; by id or name. */
  readonly setRoutine: (game: string, routine: string, done: boolean, evidence: string | undefined) => Promise<GameRoutine>
  /** Add one only ticked by hand (no script does it): the page has no way for the user to add one. */
  readonly addRoutine: (game: string, name: string, period: 'daily' | 'weekly') => Promise<GameRoutine>
  readonly refresh: (game?: string) => Promise<Array<{ game: string; ok: boolean; count: number; notices?: number | undefined; detail?: string | undefined }>>
  readonly record: (game: string, from: 'screen' | 'site', events: readonly ReadEvent[], sessionId: string | undefined, keepScreenshot: boolean) => Promise<Array<{ activity: Activity; matched: boolean }>>
  readonly launch: (game: string, signal: AbortSignal) => Promise<{ script: string; lines: string[] }>
  readonly close: (game: string, signal: AbortSignal) => Promise<{ script: string; lines: string[] }>
  readonly report: () => { title: string; text: string }
  readonly sendReport: () => Promise<{ channels: string[] }>
  readonly now: () => number
  /** Write a game pack of the user's own. */
  /** @returns `read`: what the sources the plugin reads itself gave, read before this returns. */
  readonly add: (manifest: unknown, guide: string | undefined) => Promise<{ game: GameInfo; read?: { count: number; notices?: number | undefined; detail?: string | undefined } | undefined }>
  /** Add an event of the user's own, or write their word on one (`id`); `image`: as the agent named it (https, a file, `screenshot`). */
  readonly saveActivity: (game: string, id: string | undefined, patch: OwnPatch, image: string | undefined, sessionId: string | undefined) => Promise<Activity>
  /** Which source an event's picture and dates come from; `null`: the default order. */
  readonly chooseSource: (id: string, source: string | null) => Promise<Activity>
  /** `mine`: take back only what the user wrote; `all`: drop the event. @returns it as it is now (undefined: gone). */
  readonly removeActivity: (id: string, what: 'mine' | 'all') => Promise<Activity | undefined>
}

/** The tool's names for the fields the user can write (OwnField). */
const OWN_KEYS = { name: 'name', starts_at: 'startsAt', ends_at: 'endsAt', kind: 'kind', description: 'description', url: 'url', image: 'cover' } as const

/** A source of an event (`Activity.shown`, `.chosen`), as the agent should read it. */
function sourceName(a: Activity, source: string | undefined): string {
  if (source === OWN_SOURCE) return '用户自己填的'
  if (source === SCREEN_SOURCE) return '游戏画面'
  return a.sources?.find(s => s.id === source)?.name ?? a.site?.name ?? (a.screen !== undefined ? '游戏画面' : '未知')
}

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
  return parsed.data
}

function tool(spec: {
  name: string
  description: string
  properties: Record<string, JsonSchemaNode>
  required?: string[]
  timeoutMs?: number
  readOnly?: boolean
  kind: 'read' | 'execute' | 'other'
  title(args: Record<string, unknown>): string
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
}): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: { type: 'object', properties: spec.properties, ...(spec.required === undefined ? {} : { required: spec.required }), additionalProperties: false },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    timeoutMs: spec.timeoutMs ?? 60_000,
    isConcurrencySafe: () => spec.readOnly === true,
    execute: async (args, exec) => JSON.parse(JSON.stringify(await spec.execute(args, exec) ?? null)) as never,
    presentCall: args => ({ card: 'generic', title: spec.title((args ?? {}) as Record<string, unknown>), kind: spec.kind }),
  }
}

const GAME: JsonSchemaNode = { type: 'string', description: '游戏 id（game_list 可查），例如 arknights、starrail、endfield。' }
const NOTICE_KIND: Readonly<Record<GameNotice['kind'], string>> = { update: '版本更新', notice: '公告', news: '资讯' }

export function gameTools(deps: GameToolDeps): ToolDefinition[] {
  const known = (id: string) => {
    const game = deps.games().find(g => g.id === id || g.name === id || g.aliases.includes(id))
    if (game === undefined) throw new Error(`没有游戏「${id}」。有：${deps.games().map(g => `${g.id}（${g.name}）`).join('、') || '（没有游戏包）'}`)
    return game
  }
  const brief = (a: Activity, timeZone: string) => {
    const now = deps.now()
    return {
      id: a.id,
      name: a.name,
      ...(a.startsAt !== undefined && a.startsAt > now ? { starts: shortDate(a.startsAt, timeZone) } : {}),
      ends: a.endsAt === undefined ? '未知' : `${shortDate(a.endsAt, timeZone)}（${leftText(a.endsAt, now)}）`,
      ...(a.shopEndsAt === undefined ? {} : { shop_ends: shortDate(a.shopEndsAt, timeZone) }),
      dates_from: sourceName(a, a.shown?.endsAt ?? a.shown?.startsAt),
      ...(a.sources === undefined ? {} : { sources: a.sources.map(s => ({ id: s.id, name: s.name, ...(s.url ? { url: s.url } : {}), ...(s.startsAt === undefined ? {} : { starts: shortDate(s.startsAt, timeZone) }), ...(s.endsAt === undefined ? {} : { ends: shortDate(s.endsAt, timeZone) }) })) }),
      ...(a.chosen === undefined ? {} : { chosen_by_user: sourceName(a, a.chosen) }),
      ...(a.own === undefined ? {} : { set_by_user: a.own.fields.map(f => Object.entries(OWN_KEYS).find(([, v]) => v === f)![0]), ...(a.sources === undefined && a.screen === undefined ? { added_by_user: true } : {}) }),
      ...(a.kind === undefined ? {} : { kind: a.kind }),
      ...(a.cover === undefined ? {} : { image: a.cover.startsWith('own:') ? '用户的图片' : a.cover.startsWith('shot:') ? '游戏截图（优先级最低，没有别的图时用它）' : a.cover }),
      ...(a.screen === undefined ? {} : { read_in_game: shortDate(a.screen.at, timeZone), ...(a.progress === undefined ? {} : { progress: a.progress }) }),
      // The checklist (from the game screen or kept by the user on the board), and the user's own "done".
      ...(a.todo.length + a.done.length === 0 ? {} : { todo: a.todo, done: a.done }),
      ...(a.finished === undefined ? {} : { finished_by_user: true }),
      ...(a.mismatch === undefined ? {} : { mismatch: a.mismatch }),
      ...(a.url === undefined ? {} : { url: a.url }),
    }
  }

  return [
    tool({
      name: 'game_add',
      description: '给一个还没有游戏包的游戏建一个（用户自己的游戏包，同一个 id 再写就是改它），之后游戏页就能显示它的活动和公告。来源四种：sra（SRA 公共 API 的游戏 id）、smw（Semantic MediaWiki 的 api.php 查询，能读到活动起止时间）、steam_appid（Steam 上的官方公告：版本更新、补丁说明，单机游戏用）、只有 homepage（官网公告等，由 agent 读）。单机游戏（没有限时活动）写 single=true，游戏页先列公告。能自动读的会马上读一次。用户说「加一个 XX 游戏」或游戏页让你找来源时用。',
      properties: {
        id: { type: 'string', description: '小写英文、数字和短横线，例如 wuthering-waves。' },
        name: { type: 'string', description: '中文正式名。' },
        aliases: { type: 'array', items: { type: 'string' }, description: '常见简称、英文名（可选）。' },
        timezone: { type: 'string', description: '服务器时区，例如 Asia/Shanghai（默认）、Asia/Tokyo。' },
        daily_reset: { type: 'string', description: '每日刷新时间 HH:mm（默认 04:00）。' },
        sources: {
          type: 'array',
          description: '来源，可以多个；能自动读的放前面。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '来源 id，小写英文，例如 official、wiki。' },
              name: { type: 'string', description: '给人看的名字，例如「官网新闻」。' },
              homepage: { type: 'string', description: '人能打开的页面地址。' },
              sra_game: { type: 'string', description: 'SRA 公共 API 的游戏 id（可选）。' },
              smw: { type: 'object', description: 'Semantic MediaWiki 查询（可选）：{ api, conditions, title?, start, end, shopEnd?, dates: date|text, page? }。' },
              steam_appid: { type: 'number', description: 'Steam 的 app id（可选，商店页 store.steampowered.com/app/<数字> 里的数字）：插件每天读它在 Steam 的官方公告（版本更新、补丁说明）。sra_game、smw、steam_appid 一个来源只写一个。' },
            },
            required: ['id', 'name'],
            additionalProperties: false,
          },
        },
        single: { type: 'boolean', description: '单机游戏（买断制、没有限时活动）：游戏页先列公告和版本更新。' },
        guide: { type: 'string', description: 'GAME.md 正文（可选）：哪些来源看什么、公告页怎么找活动。' },
      },
      required: ['id', 'name', 'sources'],
      // The sources the plugin reads itself are read before it returns.
      timeoutMs: 120_000,
      kind: 'other',
      title: a => `添加游戏：${String(a['name'] ?? a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({
          id: z.string(), name: z.string(), aliases: z.array(z.string()).nullish(), timezone: z.string().nullish(), daily_reset: z.string().nullish(),
          sources: z.array(z.object({ id: z.string(), name: z.string(), homepage: z.string().nullish(), sra_game: z.string().nullish(), smw: z.record(z.string(), z.unknown()).nullish(), steam_appid: z.number().int().positive().nullish() })).min(1),
          single: z.boolean().nullish(),
          guide: z.string().nullish(),
        }), args)
        const manifest = {
          id: a.id, name: a.name,
          ...(a.aliases == null ? {} : { aliases: a.aliases }),
          ...(a.timezone == null ? {} : { timezone: a.timezone }),
          ...(a.daily_reset == null ? {} : { dailyReset: a.daily_reset }),
          ...(a.single === true ? { single: true } : {}),
          sources: a.sources.map(s => ({
            id: s.id, name: s.name,
            ...(s.homepage == null ? {} : { homepage: s.homepage }),
            ...(s.sra_game == null ? {} : { sra: { game: s.sra_game } }),
            ...(s.smw == null ? {} : { smw: s.smw }),
            ...(s.steam_appid == null ? {} : { steam: { appid: s.steam_appid } }),
          })),
        }
        const { game, read } = await deps.add(manifest, a.guide ?? undefined)
        return {
          added: game.id, name: game.name, sources: game.sources.map(s => `${s.name}（${s.auto ? '自动读' : 'agent 读'}）`),
          ...(read === undefined
            ? { note: '已加到游戏页；没有能自动读的来源，公告和活动要 agent 读' }
            : {
                read_now: { activities: read.count, notices: read.notices ?? 0, ...(read.detail === undefined ? {} : { failed: read.detail }) },
                note: `已加到游戏页，能自动读的来源已经读了一次：${read.count} 个活动、${read.notices ?? 0} 条公告（以后每天自动读）。这些不用再用 game_record / game_notice 记；只读 agent 读的来源。`,
              }),
        }
      },
    }),
    tool({
      name: 'game_list',
      description: '列出已知的游戏（游戏包）：玩它的脚本、怎么看游戏画面、有哪些数据站（auto=true 的用 game_sites_refresh 直接读，其余用 web_fetch 看），以及上次刷新和上次进游戏读取的时间。读某个游戏的界面前先加载它的技能 game-<id>。',
      properties: {},
      readOnly: true,
      kind: 'read',
      title: () => '游戏列表',
      execute: async () => ({
        games: deps.games().map(g => ({
          id: g.id, name: g.name, aliases: g.aliases, scripts: g.scripts, skill: `game-${g.id}（这个游戏的技能；没有的话可能要先从技能库下载，见 skill_hub_list）`,
          screen: g.screen === undefined ? '未设置' : g.screen.target === 'emulator' ? 'target=emulator' : `target=window${g.screen.window === undefined ? '（先 window_list 找窗口）' : `，window=${g.screen.window}`}`,
          sources: g.sources.map(s => ({ name: s.name, auto: s.auto, ...(s.homepage === undefined ? {} : { homepage: s.homepage }) })),
          ...(g.refreshed === undefined ? {} : { refreshed: { at: new Date(g.refreshed.at).toISOString(), ok: g.refreshed.ok, count: g.refreshed.count, ...(g.refreshed.detail === undefined ? {} : { detail: g.refreshed.detail }) } }),
          ...(g.reading === undefined ? {} : { last_read_in_game: new Date(g.reading.at).toISOString() }),
          ...(g.pools?.length ? { pools: g.pools.map(p => ({ name: p.name, ends: shortDate(p.endsAt, g.timezone), ...(p.up.length ? { up: p.up.slice(0, 6) } : {}) })) } : {}),
          ...(g.routines?.length ? { routines: g.routines.map(r => ({ name: r.name, period: r.period === 'daily' ? '日常' : r.period === 'weekly' ? '周常' : '周期玩法', done: r.done !== undefined })) } : {}),
        })),
      }),
    }),
    tool({
      name: 'game_activities',
      description: '活动日历和公告：各游戏进行中和即将开始的活动、结束时间和剩余天数、在游戏里读到的未完成项，以及最近的公告（版本更新、长期公告；单机游戏主要看这个）。用户问「方舟有什么活动」「还剩几天」「XX 最近更新了什么」时先看这个；太久没刷新（refreshed 很旧）就先 game_sites_refresh。',
      properties: { game: { ...GAME, description: '只看这个游戏（不填看全部）。' } },
      readOnly: true,
      kind: 'read',
      title: a => `活动日历${typeof a['game'] === 'string' ? `：${a['game']}` : ''}`,
      execute: async args => {
        const a = parse(z.object({ game: z.string().nullish() }), args)
        const games = a.game == null ? deps.games() : [known(a.game)]
        return {
          games: games.map(g => {
            const notices = deps.notices(g.id).slice(0, 10)
            return {
              game: g.id, name: g.name, ...(g.single === true ? { single_player: true } : {}),
              activities: deps.activities(g.id).map(x => brief(x, g.timezone)),
              ...(notices.length === 0 ? {} : { notices: notices.map(n => ({
                id: n.id, title: n.title, kind: NOTICE_KIND[n.kind],
                ...(n.publishedAt === undefined ? {} : { date: shortDate(n.publishedAt, g.timezone) }),
                ...(n.version === undefined ? {} : { version: n.version }),
                ...(n.summary === undefined ? {} : { summary: n.summary }),
                ...(n.url === undefined ? {} : { url: n.url }),
                ...(n.lasting === true ? { lasting: true } : {}),
                from: n.source.name,
              })) }),
            }
          }),
        }
      },
    }),
    tool({
      name: 'game_sites_refresh',
      description: '从数据站（PRTS、B 站 WIKI 等）读取活动的开始和结束时间，更新活动日历。不花模型调用；游戏包里没有可直接读的数据站时（例如终末地）会说明，那就用 web_fetch / web_search 看官网公告，再用 game_record（source=site）记下。',
      properties: { game: { ...GAME, description: '只刷新这个游戏（不填刷新全部）。' } },
      timeoutMs: 120_000,
      kind: 'read',
      title: a => `刷新数据站${typeof a['game'] === 'string' ? `：${a['game']}` : ''}`,
      execute: async args => {
        const a = parse(z.object({ game: z.string().nullish() }), args)
        const results = await deps.refresh(a.game == null ? undefined : known(a.game).id)
        return { results }
      },
    }),
    tool({
      name: 'game_record',
      description: '把读到的活动信息记进活动日历。source=screen：在游戏画面里看到的（剩余时间、没做完的事），会和数据站的结束时间核对，并保存这个对话最近一张截图作为依据；source=site：从网页（官网公告等）读到的起止时间，用于没有数据站的游戏。活动名用界面上的原文。',
      properties: {
        game: GAME,
        source: { type: 'string', enum: ['screen', 'site'], description: 'screen：游戏画面；site：网页。' },
        activities: {
          type: 'array',
          description: '每个活动一条。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '活动名（界面或公告上的原文）。' },
              remaining: { type: 'string', description: '界面上的剩余时间原文，例如「剩余 3天12小时」。' },
              ends_at: { type: 'string', description: '结束时间，写成 2026/10/25 03:59 或 10/25 03:59（游戏服务器时间）。' },
              starts_at: { type: 'string', description: 'source=site：开始时间，写法同上。' },
              todo: { type: 'array', items: { type: 'string' }, description: '还没做完的事，例如「活动商店还剩 3 项没换」「EX 关卡未通关」。' },
              done: { type: 'array', items: { type: 'string' }, description: '已经做完的事。' },
              progress: { type: 'string', description: '进度，例如「代币 1200」「每日实训 300/500」。' },
              url: { type: 'string', description: 'source=site：读到的网页地址。' },
              cover: { type: 'string', description: 'source=site：公告里这个活动的配图地址（https，可选），游戏页的活动卡片用它当背景。' },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
        keep_screenshot: { type: 'boolean', description: 'source=screen：保存这个对话最近一张截图作为依据（默认是）。' },
      },
      required: ['game', 'source', 'activities'],
      kind: 'other',
      title: a => `记录活动：${String(a['game'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({
          game: z.string(),
          source: z.enum(['screen', 'site']),
          activities: z.array(z.object({
            name: z.string().min(1),
            remaining: z.string().nullish(),
            ends_at: z.string().nullish(),
            starts_at: z.string().nullish(),
            todo: z.array(z.string()).nullish(),
            done: z.array(z.string()).nullish(),
            progress: z.string().nullish(),
            url: z.string().nullish(),
            cover: z.string().nullish(),
          })).min(1),
          keep_screenshot: z.boolean().nullish(),
        }), args)
        const game = known(a.game)
        const events: ReadEvent[] = a.activities.map(x => ({
          name: x.name,
          remaining: x.remaining ?? undefined,
          endsAt: x.ends_at ?? undefined,
          startsAt: x.starts_at ?? undefined,
          todo: x.todo ?? undefined,
          done: x.done ?? undefined,
          progress: x.progress ?? undefined,
          url: x.url ?? undefined,
          cover: x.cover ?? undefined,
        }))
        const sessionId = exec.agent?.session.id as string | undefined
        const written = await deps.record(game.id, a.source, events, sessionId, a.keep_screenshot !== false)
        return {
          recorded: written.map(w => ({ ...brief(w.activity, game.timezone), ...(w.matched ? {} : { note: '日历里原来没有这个活动，新加了一条' }) })),
          next: a.source === 'screen' ? '读完了就回到游戏主界面；有 mismatch 的告诉用户以数据站为准。' : '记下了。',
        }
      },
    }),
    tool({
      name: 'game_notice',
      description: [
        '把读到的公告记到游戏页的「公告」里，它们不是有起止时间的限时活动（限时活动用 game_record）：',
        'kind=update 版本更新、补丁说明（写上版本号）；kind=notice 公告，长期有效的（常驻规则、长期活动说明、停服 / 维护安排）写 lasting=true，会一直留在最前面；kind=news 其他资讯。',
        '单机游戏主要记这个。公告列表上最近的每一篇都记（标题、日期、网址照列表写），不是只记点开读过的；读过全文的写 summary，用一两句中文写清楚改了什么。',
        '同一个网址（没有网址时同一个标题）再记就是更新原来那条；lasting=false 可以把长期公告收回。只记有出处的内容。',
      ].join(''),
      properties: {
        game: GAME,
        notices: {
          type: 'array',
          description: '每篇公告一条。',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '公告标题（原文）。' },
              kind: { type: 'string', enum: ['update', 'notice', 'news'], description: 'update：版本更新 / 补丁；notice：公告；news：其他资讯。' },
              published_at: { type: 'string', description: '发布日期，写成 2026/11/19 或 2026/11/19 10:00（游戏服务器时间）。' },
              version: { type: 'string', description: 'kind=update：版本号，例如 v1.0.3。' },
              summary: { type: 'string', description: '一两句话：改了什么、要注意什么。' },
              article: {
                type: 'array', description: '已读到原文时，按原顺序提交完整正文段落和这篇文章的配图；只读到摘要时省略。',
                items: { type: 'object', properties: {
                  type: { type: 'string', enum: ['text', 'image'] },
                  text: { type: 'string', description: 'text 段落的完整原文。' },
                  url: { type: 'string', description: 'image 段落的 https 图片地址。' },
                }, required: ['type'], additionalProperties: false },
              },
              url: { type: 'string', description: '公告的网址。' },
              cover: { type: 'string', description: '公告配图的地址（https，可选）。' },
              lasting: { type: 'boolean', description: '长期有效的公告，一直留在最前面；false 收回。' },
            },
            required: ['title', 'kind'],
            additionalProperties: false,
          },
        },
      },
      required: ['game', 'notices'],
      kind: 'other',
      title: a => `记录公告：${String(a['game'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({
          game: z.string(),
          notices: z.array(z.object({
            title: z.string().trim().min(1).max(200),
            kind: z.enum(['update', 'notice', 'news']),
            published_at: z.string().nullish(),
            version: z.string().max(40).nullish(),
            summary: z.string().max(600).nullish(),
            article: NoticeArticle.nullish(),
            url: z.string().nullish(),
            cover: z.string().nullish(),
            lasting: z.boolean().nullish(),
          })).min(1).max(30),
        }), args)
        const game = known(a.game)
        const skipped: { url: string; reason: string }[] = []
        const notices: ReadNotice[] = a.notices.filter(n => {
          if (!n.url || !gameOverview(n.url, [game.name, ...game.aliases])) return true
          skipped.push({ url: n.url, reason: '游戏百科总览没有独立公告，请提供文章直链。' })
          return false
        }).map(n => {
          const at = n.published_at == null ? undefined : parseDateText(n.published_at, game.timezone, deps.now())
          const url = n.url != null && /^https?:\/\//.test(n.url) ? n.url : undefined
          const cover = n.cover != null && n.cover.startsWith('https://') ? n.cover : undefined
          return {
            title: n.title, kind: n.kind,
            ...(at == null ? {} : { publishedAt: at }),
            ...(n.version == null ? {} : { version: n.version }),
            ...(n.summary == null ? {} : { summary: n.summary }),
            ...(n.article?.length ? { article: n.article } : {}),
            ...(url === undefined ? {} : { url }),
            ...(cover === undefined ? {} : { cover }),
            ...(n.lasting == null ? {} : { lasting: n.lasting }),
          }
        })
        const existing = new Set(deps.notices(game.id).map(n => n.id))
        const kept = await deps.recordNotices(game.id, notices)
        const unique = new Map(kept.map(n => [n.id, n]))
        return {
          added: [...unique.keys()].filter(id => !existing.has(id)).length,
          existing: [...unique.keys()].filter(id => existing.has(id)).length,
          ...(skipped.length ? { skipped } : {}),
          with_cover: [...unique.values()].filter(n => n.cover).length,
          recorded: kept.map(n => ({ id: n.id, title: n.title, ...(n.cover ? { cover: n.cover } : {}), kind: NOTICE_KIND[n.kind], ...(n.publishedAt === undefined ? {} : { date: shortDate(n.publishedAt, game.timezone) }), ...(n.lasting === true ? { lasting: true } : {}) })),
          next: '记下了，游戏页的「公告」里能看到。',
        }
      },
    }),
    tool({
      name: 'game_routine',
      description: [
        '游戏页「日常 · 周常」的清单：action=list 看每一项这一期（今天、这周、这一期周期玩法）做没做完、谁勾的、靠什么自动勾、什么时候重置；action=set 勾上或取消一项。',
        '脚本日志或任务成功能证明的项目插件会自己勾，也会回头读这一期早些时候的运行记录补上（list 之前已经读过一遍）——所以先 list，没勾上的再查原因：脚本包没写 routines、log 写的不是日志里真实的原文、或者确实没做。',
        'set 只在你亲眼看到完成证据时用（运行日志里的原文、游戏画面上的完成文字），evidence 写原文和出处；页面上会显示成「agent 记的」，和用户自己勾的分开。不要用浏览器点游戏页、或调用接口去勾，那样会被当成用户勾的。',
        '用户不能在页面上自己加日常周常，要加都由 agent 加：脚本做的写进那个脚本的脚本包 routines（pack_propose，log 写日志里做完时的原文），跑完会自动勾；action=add 只加没有脚本做、只能手动勾的（name、period），同名的不会重复加。',
      ].join(''),
      properties: {
        game: GAME,
        action: { type: 'string', enum: ['list', 'set', 'add'], description: 'list：看清单；set：勾上或取消一项；add：加一项只能手动勾的。' },
        routine: { type: 'string', description: 'action=set：日常的 id 或名称（照 list 里的写）。' },
        done: { type: 'boolean', description: 'action=set：true 勾上（默认），false 取消。' },
        evidence: { type: 'string', description: 'action=set 且 done=true：看到的完成证据原文和出处，例如「MAA 运行 run-… 日志：完成任务: 基建换班」或「游戏画面：每日实训 500/500」。' },
        name: { type: 'string', description: 'action=add：游戏里的叫法，例如「每日委托」「周本」，40 字以内。' },
        period: { type: 'string', enum: ['daily', 'weekly'], description: 'action=add：daily 日常（每天重置），weekly 周常（每周重置）。' },
      },
      required: ['game', 'action'],
      kind: 'other',
      title: a => `${a['action'] === 'set' ? '勾选日常' : a['action'] === 'add' ? '添加日常' : '日常清单'}：${String(a['game'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({
          game: z.string(),
          action: z.enum(['list', 'set', 'add']),
          routine: z.string().trim().min(1).max(80).nullish(),
          done: z.boolean().nullish(),
          evidence: z.string().trim().max(300).nullish(),
          name: z.string().trim().min(1).max(40).nullish(),
          period: z.enum(['daily', 'weekly']).nullish(),
        }), args)
        const game = known(a.game)
        const PERIOD = { daily: '日常', weekly: '周常', event: '周期玩法' } as const
        const BY = { log: '脚本日志', task: '脚本任务成功', agent: 'agent 记的', user: '用户自己勾的' } as const
        const view = (r: GameRoutine) => ({
          id: r.id, name: r.name, kind: PERIOD[r.period],
          done: r.done === undefined ? false : { at: new Date(r.done.at).toLocaleString('zh-CN', { timeZone: game.timezone, hour12: false }), by: BY[r.done.by], ...(r.done.detail === undefined ? {} : { detail: r.done.detail }), ...(r.done.script === undefined ? {} : { script: r.done.script }) },
          auto: r.links.length > 0 ? r.links : '没有：只能手动勾（脚本包里加 routines 的 log 或 tasks 才会自动勾）',
          ...(r.resetsAt === undefined ? {} : { resets: shortDate(r.resetsAt, game.timezone) }),
        })
        if (a.action === 'list') {
          const status = await deps.routines(game.id)
          return {
            routines: status.routines.map(view),
            next: status.routines.length === 0
              ? '这个游戏还没有日常周常：游戏包或玩它的脚本包里写 routines 才会列出来。'
              : '没勾上的项目：先看 auto 里的日志原文在这一期的运行日志里有没有（script_run_log 搜索），有就是插件没读到，告诉用户；没有就是还没做或脚本包的 log 写得不对。',
          }
        }
        if (a.action === 'add') {
          if (a.name == null || a.period == null) throw new Error('action=add 要写 name（游戏里的叫法）和 period（daily 或 weekly）')
          const routine = await deps.addRoutine(game.id, a.name, a.period)
          return { routine: view(routine), next: `加上了，游戏页的「${PERIOD[a.period]}」里能看到；它只能手动勾（你看到完成证据时用 set 勾）。` }
        }
        if (a.routine == null) throw new Error('action=set 要写 routine（照 list 里的 id 或名称）')
        const done = a.done ?? true
        if (done && (a.evidence == null || a.evidence.length < 4)) throw new Error('勾上要写 evidence：你看到的完成证据原文和出处（日志行、游戏画面上的文字）。没有证据就不要勾。')
        const routine = await deps.setRoutine(game.id, a.routine, done, a.evidence ?? undefined)
        return { routine: view(routine), next: done ? '勾上了，游戏页显示为「agent 记的」。' : '取消了。' }
      },
    }),
    tool({
      name: 'game_pool',
      description: [
        '把读到的卡池（祈愿、跃迁、调频、唤取、寻访等抽卡池）记到游戏页的「卡池」里：每个卡池写名称、UP 的角色或武器（五星在前）、开始和结束时间（游戏服务器时间）。',
        '读官方公告、游戏内公告或 Wiki 时看到卡池就记，数据站已经列出的卡池不用再记；同名的再记就是更新原来那条，结束了的会自己清掉。只记有出处、有结束时间的。',
      ].join(''),
      properties: {
        game: GAME,
        pools: {
          type: 'array',
          description: '每个卡池一条。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '卡池名，例如「蝶立锋锷」或「角色活动跃迁：黄泉」。' },
              type: { type: 'string', description: '卡池类型，例如 角色活动跃迁、光锥活动跃迁、武器活动祈愿（可选）。' },
              up: { type: 'array', items: { type: 'string' }, description: '概率 UP 的角色或武器，五星在前。' },
              starts_at: { type: 'string', description: '开始时间，写成 2026/12/02 12:00（游戏服务器时间）；「版本更新后」这类写版本开始的时间。' },
              ends_at: { type: 'string', description: '结束时间，写成 2026/12/22 14:59（游戏服务器时间）。' },
              cover: { type: 'string', description: '卡池或第一个 UP 角色的图片（https，可选）。' },
            },
            required: ['name', 'ends_at'],
            additionalProperties: false,
          },
        },
      },
      required: ['game', 'pools'],
      kind: 'other',
      title: a => `记录卡池：${String(a['game'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({
          game: z.string(),
          pools: z.array(z.object({
            name: z.string().trim().min(1).max(80),
            type: z.string().trim().max(40).nullish(),
            up: z.array(z.string().trim().min(1).max(40)).max(20).nullish(),
            starts_at: z.string().nullish(),
            ends_at: z.string(),
            cover: z.string().nullish(),
          })).min(1).max(20),
        }), args)
        const game = known(a.game)
        const now = deps.now()
        const skipped: { name: string; reason: string }[] = []
        const pools: SitePool[] = []
        for (const p of a.pools) {
          const endsAt = parseDateText(p.ends_at, game.timezone, now)
          if (typeof endsAt !== 'number') { skipped.push({ name: p.name, reason: `结束时间「${p.ends_at}」读不懂，写成 2026/12/22 14:59` }); continue }
          if (endsAt <= now) { skipped.push({ name: p.name, reason: '已经结束了' }); continue }
          const startsAt = p.starts_at == null ? undefined : parseDateText(p.starts_at, game.timezone, now)
          pools.push({
            name: p.name, endsAt, up: p.up ?? [],
            ...(typeof startsAt === 'number' ? { startsAt } : {}),
            ...(p.type == null || p.type === '' ? {} : { type: p.type }),
            ...(p.cover != null && /^https:\/\/\S+$/.test(p.cover) ? { cover: p.cover } : {}),
          })
        }
        const open = pools.length === 0 ? undefined : await deps.recordPools(game.id, pools)
        return {
          recorded: pools.map(p => ({ name: p.name, ends: shortDate(p.endsAt, game.timezone), ...(p.up.length ? { up: p.up } : {}) })),
          ...(skipped.length ? { skipped } : {}),
          ...(open === undefined ? {} : { open_now: open }),
          next: pools.length ? '记下了，游戏页的「卡池」里能看到。' : '一个都没记下：看 skipped 里的原因。',
        }
      },
    }),
    tool({
      name: 'game_activity_save',
      description: [
        '替用户手动添加一个活动，或改一个已有活动（id 从 game_activities 查）。用户说「帮我加一个 XX 活动」「把 XX 的结束时间改成…」「给这个活动换张图」时用。',
        '写进去的字段是用户自己的说法：比数据站和网页优先，刷新不会改掉也不会删掉；和来源一样的值不单独保存。读到的网页或游戏画面用 game_record，不要用这个。',
        '活动图片分三级：用户设的 > 数据站和网页给的 > agent 的截图。image 写图片网址（https，会下载保存）或本机图片文件路径（相对路径按工作区）算用户设的；写 screenshot（这个对话最近一张截图）算 agent 的截图，只在没有别的图时显示。clear 里的字段收回用户的值，恢复成来源的。',
        'use_source 选这个活动的图片和时间用哪个来源（game_activities 的 sources 里的 id，或 own=用户自己填的、screen=游戏画面、default=恢复默认顺序）；用户说「用 PRTS 的时间」时用。',
      ].join(''),
      properties: {
        game: GAME,
        id: { type: 'string', description: '要改的活动 id（不填就是新加；同名的已有活动会当成同一个）。' },
        name: { type: 'string', description: '活动名；新加时必填。' },
        starts_at: { type: 'string', description: '开始时间，写成 2026/10/25 04:00 或 10/25 04:00（游戏服务器时间）。' },
        ends_at: { type: 'string', description: '结束时间，写法同上。' },
        kind: { type: 'string', description: '类型（可选），例如「SideStory」「签到」「限时商店」。' },
        description: { type: 'string', description: '说明（可选），500 字以内。' },
        url: { type: 'string', description: '活动页面地址（可选）。' },
        image: { type: 'string', description: '活动卡片的图片：https 图片网址、本机图片文件路径，或 screenshot（优先级最低）。' },
        use_source: { type: 'string', description: '图片和时间用哪个来源：来源 id、own、screen，或 default（恢复默认顺序）。要有 id。' },
        todo: { type: 'array', items: { type: 'string' }, description: '要做的事（可选，替换原来没做完的清单），例如「活动商店换完」。' },
        clear: { type: 'array', items: { type: 'string', enum: Object.keys(OWN_KEYS) }, description: '收回用户填过的这些字段（恢复成来源的值）。' },
      },
      required: ['game'],
      kind: 'other',
      title: a => `${typeof a['id'] === 'string' ? '修改' : '添加'}活动：${String(a['name'] ?? a['id'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({
          game: z.string(), id: z.string().nullish(),
          name: z.string().max(60).nullish(), starts_at: z.string().nullish(), ends_at: z.string().nullish(),
          kind: z.string().max(20).nullish(), description: z.string().max(500).nullish(),
          url: z.string().regex(/^https?:\/\/\S+$/, '只能是 http 或 https 网址').nullish(),
          image: z.string().nullish(), todo: z.array(z.string().min(1).max(80)).max(30).nullish(),
          use_source: z.string().nullish(),
          clear: z.array(z.enum(Object.keys(OWN_KEYS) as [keyof typeof OWN_KEYS])).nullish(),
        }), args)
        const game = known(a.game)
        if (a.id == null && (a.name == null || a.name.trim() === '')) throw new Error('新加活动要写 name；改已有的活动要写 id（game_activities 可查）')
        if (a.id == null && a.use_source != null) throw new Error('use_source 要和 id 一起用：先用 game_activities 查到这个活动')
        const when = (text: string | null | undefined, what: string) => {
          if (text == null) return undefined
          const at = parseDateText(text, game.timezone, deps.now())
          if (at == null) throw new Error(`${what}「${text}」看不懂：写成 2026/10/25 04:00 或 10/25 04:00`)
          return at
        }
        const patch: OwnPatch = {
          ...(a.name == null ? {} : { name: a.name }),
          ...(a.starts_at == null ? {} : { startsAt: when(a.starts_at, '开始时间') }),
          ...(a.ends_at == null ? {} : { endsAt: when(a.ends_at, '结束时间') }),
          ...(a.kind == null ? {} : { kind: a.kind }),
          ...(a.description == null ? {} : { description: a.description }),
          ...(a.url == null ? {} : { url: a.url }),
          ...(a.todo == null ? {} : { todo: a.todo }),
        }
        for (const key of a.clear ?? []) (patch as Record<string, unknown>)[OWN_KEYS[key]] = null
        const sessionId = exec.agent?.session.id as string | undefined
        const edited = Object.keys(patch).length > 0 || a.image != null
        let activity = edited || a.id == null ? await deps.saveActivity(game.id, a.id ?? undefined, patch, a.image ?? undefined, sessionId) : undefined
        if (a.use_source != null) activity = await deps.chooseSource(a.id!, a.use_source === 'default' ? null : a.use_source === 'own' ? OWN_SOURCE : a.use_source === 'screen' ? SCREEN_SOURCE : a.use_source)
        if (activity === undefined) throw new Error('没有要改的内容：写上要改的字段、image 或 use_source')
        return { saved: brief(activity, game.timezone), note: a.id == null ? '已加到活动日历；游戏页和日报里都能看到' : '已改好' }
      },
    }),
    tool({
      name: 'game_activity_remove',
      description: '去掉活动：what=mine 只收回用户自己填的内容（名字、时间、图片等恢复成来源的；只有用户填的活动会整个去掉）；what=all 把活动从日历去掉（数据站还列着的话，下次刷新会再出现）。只在用户要求时用。',
      properties: {
        id: { type: 'string', description: '活动 id（game_activities 可查）。' },
        what: { type: 'string', enum: ['mine', 'all'], description: 'mine：只收回用户填的；all：整个去掉（默认）。' },
      },
      required: ['id'],
      kind: 'other',
      title: a => `${a['what'] === 'mine' ? '恢复' : '去掉'}活动：${String(a['id'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ id: z.string(), what: z.enum(['mine', 'all']).nullish() }), args)
        const activity = await deps.removeActivity(a.id, a.what ?? 'all')
        const game = activity === undefined ? undefined : deps.games().find(g => g.id === activity.game)
        return activity === undefined || game === undefined ? { removed: a.id } : { restored: brief(activity, game.timezone) }
      },
    }),
    tool({
      name: 'game_launch',
      description: '游戏没开时启动它：用玩它的脚本在「启动游戏」里的设置（模拟器里的游戏会先启动模拟器；PC 版打开设置好的程序或启动器），已经开着就什么都不做。有脚本正在用这台模拟器或鼠标键盘时会拒绝。启动后截图确认：关掉公告和更新提示，启动器需要点「开始游戏」就点；要输入账号密码或验证码时停下交给用户。',
      properties: { game: GAME },
      required: ['game'],
      timeoutMs: 300_000,
      kind: 'execute',
      title: a => `启动游戏：${String(a['game'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ game: z.string() }), args)
        const game = known(a.game)
        const { script, lines } = await deps.launch(game.id, exec.signal)
        return { game: game.name, via: script, done: lines, next: '截图看看游戏到了哪个界面，等它进到主界面再继续。' }
      },
    }),
    tool({
      name: 'game_close',
      description: '关闭游戏：模拟器里的游戏只关掉游戏本身（模拟器留着），PC 版先请它退出，一会儿还没退就强制结束。只在用户同意后调用（读完活动后用 ask_user_question 问过「要不要把游戏关掉」）。有脚本正在用这台模拟器或鼠标键盘时会拒绝。',
      properties: { game: GAME },
      required: ['game'],
      timeoutMs: 120_000,
      kind: 'execute',
      title: a => `关闭游戏：${String(a['game'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ game: z.string() }), args)
        const game = known(a.game)
        const { script, lines } = await deps.close(game.id, exec.signal)
        return { game: game.name, via: script, done: lines }
      },
    }),
    tool({
      name: 'game_report',
      description: '活动日报：各游戏进行中的活动、剩余天数和没做完的事。send=true 时发到飞书等聊天渠道（每天定时发的也是这份）。',
      properties: { send: { type: 'boolean', description: '发送到聊天渠道（默认只返回内容）。' } },
      kind: 'other',
      title: a => (a['send'] === true ? '发送活动日报' : '活动日报'),
      execute: async args => {
        const a = parse(z.object({ send: z.boolean().nullish() }), args)
        const report = deps.report()
        if (a.send !== true) return report
        const { channels } = await deps.sendReport()
        return { ...report, sent_to: channels.length === 0 ? '没有发出去：还没有设置好的聊天渠道（在「设置 → 飞书」里配置）' : channels.join('、') }
      },
    }),
  ]
}
