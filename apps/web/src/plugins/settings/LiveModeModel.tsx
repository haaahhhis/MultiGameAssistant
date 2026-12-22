/**
 * 设置 → 模型 → 实时模式: which model listens and plays there (@adg/live,
 * mode-host.ts). Only models that take sound and pictures on an open
 * connection are listed; the server says when one cannot be used after all.
 */
import { useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { isLiveModeModel } from '@adg/protocol'
import { useModelCatalog, useStore } from '../../hooks.ts'
import { Select } from '../../components/Select.tsx'
import { errorText } from '../scripts/data.ts'
import { liveMode, useLiveModeState } from '../live-mode/store.ts'
import { modelOptions, parse, valueOf } from './AgentModels.tsx'

export function LiveModeModelCard({ client }: { client: AdgClient }) {
  const { catalog } = useModelCatalog(client)
  useLiveModeState(client, true)
  const { state } = useStore(liveMode(client).view)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (state === undefined || catalog === null) return null
  const { settings } = state
  const options = modelOptions({ ...catalog, groups: catalog.groups.map(g => ({ ...g, models: g.models.filter(m => isLiveModeModel(m.id)) })) }, settings.model)
  const pick = async (value: string) => {
    setBusy(true)
    setError(null)
    try {
      liveMode(client).take(await client.connection.call('liveMode/set', { ...settings, model: parse(value) }))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="card">
      <div className="card-head"><div>
        <h3>实时模式</h3>
        <p className="muted small">
          左侧「实时模式」用的模型：你说话，它直接听、直接看游戏画面，自己操作并开口回答，不经过 agent。要选一个声音和画面都能直接收的模型，并且直接用它自己的服务，中转服务一般没有这种连接：
          Google 的 Gemini（名字里带 live，例如 gemini-live-1），或阿里云百炼的千问（例如 qwen3.8-omni-flash-realtime，地址要用带业务空间 ID 的那个）。
        </p>
      </div></div>
      {options.length === 0
        ? <p className="muted small">还没有这样的模型：在下面的「模型服务」里添加 Google 的 Gemini 或阿里云百炼，再把上面这样的模型加进去（拉取的列表里没有就手动填名字）。</p>
        : (
          <div className="live-control-pick">
            <div className="agent-models-cell">
              <Select aria-label="实时模式的模型" value={valueOf(settings.model)} disabled={busy} onChange={v => void pick(v)}
                options={[{ value: '', label: '不使用实时模式' }, ...options]} />
            </div>
          </div>
        )}
      {error !== null && <div className="error small">{error}</div>}
    </section>
  )
}
