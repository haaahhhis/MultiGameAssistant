/**
 * 设置 → 模型 → 实时操作: the model that watches a window and plays it for a
 * while when an agent calls `screen_live` (@adg/live on the server), and
 * whether it is sent a video or pictures. Whether a model really sees every
 * frame cannot be told from its name or its service, so a button shows it a
 * short made-up clip and says how much of it it saw. Shown while the feature is
 * turned on in 设置 → 测试版功能.
 */
import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { LiveControlSend, LiveControlSettings, LiveControlTest, ModelSelection } from '@adg/protocol'
import { useModelCatalog, useStore } from '../../hooks.ts'
import { Select } from '../../components/Select.tsx'
import { EffortSelect, modelOptions, parse, valueOf, withEffort } from './AgentModels.tsx'

const SEND = [
  { value: '', label: '画面怎么发：自动', hint: '智谱、阶跃星辰发连续图片，其他服务发视频' },
  { value: 'video', label: '画面怎么发：视频', hint: '每次发最近 1.5 秒的短视频，最看得清东西怎么动' },
  { value: 'pictures', label: '画面怎么发：连续图片', hint: '每次发最近 1.5 秒里的 5 张图片，不收视频的模型也能用' },
] as const

type Message = { tone: 'ok' | 'warn'; text: string }

export function LiveControlCard({ client }: { client: AdgClient }) {
  const { catalog } = useModelCatalog(client)
  const status = useStore(client.connection.status)
  const [settings, setSettings] = useState<LiveControlSettings | null>(null)
  const [busy, setBusy] = useState<'save' | 'test' | null>(null)
  const [message, setMessage] = useState<Message | null>(null)

  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('liveControl/get', {}).then(r => { if (live) setSettings(r) }).catch(() => {})
    return () => { live = false }
  }, [client, status.state])
  useEffect(() => client.connection.on('liveControl/changed', setSettings), [client])

  if (settings === null || catalog === null) return null

  const run = async (what: 'save' | 'test', work: () => Promise<Message | null>) => {
    setBusy(what)
    setMessage(null)
    try {
      setMessage(await work())
    } catch (e) {
      setMessage({ tone: 'warn', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
    }
  }
  const save = (next: LiveControlSettings) => void run('save', async () => {
    setSettings(await client.connection.call('liveControl/set', next))
    return next.model === null ? null : { tone: 'ok', text: '已保存。点「测试」看看它能不能看清画面。' }
  })
  const saveModel = (model: ModelSelection | null) => save({ ...settings, model })
  const test = () => void run('test', async () => {
    const result: LiveControlTest = await client.connection.call('liveControl/test', {})
    return { tone: result.ok ? 'ok' : 'warn', text: result.text }
  })
  const pick = (value: string) => {
    const chosen = parse(value)
    saveModel(chosen === null ? null : withEffort(catalog, chosen, settings.model))
  }

  return (
    <section className="card">
      <div className="card-head"><div>
        <h3>实时操作 <span className="badge">测试版</span></h3>
        <p className="muted small">
          选一个能看视频或图片的模型（例如 Gemini、千问、豆包），agent 就能把一个游戏窗口交给它：它看着连续的画面自己点击、按键，做完或到时限再把结果交回 agent。适合画面一直在动、一张张截图跟不上的时候；从看到画面到操作要晚几秒，格挡、音游这类要马上反应的做不好。
          操作时窗口的画面会发给这个模型的服务（只有画面和文字，不录也不发声音），并占用你的鼠标键盘；动一下鼠标或切到别的窗口就会停。思考强度越低越跟得上画面，总要先思考的模型（例如 Kimi K3）偏慢。
        </p>
        <p className="muted small">
          在「模型服务」里直接添加 Google 的 Gemini 时，还可以选名字里带 live 的模型（例如 gemini-live-1，列表里没有就手动填）：操作期间一直连着，只发新画面，不用每看一眼重新发一段视频。中转服务一般没有这种连接。
        </p>
      </div></div>
      <div className="live-control-pick">
        <div className="agent-models-cell">
          <Select aria-label="实时操作的模型" value={valueOf(settings.model)} disabled={busy !== null} onChange={pick}
            options={[{ value: '', label: '不使用实时操作' }, ...modelOptions(catalog, settings.model)]} />
          <EffortSelect catalog={catalog} selection={settings.model} disabled={busy !== null} label="实时操作的思考强度" onChange={saveModel} />
          {settings.model !== null && (
            <Select aria-label="画面怎么发给实时操作的模型" className="agent-models-effort" value={settings.send ?? ''} disabled={busy !== null} options={SEND}
              onChange={v => save({ model: settings.model, ...(v === '' ? {} : { send: v as LiveControlSend }) })} />
          )}
        </div>
        <button type="button" disabled={busy !== null || settings.model === null} onClick={test}>{busy === 'test' ? '测试中…' : '测试'}</button>
      </div>
      {message !== null && <div className={message.tone === 'ok' ? 'success small' : 'error small'}>{message.text}</div>}
    </section>
  )
}
