/**
 * An installed Android app's name and icon, read from its APK in pieces: a
 * game's APK is often gigabytes, so only the zip's central directory,
 * AndroidManifest.xml (binary XML), resources.arsc and the one icon file are
 * read (over adb with `dd`, apps.ts). Formats as AOSP's ResourceTypes.h has
 * them: chunks of ResChunk_header, string pools (UTF-8 or UTF-16), a
 * resource table of packages → types → entries per configuration.
 */
import { inflateRawSync } from 'node:zlib'

/** A file read by byte range. */
export interface RandomAccess {
  readonly size: number
  read(offset: number, length: number): Promise<Buffer>
}

interface ZipEntry { readonly method: number; readonly compressedSize: number; readonly size: number; readonly offset: number }

/** Entries bigger than this are not read (a resources.arsc is a few MB). */
const MAX_ENTRY = 48 * 1024 * 1024

export class Zip {
  private readonly file: RandomAccess
  readonly entries: ReadonlyMap<string, ZipEntry>

  private constructor(file: RandomAccess, entries: ReadonlyMap<string, ZipEntry>) {
    this.file = file
    this.entries = entries
  }

  static async open(file: RandomAccess): Promise<Zip> {
    const tailLength = Math.min(file.size, 22 + 0xffff + 20)
    const tail = await file.read(file.size - tailLength, tailLength)
    let at = -1
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { at = i; break }
    if (at < 0) throw new Error('不是 APK（zip 文件没有目录）')
    let count = tail.readUInt16LE(at + 10)
    let cdSize = tail.readUInt32LE(at + 12)
    let cdOffset = tail.readUInt32LE(at + 16)
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
      // Zip64: the locator just before the end record points at the zip64 end record.
      if (at < 20 || tail.readUInt32LE(at - 20) !== 0x07064b50) throw new Error('APK 的 zip64 目录读不出来')
      const end = await file.read(Number(tail.readBigUInt64LE(at - 12)), 56)
      if (end.readUInt32LE(0) !== 0x06064b50) throw new Error('APK 的 zip64 目录读不出来')
      count = Number(end.readBigUInt64LE(32))
      cdSize = Number(end.readBigUInt64LE(40))
      cdOffset = Number(end.readBigUInt64LE(48))
    }
    if (cdSize > 64 * 1024 * 1024 || cdOffset + cdSize > file.size) throw new Error('APK 的目录不对')
    const cd = await file.read(cdOffset, cdSize)
    const entries = new Map<string, ZipEntry>()
    for (let p = 0, i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break
      const method = cd.readUInt16LE(p + 10)
      let compressedSize = cd.readUInt32LE(p + 20)
      let size = cd.readUInt32LE(p + 24)
      const nameLength = cd.readUInt16LE(p + 28)
      const extraLength = cd.readUInt16LE(p + 30)
      const commentLength = cd.readUInt16LE(p + 32)
      let offset = cd.readUInt32LE(p + 42)
      const name = cd.toString('utf8', p + 46, p + 46 + nameLength)
      // Zip64 extra field: the 0xffffffff values, in this order.
      for (let e = p + 46 + nameLength, end = e + extraLength; e + 4 <= end;) {
        const id = cd.readUInt16LE(e)
        const length = cd.readUInt16LE(e + 2)
        if (id === 0x0001) {
          let q = e + 4
          if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8 }
          if (compressedSize === 0xffffffff) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8 }
          if (offset === 0xffffffff) offset = Number(cd.readBigUInt64LE(q))
        }
        e += 4 + length
      }
      entries.set(name, { method, compressedSize, size, offset })
      p += 46 + nameLength + extraLength + commentLength
    }
    return new Zip(file, entries)
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }

  /** An entry's contents, or undefined when there is no such entry. @throws Error when it cannot be read. */
  async read(name: string): Promise<Buffer | undefined> {
    const entry = this.entries.get(name)
    if (entry === undefined) return undefined
    if (entry.size > MAX_ENTRY || entry.compressedSize > MAX_ENTRY) throw new Error(`${name} 太大`)
    const local = await this.file.read(entry.offset, 30)
    if (local.readUInt32LE(0) !== 0x04034b50) throw new Error(`${name} 的位置不对`)
    const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const data = await this.file.read(start, entry.compressedSize)
    if (entry.method === 0) return data
    if (entry.method === 8) return inflateRawSync(data)
    throw new Error(`${name} 用了不认识的压缩方式 ${entry.method}`)
  }
}

// ── string pools ────────────────────────────────────────────────────────

const RES_STRING_POOL = 0x0001
const RES_TABLE = 0x0002
const RES_XML = 0x0003
const RES_XML_START_ELEMENT = 0x0102
const RES_XML_RESOURCE_MAP = 0x0180
const RES_TABLE_PACKAGE = 0x0200
const RES_TABLE_TYPE = 0x0201

/** A string pool chunk at `start`, decoded on demand. */
function stringPool(buf: Buffer, start: number): (index: number) => string | undefined {
  const headerSize = buf.readUInt16LE(start + 2)
  const count = buf.readUInt32LE(start + 8)
  const utf8 = (buf.readUInt32LE(start + 16) & 0x100) !== 0
  const strings = start + buf.readUInt32LE(start + 20)
  const cache = new Map<number, string>()
  return index => {
    if (index < 0 || index >= count) return undefined
    const hit = cache.get(index)
    if (hit !== undefined) return hit
    let p = strings + buf.readUInt32LE(start + headerSize + index * 4)
    let text: string
    if (utf8) {
      // The length in UTF-16 units, then in bytes; each one or two bytes.
      p += (buf[p]! & 0x80) !== 0 ? 2 : 1
      let n = buf[p]!
      if ((n & 0x80) !== 0) { n = ((n & 0x7f) << 8) | buf[p + 1]!; p += 2 } else p += 1
      text = buf.toString('utf8', p, p + n)
    } else {
      let n = buf.readUInt16LE(p)
      p += 2
      if ((n & 0x8000) !== 0) { n = ((n & 0x7fff) << 16) | buf.readUInt16LE(p); p += 2 }
      text = buf.toString('utf16le', p, p + n * 2)
    }
    cache.set(index, text)
    return text
  }
}

// ── binary XML ──────────────────────────────────────────────────────────

/** A typed value (Res_value). */
export interface ResValue {
  readonly type: number
  readonly data: number
}

export const TYPE_REFERENCE = 0x01
export const TYPE_STRING = 0x03
const isColor = (type: number) => type >= 0x1c && type <= 0x1f

export interface XmlAttribute extends ResValue {
  readonly name: string
  /** The attribute's resource id (android:icon is 0x01010002). */
  readonly id?: number
  /** A string value as written. */
  readonly raw?: string
}

export interface XmlElement {
  readonly name: string
  readonly depth: number
  readonly attributes: readonly XmlAttribute[]
}

/** The elements of a compiled XML file (AndroidManifest.xml, res/…/*.xml), in order. */
export function parseXml(buf: Buffer): XmlElement[] {
  if (buf.length < 8 || buf.readUInt16LE(0) !== RES_XML) throw new Error('不是编译过的 XML')
  let strings: (index: number) => string | undefined = () => undefined
  let ids: number[] = []
  const elements: XmlElement[] = []
  let depth = 0
  for (let p = buf.readUInt16LE(2); p + 8 <= buf.length;) {
    const type = buf.readUInt16LE(p)
    const size = buf.readUInt32LE(p + 4)
    if (size < 8) break
    if (type === RES_STRING_POOL) strings = stringPool(buf, p)
    else if (type === RES_XML_RESOURCE_MAP) {
      const headerSize = buf.readUInt16LE(p + 2)
      ids = []
      for (let q = p + headerSize; q + 4 <= p + size; q += 4) ids.push(buf.readUInt32LE(q))
    } else if (type === RES_XML_START_ELEMENT) {
      const ext = p + buf.readUInt16LE(p + 2)
      const name = strings(buf.readUInt32LE(ext + 4)) ?? ''
      const attributeStart = buf.readUInt16LE(ext + 8)
      const attributeSize = buf.readUInt16LE(ext + 10)
      const attributeCount = buf.readUInt16LE(ext + 12)
      const attributes: XmlAttribute[] = []
      for (let i = 0; i < attributeCount; i++) {
        const a = ext + attributeStart + i * attributeSize
        const nameIndex = buf.readUInt32LE(a + 4)
        const rawIndex = buf.readUInt32LE(a + 8)
        const raw = rawIndex === 0xffffffff ? undefined : strings(rawIndex)
        const id = ids[nameIndex]
        attributes.push({
          name: strings(nameIndex) ?? '', type: buf[a + 15]!, data: buf.readUInt32LE(a + 16),
          ...(id === undefined ? {} : { id }), ...(raw === undefined ? {} : { raw }),
        })
      }
      elements.push({ name, depth: depth++, attributes })
    } else if (type === 0x0103) depth = Math.max(0, depth - 1)
    p += size
  }
  return elements
}

// ── resources.arsc ──────────────────────────────────────────────────────

export interface ResConfig {
  /** Two-letter language, '' for the default. */
  readonly language: string
  readonly country: string
  /** dpi; 0 is the default (160), 0xfffe anydpi, 0xffff nodpi. */
  readonly density: number
}

export interface ResEntry extends ResValue {
  readonly config: ResConfig
  /** The value of a string entry (a file path for drawables). */
  readonly string?: string
}

const FLAG_COMPLEX = 0x0001
const FLAG_COMPACT = 0x0008
const TYPE_FLAG_SPARSE = 0x01
const TYPE_FLAG_OFFSET16 = 0x02

export class ResourceTable {
  private readonly buf: Buffer
  private strings: (index: number) => string | undefined = () => undefined
  /** package id → type id → type chunk offsets. */
  private readonly types = new Map<number, Map<number, number[]>>()

  constructor(buf: Buffer) {
    if (buf.length < 12 || buf.readUInt16LE(0) !== RES_TABLE) throw new Error('不是 resources.arsc')
    this.buf = buf
    for (let p = buf.readUInt16LE(2); p + 8 <= buf.length;) {
      const type = buf.readUInt16LE(p)
      const size = buf.readUInt32LE(p + 4)
      if (size < 8) break
      if (type === RES_STRING_POOL) this.strings = stringPool(buf, p)
      else if (type === RES_TABLE_PACKAGE) this.package(p, size)
      p += size
    }
  }

  private package(start: number, size: number): void {
    const id = this.buf.readUInt32LE(start + 8)
    const byType = this.types.get(id) ?? new Map<number, number[]>()
    this.types.set(id, byType)
    for (let p = start + this.buf.readUInt16LE(start + 2); p + 8 <= start + size;) {
      const type = this.buf.readUInt16LE(p)
      const chunk = this.buf.readUInt32LE(p + 4)
      if (chunk < 8) break
      if (type === RES_TABLE_TYPE) {
        const typeId = this.buf[p + 8]!
        const list = byType.get(typeId) ?? []
        list.push(p)
        byType.set(typeId, list)
      }
      p += chunk
    }
  }

  /** Every configuration's value of a resource. */
  values(resId: number): ResEntry[] {
    const chunks = this.types.get(resId >>> 24)?.get((resId >>> 16) & 0xff) ?? []
    const index = resId & 0xffff
    const out: ResEntry[] = []
    for (const p of chunks) {
      const b = this.buf
      const flags = b[p + 9]!
      const count = b.readUInt32LE(p + 12)
      const entries = p + b.readUInt32LE(p + 16)
      const offsets = p + b.readUInt16LE(p + 2)
      let offset: number | undefined
      if ((flags & TYPE_FLAG_SPARSE) !== 0) {
        for (let i = 0; i < count; i++) {
          if (b.readUInt16LE(offsets + i * 4) === index) { offset = b.readUInt16LE(offsets + i * 4 + 2) * 4; break }
        }
      } else if (index < count) {
        if ((flags & TYPE_FLAG_OFFSET16) !== 0) {
          const v = b.readUInt16LE(offsets + index * 2)
          offset = v === 0xffff ? undefined : v * 4
        } else {
          const v = b.readUInt32LE(offsets + index * 4)
          offset = v === 0xffffffff ? undefined : v
        }
      }
      if (offset === undefined) continue
      const e = entries + offset
      if (e + 8 > b.length) continue
      const entryFlags = b.readUInt16LE(e + 2)
      let value: ResValue
      if ((entryFlags & FLAG_COMPACT) !== 0) value = { type: entryFlags >>> 8, data: b.readUInt32LE(e + 4) }
      else if ((entryFlags & FLAG_COMPLEX) !== 0) continue
      else {
        const v = e + b.readUInt16LE(e)
        value = { type: b[v + 3]!, data: b.readUInt32LE(v + 4) }
      }
      const config = p + 20
      const string = value.type === TYPE_STRING ? this.strings(value.data) : undefined
      out.push({ ...value, config: configAt(b, config), ...(string === undefined ? {} : { string }) })
    }
    return out
  }

  /** Values with references followed (an icon that is an alias of another, a label pointing at a string). */
  resolve(resId: number, depth = 0): ResEntry[] {
    if (depth > 6) return []
    return this.values(resId).flatMap(v => (v.type === TYPE_REFERENCE && v.data !== 0 ? this.resolve(v.data, depth + 1).map(r => ({ ...r, config: v.config.language === '' && v.config.density === 0 ? r.config : v.config })) : [v]))
  }
}

function configAt(b: Buffer, c: number): ResConfig {
  const size = b.readUInt32LE(c)
  const lang = size >= 12 && (b[c + 8]! & 0x80) === 0 && b[c + 8] !== 0 ? String.fromCharCode(b[c + 8]!, b[c + 9]!) : ''
  const country = size >= 12 && (b[c + 10]! & 0x80) === 0 && b[c + 10] !== 0 ? String.fromCharCode(b[c + 10]!, b[c + 11]!) : ''
  return { language: lang, country, density: size >= 16 ? b.readUInt16LE(c + 14) : 0 }
}

// ── the app's name and icon ─────────────────────────────────────────────

const ATTR_LABEL = 0x01010001
const ATTR_ICON = 0x01010002
const ATTR_SRC = 0x01010119
const ATTR_DRAWABLE = 0x01010199
const ATTR_ROUND_ICON = 0x0101052c

export interface AppIcon {
  readonly mediaType: string
  readonly data: Buffer
}

export interface ApkInfo {
  readonly label?: string
  readonly icon?: AppIcon
}

const BITMAP = /\.(png|webp|jpe?g)$/i

/** A Chinese name first (these are Chinese players' games), then the default, then English. */
export function pickLabel(values: readonly ResEntry[]): string | undefined {
  const strings = values.filter(v => v.string !== undefined && v.string.trim() !== '')
  const rank = (c: ResConfig) => (c.language === 'zh' ? (c.country === 'CN' || c.country === '' ? 0 : 1) : c.language === '' ? 2 : c.language === 'en' ? 3 : 4)
  return strings.sort((a, b) => rank(a.config) - rank(b.config))[0]?.string?.trim()
}

/** The sharpest bitmap of an icon (xxxhdpi first), or its XML when there is none. */
export function pickIconFile(values: readonly ResEntry[]): { bitmap?: string; xml?: string } {
  const files = values.filter(v => v.string !== undefined)
  const dpi = (c: ResConfig) => (c.density === 0 ? 160 : c.density === 0xffff ? 1 : c.density === 0xfffe ? 0 : c.density)
  const bitmaps = files.filter(v => BITMAP.test(v.string!)).sort((a, b) => dpi(b.config) - dpi(a.config))
  const xml = files.find(v => /\.xml$/i.test(v.string!))?.string
  return { ...(bitmaps[0] === undefined ? {} : { bitmap: bitmaps[0].string! }), ...(xml === undefined ? {} : { xml }) }
}

const mediaTypeOf = (file: string) => (/\.webp$/i.test(file) ? 'image/webp' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png')

/**
 * The app's name and launcher icon. `zips` are its APKs, the base first (an
 * icon's file may be in a density split). An adaptive icon with bitmap
 * layers becomes an SVG of its layers, cut to the visible middle.
 */
export async function readApkInfo(zips: readonly Zip[]): Promise<ApkInfo> {
  const base = zips[0]
  if (base === undefined) return {}
  const manifestXml = await base.read('AndroidManifest.xml')
  if (manifestXml === undefined) throw new Error('APK 里没有 AndroidManifest.xml')
  const application = parseXml(manifestXml).find(e => e.name === 'application')
  const arsc = await base.read('resources.arsc')
  const table = arsc === undefined ? undefined : new ResourceTable(arsc)
  const attr = (id: number) => application?.attributes.find(a => a.id === id)

  let label: string | undefined
  const labelAttr = attr(ATTR_LABEL)
  if (labelAttr?.type === TYPE_STRING) label = labelAttr.raw
  else if (labelAttr?.type === TYPE_REFERENCE && table !== undefined) label = pickLabel(table.resolve(labelAttr.data))

  const file = async (name: string) => {
    for (const zip of zips) if (zip.has(name)) return zip.read(name)
    return undefined
  }
  const bitmapOf = async (resId: number): Promise<AppIcon | undefined> => {
    if (table === undefined) return undefined
    const { bitmap } = pickIconFile(table.resolve(resId))
    const data = bitmap === undefined ? undefined : await file(bitmap)
    return data === undefined ? undefined : { mediaType: mediaTypeOf(bitmap!), data }
  }

  let icon: AppIcon | undefined
  for (const id of [ATTR_ICON, ATTR_ROUND_ICON]) {
    const a = attr(id)
    if (icon === undefined && a?.type === TYPE_REFERENCE) icon = await bitmapOf(a.data).catch(() => undefined)
  }
  // Only an adaptive icon (res/mipmap-anydpi-v26/*.xml): its layers.
  const iconAttr = attr(ATTR_ICON)
  if (icon === undefined && iconAttr?.type === TYPE_REFERENCE && table !== undefined) {
    const { xml } = pickIconFile(table.resolve(iconAttr.data))
    const doc = xml === undefined ? undefined : await file(xml)
    if (doc !== undefined) icon = await adaptiveIcon(parseXml(doc), table, file, bitmapOf).catch(() => undefined)
  }
  return { ...(label === undefined || label === '' ? {} : { label }), ...(icon === undefined ? {} : { icon }) }
}

/** An adaptive icon's background and foreground as one SVG (both layers are 108dp, the middle 72dp shows). */
async function adaptiveIcon(
  elements: readonly XmlElement[],
  table: ResourceTable,
  file: (name: string) => Promise<Buffer | undefined>,
  bitmapOf: (resId: number) => Promise<AppIcon | undefined>,
): Promise<AppIcon | undefined> {
  if (elements[0]?.name !== 'adaptive-icon') return undefined
  const layer = async (name: string): Promise<string | undefined> => {
    const at = elements.findIndex(e => e.name === name)
    if (at < 0) return undefined
    // The drawable is an attribute, or a child element (<bitmap android:src>, <inset android:drawable>).
    const candidates = [elements[at]!, ...elements.slice(at + 1).filter(e => e.depth > elements[at]!.depth).slice(0, 2)]
    for (const e of candidates) {
      const value = e.attributes.find(a => a.id === ATTR_DRAWABLE || a.id === ATTR_SRC)
      if (value === undefined) continue
      if (isColor(value.type)) return `<rect width="108" height="108" fill="${color(value)}"/>`
      if (value.type !== TYPE_REFERENCE) continue
      const colorValue = table.resolve(value.data).find(v => isColor(v.type))
      if (colorValue !== undefined) return `<rect width="108" height="108" fill="${color(colorValue)}"/>`
      const bitmap = await bitmapOf(value.data)
      if (bitmap !== undefined) return `<image width="108" height="108" href="data:${bitmap.mediaType};base64,${bitmap.data.toString('base64')}"/>`
      // A nested drawable XML (<bitmap>, <inset>) one level down.
      const { xml } = pickIconFile(table.resolve(value.data))
      const nested = xml === undefined ? undefined : await file(xml)
      const inner = nested === undefined ? undefined : parseXml(nested)[0]?.attributes.find(a => a.id === ATTR_SRC || a.id === ATTR_DRAWABLE)
      const innerBitmap = inner?.type === TYPE_REFERENCE ? await bitmapOf(inner.data) : undefined
      if (innerBitmap !== undefined) return `<image width="108" height="108" href="data:${innerBitmap.mediaType};base64,${innerBitmap.data.toString('base64')}"/>`
    }
    return undefined
  }
  const foreground = await layer('foreground')
  if (foreground === undefined) return undefined
  const background = (await layer('background')) ?? ''
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="192" height="192">${background}${foreground}</svg>`
  return { mediaType: 'image/svg+xml', data: Buffer.from(svg) }
}

/** A compiled colour is always 0xAARRGGBB, whichever notation (#rgb, #argb…) it was written in. */
function color(value: ResValue): string {
  const v = value.data >>> 0
  const a = ((v >>> 24) & 0xff) / 255
  return `rgba(${(v >>> 16) & 0xff},${(v >>> 8) & 0xff},${v & 0xff},${a.toFixed(3)})`
}
