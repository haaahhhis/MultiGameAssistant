import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { AGENT_AREAS, type AreaPolicy, type MonitorSettings, type PermissionsState, type ScriptUpdatePolicy } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { useStore } from '../../hooks.ts'
import { errorText } from '../scripts/data.ts'

/** How each area goes under 标准; under 完全访问 every one is 允许 and they cannot be changed. */
const POLICIES: readonly { policy: AreaPolicy; label: string; hint: string }[] = [
  { policy: 'default', label: '默认', hint: '有风险的才先问你（陌生来源的安装、第一次操作屏幕、越出沙箱的命令等），其余直接做' },
  { policy: 'allow', label: '允许', hint: '不问你，直接做' },
  { policy: 'ask', label: '先问我', hint: '每次都先问你' },
  { policy: 'deny', label: '不允许', hint: 'agent 不能做，会告诉你被关掉了' },
]

const AUTO_UPDATE: readonly { value: ScriptUpdatePolicy; label: string }[] = [
  { value: 'auto', label: '自动更新' },
  { value: 'ask', label: '先问我' },
  { value: 'off', label: '不自动更新' },
]

const INTERVENE: readonly { value: MonitorSettings['intervene']; label: string }[] = [
  { value: 'act', label: '诊断并处理' },
  { value: 'diagnose', label: '只诊断' },
  { value: 'off', label: '不干预' },
]

/**
 * 设置 → 权限, by area: everything the agent can do on its own, under 标准
 * each asked when risky (the default), allowed without asking, asked every
 * time, or not allowed. Under 完全访问 all show 允许, locked; the saved
 * choices come back with 标准.
 * 主动干预 is the monitor's own setting (what happens when a script fails);
 * 脚本有新版本时 the script library's (`autoUpdate`).
 */
export function AreaPermissions({ client, state, onState }: { client: AdgClient; state: PermissionsState; onState: (next: PermissionsState) => void }) {
  const capabilities = useStore(client.capabilities)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [monitor, setMonitor] = useState<MonitorSettings | null>(null)
  const hasMonitor = capabilities.has('monitor')
  const hasScripts = capabilities.has('scripts')
  const full = state.mode === 'full'
  const [autoUpdate, setAutoUpdateState] = useState<ScriptUpdatePolicy | null>(null)
  useEffect(() => {
    if (!hasScripts) return
    let live = true
    client.connection.call('scripts/settings', {}).then(s => { if (live) setAutoUpdateState(s.autoUpdate) }).catch(() => {})
    return () => { live = false }
  }, [client, hasScripts])
  useEffect(() => {
    if (!hasMonitor) return
    let live = true
    client.connection.call('monitor/settings', {}).then(s => { if (live) setMonitor(s) }).catch(() => {})
    return () => { live = false }
  }, [client, hasMonitor])

  const set = async (area: string, policy: AreaPolicy) => {
    setBusy(area)
    setError(null)
    try { onState(await client.connection.call('permissions/area/set', { area, policy })) } catch (e) { setError(errorText(e)) } finally { setBusy(null) }
  }
  const setAutoUpdate = async (value: ScriptUpdatePolicy) => {
    setBusy('autoUpdate')
    setError(null)
    try { setAutoUpdateState((await client.connection.call('scripts/settings/set', { autoUpdate: value })).autoUpdate) } catch (e) { setError(errorText(e)) } finally { setBusy(null) }
  }
  const setIntervene = async (value: MonitorSettings['intervene']) => {
    setBusy('intervene')
    setError(null)
    try { setMonitor(await client.connection.call('monitor/settings/set', { intervene: value })) } catch (e) { setError(errorText(e)) } finally { setBusy(null) }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h3>按范围设置</h3>
          <p className="muted small">「标准」下 agent 能自己做的事，一项一项决定：{POLICIES.map(p => `「${p.label}」${p.hint}`).join('；')}。</p>
        </div>
      </div>
      {full && <div className="notice left small"><Icon name="info" /><span>现在是「完全访问」：下面每一项都直接允许，不能单独改。改回「标准」后照你在这里的设置。</span></div>}
      <div className="area-list">
        {hasMonitor && monitor !== null && (
          <div className="area-row">
            <div className="area-text">
              <strong>主动干预出问题的脚本</strong>
              <span className="muted small">脚本卡住、报错，自动处理解决不了时交给 agent：「诊断并处理」会暂停脚本、看屏幕、点击输入来解决；「只诊断」只说明原因由你决定。</span>
            </div>
            <div className="segmented-control area-choice" role="radiogroup" aria-label="主动干预">
              {INTERVENE.map(o => (
                <button key={o.value} role="radio" aria-checked={monitor.intervene === o.value} className={monitor.intervene === o.value ? 'active' : ''} disabled={busy !== null} onClick={() => void setIntervene(o.value)}>{o.label}</button>
              ))}
            </div>
          </div>
        )}
        {hasScripts && autoUpdate !== null && (
          <div className="area-row">
            <div className="area-text">
              <strong>脚本有新版本时</strong>
              <span className="muted small">运行前和每隔几小时检查一次：「自动更新」下次运行前先更新；「先问我」在聊天输入框上方提示，你点了才更新；「不自动更新」只在脚本页标出新版本。agent 也照这里来：只有「自动更新」时会自己决定更新。</span>
            </div>
            <div className="segmented-control area-choice" role="radiogroup" aria-label="脚本有新版本时">
              {AUTO_UPDATE.map(o => (
                <button key={o.value} role="radio" aria-checked={autoUpdate === o.value} className={autoUpdate === o.value ? 'active' : ''} disabled={busy !== null} onClick={() => void setAutoUpdate(o.value)}>{o.label}</button>
              ))}
            </div>
          </div>
        )}
        {AGENT_AREAS.map(area => {
          const current: AreaPolicy = full ? 'allow' : state.areas[area.id] ?? 'default'
          return (
            <div key={area.id} className="area-row">
              <div className="area-text">
                <strong>{area.title}</strong>
                <span className="muted small">{area.description}</span>
              </div>
              <div className={`segmented-control area-choice ${full ? 'locked' : ''}`} role="radiogroup" aria-label={area.title}
                title={full ? '完全访问时都直接允许，改回「标准」才能单独设置' : undefined}>
                {POLICIES.map(p => (
                  <button key={p.policy} role="radio" aria-checked={current === p.policy} title={full ? undefined : p.hint}
                    className={`${current === p.policy ? 'active' : ''} ${p.policy}`} disabled={full || busy !== null} onClick={() => void set(area.id, p.policy)}>{p.label}</button>
                ))}
              </div>
            </div>
          )
        })}
      </div>
      {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
    </section>
  )
}
