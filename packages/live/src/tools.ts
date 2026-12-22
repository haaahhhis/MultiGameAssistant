/**
 * The one tool the agents get: `screen_live` hands a window to the watching
 * model for a while and says how it went. The agent stays the one who decides:
 * it writes the goal, reads the result, looks at the last picture, and goes on
 * with this or the screenshot tools. The same rules as those hold (locks,
 * interventions, asking the user), without sharing code paths with them.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WinWindow } from '@adg/intervene'
import type { Holder } from '@adg/runner'
import { z } from 'zod'
import type { Flight, Outcome } from './pilot.ts'

export const LIVE_TOOL = 'screen_live'

export const DEFAULT_SECONDS = 60
export const MAX_SECONDS = 300

export interface LiveToolDeps {
  /** @throws Error saying which windows there are when none matches. */
  readonly findWindow: (by: { title?: string; pid?: number }) => Promise<WinWindow>
  /** The emulator in use, while one is set up (its ADB address). */
  readonly emulator: () => Promise<string | undefined>
  /** The intervention this session is handling, if any. */
  readonly intervention: (sessionId: string) => { readonly mode: 'diagnose' | 'act'; readonly allowedKeys: ReadonlySet<string> } | undefined
  readonly locks: { held(): ReadonlyMap<string, Holder>; acquire(keys: readonly string[], holder: Holder): () => void }
  /** Ask the user once for this session. @returns whether they allowed it. */
  readonly approve: (exec: ToolRunContext, reason: string) => Promise<boolean>
  /** A signal that ends the control when the user writes something new. */
  readonly watchInput: (exec: ToolRunContext) => { readonly signal: AbortSignal; dispose(): void }
  /** The watching model's name. @throws Error when none is set up. */
  readonly modelName: () => Promise<string>
  readonly fly: (options: { hwnd: number; goal: string; seconds: number; signal: AbortSignal }) => Promise<Flight>
  /** Keep the last picture for the agent. @returns undefined when its model cannot take images. */
  readonly saveImage: (exec: ToolRunContext, jpeg: Buffer) => Promise<Record<string, unknown> | undefined>
}

const Args = z.object({ goal: z.string().trim().min(1).max(2000), window: z.string().nullish(), pid: z.number().int().positive().nullish(), seconds: z.number().nullish() })

/** Emulators' window processes (packages/emulator/src/detect.ts): the scripts on them hold `adb:` locks, not the desktop's. */
export const EMULATOR = /^(HD-Player|dnplayer|MuMu|Nemu|Nox|MEmu)/i

const NEXT: Readonly<Record<Outcome, string>> = {
  done: '看画面的模型认为目标达到了：看最后的画面（或用 screen_capture 截图）确认，再告诉用户。',
  fail: '看画面的模型认为做不到：看最后的画面判断原因，换个做法，或告诉用户。',
  ask: '需要先决定或处理一件事：你能判断的就判断好再继续，涉及花钱、抽卡、删除的问用户。',
  timeout: '到时限了。看最后的画面：有进展就写清楚剩下要做的再调用一次；没有进展就换 screen_capture 加 screen_tap 一步步做。',
  'taken-over': '用户接手了：不要马上再操作，先告诉用户做到了哪里，等他说继续。',
  stopped: '先处理用户的新消息。',
  error: '按上面的原因处理；和模型有关的，请用户在「设置 → 模型 → 实时操作」里检查。',
}

/** The same when the agent got no picture (its model takes none): what the watching model reports is all there is. */
const NEXT_BLIND: Partial<Record<Outcome, string>> = {
  done: '看画面的模型认为目标达到了。你的模型不能看图片，最后的画面没有附上，也不用再截图：以 message 为准告诉用户，说明这是看画面的模型看到的。',
  fail: '看画面的模型认为做不到，原因在 message 里。你的模型不能看图片，不用再截图：按 message 换个做法，或告诉用户。',
  timeout: `到时限了。你的模型不能看图片，不用再截图：last_commands 看得出有进展就写清楚剩下要做的再调用一次 ${LIVE_TOOL}，没有就告诉用户做到了哪里。`,
}

export function liveTool(deps: LiveToolDeps): ToolDefinition {
  const approved = new Set<string>()
  return {
    name: LIVE_TOOL,
    description: `实时操作：把用户桌面上的一个窗口交给一直看着画面的模型，它看着连续的画面自己操作一段时间（点击、拖动、按键、按住移动、转视角），达到目标、到时限、做不了或用户接手时停下，返回结果和最后的画面。用在画面一直在动、一张张截图跟不上的时候：走到某个地方、点会移动的东西、跟着剧情点选、节奏不快的关卡。从看到画面到操作出去要晚 2–5 秒，所以要马上反应的（格挡、闪避、音游、躲弹幕）做不好，不要用。静止的界面、要看清文字再决定的，用 screen_capture 加 screen_tap，更准。会占用用户的鼠标键盘；用户动一下鼠标或切到别的窗口就会停。后台桌面里的窗口不行，模拟器窗口可以。用哪个模型在「设置 → 模型 → 实时操作」里选。`,
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '要做到什么，画面上看到什么算完成，用哪些键或按钮，不能做什么。写完整：看画面的模型看不到你们的对话，也不知道这个游戏的操作。例如：「让角色走到前面的蓝色传送点旁边，出现“F 传送”的提示就算完成。W 前进，A/D 左右，转视角用鼠标。不要按 F。」' },
        window: { type: 'string', description: '窗口标题里的一段文字（window_list 可查）。和 pid 填一个。' },
        pid: { type: 'integer', description: '按进程号找窗口（它和子进程里最大的那个可见窗口）。' },
        seconds: { type: 'integer', description: `最多操作多少秒，10–${MAX_SECONDS}，默认 ${DEFAULT_SECONDS}。长的事分几段，每段之间看看结果。` },
      },
      required: ['goal'],
      additionalProperties: false,
    },
    output: {
      schema: {},
      render: (_args, value): ContentBlock[] => {
        const { image, ...rest } = value as { image?: Record<string, unknown> }
        return [
          { type: 'text', text: JSON.stringify(rest, null, 1) },
          ...(image === undefined ? [] : [{ type: 'image', attachment: image } as unknown as ContentBlock]),
        ]
      },
    },
    // Compiling the helper the first time, and the model's last answer, on top of the control itself.
    timeoutMs: (MAX_SECONDS + 150) * 1000,
    isConcurrencySafe: () => false,
    presentCall: args => {
      const a = (args ?? {}) as { goal?: unknown; window?: unknown }
      return { card: 'generic', title: `实时操作${typeof a.window === 'string' ? `「${a.window}」` : ''}：${String(a.goal ?? '').split('\n')[0]!.slice(0, 80)}`, kind: 'other' }
    },
    execute: async (args, exec) => {
      const parsed = Args.safeParse(args)
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const a = parsed.data
      if (a.window == null && a.pid == null) throw new Error('要给 window（窗口标题里的一段文字）或 pid：先用 window_list 看有哪些窗口')
      const seconds = Math.max(10, Math.min(MAX_SECONDS, Math.round(a.seconds ?? DEFAULT_SECONDS)))
      const sessionId = (exec.agent?.session.id as string | undefined) ?? ''
      const active = deps.intervention(sessionId)
      if (active?.mode === 'diagnose') throw new Error('这次只做诊断，不能操作；把建议写进 intervention_done 的 summary')
      const model = await deps.modelName()
      const window = await deps.findWindow({ ...(a.window == null ? {} : { title: a.window }), ...(a.pid == null ? {} : { pid: a.pid }) })
      if (window.minimized) throw new Error(`窗口「${window.title}」最小化了：先用 window_focus 切回来`)

      const address = EMULATOR.test(window.process ?? '') ? await deps.emulator() : undefined
      // What an intervention was given is held by the run it paused.
      const keys = ['desktop', ...(address === undefined ? [] : [`adb:${address}`])].filter(key => active?.allowedKeys.has(key) !== true)
      const busy = () => { for (const key of keys) { const holder = deps.locks.held().get(key); if (holder !== undefined) throw new Error(`${key === 'desktop' ? '桌面' : '模拟器'}正被「${holder.label}」使用，现在不能操作；等它结束，或先用 script_stop 停止它`) } }
      busy()
      if (active === undefined && !approved.has(sessionId)) {
        const ok = await deps.approve(exec, `agent 想要实时操作窗口「${window.title}」：把它的连续画面发给模型 ${model}，由它直接点击、按键，最多 ${seconds} 秒；你动一下鼠标就会停。这一次对话里只问一次`)
        if (!ok) throw new Error('用户没有同意实时操作：这一轮不要再点击、输入或换别的办法操作屏幕，告诉用户想做什么、需要他做什么')
        approved.add(sessionId)
        busy()
      }
      const release = deps.locks.acquire(keys, { runId: `agent:${sessionId}`, label: 'agent 正在实时操作' })
      const input = deps.watchInput(exec)
      const stop = new AbortController()
      const stopped = () => stop.abort(exec.signal.reason)
      const newInput = () => stop.abort(new Error('用户发来了新消息，已经停下'))
      try {
        if (exec.signal.aborted) stopped()
        exec.signal.addEventListener('abort', stopped, { once: true })
        if (input.signal.aborted) newInput()
        input.signal.addEventListener('abort', newInput, { once: true })
        const flight = await deps.fly({ hwnd: window.hwnd, goal: a.goal, seconds, signal: stop.signal })
        exec.signal.throwIfAborted()
        const image = flight.still === undefined ? undefined : await deps.saveImage(exec, Buffer.from(flight.still, 'base64')).catch(() => undefined)
        return JSON.parse(JSON.stringify({
          outcome: flight.outcome, message: flight.text, window: window.title, model,
          seconds: flight.seconds, looks: flight.looks, actions: flight.actions, missed_clicks: flight.lost,
          ...(flight.delayMs === undefined ? {} : { delay_seconds: Math.round(flight.delayMs / 100) / 10 }),
          last_commands: flight.recent, tokens: flight.tokens, next: (image === undefined ? NEXT_BLIND[flight.outcome] : undefined) ?? NEXT[flight.outcome],
          ...(image === undefined ? {} : { image }),
        })) as never
      } finally {
        exec.signal.removeEventListener('abort', stopped)
        input.signal.removeEventListener('abort', newInput)
        input.dispose()
        release()
      }
    },
  }
}
