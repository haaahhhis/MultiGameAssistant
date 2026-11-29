/**
 * `games@1`: game information — the games known from
 * Game Packs, their events (dates from data sites, progress read from the
 * game screen), refreshing both, and the daily report. Served by
 * `@adg/game-intel`.
 */
import { z } from 'zod'
import { MirrorSearchItem } from './scripts.ts'
import { ClockTime } from './pipelines.ts'
import { AndroidAppCandidate } from './emulators.ts'

export const GAMES_CAPABILITY = 'games'

/**
 * An announcement about a game that is not a timed event: a version update or
 * patch notes, a long-term notice, news. Single-player games have these
 * instead of events. From a data site (Steam's news) or read by the agent
 * (`game_notice`); the newest are kept, long-term ones always.
 */
export const GameNotice = z.object({
  /** `<game>/<key>`. */
  id: z.string(),
  game: z.string(),
  title: z.string(),
  /** `update`: a version update or patch notes; `notice`: an announcement; `news`: other news. */
  kind: z.enum(['update', 'notice', 'news']),
  publishedAt: z.number().optional(),
  /** The version it is about ("v1.0.3"). */
  version: z.string().optional(),
  summary: z.string().optional(),
  url: z.string().optional(),
  /** Its picture (https). */
  cover: z.string().optional(),
  /** Stays relevant (a long-term notice): kept and listed first. */
  lasting: z.boolean().optional(),
  source: z.object({ id: z.string(), name: z.string() }),
  /** When it was read. */
  at: z.number(),
})
export type GameNotice = z.infer<typeof GameNotice>

/** Article text and images in reading order. Older notices may only have a summary. */
export const NoticeArticle = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), url: z.url({ protocol: /^https$/ }) }),
]))
export type NoticeArticle = z.infer<typeof NoticeArticle>
export const GameNoticeDetail = GameNotice.extend({ article: NoticeArticle.optional() })
export type GameNoticeDetail = z.infer<typeof GameNoticeDetail>

export const Activity = z.object({
  /** `<game>/<key>`; the key is the normalised name, so a site and the screen meet on it. */
  id: z.string(),
  game: z.string(),
  name: z.string(),
  startsAt: z.number().optional(),
  endsAt: z.number().optional(),
  /** The event's shop stays open until then (Arknights: 兑换结束). */
  shopEndsAt: z.number().optional(),
  url: z.string().optional(),
  /** What kind of event, as the data site says ("SideStory", "挑战活动"). */
  kind: z.string().optional(),
  /** What it is about, from the data site. */
  description: z.string().optional(),
  /**
   * Its picture (fetch it with `games/image`). Unless the user chose a source
   * (`chosen`), by rank: what the user set, then what a source gives (data
   * sites, then web pages), then the screenshot the agent read it from.
   */
  cover: z.string().optional(),
  /** The source whose dates are shown: a data site, else the newest web page the agent read. */
  site: z.object({ source: z.string(), name: z.string(), at: z.number() }).optional(),
  /** Every source that lists it (data sites, web pages the agent read), with what each says. */
  sources: z.array(z.object({
    id: z.string(), name: z.string(), at: z.number(), web: z.boolean(), url: z.string().optional(),
    startsAt: z.number().optional(), endsAt: z.number().optional(), shopEndsAt: z.number().optional(), cover: z.string().optional(),
  })).optional(),
  /**
   * The source the user picked for the picture and the dates (`games/activity/source`):
   * a source's id, `OWN_SOURCE` or `SCREEN_SOURCE`. Absent: the default order.
   */
  chosen: z.string().optional(),
  /** Which source each shown value comes from, in the same ids as `chosen`. */
  shown: z.object({ cover: z.string().optional(), startsAt: z.string().optional(), endsAt: z.string().optional() }).optional(),
  /** Read from the game screen by the agent. */
  screen: z.object({
    at: z.number(),
    /** The remaining time as the game wrote it. */
    remaining: z.string().optional(),
    endsAt: z.number().optional(),
    /** A screenshot was kept (`games/evidence`). */
    evidence: z.boolean(),
    /**
     * The screenshot it was read from (`shot:…`, fetch it with `games/image`),
     * also the activity's `cover` when no source and not the user gives one.
     * Kept from an earlier reading when the last one saved none.
     */
    image: z.string().optional(),
    sessionId: z.string().optional(),
  }).optional(),
  /** Still to do, as read from the game ("活动商店还剩 3 项没换"). */
  todo: z.array(z.string()),
  done: z.array(z.string()),
  progress: z.string().optional(),
  /** The user said they are done with it (or took it back): their word beats the lists. */
  finished: z.object({ at: z.number() }).optional(),
  /** The game and the data site disagree on when it ends. */
  mismatch: z.string().optional(),
  /**
   * What the user (or the agent for them) wrote themselves (`games/activity/save`):
   * those fields beat every source, and a refresh never changes or drops them.
   * An activity with no `sources` and no `screen` is one the user added.
   */
  own: z.object({
    at: z.number(),
    fields: z.array(z.enum(['name', 'startsAt', 'endsAt', 'kind', 'description', 'url', 'cover'])),
    startsAt: z.number().optional(), endsAt: z.number().optional(), cover: z.string().optional(),
  }).optional(),
})
export type Activity = z.infer<typeof Activity>

/** In `Activity.chosen` and `.shown`: what the user wrote themselves. */
export const OWN_SOURCE = '@own'
/** In `Activity.chosen` and `.shown`: what the agent read from the game screen. */
export const SCREEN_SOURCE = '@screen'

/** Base64 characters of a picture the user adds to an activity (≈8 MB decoded; fits one 16 MiB frame). */
export const MAX_ACTIVITY_IMAGE_BASE64 = 11_200_000

/** A picture for an activity, as the user picked it: base64 bytes without the `data:` prefix. */
export const ActivityImage = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']),
  data: z.string().min(1).max(MAX_ACTIVITY_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'base64 without a data: prefix'),
})
export type ActivityImage = z.infer<typeof ActivityImage>

/** A picture the user added, kept by the host: `own:<hash>.<ext>` (fetch it with `games/image`). */
export const OWN_IMAGE = /^own:[0-9a-f]{32}\.(?:png|jpg|gif|webp|avif)$/
/** A screenshot an activity was read from, kept by the host: `shot:<hash>.<ext>` (fetch it with `games/image`). */
export const SHOT_IMAGE = /^shot:[0-9a-f]{32}\.(?:png|jpg|gif|webp|avif)$/

export const GameSourceInfo = z.object({
  id: z.string(),
  name: z.string(),
  homepage: z.string().optional(),
  /** Read by the plugin itself (no model); otherwise only the agent reads it. */
  auto: z.boolean(),
  /** A page the user added on the game page (`games/source/add`); it can be removed there. */
  added: z.boolean().optional(),
})

export const GameReading = z.object({
  state: z.enum(['queued', 'running', 'done', 'partial', 'failed', 'cancelled']),
  at: z.number(),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  scope: z.string().optional(),
  remainingUrls: z.array(z.string()).optional(),
  summary: z.string().optional(),
})
export type GameReading = z.infer<typeof GameReading>

/**
 * A 日常 / 周常 (or the recurring event that is one): from the game pack, the
 * scripts that play the game, or the user. Done for the current day, week or
 * run of the event when a script's log or task showed it, or the user ticked it.
 */
export const GameRoutine = z.object({
  id: z.string(),
  name: z.string(),
  period: z.enum(['daily', 'weekly', 'event']),
  description: z.string().optional(),
  /** Where it comes from: `game` the game pack, `script:<id>` a script pack, `own` the user. */
  from: z.string(),
  /** How it gets ticked off by itself, for people ("MAA 日志「完成任务: 基建换班」"); none: only by hand. */
  links: z.array(z.string()),
  /** Done in the current period: when, and what showed it. */
  done: z.object({
    at: z.number(),
    /**
     * `log` a script's log line, `task` a task that succeeded (both also found
     * afterwards in the period's saved runs), `agent` an agent with what it saw
     * (game_routine), `user` the person on the game page.
     */
    by: z.enum(['log', 'task', 'agent', 'user']),
    /** The log line, the task's title, or what the agent saw. */
    detail: z.string().optional(),
    script: z.string().optional(),
    runId: z.string().optional(),
  }).optional(),
  /** When the current period ends (the next reset, or the event's end). */
  resetsAt: z.number().optional(),
  /** period=event: its events on the calendar now (activity ids), the running one first. */
  activities: z.array(z.string()).optional(),
})
export type GameRoutine = z.infer<typeof GameRoutine>

export const GameInfo = z.object({
  id: z.string(),
  name: z.string(),
  aliases: z.array(z.string()),
  /** Script Packs that play it. */
  scripts: z.array(z.string()),
  timezone: z.string(),
  screen: z.object({ target: z.enum(['emulator', 'window']), window: z.string().optional() }).optional(),
  sources: z.array(GameSourceInfo),
  builtin: z.boolean(),
  /** The game pack's own picture (https; fetch it with `games/image`). */
  art: z.string().optional(),
  /** The picture the user chose for the banner across the game's page (`own:…`, fetch it with `games/image`); none: the version's art. */
  banner: z.string().optional(),
  /** Followed from the SRA public API without a Game Pack (no scripts, no screen reading): can be unfollowed. */
  followed: z.boolean().optional(),
  /** The SRA public API's ids its sources read (to match it with the 技能库's packs for the game). */
  sra: z.array(z.string()).optional(),
  /** Made here (added by name, or by the agent): `games/remove` deletes it. */
  own: z.boolean().optional(),
  /** A single-player game: its page leads with announcements (no timed events). */
  single: z.boolean().optional(),
  /** The game's current version, from a data site that knows it. */
  version: z.object({
    name: z.string(),
    title: z.string().optional(),
    startsAt: z.number().optional(),
    endsAt: z.number().optional(),
    /** The version's key art (fetch it with `games/image`). */
    cover: z.string().optional(),
    source: z.string(),
    at: z.number(),
  }).optional(),
  /** Banners (卡池) open now or soon, from a data site that lists them. */
  pools: z.array(z.object({
    name: z.string(),
    type: z.string().optional(),
    startsAt: z.number().optional(),
    endsAt: z.number(),
    cover: z.string().optional(),
    up: z.array(z.string()),
  })).optional(),
  /** Its 日常 / 周常 and recurring events, with what is done in the current period. */
  routines: z.array(GameRoutine).optional(),
  /** Routines from packs the user took off the page. */
  hiddenRoutines: z.number().optional(),
  /** When its day and week start over (epoch ms of the next reset). */
  resets: z.object({ daily: z.number(), weekly: z.number() }).optional(),
  /** The last data-site refresh. */
  refreshed: z.object({ at: z.number(), ok: z.boolean(), count: z.number(), detail: z.string().optional() }).optional(),
  /** The last time the agent read the game screen. */
  reading: GameReading.optional(),
  /** The last time the agent read the web for it (official news, wikis — the sources the plugin cannot read itself). */
  webReading: GameReading.optional(),
})
export type GameInfo = z.infer<typeof GameInfo>

export const GamesSettings = z.object({
  report: z.object({
    /** Send the daily report to the chat channels (Feishu). */
    enabled: z.boolean(),
    /** Local time it is sent; data sites are read just before. */
    at: ClockTime,
    /** Games in the report; empty: every game with events. */
    games: z.array(z.string()),
    /** An event ending within this many days is called out. */
    soonDays: z.number().int().min(1).max(30),
    /** The agent writes the report from the recent events (just started, ending soon, starting soon); off, or when it cannot: the plain list. */
    ai: z.boolean(),
  }),
  /** SRA game ids followed besides the Game Packs (`ys`, `zzz`…), see `games/catalog`. */
  followed: z.array(z.string()),
  /** Game packs (from the 技能库) the user took off the game page: still installed, not shown. */
  hidden: z.array(z.string()).optional(),
})
export type GamesSettings = z.infer<typeof GamesSettings>

export const ReportInfo = z.object({
  /** When today's (or the last) report went out. */
  lastSentAt: z.number().optional(),
  /** The day (YYYY-MM-DD, local) it was for. */
  lastDay: z.string().optional(),
  lastResult: z.string().optional(),
  /** What went out last time (the agent's summary, or the plain list). */
  lastText: z.string().optional(),
  /** The next time it will go out. */
  next: z.number().optional(),
})

export const GamesRequests = {
  'games/list': {
    capability: GAMES_CAPABILITY,
    params: z.object({}),
    result: z.object({ games: z.array(GameInfo), activities: z.array(Activity), notices: z.array(GameNotice).default([]), settings: GamesSettings, report: ReportInfo }),
  },
  'games/notice/detail': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), noticeId: z.string() }),
    result: GameNoticeDetail,
  },
  /** Read the data sites now (one game, or all). */
  'games/refresh': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string().optional() }),
    result: z.object({ results: z.array(z.object({ game: z.string(), ok: z.boolean(), count: z.number(), notices: z.number().optional(), detail: z.string().optional() })) }),
  },
  /** Ask the agent to read the game screen; it works in a session of its own. */
  /**
   * Ask the agent to read the game (`screen`, the default: its activity pages
   * in the game) or the web (`web`: official news, wikis; one `source` of the
   * game pack, or all it cannot read itself). It works in a session of its own.
   */
  'games/read': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), how: z.enum(['screen', 'web']).optional(), source: z.string().optional() }),
    result: z.object({ sessionId: z.string() }),
  },
  'games/read/cancel': {
    capability: GAMES_CAPABILITY,
    params: z.object({ taskId: z.string() }),
    result: z.object({ cancelled: z.boolean() }),
  },
  'games/report/preview': {
    capability: GAMES_CAPABILITY,
    params: z.object({}),
    result: z.object({ title: z.string(), text: z.string() }),
  },
  'games/report/send': {
    capability: GAMES_CAPABILITY,
    params: z.object({}),
    result: z.object({ channels: z.array(z.string()), text: z.string() }),
  },
  'games/settings/set': {
    capability: GAMES_CAPABILITY,
    params: z.object({ report: GamesSettings.shape.report.partial().optional() }),
    result: GamesSettings,
  },
  /** The screenshot kept when an event was read from the game. */
  'games/evidence': {
    capability: GAMES_CAPABILITY,
    params: z.object({ activityId: z.string() }),
    result: z.object({ mediaType: z.string(), data: z.string() }),
  },
  /**
   * A picture a data site gave (a version's art, an event's or a banner's
   * cover), fetched and kept by the host: the UI loads no outside addresses.
   * Only addresses that came from a data site are fetched.
   */
  'games/image': {
    capability: GAMES_CAPABILITY,
    /** A data site's https address, a picture the user added (`own:…`), or a kept screenshot (`shot:…`). */
    params: z.object({ url: z.string().refine(u => OWN_IMAGE.test(u) || SHOT_IMAGE.test(u) || /^https?:\/\/\S+$/.test(u), '不是图片地址') }),
    result: z.object({ mediaType: z.string(), data: z.string() }),
  },
  /**
   * The game program's own icon (its .exe, as Explorer shows it), for the game's avatar: the program a script that plays
   * it starts (启动游戏), else where 自动查找 finds it; else (first, for a game played in the emulator) its app's icon in the
   * emulator, as read from the APK there (games/android/locate, or now when the emulator is up). No `icon`: neither is known.
   */
  'games/icon': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string().min(1) }),
    result: z.object({ icon: z.object({ mediaType: z.string(), data: z.string() }).optional() }),
  },
  /**
   * Which app in the emulator is the game a script plays (启动游戏 on the script
   * page): its installed apps matched against the game's known packages (one
   * per client, like MAA's 客户端类型), other builds of them, and the apps' own
   * names. Starts the emulator the script's tasks use when it is not running.
   * The icons found are kept for the game's avatar.
   */
  'games/android/locate': {
    capability: GAMES_CAPABILITY,
    params: z.object({ scriptId: z.string().min(1) }),
    result: z.object({
      /** The emulator looked in, for people. */
      device: z.string(),
      /** Third-party apps installed there. */
      installed: z.number().int(),
      candidates: z.array(AndroidAppCandidate),
    }),
  },
  /** A saved Android package's name and icon (as last read from the emulator), for the script page; none when never read. */
  'games/android/app': {
    capability: GAMES_CAPABILITY,
    params: z.object({ package: z.string().min(1) }),
    result: z.object({ label: z.string().optional(), icon: z.object({ mediaType: z.string(), data: z.string() }).optional() }),
  },
  /**
   * Put a game on the game page by its name, whatever is known about it: one
   * already there (or taken off it) is shown; one the SRA public API knows is
   * followed; any other is made empty, for the agent to find its sources from
   * its page (`games/discover`). Packs are not downloaded here.
   */
  'games/create': {
    capability: GAMES_CAPABILITY,
    params: z.object({ name: z.string().trim().min(1).max(60) }),
    result: z.object({ game: z.string() }),
  },
  /**
   * Take a game off the game page: one followed from the SRA public API is no
   * longer followed, a game pack from the 技能库 is hidden (the pack stays
   * installed), one made here is deleted with its events.
   */
  'games/remove': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string() }),
    result: z.object({}),
  },
  /** The agent finds where a game on the page can be read (its game pack's sources), from the game's page. */
  'games/discover': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string() }),
    result: z.object({ sessionId: z.string() }),
  },
  /**
   * A page about the game the user wants read (official news, a wiki page, a
   * forum post): kept with the game as a source only the agent reads, and
   * read by the agent at once. @returns the reading session.
   */
  /** Mirror酱 tools that play a game, matched like scripts (no CDK needed); `builtin` when Mirror酱's list could not be read. */
  'games/mirrorchyan': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string() }),
    result: z.object({ items: z.array(MirrorSearchItem), from: z.enum(['mirrorchyan', 'builtin']) }),
  },
  'games/source/add': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), url: z.string().url().refine(u => /^https?:\/\//.test(u), '只能是 http 或 https 网址'), name: z.string().max(30).optional() }),
    result: z.object({ source: z.string(), sessionId: z.string() }),
  },
  /** Remove a page the user added. */
  'games/source/remove': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), source: z.string() }),
    result: z.object({}),
  },
  /** Every game the SRA public API knows, and whether it is shown (a Game Pack reads it, or it is followed). */
  'games/catalog': {
    capability: GAMES_CAPABILITY,
    params: z.object({}),
    result: z.object({ games: z.array(z.object({ sra: z.string(), name: z.string(), followed: z.boolean(), pack: z.string().optional() })) }),
  },
  /**
   * Show (or stop showing) an SRA game on the game page: followed through the
   * API, or, when a game pack reads it, that game pack shown or hidden (the
   * pack is not downloaded or deleted). Its events come in with the daily refresh.
   */
  'games/follow': {
    capability: GAMES_CAPABILITY,
    params: z.object({ sra: z.string(), follow: z.boolean() }),
    result: z.object({}),
  },
  /** Tick a 日常 / 周常 off for the current period, or take it back. */
  'games/routine/set': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), routine: z.string(), done: z.boolean() }),
    result: z.object({}),
  },
  /** A 日常 / 周常 of the user's own, ticked by hand. */
  'games/routine/add': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), name: z.string().trim().min(1).max(40), period: z.enum(['daily', 'weekly']) }),
    result: z.object({ routine: GameRoutine }),
  },
  /** Delete one of the user's own; one from a pack is hidden from the game page instead (`restore` shows the hidden ones again). */
  'games/routine/remove': {
    capability: GAMES_CAPABILITY,
    params: z.object({ game: z.string(), routine: z.string().optional(), restore: z.boolean().optional() }),
    result: z.object({}),
  },
  /** The user's own progress on an event: its checklist, or done as a whole. */
  'games/activity/progress': {
    capability: GAMES_CAPABILITY,
    params: z.object({
      activityId: z.string(),
      todo: z.array(z.string().min(1).max(80)).max(30).optional(),
      done: z.array(z.string().min(1).max(80)).max(30).optional(),
      finished: z.boolean().optional(),
    }),
    result: Activity,
  },
  /**
   * Add an event of the user's own, or write the user's word on one
   * (`activityId`): each field set beats what the sources say, `null` takes
   * the user's value back (the sources' shows again), absent leaves it. A
   * field equal to what the sources say is not kept. `image`: a new picture
   * (kept by the host, it becomes `cover`). A new one needs a `name`; one
   * with the same name already in the calendar is that one.
   */
  /**
   * The picture across the top of a game's page: one the user picked (`image`,
   * its bytes; or `path`, a file on the host's computer from a file dialog),
   * kept under the host's data folder; neither: the version's art again.
   */
  'games/banner/set': {
    capability: GAMES_CAPABILITY,
    params: z.object({
      game: z.string().min(1),
      image: ActivityImage.optional(),
      path: z.string().trim().min(1).max(1000).optional(),
    }).refine(p => p.image === undefined || p.path === undefined, '图片和路径只能给一个'),
    /** No `banner`: back to the version's art. */
    result: z.object({ banner: z.string().optional() }),
  },
  'games/activity/save': {
    capability: GAMES_CAPABILITY,
    params: z.object({
      game: z.string(),
      activityId: z.string().optional(),
      name: z.string().trim().min(1).max(60).nullable().optional(),
      startsAt: z.number().nullable().optional(),
      endsAt: z.number().nullable().optional(),
      kind: z.string().trim().max(20).nullable().optional(),
      description: z.string().trim().max(500).nullable().optional(),
      url: z.string().trim().refine(u => u === '' || /^https?:\/\/\S+$/.test(u), '只能是 http 或 https 网址').nullable().optional(),
      /** null: drop the user's picture (the sources' shows again). */
      cover: z.null().optional(),
      image: ActivityImage.optional(),
      todo: z.array(z.string().min(1).max(80)).max(30).optional(),
    }),
    result: Activity,
  },
  /**
   * Which source an event's picture and dates come from: a source's id,
   * `OWN_SOURCE` or `SCREEN_SOURCE`; `null` goes back to the default order.
   * What that source does not say still comes from the default order.
   */
  'games/activity/source': {
    capability: GAMES_CAPABILITY,
    params: z.object({ activityId: z.string(), source: z.string().nullable() }),
    result: Activity,
  },
  /** Take back everything the user wrote on an event: the sources' word shows again; one only the user added goes. */
  'games/activity/reset': {
    capability: GAMES_CAPABILITY,
    params: z.object({ activityId: z.string() }),
    result: z.object({ activity: Activity.optional() }),
  },
  /** Forget an event (wrongly read, or no longer wanted). */
  'games/activity/remove': {
    capability: GAMES_CAPABILITY,
    params: z.object({ activityId: z.string() }),
    result: z.object({}),
  },
} as const

export const GamesNotifications = {
  /** Something changed; re-read `games/list`. */
  'games/changed': z.object({ game: z.string().optional() }),
} as const
