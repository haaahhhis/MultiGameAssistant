/**
 * What the video model answers with: short command lines, each run as soon as
 * it is written, so the first input goes out while the rest is still coming.
 * Coordinates are 0–1000 across the picture, whatever its size.
 */

export type Command =
  | { readonly op: 'click'; readonly x: number; readonly y: number; readonly right: boolean; readonly times: number }
  | { readonly op: 'drag'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly ms: number }
  | { readonly op: 'scroll'; readonly x: number; readonly y: number; readonly amount: number }
  | { readonly op: 'key'; readonly keys: readonly number[] }
  | { readonly op: 'hold'; readonly keys: readonly number[]; readonly ms: number }
  | { readonly op: 'down' | 'up'; readonly keys: readonly number[] }
  | { readonly op: 'turn'; readonly dx: number; readonly dy: number }
  | { readonly op: 'wait'; readonly ms: number }
  | { readonly op: 'idle' }
  | { readonly op: 'done' | 'fail' | 'ask'; readonly text: string }

/** The longest one line may hold a key or wait: after it the model looks again. */
export const MAX_LINE_MS = 5000

const NAMED: Readonly<Record<string, number>> = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, enter: 0x0D, return: 0x0D, esc: 0x1B, escape: 0x1B, tab: 0x09, backspace: 0x08,
  delete: 0x2E, del: 0x2E, insert: 0x2D, space: 0x20, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  '-': 0xBD, '=': 0xBB, '[': 0xDB, ']': 0xDD, ';': 0xBA, "'": 0xDE, ',': 0xBC, '.': 0xBE, '/': 0xBF, '`': 0xC0,
}

/** Virtual key codes for `w`, `shift+w`, `f5`… @throws Error for an unknown key, or a combination that leaves the game. */
export function keyCodes(text: string): number[] {
  const names = text.trim().toLowerCase().split('+').map(n => n.trim()).filter(n => n !== '')
  if (names.length === 0 || names.length > 4) throw new Error(`不认识的按键：${text}`)
  const codes = names.map(name => {
    const f = /^f([1-9]|1[0-2])$/.exec(name)
    if (f !== null) return 0x6F + Number(f[1])
    if (/^[a-z0-9]$/.test(name)) return name.toUpperCase().charCodeAt(0)
    const code = NAMED[name]
    if (code === undefined) throw new Error(`不认识的按键：${text}`)
    return code
  })
  // Alt+F4, Alt+Tab, Alt+Esc, Ctrl+Esc and Ctrl+Shift+Esc close the game or go to another program.
  const alt = codes.includes(0x12)
  if ((alt && [0x73, 0x09, 0x1B].some(c => codes.includes(c))) || (codes.includes(0x11) && codes.includes(0x1B))) throw new Error(`不能按 ${text}：会关掉或离开游戏`)
  return codes
}

const num = (text: string | undefined, what: string): number => {
  const n = Number(text)
  if (text === undefined || text === '' || !Number.isFinite(n)) throw new Error(`${what} 不是数字`)
  return n
}
const place = (text: string | undefined): number => {
  const n = num(text, '坐标')
  if (n < 0 || n > 1000) throw new Error(`坐标 ${n} 不在 0–1000 里`)
  return n
}
const time = (text: string | undefined, fallback: number): number => Math.max(20, Math.min(MAX_LINE_MS, text === undefined ? fallback : num(text, '时长')))

/** @returns undefined for a line that is not a command (a code fence, an empty line, a comment). @throws Error for a command written wrong. */
export function parseLine(raw: string): Command | undefined {
  const line = raw.trim().replace(/^[-*•]\s+/, '')
  if (line === '' || line.startsWith('```') || line.startsWith('#')) return undefined
  const word = /^[a-zA-Z]+/.exec(line)?.[0].toLowerCase()
  if (word === undefined) return undefined
  const rest = line.slice(word.length).replace(/^\s*[:：(]?\s*/, '').replace(/\)\s*;?\s*$/, '')
  if (word === 'done' || word === 'fail' || word === 'ask') return { op: word, text: rest.slice(0, 500) }
  // `key ,` must keep its comma: only the commands with numbers take commas between them.
  if (word === 'key') return { op: 'key', keys: keyCodes(rest) }
  if (word === 'down' || word === 'up') return { op: word, keys: keyCodes(rest) }
  if (word === 'hold') {
    const at = /^(\S+?)(?:[\s,]+([\d.]+)(?:ms)?)?$/.exec(rest)
    if (at === null) throw new Error('写法是 hold 键 毫秒')
    return { op: 'hold', keys: keyCodes(at[1]!), ms: time(at[2], 500) }
  }
  // Models write places the way they were taught to point: (500, 250), [500, 250], <point>500 250</point>.
  const a = rest.replace(/<\/?\w+>|[()[\]]/g, ' ').split(/[\s,]+/).filter(p => p !== '')
  switch (word) {
    case 'click': {
      const extra = a.slice(2).map(p => p.toLowerCase())
      // Some answer with the box around the thing: its middle.
      const box = a.length >= 4 && a.slice(0, 4).every(p => /^[\d.]+$/.test(p)) ? a.slice(0, 4).map(place) : undefined
      return { op: 'click', x: box ? (box[0]! + box[2]!) / 2 : place(a[0]), y: box ? (box[1]! + box[3]!) / 2 : place(a[1]), right: extra.includes('right'), times: extra.includes('double') ? 2 : 1 }
    }
    case 'drag': return { op: 'drag', x1: place(a[0]), y1: place(a[1]), x2: place(a[2]), y2: place(a[3]), ms: time(a[4], 400) }
    case 'scroll': return { op: 'scroll', x: place(a[0]), y: place(a[1]), amount: Math.max(-20, Math.min(20, Math.round(num(a[2], '格数')))) }
    case 'turn': return { op: 'turn', dx: Math.max(-3000, Math.min(3000, Math.round(num(a[0], '距离')))), dy: Math.max(-3000, Math.min(3000, Math.round(num(a[1], '距离')))) }
    case 'wait': return { op: 'wait', ms: time(a[0], 500) }
    case 'idle': return { op: 'idle' }
    default: return undefined
  }
}

/** Cuts a stream of text into lines as they are finished. */
export class LineSplitter {
  private rest = ''

  push(text: string): string[] {
    this.rest += text
    const parts = this.rest.split(/\r?\n/)
    this.rest = parts.pop()!
    return parts
  }

  /** The last line, when the text did not end with a line break. */
  end(): string[] {
    const last = this.rest
    this.rest = ''
    return last.trim() === '' ? [] : [last]
  }
}
