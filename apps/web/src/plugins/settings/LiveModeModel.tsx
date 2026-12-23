/**
 * 设置 → 模型 → 实时模式: which model listens and plays there (@adg/live,
 * mode-host.ts). Only models known to take sound and video themselves are
 * listed. Whether both reach one cannot be told from its name (relays leave
 * recordings and videos out), so choosing one tries it out. Shown while the
 * mode is turned on in 设置 → 测试版功能.
 */
import { useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { liveModeKind, type ModelSelection } from '@adg/protocol'
import { useModelCatalog, useStore } from '../../hooks.ts'
import { Select } from '../../components/Select.tsx'
import { errorText } from '../scripts/data.ts'
import { liveMode, useLiveModeState } from '../live-mode/store.ts'
import { EffortSelect, modelOptions, parse, valueOf, withEffort } from './AgentModels.tsx'

const HINTS = { live: '一直连着：反应最快，有自己的声音', turns: '一次一问：每一步要几秒，回答用电脑自带的声音读出来' } as const

export function LiveModeModelCard({ client }: { client: AdgClient }) {
  const { catalog } = useModelCatalog(client)
  useLiveModeState(client, true)
  const { state } = useStore(liveMode(client).view)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  if (state === undefined || catalog === null) return null
  const { settings } = state
  const hearing = { ...catalog, groups: catalog.groups.map(g => ({ ...g, models: g.models.filter(m => liveModeKind(m.id) !== undefined) })) }
  const options = modelOptions(hearing, settings.model).map(option => {
    const kind = liveModeKind(parse(option.value)?.model ?? '')
    return option.hint !== undefined || kind === undefined ? option : { ...option, hint: HINTS[kind] }
  })

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setMessage(null)
    try { await work() } catch (e) { setMessage({ ok: false, text: errorText(e) }) } finally { setBusy(false) }
  }
  const test = async () => setMessage(await client.connection.call('liveMode/test', {}))
  const save = (model: ModelSelection | null) => void run(async () => {
    liveMode(client).take(await client.connection.call('liveMode/set', { ...settings, model }))
    if (model !== null) await test()
  })
  const pick = (value: string) => {
    const chosen = parse(value)
    save(chosen === null ? null : liveModeKind(chosen.model) === 'turns' ? withEffort(catalog, chosen, settings.model) : chosen)
  }
  return (
    <section className="card">
      <div className="card-head"><div>
        <h3>实时模式 <span className="badge">测试版</span></h3>
        <p className="muted small">
          左侧「实时模式」用的模型：你说话，它直接听、直接看游戏画面，自己操作并回答，不经过 agent。只能用自己就能听声音、看视频的模型，选好后会自动测试它是不是都收得到。有两种：
        </p>
        <ul className="muted small live-mode-kinds">
          <li><strong>一次一问</strong>，例如 gemini-3.8-flash，通过中转服务也可以。你说完一句才把这句话和当时的画面发过去，没人说话、也不在操作时什么都不发；每一步要几秒。</li>
          <li><strong>一直连着</strong>，反应快得多，有自己的声音：Google 的 Gemini 里名字带 live 的（例如 gemini-live-1），或阿里云百炼的千问（例如 qwen3.8-omni-flash-realtime，地址要用带业务空间 ID 的那个）。只能直接用它们自己的服务。</li>
        </ul>
      </div></div>
      {options.length === 0
        ? <p className="muted small">还没有这样的模型：在下面的「模型服务」里添加一个，例如 gemini-3.8-flash（拉取的列表里没有就手动填名字）。</p>
        : (
          <div className="live-control-pick">
            <div className="agent-models-cell">
              <Select aria-label="实时模式的模型" value={valueOf(settings.model)} disabled={busy} onChange={pick}
                options={[{ value: '', label: '不使用实时模式' }, ...options]} />
              {settings.model !== null && liveModeKind(settings.model.model) === 'turns' && (
                <EffortSelect catalog={catalog} selection={settings.model} disabled={busy} label="实时模式的思考强度" onChange={save} />
              )}
            </div>
            <button type="button" disabled={busy || settings.model === null} onClick={() => void run(test)}>{busy ? '测试中…' : '测试'}</button>
          </div>
        )}
      {message !== null && <div className={message.ok ? 'success small' : 'error small'}>{message.text}</div>}
    </section>
  )
}
