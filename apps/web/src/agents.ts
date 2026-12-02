/**
 * The agents the chat area is built around (docs/design/agent-roles.md §9):
 * the main agent (助手: your conversations, here and in Feishu) and the role
 * agents the plugins register (干预, 游戏, …). Their sessions carry `role`;
 * the main agent's carry none.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { MAIN_AGENT_NAME, type HandOff, type Role, type SessionItem } from '@adg/protocol'
import type { IconName } from './components/Icons.tsx'
import { useStore } from './hooks.ts'

/** The main agent's id in the roster and the route; sessions have no role for it. */
export const MAIN_AGENT = 'main'

export function sessionRoot(item: SessionItem, sessions: ReadonlyMap<string, SessionItem>): SessionItem {
  const seen = new Set<string>()
  let root = item
  while (root.parentId && !seen.has(root.id)) {
    seen.add(root.id)
    const parent = sessions.get(root.parentId)
    if (!parent) break
    root = parent
  }
  return root
}

export interface Agent {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly icon: IconName
}

const ROLE_ICON: Readonly<Record<string, IconName>> = { intervene: 'alert', games: 'gamepad', scripts: 'package', pipelines: 'flow' }

export const MAIN: Agent = { id: MAIN_AGENT, name: MAIN_AGENT_NAME, description: '和你对话、替你安排；飞书里的消息也到这里', icon: 'chat' }

export function agentOf(role: Role): Agent {
  return { id: role.id, name: role.name, description: role.description, icon: ROLE_ICON[role.id] ?? 'sparkles' }
}

/** The role agents the server has now (a plugin turned off takes its role away). */
export function useRoles(client: AdgClient): readonly Role[] {
  const status = useStore(client.connection.status)
  const [roles, setRoles] = useState<readonly Role[]>([])
  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('roles/list', {}).then(r => { if (live) setRoles(r.items) }).catch(() => {})
    return () => { live = false }
  }, [client, status.state])
  useEffect(() => client.connection.on('roles/changed', r => setRoles(r.items)), [client])
  return roles
}

/** The agent a session belongs to: its role when the server has that role, else the main agent. */
export function agentIdOf(item: { role?: string | undefined }, roles: readonly Role[]): string {
  return item.role !== undefined && roles.some(r => r.id === item.role) ? item.role : MAIN_AGENT
}

/** Who asked for a role agent's task, as its card says it: 你布置的, 来自监控, 来自定时, 来自流水线「…」. */
export function requestedLabel(by: string): string {
  return by === '你' ? '你布置的' : `来自${by}`
}

/**
 * Each session's last reply as one line (`sessions/lastReplies`), read again
 * when the session changes or stops running (its reply can land without its
 * updatedAt moving). Asks only for the sessions given, a batch at a time.
 */
export function useLastReplies(client: AdgClient, items: readonly { id: string; updatedAt: number; running: boolean }[]): ReadonlyMap<string, string | null> {
  const status = useStore(client.connection.status)
  const [replies, setReplies] = useState<ReadonlyMap<string, string | null>>(new Map())
  const known = useRef(new Map<string, string>())
  const version = (i: { updatedAt: number; running: boolean }) => `${i.updatedAt}${i.running ? '+' : ''}`
  const key = items.map(i => `${i.id}@${version(i)}`).join(',')
  useEffect(() => {
    if (status.state !== 'open') return
    const stale = items.filter(i => known.current.get(i.id) !== version(i)).slice(0, 60)
    if (stale.length === 0) return
    for (const i of stale) known.current.set(i.id, version(i))
    client.connection.call('sessions/lastReplies', { sessionIds: stale.map(i => i.id) }).then(r => {
      setReplies(prev => {
        const next = new Map(prev)
        for (const item of r.items) next.set(item.sessionId, item.text)
        return next
      })
    }).catch(() => { for (const i of stale) known.current.delete(i.id) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, status.state, key])
  return replies
}

const SEEN_KEY = 'adg.agentSeen'

function readSeen(): Record<string, number> {
  try {
    const saved = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as unknown
    return saved !== null && typeof saved === 'object' ? saved as Record<string, number> : {}
  } catch {
    return {}
  }
}

/**
 * When each agent was last looked at, in this browser: an agent whose
 * sessions changed since shows as unread in the roster.
 */
export function useSeen(): { seen: Readonly<Record<string, number>>; markSeen: (agentId: string, at: number) => void } {
  const [seen, setSeen] = useState<Record<string, number>>(readSeen)
  const markSeen = (agentId: string, at: number) => {
    setSeen(prev => {
      if ((prev[agentId] ?? 0) >= at) return prev
      const next = { ...prev, [agentId]: at }
      try { localStorage.setItem(SEEN_KEY, JSON.stringify(next)) } catch { /* private mode */ }
      return next
    })
  }
  return { seen, markSeen }
}

/** The agent's one conversation (`agents/home`), made on first ask; null until known. */
export function useHome(client: AdgClient, agentId: string): { sessionId: string | null; error: string | null } {
  const status = useStore(client.connection.status)
  const [state, setState] = useState<{ agentId: string; sessionId: string | null; error: string | null }>({ agentId, sessionId: null, error: null })
  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('agents/home', { agentId }).then(
      r => { if (live) setState({ agentId, sessionId: r.sessionId, error: null }) },
      e => { if (live) setState({ agentId, sessionId: null, error: e instanceof Error ? e.message : String(e) }) },
    )
    return () => { live = false }
  }, [client, agentId, status.state])
  return state.agentId === agentId ? state : { sessionId: null, error: null }
}

/** Work handed from or to this conversation (`handoffs/list`), kept current. */
export function useHandOffs(client: AdgClient, sessionId: string): readonly HandOff[] {
  const status = useStore(client.connection.status)
  const capabilities = useStore(client.capabilities)
  const [items, setItems] = useState<readonly HandOff[]>([])
  useEffect(() => {
    if (status.state !== 'open' || !capabilities.has('agents')) return
    let live = true
    client.connection.call('handoffs/list', { sessionId }).then(r => { if (live) setItems(r.items) }).catch(() => {})
    return () => { live = false }
  }, [client, sessionId, status.state, capabilities])
  useEffect(() => client.connection.on('handoffs/changed', ({ item }) => {
    if (item.fromSession !== sessionId && item.toSession !== sessionId) return
    setItems(prev => [...prev.filter(h => h.id !== item.id), item])
  }), [client, sessionId])
  return items
}

/**
 * Work handed from any of these conversations (`handoffs/list`), and every
 * hand-off that changes after, kept current: the rail tells from it which
 * agents still wait for another agent's work.
 */
export function useHandOffsFrom(client: AdgClient, sessionIds: readonly string[]): readonly HandOff[] {
  const status = useStore(client.connection.status)
  const capabilities = useStore(client.capabilities)
  const [items, setItems] = useState<ReadonlyMap<string, HandOff>>(new Map())
  const key = [...sessionIds].sort().join(',')
  useEffect(() => {
    if (status.state !== 'open' || !capabilities.has('agents') || key === '') return
    let live = true
    Promise.all(key.split(',').map(sessionId => client.connection.call('handoffs/list', { sessionId }).then(r => r.items, () => [] as HandOff[]))).then(lists => {
      if (!live) return
      setItems(prev => {
        const next = new Map(prev)
        for (const item of lists.flat()) next.set(item.id, item)
        return next
      })
    })
    return () => { live = false }
  }, [client, key, status.state, capabilities])
  useEffect(() => client.connection.on('handoffs/changed', ({ item }) => setItems(prev => new Map(prev).set(item.id, item))), [client])
  return useMemo(() => [...items.values()], [items])
}
