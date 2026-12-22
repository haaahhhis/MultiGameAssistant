import { useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { exportErrorLog } from '../error-log.ts'
import { Icon } from './Icons.tsx'

/** 「导出报错日志」, on 设置 → 关于. */
export function ExportErrorLog({ client }: { client: AdgClient }) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null)
  const run = () => {
    setBusy(true)
    setSaid(null)
    exportErrorLog(client)
      .then(({ name, service }) => setSaid(service
        ? { text: `已导出：${name}`, failed: false }
        : { text: `已导出：${name}。没有连上 agent 服务，里面只有界面的报错`, failed: true }))
      .catch(error => setSaid({ text: `没能导出：${error instanceof Error ? error.message : String(error)}`, failed: true }))
      .finally(() => setBusy(false))
  }
  return (
    <section className="card about-card">
      <div className="card-head">
        <div>
          <h3>报错日志</h3>
          <p className="muted small">出错、闪退或卡住之后，把界面和 agent 服务的报错导出成一个文本文件，方便反馈问题。Key 和令牌会去掉，不含对话内容；文件只存在你的电脑上，不会自动发给任何人。</p>
        </div>
        <button className="small-button" disabled={busy} onClick={run}><Icon name="download" />{busy ? '正在导出…' : '导出报错日志'}</button>
      </div>
      {said !== null && <p className={said.failed ? 'error small' : 'muted small'} role="status">{said.text}</p>}
    </section>
  )
}
