/**
 * 设置 → 用量 (usage@1): how many tokens each agent used, and when, read from
 * the conversations' trajectories on the host (its sub-agents count for it),
 * with what that cost at the prices the person sets per model.
 *
 * The page reads top to bottom: the stretch (今天 by hour, 7 or 30 days by
 * day), the totals, a bar per hour or day stacked by agent (hover for the
 * numbers), then 实时模式 on its own (it talks to its model without an agent),
 * then the same by agent and by model — the model table is where
 * prices are set (per million tokens; a cache read costs the input price
 * unless set). A model without a price costs nothing here, and says so.
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { AdgClient } from '@adg/client-core'
import { costOf, LIVE_MODE_USAGE, priceKey, type ModelPrice, type UsagePrices, type UsageReport, type UsageRow } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { useModelCatalog, useStore } from '../../hooks.ts'
import { errorText } from '../scripts/data.ts'

type Range = 'today' | 'week' | 'month'
const RANGES: readonly { id: Range; label: string }[] = [
  { id: 'today', label: '今天' },
  { id: 'week', label: '近 7 天' },
  { id: 'month', label: '近 30 天' },
]
type Metric = 'tokens' | 'cost'

const HOUR = 3_600_000
/** Agents in the chart, in the palette's fixed order: past this, the rest fold into 其他. */
const SLOTS = 8

type Totals = { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; cost: number; unpriced: number }
const empty = (): Totals => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, unpriced: 0 })
const tokensOf = (t: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) => t.input + t.output + t.cacheRead + t.cacheWrite

/** Where the stretch starts: today's midnight, or that of 6 or 29 days before. */
function startOf(range: Range, now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  if (range === 'week') d.setDate(d.getDate() - 6)
  if (range === 'month') d.setDate(d.getDate() - 29)
  return d.getTime()
}

/** The buckets of a stretch: its hours (today) or its days, each by its start. */
function bucketsOf(range: Range, since: number, now: number): number[] {
  const out: number[] = []
  if (range === 'today') {
    for (let at = since; at <= now; at += HOUR) out.push(at)
    return out
  }
  for (const d = new Date(since); d.getTime() <= now; d.setDate(d.getDate() + 1)) out.push(d.getTime())
  return out
}

function bucketOf(range: Range, hour: number): number {
  if (range === 'today') return hour
  const d = new Date(hour)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function bucketLabel(range: Range, at: number, long = false): string {
  const d = new Date(at)
  if (range === 'today') return long ? `${d.getHours()}:00–${d.getHours() + 1}:00` : `${d.getHours()}时`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/** 1.2万, 3.4亿: the way token counts read in Chinese. */
export function formatCount(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(n >= 1e9 ? 1 : 2)}亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(n >= 1e5 ? 1 : 2)}万`
  return String(Math.round(n))
}

export function formatMoney(currency: string, amount: number): string {
  const digits = amount === 0 ? 2 : amount < 0.01 ? 4 : 2
  return `${currency}${amount.toFixed(digits)}`
}

/** A price field: empty or a number ≥ 0. */
const priceText = (n: number | undefined) => (n === undefined ? '' : String(n))
function parsePrice(text: string): number | undefined | null {
  if (text.trim() === '') return undefined
  const n = Number(text)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export function UsagePage({ client }: { client: AdgClient }) {
  const status = useStore(client.connection.status)
  /** Off (设置 → 测试版功能), it is named only where there are records of it. */
  const liveMode = useStore(client.capabilities).has('live-mode')
  const { catalog } = useModelCatalog(client)
  const [range, setRange] = useState<Range>('week')
  const [metric, setMetric] = useState<Metric>('tokens')
  const [report, setReport] = useState<UsageReport | null>(null)
  const [prices, setPrices] = useState<UsagePrices | null>(null)
  const [draft, setDraft] = useState<Record<string, Record<'input' | 'output' | 'cacheRead', string>>>({})
  const [currency, setCurrency] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('usage/prices', {}).then(p => { if (live) { setPrices(p); setCurrency(p.currency) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, status.state])

  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const now = Date.now()
    client.connection.call('usage/report', { since: startOf(range, now), until: now }).then(r => {
      if (!live) return
      setReport(r)
      setError(null)
      // The first report reads every conversation: what is still being read comes in a moment.
      if (r.pending > 0) timer = setTimeout(() => setRefresh(n => n + 1), 3000)
    }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false; clearTimeout(timer) }
  }, [client, status.state, range, refresh])

  const nameOfModel = (provider: string, model: string) => {
    const group = catalog?.groups.find(g => g.id === provider)
    return { service: group?.name ?? provider, model: group?.models.find(m => m.id === model)?.name ?? model }
  }
  const priceOf = (provider: string, model: string): ModelPrice | undefined => prices?.models[priceKey(provider, model)]

  const view = useMemo(() => {
    if (report === null) return null
    const now = report.until
    const buckets = bucketsOf(range, report.since, now)
    const index = new Map(buckets.map((at, i) => [at, i]))
    // Each agent keeps its color whatever is shown: by its place among all agents.
    const agentIds = report.agents.map(a => a.id)
    for (const row of report.rows) if (!agentIds.includes(row.agent)) agentIds.push(row.agent)
    const names = new Map(report.agents.map(a => [a.id, a.name]))
    const used = agentIds.filter(id => report.rows.some(r => r.agent === id))
    const shown = used.length > SLOTS ? used.slice(0, SLOTS - 1) : used
    const slotOf = (id: string) => (shown.includes(id) ? agentIds.indexOf(id) % SLOTS : -1)
    const series = [...shown.map(id => ({ id, name: names.get(id) ?? id, slot: slotOf(id) })), ...(used.length > shown.length ? [{ id: '', name: '其他', slot: -1 }] : [])]
    const total = empty()
    const byAgent = new Map<string, Totals & { sub: number }>()
    const byModel = new Map<string, Totals & { provider: string; model: string }>()
    const live = new Map<string, Totals & { provider: string; model: string }>()
    const cells = buckets.map(() => new Map<string, { tokens: number; cost: number }>())
    for (const row of report.rows) {
      const price = priceOf(row.provider, row.model)
      const cost = price === undefined ? 0 : costOf(row, price)
      const tokens = tokensOf(row)
      const ofModel = (map: typeof byModel) => {
        const key = priceKey(row.provider, row.model)
        return map.get(key) ?? (map.set(key, { ...empty(), provider: row.provider, model: row.model }), map.get(key)!)
      }
      for (const t of [total, byAgent.get(row.agent) ?? (byAgent.set(row.agent, { ...empty(), sub: 0 }), byAgent.get(row.agent)!), ofModel(byModel), ...(row.agent === LIVE_MODE_USAGE ? [ofModel(live)] : [])]) {
        t.calls += row.calls
        t.input += row.input
        t.output += row.output
        t.cacheRead += row.cacheRead
        t.cacheWrite += row.cacheWrite
        t.reasoning += row.reasoning
        t.cost += cost
        if (price === undefined) t.unpriced += tokens
      }
      if (row.sub) byAgent.get(row.agent)!.sub += tokens
      const at = index.get(bucketOf(range, row.hour))
      if (at === undefined) continue
      const key = shown.includes(row.agent) ? row.agent : ''
      const cell = cells[at]!.get(key) ?? { tokens: 0, cost: 0 }
      cells[at]!.set(key, { tokens: cell.tokens + tokens, cost: cell.cost + cost })
    }
    const value = (cell: { tokens: number; cost: number } | undefined) => (cell === undefined ? 0 : metric === 'tokens' ? cell.tokens : cell.cost)
    const heights = cells.map(cell => series.reduce((sum, s) => sum + value(cell.get(s.id)), 0))
    const max = Math.max(0, ...heights)
    return { buckets, series, cells, heights, max, value, total, byAgent, byModel, live, names, agentIds }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, prices, range, metric])

  const saveDraft = async () => {
    if (prices === null) return
    const models: Record<string, ModelPrice> = { ...prices.models }
    for (const [key, fields] of Object.entries(draft)) {
      const input = parsePrice(fields.input)
      const output = parsePrice(fields.output)
      const cacheRead = parsePrice(fields.cacheRead)
      if (input === null || output === null || cacheRead === null) { setError('价格要填 0 或正数'); return }
      if (input === undefined && output === undefined && cacheRead === undefined) { delete models[key]; continue }
      models[key] = { input: input ?? 0, output: output ?? 0, ...(cacheRead === undefined ? {} : { cacheRead }) }
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await client.connection.call('usage/prices/set', { currency: currency.trim() === '' ? '¥' : currency.trim().slice(0, 8), models })
      setPrices(saved)
      setCurrency(saved.currency)
      setDraft({})
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }
  const dirty = Object.keys(draft).length > 0 || (prices !== null && currency !== prices.currency)
  const field = (key: string, which: 'input' | 'output' | 'cacheRead') => draft[key]?.[which] ?? priceText(prices?.models[key]?.[which])
  const edit = (key: string, which: 'input' | 'output' | 'cacheRead', text: string) => setDraft(d => ({
    ...d, [key]: { input: field(key, 'input'), output: field(key, 'output'), cacheRead: field(key, 'cacheRead'), ...d[key], [which]: text },
  }))
  const money = (n: number) => formatMoney(prices?.currency ?? '¥', n)

  const hovered = view === null || hover === null ? undefined : { at: view.buckets[hover]!, cell: view.cells[hover]! }
  return (
    <div className="settings-page usage-page">
      <h2>用量</h2>
      <p>每个 agent {liveMode && '和实时模式'}在什么时候用了多少 token：agent 的从对话的轨迹里统计（子 agent 算在派它的 agent 头上）{liveMode && '，实时模式的用的时候就记下来'}；在下面给模型设上价格，就能算出费用。</p>

      <div className="usage-filters">
        <div className="segmented-control" role="radiogroup" aria-label="时间范围">
          {RANGES.map(r => <button key={r.id} role="radio" aria-checked={range === r.id} className={range === r.id ? 'active' : ''} onClick={() => { setRange(r.id); setHover(null) }}>{r.label}</button>)}
        </div>
        <div className="segmented-control" role="radiogroup" aria-label="按什么画">
          <button role="radio" aria-checked={metric === 'tokens'} className={metric === 'tokens' ? 'active' : ''} onClick={() => setMetric('tokens')}>token</button>
          <button role="radio" aria-checked={metric === 'cost'} className={metric === 'cost' ? 'active' : ''} onClick={() => setMetric('cost')}>费用</button>
        </div>
        <span className="spacer" />
        <button className="ghost small" onClick={() => setRefresh(n => n + 1)} title="重新统计"><Icon name="refresh" />刷新</button>
      </div>

      {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
      {report === null && error === null && <div className="muted small">正在统计…（第一次要把所有对话的轨迹读一遍，可能要一会儿）</div>}
      {report !== null && report.pending > 0 && <div className="notice left small"><Icon name="info" /><span>还在读 {report.pending} 个对话的轨迹，读完会自动刷新；下面是已经读到的。</span></div>}

      {view !== null && report !== null && (
        <>
          <section className="usage-tiles">
            <div className="usage-tile">
              <span className="usage-tile-label">合计 token</span>
              <strong>{formatCount(tokensOf(view.total))}</strong>
              <span className="muted small">输入 {formatCount(view.total.input)} · 缓存命中 {formatCount(view.total.cacheRead)} · 输出 {formatCount(view.total.output)}</span>
            </div>
            <div className="usage-tile">
              <span className="usage-tile-label">模型调用</span>
              <strong>{view.total.calls} 次</strong>
              <span className="muted small">{report.sessions} 个对话{report.missing > 0 ? ` · ${report.missing} 次没报告用量` : ''}</span>
            </div>
            <div className="usage-tile">
              <span className="usage-tile-label">费用</span>
              <strong>{money(view.total.cost)}</strong>
              <span className="muted small">{view.total.unpriced > 0 ? `其中 ${formatCount(view.total.unpriced)} token 的模型没设价格，没算进去` : '按下面设的价格算'}</span>
            </div>
          </section>

          <section className="card usage-chart-card">
            <div className="usage-legend" aria-label="图例">
              {view.series.map(s => <span key={s.id} className="usage-legend-item"><span className="usage-swatch" style={{ '--c': s.slot < 0 ? 'var(--usage-other)' : `var(--usage-${s.slot + 1})` } as CSSProperties} />{s.name}</span>)}
              {view.series.length === 0 && <span className="muted small">这段时间没有模型调用</span>}
            </div>
            <div className="usage-chart" onMouseLeave={() => setHover(null)}>
              <div className="usage-plot">
                {view.buckets.map((at, i) => (
                  <div key={at} className={`usage-col ${hover === i ? 'hover' : ''}`} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0}
                    aria-label={`${bucketLabel(range, at, true)}：${metric === 'tokens' ? `${formatCount(view.heights[i]!)} token` : money(view.heights[i]!)}`}>
                    <div className="usage-stack" style={{ height: view.max === 0 ? 0 : `${(view.heights[i]! / view.max) * 100}%` }}>
                      {view.series.map(s => {
                        const v = view.value(view.cells[i]!.get(s.id))
                        return v <= 0 ? null : <div key={s.id} className="usage-seg" style={{ flexGrow: v, '--c': s.slot < 0 ? 'var(--usage-other)' : `var(--usage-${s.slot + 1})` } as CSSProperties} />
                      })}
                    </div>
                  </div>
                ))}
              </div>
              <div className="usage-axis">
                {view.buckets.map((at, i) => {
                  const every = range === 'today' ? 6 : range === 'week' ? 1 : 5
                  return <span key={at}>{i % every === 0 ? bucketLabel(range, at) : ''}</span>
                })}
              </div>
              {hovered !== undefined && (
                <div className="usage-tip" role="status">
                  <strong>{range === 'today' ? `今天 ${bucketLabel(range, hovered.at, true)}` : bucketLabel(range, hovered.at)}</strong>
                  {view.series.filter(s => hovered.cell.get(s.id) !== undefined).map(s => (
                    <span key={s.id} className="usage-tip-row">
                      <span className="usage-swatch" style={{ '--c': s.slot < 0 ? 'var(--usage-other)' : `var(--usage-${s.slot + 1})` } as CSSProperties} />{s.name}
                      <span className="spacer" />{formatCount(hovered.cell.get(s.id)!.tokens)} token · {money(hovered.cell.get(s.id)!.cost)}
                    </span>
                  ))}
                  {hovered.cell.size === 0 && <span className="muted small">没有调用</span>}
                </div>
              )}
            </div>
          </section>

          {(liveMode || view.live.size > 0) && <section className="card">
            <h3>实时模式 <span className="badge">测试版</span></h3>
            {view.live.size === 0 ? <p className="muted small">这段时间没有记录。实时模式不经过 agent，用量单独记在这里；加上这项统计之前用掉的没有记录。</p> : (
              <>
                <table className="usage-table">
                  <thead><tr><th>模型</th><th>请求</th><th>输入</th><th>缓存命中</th><th>输出</th><th>合计</th><th>费用</th></tr></thead>
                  <tbody>
                    {[...view.live.entries()].sort((a, b) => tokensOf(b[1]) - tokensOf(a[1])).map(([key, t]) => {
                      const names = nameOfModel(t.provider, t.model)
                      return (
                        <tr key={key}>
                          <td><span className="usage-model">{names.model}</span><span className="muted small">{names.service}</span></td>
                          <td>{t.calls}</td><td>{formatCount(t.input)}</td><td>{formatCount(t.cacheRead)}</td><td>{formatCount(t.output)}</td><td><strong>{formatCount(tokensOf(t))}</strong></td>
                          <td>{priceOf(t.provider, t.model) === undefined ? <span className="muted small">没设价格</span> : money(t.cost)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                <p className="muted small usage-note">声音和画面都算在输入里，上面的合计和图里也包括它。价格在下面「按模型」里填；声音单价更高的服务，实际费用会比这里多。你中途开口打断的那次请求，服务一般不报告用量，没有算进来。</p>
              </>
            )}
          </section>}

          <section className="card">
            <h3>按 agent</h3>
            <table className="usage-table">
              <thead><tr><th>agent</th><th>调用</th><th>输入</th><th>缓存命中</th><th>输出</th><th>合计</th><th>其中子 agent</th><th>费用</th></tr></thead>
              <tbody>
                {view.agentIds.filter(id => id !== LIVE_MODE_USAGE && view.byAgent.has(id)).map(id => {
                  const t = view.byAgent.get(id)!
                  const sum = tokensOf(t)
                  return (
                    <tr key={id}>
                      <td>{view.names.get(id) ?? id}</td><td>{t.calls}</td><td>{formatCount(t.input)}</td><td>{formatCount(t.cacheRead)}</td><td>{formatCount(t.output)}</td>
                      <td><strong>{formatCount(sum)}</strong></td><td>{sum === 0 ? '—' : `${Math.round((t.sub / sum) * 100)}%`}</td>
                      <td>{money(t.cost)}{t.unpriced > 0 && <span className="muted small" title="有的模型没设价格，没算进去"> *</span>}</td>
                    </tr>
                  )
                })}
                {[...view.byAgent.keys()].every(id => id === LIVE_MODE_USAGE) && <tr><td colSpan={8} className="muted small">这段时间没有模型调用</td></tr>}
              </tbody>
            </table>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h3>按模型 · 价格</h3>
                <p className="muted small">价格按每百万 token 填（模型服务的价目表上一般就是这么写的）；「缓存命中」不填就按输入价算。没设价格的模型不算费用。</p>
              </div>
              <label className="usage-currency">货币 <input className="text-input plain" value={currency} maxLength={8} onChange={e => setCurrency(e.target.value)} aria-label="货币符号" /></label>
            </div>
            <table className="usage-table">
              <thead><tr><th>模型</th><th>调用</th><th>合计 token</th><th>输入价</th><th>缓存命中价</th><th>输出价</th><th>费用</th></tr></thead>
              <tbody>
                {[...view.byModel.entries()].sort((a, b) => tokensOf(b[1]) - tokensOf(a[1])).map(([key, t]) => {
                  const names = nameOfModel(t.provider, t.model)
                  return (
                    <tr key={key}>
                      <td><span className="usage-model">{names.model}</span><span className="muted small">{names.service}</span></td>
                      <td>{t.calls}</td><td>{formatCount(tokensOf(t))}</td>
                      {(['input', 'cacheRead', 'output'] as const).map(which => (
                        <td key={which}><input className="text-input plain usage-price" inputMode="decimal" placeholder={which === 'cacheRead' ? '同输入' : '未设'} value={field(key, which)} onChange={e => edit(key, which, e.target.value)} aria-label={`${names.model} 的${which === 'input' ? '输入' : which === 'output' ? '输出' : '缓存命中'}价格`} /></td>
                      ))}
                      <td>{priceOf(t.provider, t.model) === undefined ? <span className="muted small">没设价格</span> : money(t.cost)}</td>
                    </tr>
                  )
                })}
                {view.byModel.size === 0 && <tr><td colSpan={7} className="muted small">这段时间没有用过模型</td></tr>}
              </tbody>
            </table>
            <div className="usage-save">
              <button className="primary" disabled={!dirty || saving} onClick={() => void saveDraft()}>{saving ? '保存中…' : '保存价格'}</button>
              {dirty && <button className="ghost" disabled={saving} onClick={() => { setDraft({}); setCurrency(prices?.currency ?? '¥') }}>取消</button>}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
