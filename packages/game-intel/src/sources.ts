/**
 * Data sites read without a model: Semantic MediaWiki wikis (PRTS, the
 * Bilibili game wikis) through `api.php?action=ask`, and the StarRailAssistant
 * public API (one JSON file per game: its version and events). Each event
 * whose end is still ahead counts; permanent ones (ending 9999/01/01, 长期)
 * are left out.
 */
import type { GameManifest, HoyoSource, PoolSource, SmwSource, SraSource, SteamSource } from '@adg/pack-schema'
import type { ReadNotice } from './calendar.ts'
import { steamArticle } from './notice-article.ts'
import { MS, parseDateText, wallClock, zoneOffset } from './time.ts'

export interface SiteEvent {
  readonly name: string
  /** Other names for matching: the wiki page name. */
  readonly aliases: readonly string[]
  readonly startsAt?: number
  readonly endsAt: number
  readonly shopEndsAt?: number
  readonly url?: string
  readonly kind?: string
  readonly description?: string
  /** A picture for it (an https address). */
  readonly cover?: string
}

/** The game's current version, from a source that knows it. */
export interface SiteVersion {
  readonly name: string
  readonly title?: string
  readonly startsAt?: number
  readonly endsAt?: number
  readonly cover?: string
}

/** A banner (卡池): who is on rate-up, and until when. */
export interface SitePool {
  readonly name: string
  readonly type?: string
  readonly startsAt?: number
  readonly endsAt: number
  readonly cover?: string
  readonly up: readonly string[]
}

const UPDATE_WORDS = /patch|update|hotfix|bug ?fix|fixes|release notes|changelog|版本|更新|补丁|修复|热修/i
const VERSION_IN_TITLE = /\bv?\d+\.\d+(?:\.\d+){0,2}[a-z]?\b/i

/** A Steam announcement's text without its BBCode, HTML and picture placeholders. */
function plainSteamText(text: string): string {
  return text
    .replace(/\[img[^\]]*\][\s\S]*?\[\/img\]/gi, ' ')
    .replace(/\{STEAM_CLAN_IMAGE\}\S*/g, ' ')
    .replace(/\[\/?[a-z0-9*]+(?:[= ][^\]]*)?\]/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A game's announcements as Steam's news API gives them, newest first. */
export function parseSteam(body: unknown): ReadNotice[] {
  const items = (body as { appnews?: { newsitems?: unknown } } | undefined)?.appnews?.newsitems
  if (!Array.isArray(items)) throw new Error('Steam 新闻的格式不对（没有 appnews.newsitems）')
  const out: ReadNotice[] = []
  for (const raw of items) {
    const item = raw as Record<string, unknown>
    const title = typeof item['title'] === 'string' ? item['title'].trim() : ''
    if (title === '') continue
    const contents = typeof item['contents'] === 'string' ? item['contents'] : ''
    const tags = Array.isArray(item['tags']) ? item['tags'].filter((t): t is string => typeof t === 'string') : []
    const summary = plainSteamText(contents)
    const article = steamArticle(contents)
    const cover = article.find(block => block.type === 'image')?.url
    const version = VERSION_IN_TITLE.exec(title)?.[0]
    out.push({
      title,
      kind: tags.includes('patchnotes') || UPDATE_WORDS.test(title) ? 'update' : 'notice',
      ...(typeof item['date'] === 'number' ? { publishedAt: item['date'] * 1000 } : {}),
      ...(typeof item['url'] === 'string' && item['url'].startsWith('https://') ? { url: item['url'] } : {}),
      ...(article.length ? { article } : {}),
      ...(summary === '' ? {} : { summary: summary.length > 240 ? `${summary.slice(0, 240)}…` : summary }),
      ...(cover === undefined ? {} : { cover }),
      ...(version === undefined ? {} : { version }),
    })
  }
  return out
}

export function steamNewsSource(homepage: string | undefined): SteamSource | undefined {
  if (!homepage) return
  try {
    const url = new URL(homepage)
    if (url.protocol !== 'https:' || url.hostname !== 'store.steampowered.com') return
    const match = /^\/(?:news\/)?app\/(\d+)(?:\/|$)/.exec(url.pathname)
    const appid = Number(match?.[1])
    if (Number.isSafeInteger(appid) && appid > 0) return { appid }
  } catch { return }
}

/** A game's official announcements on Steam (its news feed): version updates, patch notes, notices. */
export async function readSteam(steam: SteamSource, fetchImpl: Fetch, signal?: AbortSignal, endDate?: number): Promise<ReadNotice[]> {
  // The whole text (no maxlength): Steam flattens a shortened one, running paragraphs together and dropping its pictures.
  const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${steam.appid}&count=20&feeds=steam_community_announcements&format=json`
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const response = await fetchImpl(endDate === undefined ? url : `${url}&enddate=${endDate}`, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
  if (!response.ok) throw new Error(response.status === 403 || response.status === 404 ? `Steam 上没有 app ${steam.appid} 的新闻（HTTP ${response.status}）` : `HTTP ${response.status}`)
  return parseSteam(await response.json())
}

export type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

const USER_AGENT = 'MultiGameAssistant/0.6 (game event calendar; +https://github.com/haaahhhis/MultiGameAssistant)'
const TIMEOUT_MS = 25_000
/** Pages of results followed at most. */
const MAX_PAGES = 4

/** The `ask` query for events whose end (or shop end) is after `since`. */
export function smwQuery(smw: SmwSource, since: string): string {
  const after = (prop: string) => `${smw.conditions}[[${prop}::>${since}]]`
  const where = smw.shopEnd === undefined ? after(smw.end) : `${after(smw.end)} OR ${after(smw.shopEnd)}`
  const show = [smw.title, smw.start, smw.end, smw.shopEnd].filter((p): p is string => p !== undefined).map(p => `|?${p}`).join('')
  return `${where}${show}|limit=${smw.limit}`
}

/** "Still ahead" as the end property is stored: a date, or slash-written text. */
function sinceText(smw: SmwSource, now: number, timeZone: string): string {
  const w = wallClock(now - MS.DAY, timeZone)
  const pad = (n: number) => String(n).padStart(2, '0')
  return smw.dates === 'text' ? `${w.year}/${pad(w.month)}/${pad(w.day)}` : `${w.year}-${pad(w.month)}-${pad(w.day)}`
}

/** One printout value: an SMW date ({ timestamp } in UTC seconds) or text in the game's zone. */
export function readValue(value: unknown, timeZone: string, now: number): number | null | undefined {
  if (typeof value === 'object' && value !== null && 'timestamp' in value) {
    const seconds = Number((value as { timestamp: unknown }).timestamp)
    if (!Number.isFinite(seconds)) return undefined
    return new Date(seconds * 1000).getUTCFullYear() >= 2100 ? null : seconds * 1000
  }
  if (typeof value === 'string') return parseDateText(value, timeZone, now)
  return undefined
}

function textValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'object' && value !== null && 'fulltext' in value) return String((value as { fulltext: unknown }).fulltext).trim() || undefined
  return undefined
}

/** Turn an `ask` result into events, dropping permanent and ended ones. */
export function parseAsk(results: unknown, smw: SmwSource, timeZone: string, now: number): SiteEvent[] {
  if (typeof results !== 'object' || results === null) return []
  // An empty result comes back as [] rather than {}.
  const entries = Array.isArray(results) ? [] : Object.entries(results as Record<string, unknown>)
  const events: SiteEvent[] = []
  for (const [page, raw] of entries) {
    const item = raw as { printouts?: Record<string, unknown[]>; fullurl?: unknown }
    const out = item.printouts ?? {}
    const first = (prop: string | undefined) => (prop === undefined ? undefined : out[prop]?.[0])
    const end = readValue(first(smw.end), timeZone, now)
    if (end === null || end === undefined) continue
    const start = readValue(first(smw.start), timeZone, now)
    const shop = readValue(first(smw.shopEnd), timeZone, now)
    const shopEndsAt = typeof shop === 'number' && shop > end ? shop : undefined
    if (Math.max(end, shopEndsAt ?? 0) < now) continue
    // Subobjects ("页面#子对象") are named after their page.
    const pageName = page.split('#')[0]!.trim()
    const name = textValue(first(smw.title)) ?? pageName
    const url = smw.page !== undefined ? smw.page.replace('{page}', encodeURIComponent(pageName.replace(/ /g, '_'))) : typeof item.fullurl === 'string' ? (item.fullurl.startsWith('//') ? `https:${item.fullurl}` : item.fullurl) : undefined
    events.push({
      name,
      aliases: name === pageName ? [] : [pageName],
      ...(typeof start === 'number' ? { startsAt: start } : {}),
      endsAt: end,
      ...(shopEndsAt === undefined ? {} : { shopEndsAt }),
      ...(url === undefined ? {} : { url }),
    })
  }
  return events.sort((a, b) => a.endsAt - b.endsAt)
}

/**
 * Read one source's current events.
 * @throws with a message for the user when the site cannot be read.
 */
export async function readSmw(smw: SmwSource, game: GameManifest, now: number, fetchImpl: Fetch, signal?: AbortSignal): Promise<SiteEvent[]> {
  const query = smwQuery(smw, sinceText(smw, now, game.timezone))
  const events: SiteEvent[] = []
  let offset = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${smw.api}?action=ask&format=json&query=${encodeURIComponent(offset === 0 ? query : `${query}|offset=${offset}`)}`
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    let body: { query?: { results?: unknown }; error?: { info?: string }; 'query-continue-offset'?: number }
    try {
      const response = await fetchImpl(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      body = await response.json() as typeof body
    } catch (error) {
      const why = error instanceof Error ? (error.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒没有响应` : error.message) : String(error)
      throw new Error(`${new URL(smw.api).host} 读不到：${why}`)
    }
    if (body.error !== undefined) throw new Error(`${new URL(smw.api).host} 不接受这个查询：${body.error.info ?? '未知错误'}`)
    events.push(...parseAsk(body.query?.results, smw, game.timezone, now))
    const next = body['query-continue-offset']
    if (typeof next !== 'number' || next <= offset) break
    offset = next
  }
  return smw.image === undefined ? events : withCovers(smw.api, smw.image, events, fetchImpl, signal)
}

/**
 * Each event's picture from a wiki file named after its page (PRTS:
 * `活动预告 {page} 01.jpg`, the announcement's key art), looked up in one
 * request per 40 events. A missing file, or the lookup failing, leaves the
 * event without one: pictures are a nicety, the dates are what count.
 */
async function withCovers(api: string, pattern: string, events: readonly SiteEvent[], fetchImpl: Fetch, signal?: AbortSignal): Promise<SiteEvent[]> {
  const fileOf = (e: SiteEvent) => `File:${pattern.replace('{page}', e.aliases[0] ?? e.name)}`
  const urls = await fileUrls(api, events.map(fileOf), fetchImpl, signal)
  return events.map(e => { const cover = urls.get(fileOf(e)); return cover === undefined ? e : { ...e, cover } })
}

/** Wiki files' addresses (https only), by the title asked, in one request per 40; one that fails or is missing is left out. */
async function fileUrls(api: string, files: readonly string[], fetchImpl: Fetch, signal?: AbortSignal): Promise<Map<string, string>> {
  const urls = new Map<string, string>()
  const titles = [...new Set(files)]
  for (let i = 0; i < titles.length; i += 40) {
    const chunk = titles.slice(i, i + 40)
    try {
      const timeout = AbortSignal.timeout(TIMEOUT_MS)
      const response = await fetchImpl(`${api}?action=query&format=json&prop=imageinfo&iiprop=url&titles=${encodeURIComponent(chunk.join('|'))}`, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
      if (!response.ok) continue
      const body = await response.json() as { query?: { normalized?: { from: string; to: string }[]; pages?: Record<string, { title?: string; imageinfo?: { url?: string }[] }> } }
      // The wiki answers under its own spelling of each title ("文件:…", spaces for underscores).
      const asked = new Map((body.query?.normalized ?? []).map(n => [n.to, n.from]))
      for (const page of Object.values(body.query?.pages ?? {})) {
        const url = page.imageinfo?.[0]?.url
        if (page.title !== undefined && typeof url === 'string' && url.startsWith('https://')) urls.set(asked.get(page.title) ?? page.title, url)
      }
    } catch { /* no pictures this time */ }
  }
  return urls
}

/** "Still ahead" for a pool source's end property. */
function poolSince(src: PoolSource, now: number, timeZone: string): string {
  return sinceText({ dates: src.dates === 'text' ? 'text' : 'date' } as SmwSource, now, timeZone)
}

/** One value as a pool source stores it: `local` dates are the game's wall clock written as if UTC. */
function poolValue(src: PoolSource, value: unknown, timeZone: string, now: number): number | null | undefined {
  const at = readValue(value, timeZone, now)
  if (src.dates !== 'local' || typeof at !== 'number' || typeof value !== 'object') return at
  return at - zoneOffset(at, timeZone)
}

/** A file page ("文件:卫戍寻访01.JPG"): the banner's own picture (PRTS). */
const FILE_PAGE = /^(?:文件|File|Image|图像):/i

/** Turn an `ask` result into the banners still open (or coming). */
export function parsePools(results: unknown, src: PoolSource, timeZone: string, now: number): Array<SitePool & { page: string }> {
  if (typeof results !== 'object' || results === null || Array.isArray(results)) return []
  const pools: Array<SitePool & { page: string }> = []
  // Template placeholders a wiki leaves when a field is empty ("{{{寻访分类cn}}}").
  const clean = (t: string | undefined) => (t === undefined || t.includes('{{{') ? undefined : t)
  for (const [page, raw] of Object.entries(results as Record<string, unknown>)) {
    const out = (raw as { printouts?: Record<string, unknown[]> }).printouts ?? {}
    const first = (prop: string | undefined) => (prop === undefined ? undefined : out[prop]?.[0])
    const endsAt = poolValue(src, first(src.end), timeZone, now)
    if (typeof endsAt !== 'number' || endsAt < now) continue
    const startsAt = poolValue(src, first(src.start), timeZone, now)
    const pageName = page.split('#').at(-1)!.replace(FILE_PAGE, '').replace(/.(?:png|jpe?g|gif|webp)$/i, '').trim()
    const name = clean(textValue(first(src.title))) ?? pageName
    const type = clean(textValue(first(src.type)))
    const up = [...new Set(src.up.flatMap(prop => (out[prop] ?? []).map(textValue)).map(clean).filter((t): t is string => t !== undefined))]
    pools.push({ page: page.split('#')[0]!, name, endsAt, up, ...(typeof startsAt === 'number' ? { startsAt } : {}), ...(type === undefined ? {} : { type }) })
  }
  return pools.sort((a, b) => a.endsAt - b.endsAt)
}

/**
 * Read the banners a wiki lists (a `pools` source).
 * @throws with a message for the user when the site cannot be read.
 */
export async function readPools(src: PoolSource, game: GameManifest, now: number, fetchImpl: Fetch, signal?: AbortSignal): Promise<SitePool[]> {
  const show = [src.title, src.type, src.start, src.end, ...src.up].filter((p): p is string => p !== undefined).map(p => `|?${p}`).join('')
  const query = `${src.conditions}[[${src.end}::>${poolSince(src, now, game.timezone)}]]${show}|limit=${src.limit}`
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let body: { query?: { results?: unknown }; error?: { info?: string } }
  try {
    const response = await fetchImpl(`${src.api}?action=ask&format=json&query=${encodeURIComponent(query)}`, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    body = await response.json() as typeof body
  } catch (error) {
    const why = error instanceof Error ? (error.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒没有响应` : error.name === 'SyntaxError' ? '返回的不是 JSON（可能被站点的防护拦下了）' : error.message) : String(error)
    throw new Error(`${new URL(src.api).host} 的卡池读不到：${why}`)
  }
  if (body.error !== undefined) throw new Error(`${new URL(src.api).host} 不接受卡池查询：${body.error.info ?? '未知错误'}`)
  const pools = parsePools(body.query?.results, src, game.timezone, now)
  const fileOf = (p: { page: string; name: string }) => (FILE_PAGE.test(p.page) ? p.page : src.image === undefined ? undefined : `File:${src.image.replace('{page}', p.page)}`)
  const files = pools.map(fileOf).filter((f): f is string => f !== undefined)
  const urls = files.length === 0 ? new Map<string, string>() : await fileUrls(src.api, files, fetchImpl, signal)
  return pools.map(({ page, ...p }) => { const f = fileOf({ page, name: p.name }); const cover = f === undefined ? undefined : urls.get(f); return cover === undefined ? p : { ...p, cover } })
}

/** Turn ennead's calendar (`banners`) into the banners still open: the 5★ first among who is on rate-up, the first 5★'s icon as the picture. */
export function parseHoyo(body: unknown, now: number): SitePool[] {
  const banners = (body as { banners?: unknown } | undefined)?.banners
  if (!Array.isArray(banners)) throw new Error('格式不对（没有 banners）')
  const pools: SitePool[] = []
  for (const raw of banners) {
    const b = (raw ?? {}) as Record<string, unknown>
    const seconds = (v: unknown) => (typeof v === 'number' && v > 0 ? v * 1000 : undefined)
    const endsAt = seconds(b['end_time'])
    if (endsAt === undefined || endsAt < now) continue
    const startsAt = seconds(b['start_time'])
    const items = ['characters', 'weapons', 'light_cones', 'w_engines', 'bangboos']
      .flatMap(k => (Array.isArray(b[k]) ? b[k] as Record<string, unknown>[] : []))
      .filter(i => typeof i['name'] === 'string' && i['name'].trim() !== '')
      .sort((x, y) => Number(y['rarity'] ?? 0) - Number(x['rarity'] ?? 0))
    if (items.length === 0) continue
    const top = items[0]!
    const icon = typeof top['icon'] === 'string' && /^https:\/\/\S+$/.test(top['icon']) ? top['icon'] : undefined
    const weapon = !Array.isArray(b['characters']) || (b['characters'] as unknown[]).length === 0
    const named = typeof b['name'] === 'string' && b['name'].trim() !== '' ? b['name'].trim() : undefined
    pools.push({
      name: named ?? `${String(top['name']).trim()}${weapon ? ' 武器' : ''}`,
      endsAt,
      up: [...new Set(items.map(i => String(i['name']).trim()))],
      ...(startsAt === undefined ? {} : { startsAt }),
      ...(named === undefined ? { type: weapon ? '武器 / 光锥' : '角色' } : {}),
      ...(icon === undefined ? {} : { cover: icon }),
    })
  }
  return pools.sort((a, b) => a.endsAt - b.endsAt)
}

/**
 * Read a miHoYo game's banners from ennead's calendar (a `hoyo` source).
 * @throws with a message for the user when it cannot be read.
 */
export async function readHoyo(src: HoyoSource, now: number, fetchImpl: Fetch, signal?: AbortSignal): Promise<SitePool[]> {
  const url = `${src.api.replace(/\/$/, '')}/${src.game}/calendar?lang=${src.lang}`
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return parseHoyo(await response.json(), now)
  } catch (error) {
    const why = error instanceof Error ? (error.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒没有响应` : error.message) : String(error)
    throw new Error(`${new URL(src.api).host} 的卡池读不到：${why}`)
  }
}

/** Turn an SRA activity file into the version (with its cover), the events still ahead, and the banners still open. */
export function parseSra(body: unknown, timeZone: string, now: number): { version?: SiteVersion; events: SiteEvent[]; pools: SitePool[] } {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
  const when = (v: unknown) => { const t = str(v); const at = t === undefined ? undefined : parseDateText(t, timeZone, now); return typeof at === 'number' ? at : undefined }
  // Only pictures over https: the board fetches them through the host.
  const picture = (v: unknown) => { const u = str(v); return u !== undefined && /^https:\/\/[^\s]+$/.test(u) ? u : undefined }
  const pools: SitePool[] = []
  for (const raw of Array.isArray(b['pools']) ? b['pools'] : []) {
    const p = (raw ?? {}) as Record<string, unknown>
    const name = str(p['name'])
    const endsAt = when(p['endTime'])
    if (name === undefined || endsAt === undefined || endsAt < now) continue
    const startsAt = when(p['startTime'])
    const type = str(p['type'])
    const cover = picture(p['cover'])
    const up = Array.isArray(p['upCharacters']) ? p['upCharacters'].filter((c): c is string => typeof c === 'string' && c.trim() !== '').map(c => c.trim()) : []
    pools.push({ name, endsAt, up, ...(startsAt === undefined ? {} : { startsAt }), ...(type === undefined ? {} : { type }), ...(cover === undefined ? {} : { cover }) })
  }
  const events: SiteEvent[] = []
  for (const raw of Array.isArray(b['activities']) ? b['activities'] : []) {
    const a = (raw ?? {}) as Record<string, unknown>
    const name = str(a['name'])
    const endsAt = when(a['endTime'])
    if (name === undefined || endsAt === undefined || endsAt < now) continue
    const startsAt = when(a['startTime'])
    const kind = str(a['kind'])
    const description = str(a['description'])
    const cover = picture(a['cover'])
    events.push({
      name, aliases: [], endsAt,
      ...(startsAt === undefined ? {} : { startsAt }),
      ...(kind === undefined ? {} : { kind }),
      ...(description === undefined ? {} : { description: description.length > 300 ? `${description.slice(0, 300)}…` : description }),
      ...(cover === undefined ? {} : { cover }),
    })
  }
  const name = str(b['version'])
  const title = str(b['versionName'])
  const startsAt = when(b['startTime'])
  const endsAt = when(b['endTime'])
  const cover = picture(b['cover'])
  const version: SiteVersion | undefined = name === undefined ? undefined : {
    name, ...(title === undefined ? {} : { title }), ...(startsAt === undefined ? {} : { startsAt }), ...(endsAt === undefined ? {} : { endsAt }), ...(cover === undefined ? {} : { cover }),
  }
  return { ...(version === undefined ? {} : { version }), events: events.sort((x, y) => x.endsAt - y.endsAt), pools: pools.sort((x, y) => x.endsAt - y.endsAt) }
}

/**
 * Read one game's SRA activity file.
 * @throws with a message for the user when it cannot be read.
 */
export async function readSra(sra: SraSource, game: GameManifest, now: number, fetchImpl: Fetch, signal?: AbortSignal): Promise<ReturnType<typeof parseSra>> {
  const url = `${sra.api.replace(/\/$/, '')}/activity/${sra.game}${sra.locale === undefined ? '' : `-${sra.locale}`}.json`
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), headers: { 'user-agent': USER_AGENT, accept: 'application/json' } })
    if (!response.ok) throw new Error(response.status === 404 ? `没有游戏 ${sra.game} 的数据（HTTP 404）` : `HTTP ${response.status}`)
    return parseSra(await response.json(), game.timezone, now)
  } catch (error) {
    const why = error instanceof Error ? (error.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒没有响应` : error.message) : String(error)
    throw new Error(`${new URL(sra.api).host} 读不到：${why}`)
  }
}
