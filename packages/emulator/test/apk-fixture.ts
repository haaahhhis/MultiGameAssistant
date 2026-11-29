/** Writing APK pieces as AOSP's ResourceTypes.h lays them out, for tests and the fake device. */
import { crc32, deflateRawSync } from 'node:zlib'
import type { RandomAccess } from '../src/apk.ts'

// ── writing the formats, as AOSP's ResourceTypes.h lays them out ─────────

const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b }
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b }
const pad4 = (b: Buffer) => (b.length % 4 === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]))
const len8 = (n: number) => (n > 0x7f ? Buffer.from([(n >> 8) | 0x80, n & 0xff]) : Buffer.from([n]))

export function stringPool(strings: readonly string[], utf8: boolean): Buffer {
  const encoded = strings.map(s => {
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8')
      return Buffer.concat([len8(s.length), len8(bytes.length), bytes, Buffer.from([0])])
    }
    return Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)])
  })
  const offsets: Buffer[] = []
  let at = 0
  for (const e of encoded) { offsets.push(u32(at)); at += e.length }
  const data = pad4(Buffer.concat(encoded))
  const headerSize = 28
  const stringsStart = headerSize + strings.length * 4
  return Buffer.concat([u16(0x0001), u16(headerSize), u32(stringsStart + data.length), u32(strings.length), u32(0), u32(utf8 ? 0x100 : 0), u32(stringsStart), u32(0), ...offsets, data])
}

export interface Attr { name: string; id: number; type: number; data: number; raw?: string }
export type Node = { name: string; attrs: Attr[]; children?: Node[] }

/** A compiled XML file: attribute names first in the pool, so the resource map lines up with them. */
export function compiledXml(root: Node, utf8 = false): Buffer {
  const attrNames: string[] = []
  const ids: number[] = []
  const others: string[] = []
  const walk = (n: Node) => {
    for (const a of n.attrs) if (!attrNames.includes(a.name)) { attrNames.push(a.name); ids.push(a.id) }
    for (const a of n.attrs) if (a.raw !== undefined && !others.includes(a.raw)) others.push(a.raw)
    if (!others.includes(n.name)) others.push(n.name)
    n.children?.forEach(walk)
  }
  walk(root)
  const strings = [...attrNames, ...others]
  const index = (s: string) => strings.indexOf(s)
  const chunks: Buffer[] = [stringPool(strings, utf8), Buffer.concat([u16(0x0180), u16(8), u32(8 + ids.length * 4), ...ids.map(u32)])]
  const emit = (n: Node) => {
    const attrs = n.attrs.map(a => Buffer.concat([u32(0xffffffff), u32(index(a.name)), u32(a.raw === undefined ? 0xffffffff : index(a.raw)), u16(8), Buffer.from([0, a.type]), u32(a.data)]))
    const ext = Buffer.concat([u32(0xffffffff), u32(index(n.name)), u16(20), u16(20), u16(attrs.length), u16(0), u16(0), u16(0)])
    const body = Buffer.concat([u32(1), u32(0xffffffff), ext, ...attrs])
    chunks.push(Buffer.concat([u16(0x0102), u16(16), u32(8 + body.length), body]))
    n.children?.forEach(emit)
    chunks.push(Buffer.concat([u16(0x0103), u16(16), u32(24), u32(1), u32(0xffffffff), u32(0xffffffff), u32(index(n.name))]))
  }
  emit(root)
  const body = Buffer.concat(chunks)
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body])
}

export interface Value { language?: string; country?: string; density?: number; type: number; data?: number; string?: string }

/** A resources.arsc of package 0x7f: `types[t]` is type t+1, its entries' values per configuration. */
export function resourceTable(types: ReadonlyArray<ReadonlyArray<readonly Value[]>>, options: { sparse?: boolean } = {}): Buffer {
  const strings: string[] = []
  const str = (s: string) => { if (!strings.includes(s)) strings.push(s); return strings.indexOf(s) }
  const typeChunks: Buffer[] = []
  types.forEach((entries, t) => {
    // One chunk per configuration that any entry has.
    const configs = new Map<string, Value>()
    for (const values of entries) for (const v of values) configs.set(`${v.language ?? ''}-${v.country ?? ''}-${v.density ?? 0}`, v)
    for (const [key, c] of configs) {
      const config = Buffer.alloc(64)
      config.writeUInt32LE(64, 0)
      if (c.language !== undefined) config.write(c.language, 8, 'ascii')
      if (c.country !== undefined) config.write(c.country, 10, 'ascii')
      config.writeUInt16LE(c.density ?? 0, 14)
      const present: Array<{ index: number; value: Buffer }> = []
      entries.forEach((values, i) => {
        const v = values.find(x => `${x.language ?? ''}-${x.country ?? ''}-${x.density ?? 0}` === key)
        if (v === undefined) return
        const data = v.string !== undefined ? str(v.string) : v.data ?? 0
        present.push({ index: i, value: Buffer.concat([u16(8), u16(0), u32(i), u16(8), Buffer.from([0, v.type]), u32(data)]) })
      })
      const sparse = options.sparse === true
      const offsets: Buffer[] = []
      let at = 0
      if (sparse) for (const p of present) { offsets.push(Buffer.concat([u16(p.index), u16(at / 4)])); at += p.value.length }
      else {
        for (let i = 0; i < entries.length; i++) {
          const p = present.find(x => x.index === i)
          offsets.push(u32(p === undefined ? 0xffffffff : at))
          if (p !== undefined) at += p.value.length
        }
      }
      const headerSize = 20 + 64
      const entriesStart = headerSize + offsets.reduce((n, b) => n + b.length, 0)
      const body = Buffer.concat(present.map(p => p.value))
      typeChunks.push(Buffer.concat([
        u16(0x0201), u16(headerSize), u32(entriesStart + body.length),
        Buffer.from([t + 1, sparse ? 0x01 : 0x00]), u16(0), u32(sparse ? present.length : entries.length), u32(entriesStart), config,
        ...offsets, body,
      ]))
    }
  })
  const typeStrings = stringPool(types.map((_, i) => `type${i + 1}`), false)
  const keyStrings = stringPool(['key'], false)
  const pkgHeader = 288
  const pkgBody = Buffer.concat([typeStrings, keyStrings, ...typeChunks])
  const pkg = Buffer.concat([
    u16(0x0200), u16(pkgHeader), u32(pkgHeader + pkgBody.length), u32(0x7f), Buffer.alloc(256),
    u32(pkgHeader), u32(types.length), u32(pkgHeader + typeStrings.length), u32(1), u32(0), pkgBody,
  ])
  const global = stringPool(strings, true)
  return Buffer.concat([u16(0x0002), u16(12), u32(12 + global.length + pkg.length), u32(1), global, pkg])
}

export function zip(files: ReadonlyArray<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.name)
    const data = f.deflate === true ? deflateRawSync(f.data) : f.data
    const method = f.deflate === true ? 8 : 0
    const crc = crc32(f.data)
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(method), u32(0), u32(crc), u32(data.length), u32(f.data.length), u16(name.length), u16(3), name, Buffer.alloc(3), data])
    central.push(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(method), u32(0), u32(crc), u32(data.length), u32(f.data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name]))
    locals.push(local)
    offset += local.length
  }
  const cd = Buffer.concat(central)
  return Buffer.concat([...locals, cd, u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cd.length), u32(offset), u16(0)])
}

export const memory = (buf: Buffer): RandomAccess => ({ size: buf.length, read: async (o, l) => buf.subarray(o, o + l) })

export const REF = 0x01
export const STRING = 0x03
export const PNG = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)])

/** An APK whose icon has mdpi, xxxhdpi and an adaptive XML, and whose name is in English and Chinese. */
export function sampleApk(options: { utf8Xml?: boolean; sparse?: boolean } = {}) {
  const ICON = 0x7f010000
  const LABEL = 0x7f020000
  const manifest = compiledXml({
    name: 'manifest', attrs: [{ name: 'package', id: 0, type: STRING, data: 0, raw: 'com.hypergryph.arknights' }],
    children: [{ name: 'application', attrs: [
      { name: 'label', id: 0x01010001, type: REF, data: LABEL },
      { name: 'icon', id: 0x01010002, type: REF, data: ICON },
    ] }],
  }, options.utf8Xml)
  const arsc = resourceTable([
    [[
      { density: 160, type: STRING, string: 'res/mipmap-mdpi-v4/ic_launcher.png' },
      { density: 640, type: STRING, string: 'res/mipmap-xxxhdpi-v4/ic_launcher.png' },
      { density: 0xfffe, type: STRING, string: 'res/mipmap-anydpi-v26/ic_launcher.xml' },
    ]],
    [[
      { type: STRING, string: 'Arknights' },
      { language: 'zh', country: 'CN', type: STRING, string: '明日方舟' },
      { language: 'ja', type: STRING, string: 'アークナイツ' },
    ]],
  ], options)
  return zip([
    { name: 'AndroidManifest.xml', data: manifest, deflate: true },
    { name: 'resources.arsc', data: arsc },
    { name: 'res/mipmap-mdpi-v4/ic_launcher.png', data: PNG('mdpi') },
    { name: 'res/mipmap-xxxhdpi-v4/ic_launcher.png', data: PNG('xxxhdpi'), deflate: true },
  ])
}

