/**
 * `history_export`: what the user saw of a conversation over a stretch of time, written to a folder
 * the user names, together with what other parts of the app hold for that stretch (the runs' logs:
 * the runner's export part). One call, where an agent without it works out how the app keeps its
 * conversations and logs: replaying the user's export of 2026-11-29 took a sub-agent 54 requests and
 * 3.1M input tokens that way, reading the app's source and its session files.
 *
 * - The chat: the user's messages and the agent's replies, in order and with their times (with the
 *   app's and other agents' messages when asked); not the harness's notes, tool calls, hidden
 *   reasoning or compaction summaries (history.ts `saidIn`).
 * - Only the agent's own conversations, as history_read reads them.
 * - Passwords, codes and keys are masked (memory.ts `maskSecrets`), in the parts' files too.
 * - Nothing is overwritten: a folder that already holds something gets a numbered sibling.
 * - The guard checks `path` as it checks a file tool's (FILE_TOOLS in @adg/guard's policy): never
 *   into a script's folder or the app's own.
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@adg/protocol'
import { saidIn, type HistorySession, type Said } from './history.ts'
import { maskSecrets } from './memory.ts'

/** What a part of the app exports for a stretch of time, into a folder of its own. */
export interface ExportPart {
  /** Its folder's name in the export, and the name `parts` picks it by (e.g. `runs`). */
  readonly name: string
  /** What it exports, for the tool's description (e.g. 「脚本运行日志」). */
  readonly title: string
  /** Write what it has for `[since, until)` into `dir` (create it only when there is something). @returns a line for the README. */
  write(range: { readonly since: number; readonly until: number }, dir: string, tools: { readonly mask: (text: string) => string; readonly signal: AbortSignal }): Promise<{ readonly files: number; readonly summary: string }>
}

export interface ExportDeps {
  /** The agent working in a session; undefined: not one of the app's. */
  readonly agentOf: (sessionId: string) => string | undefined
  /** What the user calls that agent (助手, 脚本…). */
  readonly nameOf: (agent: string) => string
  /** That agent's conversations, newest first. */
  readonly sessions: (agent: string, signal: AbortSignal) => Promise<readonly HistorySession[]>
  /** A conversation's records, oldest first, back to `maxMessages` messages. */
  readonly read: (sessionId: string, maxMessages: number, signal: AbortSignal) => Promise<readonly SessionEvent[]>
  readonly parts: () => readonly ExportPart[]
  readonly now?: () => number
  readonly timeZone?: string
}

/** How far back the chat is read: enough for days of conversation. */
const EXPORT_DEPTH = 20_000

const Args = z.object({
  path: z.string().trim().min(1),
  since: z.string().trim().min(1),
  until: z.string().trim().min(1).nullish(),
  session_id: z.string().nullish(),
  with_agents: z.boolean().nullish(),
  parts: z.array(z.string()).nullish(),
})

/**
 * A time as the user gives it, in this machine's time zone: `2026-11-29 15:00`, `2026-11-29T15:00:00`,
 * `15:00` (today), or with its own offset (`…Z`, `…+08:00`).
 */
export function parseWhen(text: string, now: number): number {
  const t = text.trim().replace(/\//g, '-')
  if (/(z|[+-]\d{2}:?\d{2})$/i.test(t)) {
    const at = Date.parse(t)
    if (!Number.isNaN(at)) return at
  }
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t)
  if (full !== null) {
    const [, y, mo, d, h = '0', mi = '0', s = '0'] = full
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime()
  }
  // A time of day: today's, or yesterday's (the user's own words, as a model passes them on: 「今天的 15:00」).
  const time = /^(?:(今天|今日|today|昨天|昨日|yesterday)\s*的?\s*)?(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?$/i.exec(t)
  if (time !== null) {
    const day = new Date(now)
    const back = /^(昨|yesterday)/i.test(time[1] ?? '') ? 1 : 0
    return new Date(day.getFullYear(), day.getMonth(), day.getDate() - back, Number(time[2]), Number(time[3]), Number(time[4] ?? 0)).getTime()
  }
  throw new Error(`看不懂这个时间：${text}（写成 2026-11-29 15:00；今天的可以只写 15:00）`)
}

/** `2026-11-29 15:36`, in `timeZone`. */
function clock(time: number, timeZone: string | undefined, seconds = false): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hourCycle: 'h23' }).formatToParts(new Date(time))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}${seconds ? `:${get('second')}` : ''}`
}

/** `path`, or when it already holds something, `path-2`, `path-3`…: an export never writes over another. */
export async function freshFolder(path: string): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? path : `${path}-${n}`
    const entries = await readdir(candidate).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)))
    if (entries === null || entries.length === 0) {
      await mkdir(candidate, { recursive: true })
      return candidate
    }
  }
  throw new Error(`${path} 旁边已经有太多导出了，换个文件夹`)
}

/** The chat as Markdown: one heading per message, who and when, then the words. */
export function chatMarkdown(said: readonly Said[], names: { readonly user: string; readonly agent: string; readonly app: string }, timeZone: string | undefined, mask: (text: string) => string): string {
  return said.map(s => `### ${s.from === 'user' ? names.user : s.from === 'agent' ? names.agent : names.app} · ${clock(s.time, timeZone, true)}\n\n${mask(s.text)}\n`).join('\n')
}

export function historyExportTool(deps: ExportDeps): ToolDefinition {
  const render = (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value, null, 1) }]
  return {
    name: 'history_export',
    description: [
      '把一段时间里的聊天记录和相关日志导出到用户指定的文件夹：用户说「把今天下午三点之后的日志和聊天记录放到某个文件夹」时用它，一次调用就做完，不要自己去翻软件的数据目录和会话文件。',
      '聊天记录是这个对话里用户和你说的话（with_agents 为 true 时也带上软件和其他 agent 发来的消息），不含系统提示、技能目录、工具调用和压缩摘要；',
      '再加上软件其他部分在这段时间的记录（parts，默认全部，例如 runs：脚本运行日志）。密码、验证码、密钥会遮盖。',
      'path 写用户指定的文件夹（完整路径）：已经有东西时会另建 <文件夹>-2，不会覆盖；不能写进脚本目录或本软件自己的目录。用户没说放哪就先问。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '导出到哪个文件夹（完整路径）。' },
        since: { type: 'string', description: '从什么时候起（本机时间）：写成 2026-11-29 15:00；今天的可以只写 15:00。' },
        until: { type: 'string', description: '到什么时候（可选，默认现在）。' },
        session_id: { type: 'string', description: '哪个对话（可选，默认这个对话；只能是你自己的对话）。' },
        with_agents: { type: 'boolean', description: '也导出软件和其他 agent 发来的消息（交回的结果、通知），默认只导出用户和你说的话。' },
        parts: { type: 'array', items: { type: 'string' }, description: '还导出哪些记录（默认全部；[] 只导出聊天记录）。' },
      },
      required: ['path', 'since'],
      additionalProperties: false,
    },
    output: { schema: {}, render },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const parsed = Args.safeParse(args ?? {})
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const a = parsed.data
      const session = exec.agent?.session.id
      const agent = session === undefined ? undefined : deps.agentOf(session)
      if (session === undefined || agent === undefined) throw new Error('只有本软件的 agent 能导出对话记录')
      const signal = exec.signal ?? new AbortController().signal
      const now = deps.now?.() ?? Date.now()
      const since = parseWhen(a.since, now)
      const until = a.until == null ? now : parseWhen(a.until, now)
      if (until <= since) throw new Error('结束时间要晚于开始时间')
      if (!isAbsolute(a.path)) throw new Error('path 要写完整路径（例如 D:\\导出\\聊天记录）')
      const target = a.session_id ?? session
      if (target !== session && !(await deps.sessions(agent, signal)).some(s => s.id === target)) throw new Error(`没有这个对话：${target}（只能导出你自己的对话）`)
      const known = deps.parts()
      const wanted = a.parts == null ? known : known.filter(p => a.parts!.includes(p.name))
      const unknown = (a.parts ?? []).filter(n => !known.some(p => p.name === n))
      if (unknown.length > 0) throw new Error(`没有这些记录：${unknown.join('、')}（有：${known.map(p => `${p.name}（${p.title}）`).join('、') || '没有'}）`)

      const said = saidIn(await deps.read(target, EXPORT_DEPTH, signal))
        .filter(s => s.time >= since && s.time < until && s.summary !== true && (a.with_agents === true || s.from !== 'app'))
      const folder = await freshFolder(resolve(a.path))
      const files: Array<{ path: string; bytes: number }> = []
      const put = async (name: string, text: string) => {
        await writeFile(join(folder, name), text, 'utf8')
        files.push({ path: name, bytes: Buffer.byteLength(text) })
      }
      const range = `${clock(since, deps.timeZone)} ～ ${clock(until, deps.timeZone)}`
      const agentName = deps.nameOf(agent)
      await put('聊天记录.md', `# 聊天记录（${range}）\n\n${said.length === 0 ? '这段时间这个对话里没有消息。\n' : chatMarkdown(said, { user: '用户', agent: agentName, app: '软件/其他 agent' }, deps.timeZone, maskSecrets)}`)

      const done: Array<{ name: string; title: string; files: number; summary: string }> = []
      for (const part of wanted) {
        signal.throwIfAborted()
        try {
          const r = await part.write({ since, until }, join(folder, part.name), { mask: maskSecrets, signal })
          done.push({ name: part.name, title: part.title, ...r })
        } catch (error) {
          done.push({ name: part.name, title: part.title, files: 0, summary: `没导出：${error instanceof Error ? error.message : String(error)}` })
        }
      }
      const count = (from: Said['from']) => said.filter(s => s.from === from).length
      await put('README.md', [
        `# 导出：${range}`,
        '',
        `- 时间范围：${range}（${deps.timeZone ?? '本机时区'}）`,
        `- 对话：${agentName}${target === session ? '（导出时所在的对话）' : `（${target}）`}`,
        `- 聊天记录：用户 ${count('user')} 条，${agentName} ${count('agent')} 条${a.with_agents === true ? `，软件/其他 agent ${count('app')} 条` : ''}（聊天记录.md）`,
        ...done.map(p => `- ${p.title}：${p.summary}${p.files > 0 ? `（${p.name}/，${p.files} 个文件）` : ''}`),
        '- 不含：系统提示、技能目录、时间和记忆的注入、工具调用和结果、隐藏的思考、上下文压缩摘要。',
        '- 密码、验证码、密钥之类已遮盖为 ***。',
        '',
      ].join('\n'))
      return {
        folder,
        chat: { user: count('user'), agent: count('agent'), ...(a.with_agents === true ? { app: count('app') } : {}) },
        parts: done,
        files: files.map(f => f.path),
        note: folder === resolve(a.path) ? '导出好了：告诉用户放在哪、有哪些文件。' : `${a.path} 里已经有东西，导出放在了 ${folder}，没有覆盖原来的：告诉用户。`,
      } as never
    },
    presentCall: args => ({ card: 'generic', title: `导出聊天记录和日志：${String((args as { path?: unknown } | undefined)?.path ?? '')}`, kind: 'execute' }),
  }
}
