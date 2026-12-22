/**
 * The page's side of 「设置 → 关于 → 导出报错日志」: the page's own errors, kept in this browser so they
 * are still there after a reload, and the export itself, which puts them in one text file with what the
 * agent service kept (packages/gateway error-log.ts). The file is only saved on this computer; nothing is sent.
 */
import type { AdgClient } from '@adg/client-core'
import { maskLog } from '@adg/protocol'
import { desktop } from './desktop.ts'

const ERRORS_KEY = 'adg.pageErrors'
/** In this tab only: what it shows now. Still there when the page opens again: it did not close by itself. */
const OPEN_KEY = 'adg.pageOpen'
const MAX_ERRORS = 40
const MAX_TEXT = 4000
/** A browser's note that a size observer runs again next frame: not an error. */
const HARMLESS = /^ResizeObserver loop/

interface PageError {
  readonly at: number
  /** The page's address then (`#/a/main`). */
  readonly where: string
  readonly text: string
  /** How many times in a row. */
  readonly times: number
}

/** When the browser keeps nothing (private mode, storage full). */
let kept: PageError[] = []

function readErrors(): PageError[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(ERRORS_KEY) ?? '[]')
    return Array.isArray(list) ? list.filter((e): e is PageError => typeof e?.at === 'number' && typeof e.text === 'string') : []
  } catch {
    return kept
  }
}

export function recordPageError(text: string, where = location.hash): void {
  if (HARMLESS.test(text)) return
  const words = maskLog(text.slice(0, MAX_TEXT))
  const list = readErrors()
  const last = list.at(-1)
  const again = last !== undefined && last.text === words && last.where === where
  kept = [...(again ? list.slice(0, -1) : list), { at: Date.now(), where, text: words, times: again ? (last.times ?? 1) + 1 : 1 }].slice(-MAX_ERRORS)
  try { localStorage.setItem(ERRORS_KEY, JSON.stringify(kept)) } catch { /* kept until the page closes */ }
}

/** An error with its stack; Chrome's stack starts with the message, others' does not. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const stack = error.stack ?? ''
  return stack.includes(error.message) ? stack : `${error.name}: ${error.message}\n${stack}`
}

/** Keep the errors nothing in the page catches, and notice when the page went away without closing. */
export function watchPageErrors(): void {
  window.addEventListener('error', event => recordPageError(event.error === undefined || event.error === null ? event.message : describeError(event.error)))
  window.addEventListener('unhandledrejection', event => recordPageError(`没有处理的失败：${describeError(event.reason)}`))
  try {
    const before = sessionStorage.getItem(OPEN_KEY)
    if (before !== null) recordPageError('这个页面上次没有正常关闭：可能是崩溃，或卡住后被关掉', before)
    const open = () => { try { sessionStorage.setItem(OPEN_KEY, location.hash || '#/') } catch { /* no storage */ } }
    open()
    window.addEventListener('hashchange', open)
    // Shown again from the browser's back/forward cache.
    window.addEventListener('pageshow', open)
    window.addEventListener('pagehide', () => sessionStorage.removeItem(OPEN_KEY))
  } catch { /* no storage: only the errors themselves */ }
}

/** `2026-12-23 00:45:03`, in this computer's time. */
function stamp(at: number): string {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

/** The page's part of the file. */
export function pageReport(errors: readonly PageError[], facts: readonly string[], now = Date.now()): string {
  return [
    `MultiGameAssistant 报错日志，${stamp(now)} 导出`,
    'Key、令牌和路径里的用户名已经去掉。里面没有对话内容，但报错原文可能提到文件名或网址，公开发出去之前可以先看一眼。',
    '',
    '== 界面 ==',
    ...facts,
    '',
    '== 界面的报错 ==',
    ...(errors.length === 0 ? ['（没有记录到）'] : errors.map(e => `${stamp(e.at)} 在 ${e.where || '#/'}${(e.times ?? 1) > 1 ? `（连续 ${e.times} 次）` : ''}\n${e.text}\n`)),
    '',
  ].join('\n')
}

/**
 * Save everything as one text file. Works without the agent service too: then it says so in its place.
 * @returns the file's name, and whether the service's part is in it.
 */
export async function exportErrorLog(client: AdgClient): Promise<{ name: string; service: boolean }> {
  const info = await desktop()?.appInfo?.().catch(() => undefined)
  const facts = [
    `打开方式：${info === undefined ? '浏览器' : `桌面版 ${info.fromSource ? '从源码运行' : info.version ?? '未知版本'}（${info.arch}${info.commit === undefined ? '' : ` · ${info.commit}`}）`}`,
    `现在在：${location.hash || '#/'}，窗口 ${window.innerWidth}×${window.innerHeight}`,
    `浏览器：${navigator.userAgent}`,
  ]
  let service: string
  let reached = true
  // Not AbortSignal.timeout: older browsers lack it, and theirs is the log wanted most.
  const giveUp = new AbortController()
  const timer = setTimeout(() => giveUp.abort(new Error('等了 10 秒没有回应')), 10_000)
  try {
    service = (await client.connection.call('about/errorLog', {}, giveUp.signal)).text
  } catch (error) {
    reached = false
    service = `== agent 服务 ==\n没能读到它的日志（${error instanceof Error ? error.message : String(error)}）：服务没有运行、没有连上，或比界面旧。`
  } finally {
    clearTimeout(timer)
  }
  const text = maskLog(`${pageReport(readErrors(), facts)}\n${service}`)
  const name = `MultiGameAssistant-报错日志-${stamp(Date.now()).replace(/:/g, '').replace(' ', '-')}.txt`
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return { name, service: reached }
}
