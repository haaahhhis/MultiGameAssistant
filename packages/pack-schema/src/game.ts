/**
 * The Game Pack contract: `game.yaml` (this schema)
 * plus `GAME.md` — how to reach the event, mission and mail pages and what
 * they look like — for the agent. The official packs come from the 技能库
 * (`<data dir>/skill-hub/skills/game-<id>/`, their guide as the SKILL.md
 * beside it); the user's in `<data dir>/games/<id>/` replace an official one
 * of the same id.
 */
import { parse as parseYaml, YAMLParseError } from 'yaml'
import { z } from 'zod'
import { PackError } from './parse.ts'
import { GameRoutine, WeeklyReset } from './routine.ts'

const Id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and dashes')
const Url = z.string().url().refine(u => /^https?:\/\//.test(u), 'an http(s) address')

/**
 * A Semantic MediaWiki site (PRTS, the Bilibili game wikis) asked through its
 * `action=ask` API: every page matching `conditions` whose end date is still
 * ahead is an event. Read without a model, so the daily report costs nothing.
 */
export const SmwSource = z.object({
  /** The wiki's `api.php`. */
  api: Url,
  /** SMW conditions picking event pages, e.g. `[[分类:有活动信息的页面]]`. */
  conditions: z.string().min(2),
  /** Property holding the event's display name; the page name when absent. */
  title: z.string().min(1).optional(),
  start: z.string().min(1),
  end: z.string().min(1),
  /** When the event's shop closes, if later than the event. */
  shopEnd: z.string().min(1).optional(),
  /**
   * How the end property is stored, for the "still ahead" filter: `date` (a
   * real SMW date) or `text` written `YYYY/MM/DD HH:mm` in the game's time zone.
   */
  dates: z.enum(['date', 'text']).default('date'),
  /** The event page's address; `{page}` is the page name. */
  page: z.string().includes('{page}').optional(),
  /** Pages per query. @default 100 */
  limit: z.number().int().min(1).max(500).default(100),
  /** A wiki file named after each event's page, used as its picture; `{page}` is the page name (PRTS: `活动预告 {page} 01.jpg`). */
  image: z.string().includes('{page}').optional(),
})
export type SmwSource = z.infer<typeof SmwSource>

/**
 * The StarRailAssistant public API (https://starrailassistant.top/reference/public-api/):
 * free, no key, JSON — the current version and its events (with a kind and a
 * description) for many games, kept by its community from official notices.
 */
export const SraSource = z.object({
  /** The API's game id: `ak` 明日方舟, `end` 终末地, `sr` 星穹铁道, `ys` 原神, `zzz` 绝区零… */
  game: z.string().regex(/^[a-z0-9-]+$/),
  /** A language tag such as `en-US`; the default language (Chinese) when absent. */
  locale: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/).optional(),
  api: Url.default('https://starrailassistant.top/api/v1'),
})
export type SraSource = z.infer<typeof SraSource>

/**
 * Banners (卡池) on a Semantic MediaWiki site, asked through `action=ask`
 * like `SmwSource`: every page (or subobject) matching `conditions` whose end
 * is still ahead is a banner. For games whose SRA data has no `pools`.
 */
export const PoolSource = z.object({
  api: Url,
  /** SMW conditions picking banner pages, e.g. `[[分类:跃迁]]`. */
  conditions: z.string().min(2),
  /** Property holding the banner's name; the page name when absent. */
  title: z.string().min(1).optional(),
  /** Property holding its kind (角色 / 光锥 / 限定寻访…). */
  type: z.string().min(1).optional(),
  start: z.string().min(1),
  end: z.string().min(1),
  /**
   * How the dates are stored: `date` and `text` as in `SmwSource.dates`;
   * `local`, SMW dates that hold the game's wall clock as if it were UTC
   * (a wiki that typed server time into a date property).
   */
  dates: z.enum(['date', 'text', 'local']).default('date'),
  /** Properties listing who (or what) is on rate-up, in order. */
  up: z.array(z.string().min(1)).default([]),
  /** Pages per query. @default 50 */
  limit: z.number().int().min(1).max(500).default(50),
  /** A wiki file named after each banner's page, used as its picture; a page that is itself a file (PRTS) is its own picture. */
  image: z.string().includes('{page}').optional(),
})
export type PoolSource = z.infer<typeof PoolSource>

/**
 * miHoYo games' banners from ennead's public API (`<api>/<game>/calendar`,
 * free, no key: HoYoLAB's event calendar as JSON). Its times are one
 * server's; `genshin` matches the CN server's, others were found not to.
 */
export const HoyoSource = z.object({
  game: z.enum(['genshin', 'starrail', 'zzz']),
  lang: z.string().regex(/^[a-z]{2}(?:-[a-z]{2})?$/).default('zh-cn'),
  api: Url.default('https://api.ennead.cc/mihoyo'),
})
export type HoyoSource = z.infer<typeof HoyoSource>

/**
 * A game's official announcements on Steam (its news feed, through Steam's
 * public news API: free, no key): version updates, patch notes, long-term
 * notices — what a single-player game has instead of timed events.
 */
export const SteamSource = z.object({
  /** The game's Steam app id (the number in store.steampowered.com/app/<id>/). */
  appid: z.number().int().positive(),
})
export type SteamSource = z.infer<typeof SteamSource>

export const GameSource = z.object({
  id: Id,
  name: z.string().min(1),
  /** Where a person (or the agent, with web_fetch) reads it. */
  homepage: Url.optional(),
  /** Read by the plugin itself (smw, sra or steam); without one the source is only for the agent. */
  smw: SmwSource.optional(),
  sra: SraSource.optional(),
  steam: SteamSource.optional(),
  /** Banners on a wiki (a source of its own: a game may read its events from one site and its banners from another). */
  pools: PoolSource.optional(),
  /** miHoYo banners from ennead's API (HoyoSource). */
  hoyo: HoyoSource.optional(),
}).refine(s => [s.smw, s.sra, s.steam, s.pools, s.hoyo].filter(x => x !== undefined).length <= 1, 'smw、sra、steam、pools 和 hoyo 只能写一个')
export type GameSource = z.infer<typeof GameSource>

export const GameManifest = z.object({
  id: Id,
  name: z.string().min(1),
  /** Other names people call it, to match the user's words and script packs' `game.name`. */
  aliases: z.array(z.string().min(1)).default([]),
  /** Script Packs that play it. */
  scripts: z.array(Id).default([]),
  /** The server's time zone: dates written without one, and where a day starts. */
  timezone: z.string().min(1).default('Asia/Shanghai'),
  /** When the game's day rolls over, `HH:mm` server time. */
  dailyReset: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:mm').default('04:00'),
  /** When its week starts over (周常): Monday at the daily reset unless said. */
  weeklyReset: WeeklyReset.default({ day: 1 }),
  /** Its 日常 and 周常, and the recurring events that are one (routine.ts); the scripts that play it add theirs. */
  routines: z.array(GameRoutine).default([]),
  /**
   * Its Android builds, one per client, as MAA's resource/config.json
   * `packageName` lists Arknights' (Official, Bilibili, YoStarEN…): matched
   * against the apps installed in the emulator to find which one the user plays.
   */
  android: z.object({
    packages: z.array(z.object({
      package: z.string().regex(/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/, 'an Android package name like com.example.game'),
      /** Which client, for people: 官服, B服, 国际服… */
      client: z.string().min(1).optional(),
    })).min(1),
  }).optional(),
  /** How the agent sees the game: in the emulator, or its PC window. */
  screen: z.object({
    target: z.enum(['emulator', 'window']),
    /** target=window: a piece of the window title (see window_list). */
    window: z.string().min(1).optional(),
  }).optional(),
  sources: z.array(GameSource).default([]),
  /**
   * A single-player game: no timed events, so its page leads with its
   * announcements (version updates, patch notes, long-term notices).
   */
  single: z.boolean().optional(),
  /** A picture for the game (https), shown when the data sites give none that loads. */
  art: Url.refine(u => u.startsWith('https://'), 'https').optional(),
})
export type GameManifest = z.infer<typeof GameManifest>
export type GameManifestInput = z.input<typeof GameManifest>

/** File names inside a Game Pack directory. */
export const GAME_MANIFEST_FILE = 'game.yaml'
export const GAME_GUIDE_FILE = 'GAME.md'

/**
 * Parse and validate `game.yaml` text.
 * @throws PackError for YAML syntax errors and schema violations.
 */
export function parseGameManifest(text: string, file = GAME_MANIFEST_FILE): GameManifest {
  let raw: unknown
  try {
    raw = parseYaml(text, { prettyErrors: true, maxAliasCount: 100 })
  } catch (error) {
    throw new PackError(file, [error instanceof YAMLParseError ? error.message.split('\n')[0]! : String(error)])
  }
  const parsed = GameManifest.safeParse(raw)
  if (!parsed.success) {
    throw new PackError(file, parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`))
  }
  return parsed.data
}
