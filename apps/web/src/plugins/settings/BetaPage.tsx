/**
 * 设置 → 测试版功能 (beta@1): the features still being tried out, each off
 * until it is turned on here. Off, the server does not offer it: its page,
 * its settings and the agents' tool for it are not there (@adg/live).
 */
import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { BetaFeatures } from '@adg/protocol'
import { useStore } from '../../hooks.ts'
import { errorText } from '../scripts/data.ts'

export function BetaPage({ client }: { client: AdgClient }) {
  const status = useStore(client.connection.status)
  const [features, setFeatures] = useState<BetaFeatures | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('beta/get', {}).then(r => { if (live) setFeatures(r) }, e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, status.state])
  useEffect(() => client.connection.on('beta/changed', setFeatures), [client])

  const turn = async (change: Partial<BetaFeatures>) => {
    if (features === null) return
    setBusy(true)
    setError(null)
    try { setFeatures(await client.connection.call('beta/set', { ...features, ...change })) } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }

  return (
    <div className="settings-page">
      <h2>测试版功能</h2>
      <p>还在试验的功能，默认都关着。关着时界面上看不到，也不会加载；打开后马上生效，不用重启。以前选好的模型和设置会留着。</p>
      {error !== null && <div className="error small">{error}</div>}
      {features !== null && <>
        <section className="card">
          <div className="card-head"><div>
            <h3>实时模式 <span className="badge">测试版</span></h3>
            <p className="muted small">你直接说话，模型听着、看着游戏窗口，自己操作并回答，不经过 agent。只能用自己就能听声音、看视频的模型，例如 gemini-3.8-flash、gemini-live-1、qwen3.8-omni-flash-realtime。</p>
          </div></div>
          <label className="check-label">
            <input type="checkbox" checked={features.liveMode} disabled={busy} onChange={e => void turn({ liveMode: e.target.checked })} />
            打开实时模式
          </label>
          {features.liveMode && <p className="muted small">先在<a href="#/settings/api-keys">「设置 → 模型 → 实时模式」</a>选模型，再到左侧的<a href="#/p/live-mode">「实时模式」</a>开启。</p>}
        </section>
        <section className="card">
          <div className="card-head"><div>
            <h3>实时操作 <span className="badge">测试版</span></h3>
            <p className="muted small">agent 把一个游戏窗口交给一直看着画面的模型，由它连续点击、按键。现在还不成熟，可能点不准或做不完。关着时 agent 没有这个工具，用截图操作。</p>
          </div></div>
          <label className="check-label">
            <input type="checkbox" checked={features.liveControl} disabled={busy} onChange={e => void turn({ liveControl: e.target.checked })} />
            打开实时操作
          </label>
          {features.liveControl && <p className="muted small">先在<a href="#/settings/api-keys">「设置 → 模型 → 实时操作」</a>选模型。能不能操作仍然由「设置 → 权限 → 操作屏幕和模拟器」决定。</p>}
        </section>
      </>}
    </div>
  )
}
