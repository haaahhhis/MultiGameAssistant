/**
 * The tools agents work together with (docs/design/agent-roles.md §10, §14.3).
 *
 * `agent_delegate`: hand a piece of work to another agent. It goes into that
 * agent's one conversation as a message, the task as written, saying who
 * asked, and the call returns at once: the caller says who it asked and ends
 * its turn. When the agent is done, its conclusion comes back into the caller's
 * conversation as a message. Only the messages cross: neither sees the other's
 * steps. 助手 hands out what the person asks for; a lead agent can also ask a
 * colleague directly.
 *
 * `agent_message`: say something on a thread, as often as there is something to
 * say and also after the work was handed back, so two agents are in a conversation
 * and not one question and one answer.
 *
 * `agent_threads`: what is going on or went on between agents: for 助手, which
 * is not woken for what two lead agents say to each other, and for any agent
 * going back to a colleague, since this outlives their conversations.
 *
 * Sub-agents have none of these: the gateway hides them.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { briefText, DECISION_AREAS, FORMER_AGENT_NAMES, isAgentNamed, MAIN_AGENT_NAME, type HandOff } from '@adg/protocol'
import { z } from 'zod'
import { type HandOffDesk } from './handoff.ts'
import type { Conversations } from './notify.ts'
import type { Reply } from './reply.ts'

/** Pieces of work one conversation may have out at once. */
export const MAX_OUT = 4

/** Who asks, when the asking agent cannot be told (a client without the gateway). */
export const DELEGATOR = MAIN_AGENT_NAME

/** Work an agent takes longer than this on is stopped (and said to have failed). */
const TIMEOUT_MS = 2 * 60 * 60_000

/** What the caller is told once the work is out: the shape OpenBot's message_bot found keeps a model from answering for the other. */
export const HANDED = (agent: string) => `已交给「${agent}」。它在自己的对话里做，它做的过程中说的话和最后的结论都会作为新消息发到这个对话里。现在用一句话说你交给了谁、做什么，然后结束这一轮：不要等它，也不要替它回答。`

const Args = z.object({
  agent: z.string().trim().min(1).max(40),
  task: z.string().trim().min(1).max(8000),
  limits: z.string().trim().max(2000).nullish(),
  allow: z.array(z.string().trim()).max(DECISION_AREAS.length).nullish(),
  done_when: z.string().trim().min(1).max(2000),
  expecting: z.string().trim().max(2000).nullish(),
})

/** An agent as the tools address it. */
export interface AgentRef {
  readonly id: string
  readonly name: string
}

export interface DelegateDeps {
  /** The agents work can go to (the gateway's role agents, and 助手 for them). */
  readonly agents: () => readonly AgentRef[]
  readonly conversations: () => Conversations | undefined
  /** The agent working in a conversation. Absent or unknown: 助手. */
  readonly agentOf?: (sessionId: string) => AgentRef | undefined
  /** Where the caller's turn on the reply goes besides its conversation: the chat person whose message it is answering now. */
  readonly relayed?: (sessionId: string) => ((reply: Reply) => void) | undefined
}

export function delegateTool(deps: DelegateDeps): ToolDefinition {
  const out = new Map<string, number>()
  const settle = (parent: string) => {
    const left = (out.get(parent) ?? 1) - 1
    if (left > 0) out.set(parent, left)
    else out.delete(parent)
  }
  return {
    name: 'agent_delegate',
    description: [
      '把一件事交给另一个 agent 去做。可以交给谁、各自做什么，见系统提示里的「团队」。',
      '交出去就返回，不等它做完：它在自己的对话里做，做的过程中说的话和最后的结论都会作为新消息发到这个对话里。',
      '对方看不到你的对话，只看到你写的这几项，所以要写完整；只写要什么、到哪为止，不写一步步怎么做——用什么工具、怎么做由对方决定，它比你清楚自己的工具。',
      'task 写目标：要做成什么样，加上你已经知道的情况（哪个游戏或脚本、运行 id、用户的原话）。limits 写边界：哪些不能动、做到哪一步为止（可选）。done_when 写完成标准：怎样算做完。expecting 写要它带回的证据：运行 id、日志原文、改了哪些设置或文件、结果状态（可选）。',
      '情况不明、或者要做收不回的事（删、装、改设置）时，先让它查清楚交回，由你决定以后再交它去做。',
      `会留下来的改动（${DECISION_AREAS.map(a => `${a.id}：${a.title}`).join('；')}）默认不直接做：做这类改动时软件先记成待定改动，由接手的 agent 决定，它拿不准时会回头问你。用户已经明确要做的那类，写进 allow，就直接做。`,
      `几件互不相关的事可以同时交出去，一个对话同时最多 ${MAX_OUT} 件。它要用户审批或回答问题时会停下等用户。`,
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'agent 的名字或 id，例如「游戏助手」「脚本助手」。' },
        task: { type: 'string', description: '目标：要做成什么样，加上已经知道的情况。不写步骤。' },
        limits: { type: 'string', description: '边界：哪些不能动、做到哪一步为止，例如「只查不改」「不要重跑」（可选）。' },
        allow: { type: 'array', items: { type: 'string', enum: DECISION_AREAS.map(a => a.id) }, description: '用户已经明确要做、可以让对方直接做的改动类别（可选；不写就都交回给你决定）。' },
        done_when: { type: 'string', description: '完成标准：怎样算做完，例如「列出今天结束的活动，没有就说没有」。' },
        expecting: { type: 'string', description: '要它带回的证据：运行 id、日志原文、改了什么、结果状态（可选）。' },
      },
      required: ['agent', 'task', 'done_when'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: HANDED((value as { agent: string }).agent) }] },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const parsed = Args.safeParse(args ?? {})
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const { agent: wanted, task: goal, limits, allow, done_when: doneWhen, expecting } = parsed.data
      const unknownKinds = (allow ?? []).filter(kind => !DECISION_AREAS.some(a => a.id === kind))
      if (unknownKinds.length > 0) throw new Error(`allow 里没有这些类别：${unknownKinds.join('、')}。可以写：${DECISION_AREAS.map(a => a.id).join('、')}`)
      const task = briefText(goal, { limits: limits ?? undefined, doneWhen, allow: allow ?? undefined })
      const parent = exec.agent?.session.id
      if (parent === undefined) throw new Error('只能在会话里交出去')
      const caller = deps.agentOf?.(parent)
      const agents = deps.agents()
      const agent = agents.find(a => isAgentNamed(a, wanted))
      if (agent === undefined) throw new Error(`没有叫「${wanted}」的 agent。可以交给：${agents.map(a => a.name).join('、') || '（没有）'}`)
      const conversations = deps.conversations()
      if (conversations === undefined) throw new Error('agent 服务还没有准备好')
      // Its own work an agent does itself, or gives a sub-agent: agent_delegate is between roles.
      if (agent.id === caller?.id || (caller === undefined && agent.name === DELEGATOR)) {
        throw new Error(`不能交给自己（你就是「${agent.name}」）：自己这块的事自己做，要分出去并行做就开子 agent（subagent）；agent_delegate 只用来交给别的角色`)
      }
      if ((out.get(parent) ?? 0) >= MAX_OUT) throw new Error(`这个对话已经有 ${MAX_OUT} 件事在别的 agent 那里，等其中一件回来再交`)
      const refusal = conversations.handOffRefusal?.(parent, agent.id, caller?.id ?? '', agent.name)
      if (refusal !== undefined) throw new Error(refusal)
      out.set(parent, (out.get(parent) ?? 0) + 1)
      const line = task.split('\n').find(l => l.trim() !== '')!.trim()
      const callId = String(exec.callId)
      const relayed = deps.relayed?.(parent)
      const by = caller?.name ?? DELEGATOR
      // Not awaited: the reply comes back as a message (handOff's relay). Stopping the caller's turn does not stop it.
      void conversations.handOff({
        to: agent, by, title: line.length > 30 ? `${line.slice(0, 29)}…` : line, task,
        ...(expecting ? { expecting } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        from: { sessionId: parent, callId, asker: by, ...(caller === undefined ? {} : { agent: caller.id }) },
        relay: true,
        ...(relayed === undefined ? {} : { relayed }),
      }).catch(() => {}).finally(() => settle(parent))
      return { agent: agent.name, id: callId } as never
    },
    presentCall: args => {
      const a = (args ?? {}) as { agent?: unknown; task?: unknown }
      return { card: 'generic', title: `交给 ${String(a.agent ?? '')}：${String(a.task ?? '').split('\n')[0]}`, kind: 'other' }
    },
  }
}

const MessageArgs = z.object({
  thread: z.string().trim().min(1),
  kind: z.enum(['question', 'answer', 'update', 'done']),
  text: z.string().trim().min(1).max(8000),
})

/** `agent_message`: say something in a thread that is going on. */
export function messageTool(deps: { desk: () => HandOffDesk | undefined; agentOf: (sessionId: string) => AgentRef | undefined }): ToolDefinition {
  return {
    name: 'agent_message',
    description: [
      '在一条线索里和对方说话，说几次都行，每句都马上送到对方的对话里。线索的 id 写在交给你的事开头，或者对方发来的消息开头；agent_threads 也查得到。',
      'kind：question 问对方（对方回答后会作为新消息发到这里，所以问完就结束这一轮，不要猜答案）；answer 回答对方；update 告诉对方一件事，不用它回；done 交回结论。',
      '不用 done 也可以：你这一轮的最后一段回复就是结论。交回结论以后线索还在：之后还有话（比如定时提醒到了）照样发到这里，普通回复对方是看不到的。每句话都要对方花一轮去看，没有要紧的就不说。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: '线索的 id。' },
        kind: { type: 'string', enum: ['question', 'answer', 'update', 'done'], description: 'question 问对方；answer 回答对方；update 告诉对方；done 交回结论。' },
        text: { type: 'string', description: '要说的话，写完整：对方看不到你的对话。' },
      },
      required: ['thread', 'kind', 'text'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: String(value) }] },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const parsed = MessageArgs.safeParse(args ?? {})
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const fromSession = exec.agent?.session.id
      if (fromSession === undefined) throw new Error('只能在会话里说')
      const desk = deps.desk()
      if (desk === undefined) throw new Error('agent 服务还没有准备好')
      return await desk.message({ ...parsed.data, fromSession, from: deps.agentOf(fromSession)?.name ?? DELEGATOR }) as never
    },
    presentCall: args => {
      const a = (args ?? {}) as { kind?: unknown; text?: unknown }
      return { card: 'generic', title: `${String(a.kind ?? '')}：${String(a.text ?? '').split('\n')[0]}`, kind: 'other' }
    },
  }
}

const ThreadsArgs = z.object({ id: z.string().trim().min(1).nullish(), with: z.string().trim().min(1).nullish() })

/** `agent_threads`: what agents have been saying to each other. */
export function threadsTool(deps: { list: () => readonly HandOff[]; name: (agentId: string) => string }): ToolDefinition {
  const line = (h: HandOff) => `${h.id} [${h.state}] ${h.by} → ${deps.name(h.to)}：${h.title}${h.reply === undefined ? '' : `｜${h.reply.replace(/\s+/g, ' ').slice(0, 120)}`}`
  return {
    name: 'agent_threads',
    description: '看 agent 之间的线索，包括以前的：对话被压缩或换过也还在。不带 id 列出最近的（谁交给谁、什么事、做到哪了、结论的开头），with 只看和某个 agent 有关的；带 id 看一条的完整往来。接着以前的事找同事之前先看一眼；主 agent 之间直接说的话不会叫醒你，要知道也用这个。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '线索的 id（可选）。' },
        with: { type: 'string', description: '只看和这个 agent 有关的：名字或 id（可选）。' },
      },
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: String(value) }] },
    isConcurrencySafe: () => true,
    execute: async args => {
      const parsed = ThreadsArgs.safeParse(args ?? {})
      if (!parsed.success) throw new Error('参数无效')
      const all = deps.list()
      if (parsed.data.id == null) {
        const who = parsed.data.with
        // By id, by name, or by what it was called when the thread began (threads keep `by` as it was then).
        const agentId = (x: string) => Object.keys(FORMER_AGENT_NAMES).find(id => isAgentNamed({ id, name: deps.name(id) }, x)) ?? x
        const about = who == null ? all : all.filter(h => agentId(h.by) === agentId(who) || agentId(h.to) === agentId(who))
        return (about.slice(-20).reverse().map(line).join('\n') || (who == null ? '（还没有线索）' : `（和「${who}」还没有线索）`)) as never
      }
      const found = all.find(h => h.id === parsed.data.id)
      if (found === undefined) throw new Error(`没有线索 ${parsed.data.id}`)
      return [
        line(found),
        `交的事：${found.task}`,
        ...(found.messages ?? []).map(m => `${m.from}（${m.kind}）：${m.text}`),
        ...(found.reply === undefined ? [] : [`结论：${found.reply}`]),
      ].join('\n') as never
    },
  }
}
