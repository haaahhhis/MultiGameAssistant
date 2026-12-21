import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { PermissionMode, PermissionsState } from '@adg/protocol'
import { confirm } from '../../components/Dialog.tsx'
import { Icon } from '../../components/Icons.tsx'
import { relativeTime } from '../../components/SessionList.tsx'
import { useNow, useStore } from '../../hooks.ts'
import { errorText } from '../scripts/data.ts'
import { AreaPermissions } from './AreaPermissions.tsx'

const MODES: readonly { mode: PermissionMode; title: string; text: string }[] = [
  { mode: 'standard', title: '标准（推荐）', text: 'agent 直接做事，不再先问你，命令也不在沙箱里运行。只守两条：脚本自己的文件，要你在「脚本」页给那个脚本开了临时修改授权才能改；本软件自己的程序、数据和设置只能读、不能改。' },
  { mode: 'full', title: '完全访问', text: '在「标准」之上，所有脚本的文件也能直接改，不用一个个授权。本软件自己的程序、数据和设置仍然只能读、不能改。' },
]

/** 设置 → 权限: whether the agent asks before acting, and what full access allowed. */
export function PermissionsPage({ client }: { client: AdgClient }) {
  const status = useStore(client.connection.status)
  const now = useNow(30_000)
  const [state, setState] = useState<PermissionsState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => client.connection.on('permissions/changed', next => setState(next)), [client])
  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('permissions/get', {}).then(s => { if (live) setState(s) }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, status.state])

  const choose = async (mode: PermissionMode) => {
    if (state?.mode === mode) return
    if (mode === 'full' && !await confirm({
      title: '打开「完全访问」？', icon: 'shield', confirmLabel: '打开', danger: true,
      message: '打开后，agent 不用你授权就能修改、删除所有脚本的文件（本软件自己的程序、数据和设置除外）。\n\n只在你需要它自己改脚本、并且信任当前模型时打开。',
    })) return
    setBusy(true)
    setError(null)
    try { setState(await client.connection.call('permissions/set', { mode })) } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }

  return (
    <div className="settings-page">
      <h2>权限</h2>
      <p>agent 做事不再先问你，只守两条：改脚本文件要有你的授权，本软件自己的文件只能读。下面可以把某些范围改成「先问我」或「不允许」。对所有会话都有效，包括飞书、QQ 里的对话、异常处理和流水线里的 agent 步骤。</p>
      <section className="card">
        <div className="permission-options" role="radiogroup" aria-label="权限">
          {MODES.map(m => (
            <button key={m.mode} role="radio" aria-checked={state?.mode === m.mode} disabled={busy || state === null}
              className={`permission-option ${m.mode} ${state?.mode === m.mode ? 'active' : ''}`} onClick={() => void choose(m.mode)}>
              <span className="permission-dot" aria-hidden="true" />
              <span className="permission-text"><strong>{m.title}</strong><span>{m.text}</span></span>
            </button>
          ))}
        </div>
        {state?.mode === 'full' && (
          <div className="notice warn-note left small"><Icon name="alert" /><span>完全访问一直开着，没有时间限制，直到你改回「标准」{state.since === undefined ? '' : `（${openedAgo(state.since, now)}）`}。所有脚本的文件 agent 都能直接改；它仍然不会替你输入密码、验证码或付款。</span></div>
        )}
        {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
      </section>
      {state !== null && <AreaPermissions client={client} state={state} onState={setState} />}
      {state !== null && state.recent.length > 0 && (
        <section className="card">
          <h3>没问你就允许了的操作</h3>
          <p className="muted small">agent 请求确认、按设置直接允许了的。程序这次启动以来，最近 {state.recent.length} 条。</p>
          <ul className="version-list">
            {state.recent.map((r, i) => (
              <li key={i}>
                <span className="badge">{r.toolName}</span>
                <span className="permission-reason">{r.reason ?? '（没有说明）'}</span>
                <span className="spacer" />
                <span className="session-time">{relativeTime(r.at, now)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/** When full access was turned on, in words: 「3 小时前打开」 (relativeTime alone reads like a time limit). */
function openedAgo(since: number, now: number): string {
  const ago = relativeTime(since, now)
  if (ago === '刚刚') return '刚刚打开'
  return /^\d+ (分钟|小时|天)$/.test(ago) ? `${ago}前打开` : `${ago} 打开`
}
