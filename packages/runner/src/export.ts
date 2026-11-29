/**
 * The runs' logs for history_export (the gateway's export of a stretch of time, history-export.ts):
 * each run that started in it, one file each, with every line (not only the pages script_run_log
 * reads) and, at the top, what the run was and how it ended. Runs are picked by when they started,
 * not by when their files were last written.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunInfo, RunLogLine } from '@adg/protocol'

export interface RunExportSource {
  list(): readonly RunInfo[]
  allLines(runId: string): Promise<readonly RunLogLine[]>
}

const pad = (n: number) => String(n).padStart(2, '0')
/** `2026-11-29_15-31-16`, local time: sorts by name, and Windows allows it in a file name. */
const stamp = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}` }
const full = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
const clock = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
const safe = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_')

export function runLogsPart(runner: RunExportSource) {
  return {
    name: 'runs',
    title: '脚本运行日志',
    async write({ since, until }: { readonly since: number; readonly until: number }, dir: string, { mask, signal }: { readonly mask: (text: string) => string; readonly signal: AbortSignal }) {
      const runs = runner.list().filter(r => r.startedAt >= since && r.startedAt < until).sort((a, b) => a.startedAt - b.startedAt)
      if (runs.length === 0) return { files: 0, summary: '这段时间没有脚本运行' }
      await mkdir(dir, { recursive: true })
      const gone: string[] = []
      for (const run of runs) {
        signal.throwIfAborted()
        let lines: readonly RunLogLine[] = []
        try { lines = await runner.allLines(run.id) } catch (error) { gone.push(`${run.id}（${error instanceof Error ? error.message : String(error)}）`) }
        const head = [
          `运行 ${run.id}`,
          `脚本 ${run.scriptName}（${run.scriptId}），${run.kind === 'settings' ? '设置界面' : `任务 ${run.taskTitle}（${run.taskId}）`}`,
          `开始 ${full(run.startedAt)}${run.endedAt === undefined ? '，还在运行' : `，结束 ${full(run.endedAt)}`}`,
          `结果 ${run.state}${run.outcome === undefined ? '' : `：${mask(run.outcome)}`}${run.exitCode === undefined ? '' : `（退出码 ${run.exitCode}）`}`,
          `日志 ${lines.length} 行`,
          '',
        ]
        const body = lines.map(l => `${clock(l.at)} [${l.source}]${l.level === undefined ? '' : `[${l.level}]`} ${mask(l.text)}`)
        await writeFile(join(dir, safe(`${stamp(run.startedAt)}-${run.scriptId}-${run.taskId}-${run.state}.log`)), `${[...head, ...body].join('\n')}\n`, 'utf8')
      }
      const scripts = [...new Set(runs.map(r => r.scriptName))]
      return { files: runs.length, summary: `${runs.length} 次运行（${scripts.join('、')}）${gone.length === 0 ? '' : `；其中 ${gone.length} 次的日志拿不到：${gone.join('；')}`}` }
    },
  }
}
