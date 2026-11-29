import { useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { GameInfo, GameRoutine } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { errorText } from '../scripts/data.ts'
import { countdown } from './GameView.tsx'

/** "09:12" today, "周二 09:12" before. */
function when(at: number, now: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString('zh-CN', { weekday: 'short' })} ${time}`
}

/** What ticked it off, for its row. */
function doneText(done: NonNullable<GameRoutine['done']>, now: number): string {
  const at = when(done.at, now)
  if (done.by === 'user') return `${at} 我勾的`
  if (done.by === 'agent') return `${at} agent 记的${done.detail === undefined ? '' : `：${done.detail}`}`
  if (done.by === 'task') return `${at} ${done.script ?? '脚本'}「${done.detail ?? '任务'}」运行成功`
  return `${at} ${done.script ?? '脚本'} 日志：${done.detail ?? ''}`
}

/**
 * 日常 · 周常: what the game asks for every day and every week, ticked off by
 * the scripts' logs and tasks (the pack says which) or by hand, and back at
 * the game's reset. Recurring events (混沌回忆…) are listed with the events,
 * under 周期玩法.
 */
export function RoutinesSection({ client, game, now, onChanged }: { client: AdgClient; game: GameInfo; now: number; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState<'daily' | 'weekly' | null>(null)
  const [draft, setDraft] = useState('')
  const routines = (game.routines ?? []).filter(r => r.period !== 'event')
  const columns = [
    { period: 'daily' as const, title: '日常', resetsAt: game.resets?.daily, rows: routines.filter(r => r.period === 'daily') },
    { period: 'weekly' as const, title: '周常', resetsAt: game.resets?.weekly, rows: routines.filter(r => r.period === 'weekly') },
  ]
  const doneCount = routines.filter(r => r.done !== undefined).length

  const call = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key)
    setError(null)
    try { await run(); onChanged() } catch (e) { setError(errorText(e)) } finally { setBusy(null) }
  }
  const tick = (r: GameRoutine) => call(r.id, () => client.connection.call('games/routine/set', { game: game.id, routine: r.id, done: r.done === undefined }))
  const remove = (r: GameRoutine) => call(r.id, () => client.connection.call('games/routine/remove', { game: game.id, routine: r.id }))
  const add = (period: 'daily' | 'weekly') => {
    const name = draft.trim()
    if (name === '') { setAdding(null); return }
    void call('add', async () => {
      await client.connection.call('games/routine/add', { game: game.id, name, period })
      setDraft('')
      setAdding(null)
    })
  }

  return (
    <section className="game-section routines" aria-label="日常与周常">
      <div className="game-section-head">
        <h3>日常 · 周常</h3>
        {routines.length > 0 && <span className="count" title="这一期做完的">{doneCount}/{routines.length}</span>}
        <span className="spacer" />
        {(game.hiddenRoutines ?? 0) > 0 && (
          <button className="link-button small" disabled={busy !== null} onClick={() => void call('restore', () => client.connection.call('games/routine/remove', { game: game.id, restore: true }))}>
            显示隐藏的 {game.hiddenRoutines} 项
          </button>
        )}
      </div>
      <div className="routine-columns">
        {columns.map(col => (
          <div key={col.period} className="routine-col">
            <div className="routine-col-head">
              <span className="routine-col-title">{col.title}</span>
              {col.resetsAt !== undefined && <span className="muted small" title={new Date(col.resetsAt).toLocaleString('zh-CN', { hour12: false })}>{countdown(col.resetsAt, now)}后重置</span>}
              <span className="spacer" />
              <button className="icon-button" title={`自己加一项${col.title}`} aria-label={`添加${col.title}`} aria-pressed={adding === col.period} onClick={() => { setAdding(a => (a === col.period ? null : col.period)); setDraft('') }}>
                <Icon name="plus" />
              </button>
            </div>
            {col.rows.length === 0 && adding !== col.period && (
              <p className="muted small routine-empty">{col.period === 'daily' ? '还没有日常。' : '还没有周常。'}玩它的脚本包写了的会自动列出来；也可以点「+」自己加。</p>
            )}
            <ul className="routine-list">
              {col.rows.map(r => (
                <li key={r.id} className={`routine-row ${r.done !== undefined ? 'done' : ''}`}>
                  <label className="routine-check">
                    <input type="checkbox" aria-label={r.name} checked={r.done !== undefined} disabled={busy !== null} onChange={() => void tick(r)} />
                    <span className="routine-text">
                      <span className="routine-name">{r.name}</span>
                      <span className="routine-meta muted small" title={[r.description, ...r.links].filter(Boolean).join('\n')}>
                        {r.done !== undefined ? doneText(r.done, now) : r.links.length > 0 ? `自动：${r.links[0]}${r.links.length > 1 ? ` 等 ${r.links.length} 处` : ''}` : (r.description ?? '手动勾选')}
                      </span>
                    </span>
                  </label>
                  <button className="icon-button routine-remove" title={r.from === 'own' ? '删除这一项' : '不在这里显示（脚本包、游戏包里的可以再显示回来）'} aria-label={`移除${r.name}`} disabled={busy !== null} onClick={() => void remove(r)}>
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
            {adding === col.period && (
              <form className="routine-add" onSubmit={e => { e.preventDefault(); add(col.period) }}>
                <input className="text-input plain" autoFocus maxLength={40} value={draft} placeholder={col.period === 'daily' ? '例如：每日委托' : '例如：周本'} disabled={busy !== null}
                  onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setAdding(null) }} />
                <button className="small-button primary" type="submit" disabled={busy !== null || draft.trim() === ''}>添加</button>
              </form>
            )}
          </div>
        ))}
      </div>
      {error !== null && <div className="notice error left small"><Icon name="alert" /><span>{error}</span></div>}
    </section>
  )
}
