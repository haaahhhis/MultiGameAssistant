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

/** What ticked it off, in full: the tile's tooltip. */
function doneText(done: NonNullable<GameRoutine['done']>, now: number): string {
  const at = when(done.at, now)
  if (done.by === 'user') return `${at} 我勾的`
  if (done.by === 'agent') return `${at} agent 记的${done.detail === undefined ? '' : `：${done.detail}`}`
  if (done.by === 'task') return `${at} ${done.script ?? '脚本'}「${done.detail ?? '任务'}」运行成功`
  return `${at} ${done.script ?? '脚本'} 日志：${done.detail ?? ''}`
}

/** Everything about an item, for hovering its tile. */
function tooltip(r: GameRoutine, now: number): string {
  const lines = [r.name]
  if (r.done !== undefined) lines.push(`已完成：${doneText(r.done, now)}`)
  if (r.description !== undefined && r.description !== '') lines.push(r.description)
  lines.push(r.links.length > 0 ? `自动勾选：${r.links.join('、')}` : '手动勾选')
  return lines.join('\n')
}

/** What the 脚本 agent is asked when the user wants items added (it has pack_propose and game_routine). */
function addPrompt(game: GameInfo): string {
  return [
    `给「${game.name}」（游戏 id ${game.id}）的游戏页加上日常和周常：`,
    '1. 先用 game_routine（action=list）看现在列了哪些，已经有的不要重复加；',
    '2. 看玩这个游戏的脚本（script_list、script_tasks）每天、每周会做哪些事：脚本能做的写进那个脚本的脚本包 routines（用原来的脚本包 id 调用 pack_propose；log 用运行日志里它真正做完时的原文，script_run_log 查；看不出单项、只有任务成功能证明的写 tasks），这样脚本跑完就会自动勾上；',
    '3. 游戏里每天、每周要做、但没有脚本做的（游戏包、Wiki 里写的，或者我说的），用 game_routine（action=add）加成手动勾选的一项；',
    '4. 最后告诉我加了哪些、哪些会自动勾、哪些只能手动勾。',
  ].join('\n')
}

/**
 * 日常 · 周常: what the game asks for every day and every week, ticked off by
 * the scripts' logs and tasks (the pack says which) or by hand, and back at
 * the game's reset. Recurring events (混沌回忆…) are listed with the events,
 * under 周期玩法. Only an agent adds items (into a script pack, so a run ticks
 * them, or as a hand-ticked one): 「让 agent 添加」 asks the 脚本 agent.
 */
export function RoutinesSection({ client, game, now, onChanged, openSession }: { client: AdgClient; game: GameInfo; now: number; onChanged: () => void; openSession: (id: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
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
  const askAgent = async () => {
    setBusy('agent')
    setError(null)
    try {
      // The 脚本 agent's one conversation: it writes script packs (pack_propose) and has game_routine.
      const { sessionId } = await client.connection.call('agents/home', { agentId: 'scripts', focus: { games: [game.id] } })
      await client.connection.call('session/prompt', { sessionId, requestId: `routines-${Date.now()}`, mode: 'queue', text: addPrompt(game) })
      openSession(sessionId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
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
        <button className="small-button" disabled={busy !== null} title="让「脚本」agent 看玩这个游戏的脚本能做哪些日常周常，写进脚本包（脚本跑完自动勾上）；没有脚本做的加成手动勾选的" onClick={() => void askAgent()}>
          <Icon name="sparkles" />{busy === 'agent' ? '正在交给 agent…' : '让 agent 添加'}
        </button>
      </div>
      <div className="routine-periods">
        {columns.map(col => (
          <div key={col.period} className="routine-period">
            <div className="routine-period-head">
              <span className="routine-period-title">{col.title}</span>
              {col.rows.length > 0 && <span className="routine-period-count">{col.rows.filter(r => r.done !== undefined).length}/{col.rows.length}</span>}
              {col.resetsAt !== undefined && <span className="muted small" title={new Date(col.resetsAt).toLocaleString('zh-CN', { hour12: false })}>{countdown(col.resetsAt, now)}后重置</span>}
            </div>
            {col.rows.length === 0 ? (
              <p className="muted small routine-empty">{col.period === 'daily' ? '还没有日常。' : '还没有周常。'}玩它的脚本包写了的会自动列出来；也可以点上面的「让 agent 添加」。</p>
            ) : (
              <ul className="routine-grid">
                {col.rows.map(r => (
                  <li key={r.id} className={`routine-row ${r.done !== undefined ? 'done' : ''}`} title={tooltip(r, now)}>
                    <label className="routine-check">
                      <input type="checkbox" aria-label={r.name} checked={r.done !== undefined} disabled={busy !== null} onChange={() => void tick(r)} />
                      <span className="routine-name">{r.name}</span>
                      {r.done !== undefined ? <span className="routine-meta">{when(r.done.at, now)}</span> : r.links.length > 0 && <span className="routine-meta">自动</span>}
                    </label>
                    <button className="icon-button routine-remove" title={r.from === 'own' ? '删除这一项' : '不在这里显示（脚本包、游戏包里的可以再显示回来）'} aria-label={`移除${r.name}`} disabled={busy !== null} onClick={() => void remove(r)}>
                      <Icon name="close" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
      {error !== null && <div className="notice error left small"><Icon name="alert" /><span>{error}</span></div>}
    </section>
  )
}
