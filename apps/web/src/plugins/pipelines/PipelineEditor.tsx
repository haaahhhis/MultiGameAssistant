import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Background, Controls, Handle, Position, ReactFlow, type Connection, type Edge, type Node, type NodeChange, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { AdgClient } from '@adg/client-core'
import { useSlash } from '../../components/SlashMenu.tsx'
import { isMarker, weekdaysText, type EdgeWeekdays, type NodeRun, type Pipeline, type PipelineCheck, type PipelineEdge, type PipelineNode, type PipelineRun, type PipelineSummary } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { useTheme } from '../../theme.ts'
import { errorText } from '../scripts/data.ts'
import { ParamInput } from '../scripts/ParamInput.tsx'
import { ProfileSelect } from '../scripts/Profiles.tsx'
import { useScriptTasks } from './data.ts'
import { Select } from '../../components/Select.tsx'

/** Choices shared with the pipeline's own failure setting. */
export const RETRIES = [0, 1, 2, 3, 4, 5].map(r => ({ value: String(r), label: r === 0 ? '不重试' : `重试 ${r} 次` }))
export const THEN = [{ value: 'continue', label: '然后继续其他分支' }, { value: 'stop', label: '然后停止流水线' }]

const KIND: Readonly<Record<PipelineNode['kind'], string>> = { 'script-task': '脚本任务', agent: 'agent 步骤', wait: '控制节点', notify: '发消息', gate: '人工确认', pipeline: '子流水线', start: '开始', end: '结束' }
const NODE_STATE: Readonly<Record<NodeRun['state'], string>> = {
  pending: '待运行', waiting: '等待中', running: '运行中', succeeded: '成功', failed: '失败', skipped: '跳过', cancelled: '取消',
}
const WHEN: Readonly<Record<PipelineEdge['when'], string>> = { success: '成功后', failure: '失败后', always: '结束后' }
const INPUT: Readonly<Record<string, string>> = { desktop: '鼠标键盘', adb: '模拟器', window: '后台窗口', none: '' }
/** Monday first, as on the 定时 page. */
const WEEK = [1, 2, 3, 4, 5, 6, 0]
const DAY = ['日', '一', '二', '三', '四', '五', '六']

/**
 * Would a 子流水线 node calling `calleeId` from `selfId` go round in a loop?
 * Itself, or one whose calls (through others) come back to it. The check on
 * the server says the same, and also how deep it is nested.
 */
export function callsBack(selfId: string, calleeId: string, list: readonly Pick<PipelineSummary, 'id' | 'calls'>[]): boolean {
  const seen = new Set<string>()
  const todo = [calleeId]
  while (todo.length > 0) {
    const id = todo.pop()!
    if (id === selfId) return true
    if (seen.has(id)) continue
    seen.add(id)
    todo.push(...(list.find(p => p.id === id)?.calls ?? []))
  }
  return false
}

type StepData = { node: PipelineNode; label: string; sub: string; input: string; state?: NodeRun | undefined; issue?: string | undefined }
type StepNode = Node<StepData, 'step'>

function StepCard({ data, selected }: NodeProps<StepNode>) {
  const state = data.state?.state
  if (isMarker(data.node)) {
    return (
      <div className={`step-node marker ${data.node.kind} ${state ?? ''} ${selected ? 'selected' : ''}`}>
        {data.node.kind === 'end' && <Handle type="target" position={Position.Left} />}
        <span>{KIND[data.node.kind]}</span>
        {data.node.kind === 'end' && state !== undefined && state !== 'pending' && <span className={`step-state ${state}`}>{data.state?.detail ?? NODE_STATE[state]}</span>}
        {data.node.kind === 'start' && <Handle type="source" position={Position.Right} />}
      </div>
    )
  }
  return (
    <div className={`step-node ${state ?? ''} ${selected ? 'selected' : ''} ${data.issue !== undefined ? 'has-issue' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="step-kind">
        <span>{KIND[data.node.kind]}</span>
        {data.input !== '' && <span className="badge">{data.input}</span>}
        {data.node.waitForAll === true && <span className="badge" title="等前面的节点全部结束再开始">等全部</span>}
        {state !== undefined && <span className={`step-state ${state}`}>{NODE_STATE[state]}{(data.state?.attempts ?? 0) > 1 ? ` · 第 ${data.state!.attempts} 次` : ''}</span>}
      </div>
      <div className="step-title">{data.label}</div>
      {data.sub !== '' && <div className="step-sub">{data.sub}</div>}
      {data.state?.detail !== undefined && data.state.detail !== '' && <div className="step-detail">{data.state.detail}</div>}
      {data.issue !== undefined && data.state === undefined && <div className="step-detail issue">{data.issue}</div>}
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

const nodeTypes = { step: StepCard }

/** Place nodes without a position in columns by depth. */
function layout(pipeline: Pipeline): Map<string, { x: number; y: number }> {
  const depth = new Map<string, number>()
  const visit = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!
    if (seen.has(id)) return 0
    seen.add(id)
    const ups = pipeline.edges.filter(e => e.to === id).map(e => visit(e.from, seen) + 1)
    const d = Math.max(0, ...ups)
    depth.set(id, d)
    return d
  }
  for (const node of pipeline.nodes) visit(node.id, new Set())
  const rows = new Map<number, number>()
  const out = new Map<string, { x: number; y: number }>()
  for (const node of pipeline.nodes) {
    if (node.position !== undefined) { out.set(node.id, node.position); continue }
    const d = depth.get(node.id) ?? 0
    const row = rows.get(d) ?? 0
    rows.set(d, row + 1)
    out.set(node.id, { x: 40 + d * 280, y: 40 + row * 130 })
  }
  return out
}

let seq = 0
const newId = (prefix: string, pipeline: Pipeline, taken: ReadonlySet<string> = new Set()) => {
  for (;;) {
    const id = `${prefix}${++seq}`
    if (!taken.has(id) && !pipeline.nodes.some(n => n.id === id)) return id
  }
}

/**
 * Every node keeps the place it is drawn at. Nodes without a position (agent
 * drafts) are laid out by depth, so without this an edit that changes the
 * depths (deleting a step in the middle) would pile what follows onto the
 * first columns, as if it had been deleted too.
 */
function pinned(pipeline: Pipeline, positions: ReadonlyMap<string, { x: number; y: number }>): Pipeline {
  if (pipeline.nodes.every(n => n.position !== undefined)) return pipeline
  return { ...pipeline, nodes: pipeline.nodes.map(n => (n.position !== undefined || !positions.has(n.id) ? n : { ...n, position: positions.get(n.id)! })) }
}

/** The canvas's part of a pipeline: what undo restores (name, schedule and the like are left alone). */
type Graph = Pick<Pipeline, 'nodes' | 'edges'>

/** Copied steps (Ctrl+C), for pasting into this pipeline or another one. */
let clipboard: { nodes: PipelineNode[]; edges: PipelineEdge[]; pasted: number } | null = null

/** Where typing goes to the field, not to the canvas shortcuts. */
const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null

export function PipelineEditor({ client, pipeline, onChange, run, check, runFrom, idle, others = [] }: {
  client: AdgClient; pipeline: Pipeline; onChange: (p: Pipeline) => void; run: PipelineRun | undefined; check: PipelineCheck | null
  /** The saved pipelines, for 子流水线 nodes. */
  others?: readonly PipelineSummary[]
  /** Run from this node (it and what follows); absent while it cannot run. */
  runFrom?: ((nodeId: string) => void) | undefined
  /** The side panel while no node or edge is selected (the pipeline's own settings). */
  idle?: ReactNode
}) {
  const theme = useTheme()
  const [tasksRevision, setTasksRevision] = useState(0)
  const scripts = useScriptTasks(client, tasksRevision)
  // Several nodes can be selected (Ctrl+click, Shift+drag) to copy or delete them together; one is edited in the inspector.
  const [selectedNodes, setSelectedNodes] = useState<readonly string[]>([])
  const selectedNode = selectedNodes.length === 1 ? selectedNodes[0]! : null
  const setSelectedNode = (id: string | null) => setSelectedNodes(id === null ? [] : [id])
  const [selectedEdge, setSelectedEdge] = useState<number | null>(null)
  const root = useRef<HTMLDivElement>(null)
  // React Flow reports each node's rendered size; a controlled flow must hand it back, or nodes stay hidden and edges undrawn.
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({})

  const labelOf = useCallback((node: PipelineNode): { label: string; sub: string; input: string } => {
    if (node.kind === 'script-task') {
      const script = scripts.find(s => s.scriptId === node.scriptId)
      const task = script?.tasks.find(t => t.id === node.taskId)
      const params = Object.entries(node.params).map(([k, v]) => `${k}=${String(v)}`).join(' ')
      const profile = node.profile === undefined ? undefined : script?.profiles?.items.find(p => p.id === node.profile)?.name ?? '已删除的配置'
      return { label: node.title ?? `${script?.scriptName ?? node.scriptId} · ${task?.title ?? node.taskId}`, sub: [profile === undefined ? '' : `配置：${profile}`, params].filter(Boolean).join(' · '), input: INPUT[task?.input ?? 'none'] ?? '' }
    }
    if (node.kind === 'wait') return { label: node.title ?? (node.minutes !== undefined ? `等 ${node.minutes} 分钟` : `等到 ${node.until}`), sub: '', input: '' }
    if (node.kind === 'agent') return { label: node.title ?? 'agent 步骤', sub: node.prompt.slice(0, 40), input: '' }
    if (node.kind === 'pipeline') {
      const called = others.find(p => p.id === node.pipelineId)
      return { label: node.title ?? `流水线「${called?.name ?? node.pipelineId}」`, sub: called === undefined ? '找不到这条流水线' : `${called.nodes} 个步骤`, input: '' }
    }
    if (isMarker(node)) return { label: KIND[node.kind], sub: '', input: '' }
    return { label: node.title ?? KIND[node.kind], sub: node.text.slice(0, 40), input: '' }
  }, [scripts, others])

  const positions = useMemo(() => layout(pipeline), [pipeline])
  const nodes: StepNode[] = useMemo(() => pipeline.nodes.map(node => ({
    id: node.id,
    type: 'step',
    position: positions.get(node.id)!,
    selected: selectedNodes.includes(node.id),
    ...(measured[node.id] === undefined ? {} : { measured: measured[node.id] }),
    data: { node, ...labelOf(node), state: run?.nodes[node.id], issue: check?.issues.find(i => i.nodeId === node.id && i.level === 'error')?.message },
  })), [pipeline, positions, labelOf, run, check, selectedNodes, measured])
  const edges: Edge[] = useMemo(() => pipeline.edges.map((edge, index) => ({
    id: `e${index}`,
    source: edge.from,
    target: edge.to,
    label: edge.weekdays === undefined || pipeline.nodes.find(n => n.id === edge.to)?.kind === 'end' ? WHEN[edge.when] : `${WHEN[edge.when]} · ${weekdaysText(edge.weekdays)}`,
    selected: index === selectedEdge,
    animated: run?.nodes[edge.from]?.state === 'running',
    className: `edge-${edge.when}`,
  })), [pipeline.edges, pipeline.nodes, selectedEdge, run])

  // Undo and redo (Ctrl+Z, Ctrl+Y): the canvas as it was before each change.
  const history = useRef<{ past: Graph[]; future: Graph[]; group?: string | undefined; at: number }>({ past: [], future: [], at: 0 })
  /** Apply a change from the canvas or the inspector. Changes of one `group` close together (a drag, typing in one field) undo as one. */
  const commit = useCallback((next: Pipeline, group?: string) => {
    const h = history.current
    const now = Date.now()
    if (group === undefined || group !== h.group || now - h.at > 1000) h.past = [...h.past.slice(-99), { nodes: pipeline.nodes, edges: pipeline.edges }]
    h.future = []
    h.group = group
    h.at = now
    onChange(pinned(next, positions))
  }, [pipeline, positions, onChange])
  const travel = (from: 'past' | 'future') => {
    const h = history.current
    const to = from === 'past' ? 'future' : 'past'
    const graph = h[from].pop()
    if (graph === undefined) return
    h[to].push({ nodes: pipeline.nodes, edges: pipeline.edges })
    h.group = undefined
    onChange({ ...pipeline, ...graph })
    setSelectedNodes(ids => ids.filter(id => graph.nodes.some(n => n.id === id)))
    setSelectedEdge(null)
  }

  const onNodesChange = useCallback((changes: NodeChange<StepNode>[]) => {
    let next = pipeline
    let group: string | undefined
    const sizes: Record<string, { width: number; height: number }> = {}
    const select = new Map<string, boolean>()
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions !== undefined) {
        sizes[change.id] = change.dimensions
      } else if (change.type === 'select') {
        select.set(change.id, change.selected)
      } else if (change.type === 'position' && change.position !== undefined) {
        next = { ...next, nodes: next.nodes.map(n => (n.id === change.id ? { ...n, position: { x: Math.round(change.position!.x), y: Math.round(change.position!.y) } } : n)) }
        group = 'move'
      } else if (change.type === 'remove') {
        if (next.nodes.some(n => n.id === change.id && isMarker(n))) continue // 开始 and 结束 stay
        next = { ...next, nodes: next.nodes.filter(n => n.id !== change.id), edges: next.edges.filter(e => e.from !== change.id && e.to !== change.id) }
        select.set(change.id, false)
        group = undefined
      }
    }
    if (Object.keys(sizes).length > 0) setMeasured(m => ({ ...m, ...sizes }))
    if (select.size > 0) {
      setSelectedNodes(ids => [...ids.filter(id => select.get(id) !== false), ...[...select].filter(([id, on]) => on && !ids.includes(id)).map(([id]) => id)])
      if ([...select.values()].some(Boolean)) setSelectedEdge(null)
    }
    if (next !== pipeline) commit(next, group)
  }, [pipeline, commit])

  const onConnect = useCallback((c: Connection) => {
    if (c.source === c.target || pipeline.edges.some(e => e.from === c.source && e.to === c.target)) return
    const target = pipeline.nodes.find(n => n.id === c.target)
    if (target?.kind === 'start' || pipeline.nodes.find(n => n.id === c.source)?.kind === 'end') return
    commit({ ...pipeline, edges: [...pipeline.edges, { from: c.source, to: c.target, when: target?.kind === 'end' ? 'always' : 'success' }] })
  }, [pipeline, commit])

  /** Copy the selected steps (开始 and 结束 stay) and the links between them. */
  const copy = (): boolean => {
    const nodes = pipeline.nodes.filter(n => selectedNodes.includes(n.id) && !isMarker(n))
    if (nodes.length === 0) return false
    const ids = new Set(nodes.map(n => n.id))
    clipboard = {
      nodes: nodes.map(n => ({ ...n, position: positions.get(n.id) ?? { x: 40, y: 40 } })),
      edges: pipeline.edges.filter(e => ids.has(e.from) && ids.has(e.to)),
      pasted: 0,
    }
    return true
  }
  /** Paste copies a little below and to the right (further each time), selected, with new ids. */
  const paste = () => {
    if (clipboard === null || pipeline.nodes.length + clipboard.nodes.length > 60) return
    const times = ++clipboard.pasted
    const ids = new Map<string, string>()
    for (const n of clipboard.nodes) ids.set(n.id, newId(n.id.replace(/\d+$/, '') || 'step', pipeline, new Set(ids.values())))
    const nodes = clipboard.nodes.map(n => ({ ...n, id: ids.get(n.id)!, position: { x: (n.position?.x ?? 40) + 40 * times, y: (n.position?.y ?? 40) + 120 * times } }))
    const edges = clipboard.edges.map(e => ({ ...e, from: ids.get(e.from)!, to: ids.get(e.to)! }))
    commit({ ...pipeline, nodes: [...pipeline.nodes, ...nodes], edges: [...pipeline.edges, ...edges] })
    setSelectedNodes(nodes.map(n => n.id))
    setSelectedEdge(null)
  }
  const removeSelected = () => {
    const ids = new Set(pipeline.nodes.filter(n => selectedNodes.includes(n.id) && !isMarker(n)).map(n => n.id))
    if (ids.size === 0) return
    commit({ ...pipeline, nodes: pipeline.nodes.filter(n => !ids.has(n.id)), edges: pipeline.edges.filter(e => !ids.has(e.from) && !ids.has(e.to)) })
    setSelectedNodes([])
  }

  // Ctrl+C / Ctrl+V / Ctrl+Z (Ctrl+Y or Ctrl+Shift+Z redoes) while the canvas is on screen and no field has the focus.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || isEditable(e.target)) return
    if (root.current === null || root.current.offsetParent === null) return
    const key = e.key.toLowerCase()
    if (key === 'z' && !e.shiftKey) { e.preventDefault(); travel('past') }
    else if (key === 'y' || (key === 'z' && e.shiftKey)) { e.preventDefault(); travel('future') }
    else if (key === 'c') { if ((window.getSelection()?.toString() ?? '') === '' && copy()) e.preventDefault() }
    else if (key === 'v') { if (clipboard !== null) { e.preventDefault(); paste() } }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // A new step is placed next to the selected one (or 开始) without links: the user draws them.
  const add = (node: PipelineNode) => {
    const start = pipeline.nodes.find(n => n.kind === 'start')
    const end = pipeline.nodes.find(n => n.kind === 'end')
    const from = pipeline.nodes.find(n => n.id === selectedNode && n.kind !== 'end') ?? start
    const at = from === undefined ? undefined : positions.get(from.id)
    const taken = [...positions.entries()].filter(([id]) => id !== end?.id).map(([, p]) => p)
    const x = at === undefined ? Math.max(0, ...taken.map(p => p.x)) + 280 : at.x + 280
    let y = at?.y ?? 40
    while (taken.some(p => Math.abs(p.x - x) < 200 && Math.abs(p.y - y) < 100)) y += 130
    // Keep 结束 to the right of every step.
    const nodes = [
      ...pipeline.nodes.map(n => (n.kind === 'end' ? { ...n, position: { x: Math.max(positions.get(n.id)?.x ?? 0, x + 300), y: positions.get(n.id)?.y ?? y } } : n)),
      { ...node, position: { x, y } },
    ]
    commit({ ...pipeline, nodes })
    setSelectedNode(node.id)
    setSelectedEdge(null)
  }

  const node = pipeline.nodes.find(n => n.id === selectedNode)
  const edge = selectedEdge === null ? undefined : pipeline.edges[selectedEdge]
  const replaceNode = (next: PipelineNode) => commit({ ...pipeline, nodes: pipeline.nodes.map(n => (n.id === next.id ? next : n)) }, `node:${next.id}`)

  return (
    <div className="pipeline-editor" ref={root}>
      <div className="pipeline-palette" aria-label="节点">
        <section className="palette-section" aria-labelledby="palette-scripts">
          <h5 id="palette-scripts" className="palette-heading"><Icon name="package" />脚本任务{scripts.length > 0 && <span className="palette-count">{scripts.length}</span>}</h5>
          {scripts.length === 0 && <div className="muted small palette-empty">脚本库里还没有带脚本包的脚本</div>}
          {scripts.map(s => (
            <details key={s.scriptId} className="palette-group" open={scripts.length <= 3}>
              <summary><Icon name="chevron" className="palette-chevron" /><span className="palette-group-name">{s.scriptName}</span><span className="palette-count">{s.tasks.length}</span></summary>
              <div className="palette-group-items">
                {s.tasks.map(t => (
                  <button key={t.id} className="palette-item" title={t.description ?? t.title}
                    onClick={() => add({ id: newId(s.scriptId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'task', pipeline), kind: 'script-task', scriptId: s.scriptId, taskId: t.id, params: {} })}>
                    <span>{t.title}</span>{INPUT[t.input] !== '' && <span className="badge">{INPUT[t.input]}</span>}
                  </button>
                ))}
              </div>
            </details>
          ))}
        </section>
        <section className="palette-section" aria-labelledby="palette-steps">
          <h5 id="palette-steps" className="palette-heading"><Icon name="layers" />其他步骤</h5>
          <button className="palette-item" onClick={() => add({ id: newId('agent', pipeline), kind: 'agent', prompt: '检查活动还剩几天，快结束的提醒我' })}><span className="palette-item-label"><Icon name="sparkles" />agent 步骤</span></button>
          <button className="palette-item" onClick={() => add({ id: newId('wait', pipeline), kind: 'wait', minutes: 10 })}><span className="palette-item-label"><Icon name="clock" />控制节点</span></button>
          <button className="palette-item" onClick={() => add({ id: newId('notify', pipeline), kind: 'notify', text: `${pipeline.name}跑完了` })}><span className="palette-item-label"><Icon name="send" />发消息</span></button>
          <button className="palette-item" onClick={() => add({ id: newId('gate', pipeline), kind: 'gate', text: '确认后继续' })}><span className="palette-item-label"><Icon name="check" />人工确认</span></button>
        </section>
        <section className="palette-section" aria-labelledby="palette-pipelines">
          <h5 id="palette-pipelines" className="palette-heading"><Icon name="flow" />流水线{others.filter(p => p.id !== pipeline.id).length > 0 && <span className="palette-count">{others.filter(p => p.id !== pipeline.id).length}</span>}</h5>
          {others.filter(p => p.id !== pipeline.id).length === 0 && <div className="muted small palette-empty">还没有别的流水线可以调用</div>}
          {others.filter(p => p.id !== pipeline.id).map(p => {
            const loops = callsBack(pipeline.id, p.id, others)
            return (
              <button key={p.id} className="palette-item" disabled={loops}
                title={loops ? `「${p.name}」会再调用回这条流水线，会无限循环` : `把「${p.name}」当成一步来运行（${p.nodes} 个步骤）`}
                onClick={() => add({ id: newId('sub', pipeline), kind: 'pipeline', pipelineId: p.id })}>
                <span className="palette-item-label"><Icon name="flow" />{p.name}</span>{loops && <span className="badge">会循环</span>}
              </button>
            )
          })}
        </section>
        <p className="muted small palette-tip">从节点右边的圆点拖到另一个节点左边，表示「这个完成后再运行那个」。没有连线的节点会同时开始；需要同一资源的会自动排队。</p>
      </div>

      <div className="pipeline-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onConnect={onConnect}
          connectionRadius={40}
          onNodeClick={() => setSelectedEdge(null)}
          onEdgeClick={(_e, e) => { setSelectedEdge(Number(e.id.slice(1))); setSelectedNode(null) }}
          onPaneClick={() => { setSelectedNode(null); setSelectedEdge(null) }}
          deleteKeyCode={['Delete', 'Backspace']}
          colorMode={theme}
          fitView
          fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} />
          <Controls showInteractive={false} />
        </ReactFlow>
        {!pipeline.nodes.some(n => !isMarker(n)) && <div className="canvas-hint" role="note">从左边点一个任务加到画布上，再从节点右边的圆点拖到下一个节点，连成先后顺序</div>}
      </div>

      <aside className="pipeline-inspector">
        {node !== undefined && <NodeInspector client={client} node={node} pipeline={pipeline} run={run} scripts={scripts} others={others} onChange={replaceNode} onTasksChanged={() => setTasksRevision(r => r + 1)} runFrom={runFrom}
          onRemove={removeSelected} />}
        {edge !== undefined && (
          <section className="inspector-section">
            <h4>连线</h4>
            <p className="muted small">「{pipeline.nodes.find(n => n.id === edge.from)?.title ?? edge.from}」→「{pipeline.nodes.find(n => n.id === edge.to)?.title ?? edge.to}」</p>
            <label className="field-label" htmlFor="edge-when">什么时候运行下一步</label>
            <Select id="edge-when" value={edge.when}
              onChange={when => commit({ ...pipeline, edges: pipeline.edges.map((x, i) => (i === selectedEdge ? { ...x, when: when as PipelineEdge['when'] } : x)) })}
              options={[{ value: 'success', label: '上一步成功后' }, { value: 'failure', label: '上一步失败后' }, { value: 'always', label: '上一步结束后', hint: '不管成败' }]} />
            {pipeline.nodes.find(n => n.id === edge.to)?.kind !== 'end' && (
              <EdgeWeekdaysField value={edge.weekdays}
                onChange={weekdays => commit({ ...pipeline, edges: pipeline.edges.map((x, i) => {
                  if (i !== selectedEdge) return x
                  const { weekdays: _w, ...rest } = x
                  return weekdays === undefined ? rest : { ...rest, weekdays }
                }) })} />
            )}
            <button className="danger-outline small-button" onClick={() => { commit({ ...pipeline, edges: pipeline.edges.filter((_x, i) => i !== selectedEdge) }); setSelectedEdge(null) }}>删除连线</button>
          </section>
        )}
        {selectedNodes.length > 1 && edge === undefined && (
          <section className="inspector-section">
            <h4>已选 {selectedNodes.length} 个节点</h4>
            <p className="muted small">Ctrl+C 复制、Ctrl+V 粘贴（连同它们之间的连线），Delete 删除，Ctrl+Z 撤销。开始和结束不会被复制或删除。</p>
            <button className="danger-outline small-button" onClick={removeSelected}>删除这些节点</button>
          </section>
        )}
        {node === undefined && edge === undefined && selectedNodes.length <= 1 && (idle ?? <p className="muted small pad">点一个节点或连线来修改。选中后按 Delete 也能删除，Ctrl+C / Ctrl+V 复制粘贴，Ctrl+Z 撤销。</p>)}
        {(node !== undefined || edge !== undefined || selectedNodes.length > 1) && idle !== undefined && (
          <button className="link-button small back-to-pipeline" onClick={() => { setSelectedNode(null); setSelectedEdge(null) }}>← 流水线设置</button>
        )}
      </aside>
    </div>
  )
}

/** An agent step's instruction; `/` lists the commands and skills, expanded when the step runs (orchestrator). */
function AgentPrompt({ client, value, onChange }: { client: AdgClient; value: string; onChange: (value: string) => void }) {
  const area = useRef<HTMLTextAreaElement>(null)
  const slash = useSlash({ client, text: value, setText: onChange, area, placement: 'below' })
  return (
    <div className="slash-anchor">
      <textarea id="node-prompt" ref={area} className="text-input plain" rows={4} value={value} placeholder="例如：/game-arknights 看看活动商店还剩什么没换"
        onChange={e => onChange(e.target.value)} onKeyDown={e => { slash.onKeyDown(e) }} />
      {slash.menu}
      <p className="muted small">输入 / 可以选命令或技能，运行时展开成完整的指令。</p>
    </div>
  )
}

/** Which days of the week an edge runs its node: every day, only some, or all but some. */
function EdgeWeekdaysField({ value, onChange }: { value: EdgeWeekdays | undefined; onChange: (next: EdgeWeekdays | undefined) => void }) {
  const toggle = (day: number) => {
    if (value === undefined) return
    const days = value.days.includes(day) ? value.days.filter(d => d !== day) : [...value.days, day].sort()
    if (days.length > 0) onChange({ ...value, days })
  }
  return (
    <>
      <label className="field-label" htmlFor="edge-days">星期</label>
      <Select id="edge-days" value={value?.mode ?? 'every'}
        onChange={mode => onChange(mode === 'every' ? undefined : { mode: mode as EdgeWeekdays['mode'], days: value?.days ?? [6, 0] })}
        options={[{ value: 'every', label: '每天都运行下一步' }, { value: 'only', label: '只在选中的几天运行' }, { value: 'skip', label: '选中的几天跳过' }]} />
      {value !== undefined && (
        <div className="chip-row" role="group" aria-label={value.mode === 'only' ? '运行的星期' : '跳过的星期'}>
          {WEEK.map(d => (
            <button key={d} type="button" className={`chip ${value.days.includes(d) ? 'active' : ''}`} aria-pressed={value.days.includes(d)} onClick={() => toggle(d)}>周{DAY[d]}</button>
          ))}
        </div>
      )}
      <p className="muted small">按这次运行开始那天（电脑上的日期）算。不运行的那天，下一步记为「跳过」，它后面的照常往下走；连进它的线有一条不让它运行，它就不运行。</p>
    </>
  )
}

function NodeInspector({ client, node, pipeline, run, scripts, others, onChange, onRemove, onTasksChanged, runFrom }: {
  client: AdgClient; node: PipelineNode; pipeline: Pipeline; run: PipelineRun | undefined; others: readonly PipelineSummary[]
  scripts: ReturnType<typeof useScriptTasks>; onChange: (n: PipelineNode) => void; onRemove: () => void; onTasksChanged: () => void
  runFrom?: ((nodeId: string) => void) | undefined
}) {
  const [error, setError] = useState<string | null>(null)
  const state = run?.nodes[node.id]
  const task = node.kind === 'script-task' ? scripts.find(s => s.scriptId === node.scriptId)?.tasks.find(t => t.id === node.taskId) : undefined
  const policy = node.onFailure
  if (isMarker(node)) {
    return (
      <section className="inspector-section">
        <h4>{KIND[node.kind]}</h4>
        <p className="muted small">{node.kind === 'start'
          ? '流水线从这里开始。从它连出去的步骤最先运行（没有连线的步骤也会一开始就运行）。'
          : '所有步骤都结束后到这里，不管成败；连到它的线只是为了看得清楚。'}</p>
        {state?.detail !== undefined && <div className="muted small">{state.detail}</div>}
      </section>
    )
  }
  return (
    <section className="inspector-section">
      <h4>{KIND[node.kind]}</h4>
      <label className="field-label" htmlFor="node-title">名称（可选）</label>
      <input id="node-title" className="text-input plain" value={node.title ?? ''} maxLength={60}
        onChange={e => { const { title: _t, ...rest } = node; onChange((e.target.value === '' ? rest : { ...rest, title: e.target.value }) as PipelineNode) }} />

      {node.kind === 'script-task' && (
        <ProfileSelect id="node-profile" label="用哪份配置" list={scripts.find(s => s.scriptId === node.scriptId)?.profiles ?? null} value={node.profile}
          onChange={profile => { const { profile: _p, ...rest } = node; onChange(profile === undefined ? rest : { ...rest, profile }) }} />
      )}
      {node.kind === 'script-task' && task !== undefined && Object.entries(task.params).map(([name, spec]) => (
        <ParamInput key={name} client={client} scriptId={node.scriptId} taskId={node.taskId} name={name} spec={spec} profile={node.profile}
          value={String(node.params[name] ?? (spec.type === 'boolean' ? spec.default ?? false : ''))}
          onCreated={onTasksChanged}
          onChange={raw => {
            const { [name]: _old, ...rest } = node.params
            const typed = spec.type === 'boolean' ? raw === 'true' : spec.type === 'integer' || spec.type === 'number' ? Number(raw) : raw
            onChange({ ...node, params: raw === '' ? rest : { ...rest, [name]: typed } })
          }} />
      ))}
      {node.kind === 'pipeline' && (
        <>
          <label className="field-label" htmlFor="node-pipeline">调用哪条流水线</label>
          <Select id="node-pipeline" value={node.pipelineId}
            onChange={pipelineId => onChange({ ...node, pipelineId })}
            options={[
              ...(others.some(p => p.id === node.pipelineId) ? [] : [{ value: node.pipelineId, label: `${node.pipelineId}（找不到）` }]),
              ...others.filter(p => p.id !== pipeline.id && (p.id === node.pipelineId || !callsBack(pipeline.id, p.id, others))).map(p => ({ value: p.id, label: p.name, hint: `${p.nodes} 个步骤` })),
            ]} />
          <p className="muted small">它整条跑完、而且成功了，这一步才算成功。不能调用自己，也不能调用会再调用回来的流水线（会无限循环），最多套 5 层。被调用的那条结束时不关游戏、模拟器，也不睡眠关机，按这条流水线的设置来。</p>
          {others.some(p => p.id === node.pipelineId) && <a className="link-button small" href={`#/p/pipelines/${encodeURIComponent(node.pipelineId)}`}>打开这条流水线</a>}
        </>
      )}
      {node.kind === 'agent' && (
        <><label className="field-label" htmlFor="node-prompt">让 agent 做什么</label>
          <AgentPrompt client={client} value={node.prompt} onChange={prompt => onChange({ ...node, prompt })} /></>
      )}
      {(node.kind === 'notify' || node.kind === 'gate') && (
        <><label className="field-label" htmlFor="node-text">{node.kind === 'notify' ? '消息内容' : '确认时显示的话'}</label>
          <textarea id="node-text" className="text-input plain" rows={3} value={node.text} onChange={e => onChange({ ...node, text: e.target.value })} /></>
      )}
      {node.kind === 'wait' && (
        <div className="key-input">
          <Select aria-label="等待方式" value={node.minutes !== undefined ? 'minutes' : 'until'}
            options={[{ value: 'minutes', label: '等几分钟' }, { value: 'until', label: '等到某个时间' }]}
            onChange={how => onChange(how === 'minutes' ? { id: node.id, kind: 'wait', minutes: 10, ...(node.title === undefined ? {} : { title: node.title }), ...(node.position === undefined ? {} : { position: node.position }) } : { id: node.id, kind: 'wait', until: '05:00', ...(node.title === undefined ? {} : { title: node.title }), ...(node.position === undefined ? {} : { position: node.position }) })} />
          {node.minutes !== undefined
            ? <input className="text-input plain" type="number" min={1} max={1440} value={node.minutes} onChange={e => onChange({ ...node, minutes: Math.max(1, Math.min(1440, Math.round(Number(e.target.value) || 1))) })} />
            : <input className="text-input plain" type="time" value={node.until} onChange={e => onChange({ ...node, until: e.target.value })} />}
        </div>
      )}

      <label className="check-label">
        <input type="checkbox" checked={node.waitForAll === true} onChange={e => {
          const { waitForAll: _w, ...rest } = node
          onChange((e.target.checked ? { ...rest, waitForAll: true } : rest) as PipelineNode)
        }} />等前面的节点全部结束再开始
      </label>
      <p className="muted small">不只等连进来的线：画布上不在它后面的节点（其他分支也算）都结束了（成功、失败、跳过都算）才开始。用来让并行的几条分支汇合。</p>

      {node.kind !== 'gate' && node.kind !== 'notify' && (
        <>
          <label className="field-label" htmlFor="node-retries">失败时</label>
          <div className="select-stack">
            <Select id="node-retries" aria-label="重试次数" value={policy === undefined ? 'inherit' : String(policy.retries)}
              options={[{ value: 'inherit', label: '按流水线的设置' }, ...RETRIES]}
              onChange={retries => {
                const { onFailure: _f, ...rest } = node
                if (retries === 'inherit') return onChange(rest as PipelineNode)
                onChange({ ...rest, onFailure: { retries: Number(retries), then: policy?.then ?? pipeline.onFailure.then } } as PipelineNode)
              }} />
            <Select aria-label="仍失败时" disabled={policy === undefined} value={(policy ?? pipeline.onFailure).then} options={THEN}
              onChange={then => onChange({ ...node, onFailure: { retries: policy?.retries ?? pipeline.onFailure.retries, then: then as 'continue' | 'stop' } } as PipelineNode)} />
          </div>
          {policy === undefined && <p className="muted small">流水线的设置：{pipeline.onFailure.retries > 0 ? `重试 ${pipeline.onFailure.retries} 次，` : '不重试，'}然后{pipeline.onFailure.then === 'stop' ? '停止流水线' : '继续其他分支'}</p>}
        </>
      )}

      {state !== undefined && (
        <div className="inspector-run">
          <div className="sidebar-label">这次运行</div>
          <div>{NODE_STATE[state.state]}{state.attempts > 1 ? ` · 第 ${state.attempts} 次` : ''}</div>
          {state.detail !== undefined && <div className="muted small">{state.detail}</div>}
          {state.repair && <div className="small">后续补偿{state.repair.state === 'succeeded' ? '成功' : '未成功'} · {state.repair.runId}</div>}
          {state.runIds.length > 0 && <div className="muted small">脚本运行：{state.runIds.join('、')}（在「运行」页看日志）</div>}
          {state.pipelineRunId !== undefined && node.kind === 'pipeline' && <div className="muted small">子流水线运行：{state.pipelineRunId}（在<a href={`#/p/pipelines/${encodeURIComponent(node.pipelineId)}`}>那条流水线</a>的运行记录里看每一步）</div>}
          {node.kind === 'gate' && state.state === 'running' && run !== undefined && (
            <div className="key-actions">
              <button className="primary small-button" onClick={() => void client.connection.call('pipelines/gate', { runId: run.id, nodeId: node.id, decision: 'continue' }).catch(e => setError(errorText(e)))}>继续</button>
              <button className="danger-outline small-button" onClick={() => void client.connection.call('pipelines/gate', { runId: run.id, nodeId: node.id, decision: 'stop' }).catch(e => setError(errorText(e)))}>停止</button>
            </div>
          )}
        </div>
      )}
      {error !== null && <div className="notice error left small"><Icon name="alert" /><span>{error}</span></div>}
      {runFrom !== undefined && (
        <div className="run-from">
          <button className="small-button" onClick={() => runFrom(node.id)}><Icon name="arrow" />从这里开始运行</button>
          <span className="muted small">这一步和它后面的会运行，前面的不运行（例如前面已经跑过了）</span>
        </div>
      )}
      <button className="danger-outline small-button" onClick={onRemove}>删除这个节点</button>
    </section>
  )
}
