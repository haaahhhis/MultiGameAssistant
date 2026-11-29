/**
 * The apps installed in an emulator, and which of them is a given game.
 *
 * MAA knows its game by a fixed table of client → package (resource/config.json
 * `packageName`: Official com.hypergryph.arknights, Bilibili
 * com.hypergryph.arknights.bilibili, YoStarEN com.YoStarEN.Arknights…) and the
 * user picks the client. Here the same kind of table (the game pack's
 * `android.packages`, the script pack's `game.android.package`) is checked
 * against what is actually installed (`pm list packages -3 -f`), together with
 * the other builds of the same package (`….bilibili`, a channel's suffix) and
 * the app's own name read from its APK (apk.ts), for games no table knows.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AndroidAppCandidate } from '@adg/protocol'
import { writeFileAtomic } from '@adg/protocol/node'
import { readApkInfo, Zip, type ApkInfo, type RandomAccess } from './apk.ts'
import type { Exec } from './mumu.ts'

export type ExecBuffer = (file: string, args: readonly string[], options?: { timeoutMs?: number }) => Promise<{ code: number; stdout: Buffer; stderr: string } | undefined>

/** What is known of the game being looked for. */
export interface AppHints {
  /** Its packages, one per client where known (官服, B服, 国际服…). */
  readonly packages: ReadonlyArray<{ readonly package: string; readonly client?: string | undefined; readonly source?: string | undefined }>
  /** Its names (the game's, its aliases), matched against the app's own name. */
  readonly names: readonly string[]
}

export interface InstalledApp {
  readonly package: string
  /** Its base APK on the device. */
  readonly apk: string
  readonly size?: number
  readonly label?: string
}

/** Channel builds of Chinese games, by the suffix added to the official package. */
const CHANNELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.bilibili$/i, 'B服'],
  [/\.(mi|xiaomi)$/i, '小米服'],
  [/\.huawei$/i, '华为服'],
  [/\.vivo$/i, 'vivo 服'],
  [/\.(nearme\.gamecenter|oppo)$/i, 'OPPO 服'],
  [/\.(uc|aligames|9game)$/i, '九游服'],
  [/\.m4399$/i, '4399 服'],
  [/\.(qihoo|qh360)$/i, '360 服'],
  [/\.baidu$/i, '百度服'],
  [/\.(yyb|tencent)$/i, '应用宝服'],
]

const channelOf = (pkg: string) => CHANNELS.find(([re]) => re.test(pkg))?.[1]

/** A name as compared: lower case, no spaces or punctuation. */
const norm = (s: string) => s.toLowerCase().replace(/[\s·・:：\-—_()（）[\]【】「」《》'"!！?？.,，。™®]/g, '')

/** The forms a game's name is written in on a launcher: 「蔚蓝档案（国服）」 is 「蔚蓝档案」, 「明日方舟：终末地」 also 「终末地」. */
function nameForms(name: string): string[] {
  const out = [name, name.replace(/[（(][^）)]*[）)]/g, ''), ...(/[：:](.{2,})$/.exec(name)?.slice(1) ?? [])]
  return [...new Set(out.map(norm).filter(n => n.length >= 2))]
}

/**
 * The installed apps that are the game, best first: a package the hints name
 * (100), another build of one (85: a channel's suffix; 80: the reverse), an
 * app named the game (90) or with the game's name in its name (70: names of
 * three characters or more, 「方舟」 is in 「明日方舟：终末地」 too). An app
 * matched by its name only counts when nothing matched by package or full name.
 */
export function rankApps(apps: readonly InstalledApp[], hints: AppHints): AndroidAppCandidate[] {
  const known = new Map(hints.packages.map(p => [p.package.toLowerCase(), p]))
  const names = hints.names.flatMap(nameForms)
  const out: AndroidAppCandidate[] = []
  for (const app of apps) {
    const pkg = app.package.toLowerCase()
    let score = 0
    let reason = ''
    let client: string | undefined
    const exact = known.get(pkg)
    if (exact !== undefined) {
      score = 100
      reason = exact.source ?? '已知的包名'
      client = exact.client
    } else {
      for (const hint of known.values()) {
        const h = hint.package.toLowerCase()
        if (pkg.startsWith(`${h}.`) && score < 85) {
          score = 85
          client = channelOf(app.package)
          reason = `${hint.package} 的其他版本`
        } else if (h.startsWith(`${pkg}.`) && score < 80) {
          // The shorter package: usually the official build of a channel's.
          score = 80
          client = undefined
          reason = `和 ${hint.package} 是同一款游戏`
        }
      }
    }
    const label = app.label === undefined ? '' : norm(app.label)
    if (label !== '' && names.length > 0) {
      const byName = names.includes(label) ? 90 : names.some(n => n.length >= 3 && label.includes(n)) ? 70 : 0
      if (byName > 0 && score > 0) score = Math.min(100, score + 5)
      else if (byName > score) {
        score = byName
        reason = byName === 90 ? '应用名和游戏名一样' : '应用名里有游戏名'
        client ??= channelOf(app.package)
      }
    }
    if (score < 70) continue
    out.push({
      package: app.package, score, reason,
      ...(app.label === undefined ? {} : { label: app.label }),
      ...(client === undefined ? {} : { client }),
    })
  }
  const sure = out.some(c => c.score >= 80)
  return out.filter(c => !sure || c.score >= 80).sort((a, b) => b.score - a.score || a.package.localeCompare(b.package))
}

/** `pm list packages -f` lines: `package:/data/app/~~x==/com.a-y==/base.apk=com.a` (the path may hold `=` too). */
export function parsePackageList(text: string): Array<{ package: string; apk: string }> {
  const out: Array<{ package: string; apk: string }> = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^package:(.+)$/.exec(line.trim())
    if (m === null) continue
    const at = m[1]!.lastIndexOf('=')
    if (at <= 0) continue
    const pkg = m[1]!.slice(at + 1).trim()
    if (/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/.test(pkg)) out.push({ package: pkg, apk: m[1]!.slice(0, at) })
  }
  return out
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** A file on the device, read by byte range with `dd` (whole 4 KiB blocks, sliced here). */
export function deviceFile(execBuffer: ExecBuffer, adb: string, address: string, path: string, size: number): RandomAccess {
  const BLOCK = 4096
  return {
    size,
    async read(offset, length) {
      if (length <= 0) return Buffer.alloc(0)
      const skip = Math.floor(offset / BLOCK)
      const count = Math.ceil((offset + length) / BLOCK) - skip
      const result = await execBuffer(adb, ['-s', address, 'exec-out', `dd if=${quote(path)} bs=${BLOCK} skip=${skip} count=${count} 2>/dev/null`], { timeoutMs: 120_000 })
      if (result === undefined) throw new Error('找不到 adb')
      const start = offset - skip * BLOCK
      if (result.stdout.length < start + length) throw new Error(`读 ${path} 失败：${result.stderr.trim() || `只读到 ${result.stdout.length} 字节`}`)
      return result.stdout.subarray(start, start + length)
    },
  }
}

interface CachedApp {
  readonly package: string
  readonly apk: string
  readonly size: number
  readonly label?: string
  readonly icon?: { mediaType: string; data: string }
}

/**
 * Apps on one adb device, their names and icons read once per APK (path and
 * size) and kept on disk: `<dir>/<package>.json`, so a game's avatar shows
 * while the emulator is off.
 */
export class DeviceApps {
  private readonly memory = new Map<string, Promise<CachedApp | undefined>>()
  private readonly dir: string
  private readonly exec: Exec
  private readonly execBuffer: ExecBuffer

  constructor(dir: string, exec: Exec, execBuffer: ExecBuffer) {
    this.dir = dir
    this.exec = exec
    this.execBuffer = execBuffer
  }

  /** Third-party apps with their base APK and its size. @throws Error when adb fails. */
  async list(adb: string, address: string): Promise<InstalledApp[]> {
    let listed: Array<{ package: string; apk: string }> = []
    for (const command of [['pm', 'list', 'packages', '-3', '-f'], ['cmd', 'package', 'list', 'packages', '-3', '-f']]) {
      const result = await this.exec(adb, ['-s', address, 'shell', ...command], { timeoutMs: 30_000 })
      if (result === undefined) throw new Error('找不到 adb')
      listed = parsePackageList(result.stdout)
      if (listed.length > 0) break
      if (result.code !== 0 && command[0] === 'cmd') throw new Error(`读不到模拟器里装的应用：${(result.stderr || result.stdout).trim() || `退出代码 ${result.code}`}`)
    }
    return this.withSizes(adb, address, listed)
  }

  /** One package, by `pm path` (its base APK first). */
  async find(adb: string, address: string, pkg: string): Promise<InstalledApp | undefined> {
    const paths = await this.paths(adb, address, pkg)
    if (paths[0] === undefined) return undefined
    return (await this.withSizes(adb, address, [{ package: pkg, apk: paths[0] }]))[0]
  }

  private async paths(adb: string, address: string, pkg: string): Promise<string[]> {
    const result = await this.exec(adb, ['-s', address, 'shell', 'pm', 'path', pkg], { timeoutMs: 20_000 })
    const paths = (result?.stdout ?? '').split(/\r?\n/).map(l => /^package:(.+)$/.exec(l.trim())?.[1]).filter((p): p is string => p !== undefined)
    return paths.sort((a, b) => Number(!/\/base\.apk$/.test(a)) - Number(!/\/base\.apk$/.test(b)))
  }

  private async withSizes(adb: string, address: string, apps: ReadonlyArray<{ package: string; apk: string }>): Promise<InstalledApp[]> {
    const sizes = new Map<string, number>()
    // One stat for every APK (a shell line of a few KB).
    for (let i = 0; i < apps.length; i += 40) {
      const chunk = apps.slice(i, i + 40)
      const result = await this.exec(adb, ['-s', address, 'shell', `stat -c '%s %n' ${chunk.map(a => quote(a.apk)).join(' ')} 2>/dev/null`], { timeoutMs: 30_000 })
      for (const line of (result?.stdout ?? '').split(/\r?\n/)) {
        const m = /^(\d+) (.+)$/.exec(line.trim())
        if (m !== null) sizes.set(m[2]!, Number(m[1]))
      }
    }
    return apps.map(a => ({ ...a, ...(sizes.has(a.apk) ? { size: sizes.get(a.apk)! } : {}) }))
  }

  /** The app's name and icon: from the cache when its APK has not changed, else read from the device. */
  async info(adb: string, address: string, app: InstalledApp): Promise<CachedApp | undefined> {
    if (app.size === undefined) return undefined
    const key = `${address}|${app.apk}|${app.size}`
    let pending = this.memory.get(key)
    if (pending === undefined) {
      pending = this.load(adb, address, app)
      this.memory.set(key, pending)
      pending.catch(() => this.memory.delete(key))
    }
    return pending
  }

  /** What was read of a package before, whatever device it was on. */
  async cached(pkg: string): Promise<CachedApp | undefined> {
    try {
      return JSON.parse(await readFile(this.file(pkg), 'utf8')) as CachedApp
    } catch {
      return undefined
    }
  }

  private file(pkg: string): string {
    return join(this.dir, `${pkg.replace(/[^\w.]/g, '_')}.json`)
  }

  private async load(adb: string, address: string, app: InstalledApp): Promise<CachedApp | undefined> {
    const before = await this.cached(app.package)
    if (before !== undefined && before.apk === app.apk && before.size === app.size) return before
    const base = await Zip.open(deviceFile(this.execBuffer, adb, address, app.apk, app.size!))
    const zips = [base]
    let info: ApkInfo = await readApkInfo(zips)
    if (info.icon === undefined) {
      // The icon's bitmap may be in a density split (split_config.xxhdpi.apk).
      const splits = (await this.paths(adb, address, app.package)).filter(p => p !== app.apk)
      if (splits.length > 0) {
        const sized = await this.withSizes(adb, address, splits.map(apk => ({ package: app.package, apk })))
        for (const split of sized) if (split.size !== undefined) zips.push(await Zip.open(deviceFile(this.execBuffer, adb, address, split.apk, split.size)))
        info = await readApkInfo(zips)
      }
    }
    const entry: CachedApp = {
      package: app.package, apk: app.apk, size: app.size!,
      ...(info.label === undefined ? {} : { label: info.label }),
      ...(info.icon === undefined ? {} : { icon: { mediaType: info.icon.mediaType, data: info.icon.data.toString('base64') } }),
    }
    await mkdir(this.dir, { recursive: true })
    await writeFileAtomic(this.file(app.package), `${JSON.stringify(entry)}\n`)
    return entry
  }
}

/** Run `fn` over `items`, `limit` at a time. */
export async function eachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!)
  }))
}
