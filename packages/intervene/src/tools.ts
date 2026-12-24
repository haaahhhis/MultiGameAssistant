/**
 * The screen tools (our own protocol, any image-capable model can use them):
 * look with `screen_capture`, act with tap / swipe /
 * scroll / key / type in that screenshot's coordinates.
 *
 * Acting needs the screen's lock: an intervention may act on the screen of
 * the run it paused; anywhere else the screen must be free, and the agent
 * asks the user once per session before it first acts. Looking needs no lock.
 *
 * An action on one window of the person's own desktop (`target=window`) is
 * given to that window in the background: their pointer, keyboard and front
 * window stay theirs. A program that does not notice it (it reads the pointer
 * or the keys itself) needs `real_input`, which uses the real ones.
 *
 * Before an agent starts using the person's own mouse and keyboard (its first
 * action there, or the first after a while), the desktop is cleared the way
 * Win+D does: every window minimized but the one it works in, so nothing
 * covers what it looks for and the person sees what it does. A click on the
 * whole desktop or a monitor then waits for a new screenshot (the picture
 * changed); a window's own coordinates still hold, so its action goes on.
 * Not in an intervention: the paused run's windows stay as they are.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { existsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BackdeskBridge, Holder } from '@adg/runner'
import { z } from 'zod'
import { coveredShare } from './hidden.ts'
import type { Interventions } from './interventions.ts'
import { inBackground, monitorOf, type Desk, type Frame, type Screens, type TargetKind } from './screens.ts'

/** Acting on the person's desktop again after this long clears it again: they may have used the computer in between. */
export const CLEAR_AGAIN_MS = 10 * 60_000
/** The targets on the person's own desktop. */
const MAIN_DESK: ReadonlySet<TargetKind> = new Set(['desktop', 'monitor', 'window'])

/**
 * Why screen_capture refuses a model that cannot take images. An agent that went on another way (a
 * PowerShell screen grab) got the person's own screen, not the background desktop in its other Windows
 * session, and reported that as done: so it says not to, and what to say instead.
 */
export function cannotSee(model: string): string {
  return `当前模型 ${model} 不能看图片，截不了图。不要换别的办法截图（PowerShell、截屏程序、读屏幕像素都不行）：那样截到的是用户自己的屏幕，不是要看的画面（后台桌面在另一个 Windows 会话里，别处截不到），也看不出画面上有什么。在回复里说明：要看画面，得换一个能看图的模型（例如 Claude、GPT-4o、Gemini）；日志、窗口列表（window_list）、状态能确认的事照常做。`
}

export interface ScreenToolDeps {
  readonly screens: Screens
  readonly interventions: Interventions
  readonly locks: { held(): ReadonlyMap<string, Holder>; acquire(keys: readonly string[], holder: Holder): () => void }
  /** Store a PNG for the model. @returns the attachment reference to put in an image block. */
  readonly saveImage: (png: Buffer) => Promise<Record<string, unknown>>
  /** @throws Error when the session's model cannot take images. */
  /** @throws Error (cannotSee's words) when the agent's model cannot take images. */
  readonly checkVision: (exec: ToolRunContext) => Promise<void>
  /** Ask the user once for this session. @returns whether they allowed it. */
  readonly approve: (exec: ToolRunContext, reason: string) => Promise<boolean>
  /** Send a screenshot to the person whose chat this session is. @returns false when it is not a chat conversation. */
  readonly sendToSession: (sessionId: string, title: string, png: Buffer) => Promise<boolean>
  /** The background desktop (@adg/backdesk), when loaded. */
  readonly backdesk?: () => BackdeskBridge | undefined
}

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
  return parsed.data
}

const TARGET: JsonSchemaNode = {
  type: 'string', enum: ['emulator', 'desktop', 'monitor', 'window', 'background', 'background_window'],
  description: 'emulator：模拟器（ADB，不占用鼠标）；desktop：整个桌面（所有屏幕拼在一起）；monitor：一块屏幕；window：某个窗口（点击、输入直接发给这个窗口，在后台进行，不占用用户的鼠标键盘，窗口被挡住也可以）；background：后台桌面（在后台桌面运行的脚本和它的游戏在这里，操作它不占用用户的鼠标键盘）；background_window：后台桌面里的某个窗口。点击、输入前要先用 screen_capture 截过这个目标。',
}
const REAL_INPUT: JsonSchemaNode = {
  type: 'boolean',
  description: '只用于 target=window，默认 false（后台操作）。后台操作后再截图，画面一直没有反应，说明这个程序只认真的鼠标键盘（不少 3D 游戏这样），才设为 true：会把窗口切到最前，占用用户的鼠标键盘。',
}
const Real = z.boolean().nullish()
const Target = z.enum(['emulator', 'desktop', 'monitor', 'window', 'background', 'background_window'])

/**
 * Whether a session may act on a screen now, the person's leave aside.
 * @returns true when its intervention holds that screen already, so there is no lock to take.
 * @throws Error for the agent: it only diagnoses, or something else is using the screen.
 */
export function mayAct(deps: Pick<ScreenToolDeps, 'interventions' | 'locks'>, sessionId: string, frame: Pick<Frame, 'label' | 'lockKey'>): boolean {
  const active = deps.interventions.forSession(sessionId)
  if (active?.mode === 'diagnose') throw new Error('这次只做诊断，不能点击或输入；把建议写进 intervention_done 的 summary')
  if (active !== undefined && active.allowedKeys.has(frame.lockKey)) return true
  const holder = deps.locks.held().get(frame.lockKey)
  if (holder !== undefined) throw new Error(`${frame.label}正被「${holder.label}」使用，现在不能操作；等它结束，或先用 script_stop 停止它`)
  return false
}

/** Take a screen for one action. @returns its release. */
export function hold(deps: Pick<ScreenToolDeps, 'locks'>, sessionId: string, key: string): () => void {
  return deps.locks.acquire([key], { runId: `agent:${sessionId}`, label: 'agent 正在操作' })
}

export function screenTools(deps: ScreenToolDeps): ToolDefinition[] {
  /** session → target → the latest screenshot's frame. */
  const frames = new Map<string, Map<TargetKind, Frame>>()
  const approved = new Set<string>()
  const sessionOf = (exec: ToolRunContext) => exec.agent?.session.id as string | undefined

  const frameFor = (exec: ToolRunContext, target: TargetKind): Frame => {
    const frame = frames.get(sessionOf(exec) ?? '')?.get(target)
    if (frame === undefined) throw new Error(`先用 screen_capture（target=${target}）截一张图，坐标按那张图来`)
    return frame
  }

  /** May this session act on the frame's screen now? @returns the release of the short lock taken for the action. */
  const permit = async (exec: ToolRunContext, frame: Frame): Promise<() => void> => {
    const sessionId = sessionOf(exec) ?? ''
    if (mayAct(deps, sessionId, frame)) return () => {}
    if (deps.interventions.forSession(sessionId) === undefined && !approved.has(sessionId)) {
      const ok = await deps.approve(exec, `agent 想要操作${frame.label}（点击、按键、输入），这一次对话里只问一次`)
      if (!ok) throw new Error('用户没有同意操作屏幕：这一轮不要再点击、输入或换别的办法操作屏幕，告诉用户想做什么、需要他做什么')
      approved.add(sessionId)
    }
    return hold(deps, sessionId, frame.lockKey)
  }

  /** session → when it last acted on the person's own desktop. */
  const actedAt = new Map<string, number>()

  /**
   * Clear the person's desktop as Win+D does (all but `keep`) when this session starts working on it: its
   * first action there, or the first in CLEAR_AGAIN_MS. Never in an intervention, never on another desk.
   * @returns the windows minimized; undefined when it was not cleared. Never throws.
   */
  const clearFirst = async (exec: ToolRunContext, target: TargetKind, keep?: number): Promise<string[] | undefined> => {
    if (!MAIN_DESK.has(target)) return undefined
    const sessionId = sessionOf(exec) ?? ''
    if (deps.interventions.forSession(sessionId) !== undefined) return undefined
    const last = actedAt.get(sessionId)
    actedAt.set(sessionId, Date.now())
    if (last !== undefined && Date.now() - last < CLEAR_AGAIN_MS) return undefined
    return deps.screens.clearDesk(keep).catch(() => undefined)
  }

  const act = async (exec: ToolRunContext, target: TargetKind, real: boolean | null | undefined, work: (frame: Frame, real: boolean) => Promise<void>, settleMs = 600) => {
    const frame = frameFor(exec, target)
    const release = await permit(exec, frame)
    const behind = inBackground(frame, real === true)
    try {
      // Given to the window itself, an action needs nothing out of its way.
      const cleared = behind ? undefined : await clearFirst(exec, target, frame.hwnd)
      // The whole desktop or a monitor looks different now: its screenshot's coordinates no longer point where they did.
      if (cleared !== undefined && cleared.length > 0 && target !== 'window') {
        return {
          ok: false, done: false, cleared_desktop: cleared.slice(0, 20),
          next: '开始操作你的桌面前，已经像 Win+D 一样把窗口都最小化了（上面这些），画面变了，所以这一步没有执行：先用 screen_capture 重新截图，再按新图的坐标操作；要用的窗口用 window_focus 切回来',
        }
      }
      await work(frame, real === true)
      if (cleared !== undefined && cleared.length > 0) {
        await new Promise(resolve => setTimeout(resolve, settleMs))
        return { ok: true, cleared_desktop: cleared.slice(0, 20), next: `开始操作前已经像 Win+D 一样把其他窗口都最小化了，只留下${frame.label}；用 screen_capture 再截一张图确认结果` }
      }
    } finally {
      release()
    }
    await new Promise(resolve => setTimeout(resolve, settleMs))
    if (behind) return { ok: true, background: true, next: '用 screen_capture 再截一张图确认结果；画面没有反应，说明这个程序不认后台操作，再做一次并设 real_input=true（会占用用户的鼠标键盘）' }
    return { ok: true, next: '用 screen_capture 再截一张图确认结果' }
  }

  const tool = (spec: {
    name: string; description: string; properties: Record<string, JsonSchemaNode>; required?: string[]; readOnly?: boolean; timeoutMs?: number
    title(a: Record<string, unknown>): string; execute(args: unknown, exec: ToolRunContext): Promise<unknown>; render?: ToolDefinition['output']['render']
  }): ToolDefinition => ({
    name: spec.name,
    description: spec.description,
    parameters: { type: 'object', properties: spec.properties, ...(spec.required === undefined ? {} : { required: spec.required }), additionalProperties: false },
    output: { schema: {}, render: spec.render ?? ((_args, value): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value, null, 1) }]) },
    timeoutMs: spec.timeoutMs ?? 60_000,
    isConcurrencySafe: () => spec.readOnly === true,
    execute: async (args, exec) => JSON.parse(JSON.stringify(await spec.execute(args, exec) ?? null)) as never,
    presentCall: args => ({ card: 'generic', title: spec.title((args ?? {}) as Record<string, unknown>), kind: spec.readOnly === true ? 'read' : 'other' }),
  })

  return [
    tool({
      name: 'screen_capture',
      description: '截图看看屏幕：模拟器画面（ADB）、某个窗口（就算被挡住也能截）、一块屏幕、或整个桌面；在后台桌面运行的脚本截后台桌面（background / background_window）。看游戏或脚本时优先截它的窗口（window 或 background_window，按标题或 pid），其次它所在的那块屏幕（monitor），整个桌面最后：多屏时整个桌面很宽，细节看不清。日志、配置、进程或命令能确认的事不用截图；只有画面上才看得到时再用。返回图片和它的像素大小；之后的点击、滑动都用这张图的坐标。用户说「截个图看看」时，send_to_user 设为 true，图片会直接发给他（例如在飞书里）。',
      properties: {
        target: TARGET,
        window: { type: 'string', description: 'target=window / background_window：窗口标题里的一段文字（window_list 可查）；target=monitor：截这个窗口所在的那块屏幕。' },
        pid: { type: 'integer', description: '按进程号找窗口（它和子进程里最大的那个可见窗口），代替 window 标题；target=window、background_window 或 monitor 时可用。' },
        monitor: { type: 'integer', description: 'target=monitor：第几块屏幕（从左往右数，从 1 开始；window_list 里有）。不填且没给 window / pid 时截主屏。' },
        send_to_user: { type: 'boolean', description: '把截图也发给用户。' },
      },
      required: ['target'],
      readOnly: true,
      title: a => `截图：${String(a['target'] ?? '')}${typeof a['window'] === 'string' ? `「${a['window']}」` : ''}${typeof a['pid'] === 'number' ? ` 进程 ${a['pid']}` : ''}${typeof a['monitor'] === 'number' ? ` 第 ${a['monitor']} 块屏幕` : ''}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, window: z.string().nullish(), pid: z.number().int().positive().nullish(), monitor: z.number().int().min(1).max(16).nullish(), send_to_user: z.boolean().nullish() }), args)
        await deps.checkVision(exec)
        const shot = await deps.screens.capture(a.target, { window: a.window ?? undefined, pid: a.pid ?? undefined, monitor: a.monitor ?? undefined, signal: exec.signal })
        const sessionId = sessionOf(exec) ?? ''
        let byTarget = frames.get(sessionId)
        if (byTarget === undefined) frames.set(sessionId, byTarget = new Map())
        byTarget.set(a.target, shot.frame)
        deps.interventions.rememberShot(sessionId, shot.png)
        const image = await deps.saveImage(shot.png)
        const sent = a.send_to_user !== true ? undefined : await deps.sendToSession(sessionId, shot.frame.label, shot.png).then(
          ok => ok ? '已发给用户' : '没能发给用户：这个对话不在聊天渠道（如飞书）里，截图只在界面里显示',
          error => `没能发给用户：${error instanceof Error ? error.message : String(error)}`)
        return {
          target: a.target, label: shot.frame.label, width: shot.frame.width, height: shot.frame.height, image,
          note: `坐标以这张 ${shot.frame.width}×${shot.frame.height} 的图为准（左上角是 0,0）`,
          ...(sent === undefined ? {} : { sent_to_user: sent }),
        }
      },
      render: (_args, value): ContentBlock[] => {
        const v = value as { label: string; width: number; height: number; note: string; image: Record<string, unknown>; sent_to_user?: string }
        return [
          // The UI shows this image under the tool call; a Markdown image in the reply would point nowhere.
          { type: 'text', text: `${v.label}：${v.note}${v.sent_to_user === undefined ? '' : `；${v.sent_to_user}`}。截图已显示在界面上，回复里不要用 Markdown 插入图片。` },
          { type: 'image', attachment: v.image } as unknown as ContentBlock,
        ]
      },
    }),
    tool({
      name: 'screen_tap',
      description: '在最近一次截图的坐标 (x, y) 处点击（模拟器是点按，桌面是鼠标点击）。点完会等一下，再截图确认。能用 target=window 就用它：在后台点，不占用用户的鼠标。target=desktop、monitor 或 real_input=true 用的是用户真的鼠标，开始用时（这个对话第一次，或隔了 10 分钟以上）会先像 Win+D 一样把窗口都最小化（target=window 时留下这个窗口）：整个桌面或一块屏幕的那一步不执行，按返回的提示重新截图再点。',
      properties: {
        target: TARGET,
        x: { type: 'number', description: '截图里的横坐标（像素）。' },
        y: { type: 'number', description: '截图里的纵坐标（像素）。' },
        button: { type: 'string', enum: ['left', 'right'], description: '桌面：鼠标键，默认 left。' },
        double: { type: 'boolean', description: '双击。' },
        real_input: REAL_INPUT,
      },
      required: ['target', 'x', 'y'],
      title: a => `点击 ${String(a['x'])}, ${String(a['y'])}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, x: z.number(), y: z.number(), button: z.enum(['left', 'right']).nullish(), double: z.boolean().nullish(), real_input: Real }), args)
        return act(exec, a.target, a.real_input, (frame, real) => deps.screens.tap(frame, a.x, a.y, { button: a.button ?? 'left', double: a.double === true, real }))
      },
    }),
    tool({
      name: 'screen_swipe',
      description: '从 (x1, y1) 滑到 (x2, y2)（模拟器是手指滑动，桌面是按住鼠标拖动），坐标用最近一次截图的。',
      properties: {
        target: TARGET,
        x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
        duration_ms: { type: 'integer', description: '用时（毫秒），默认 400。' },
        real_input: REAL_INPUT,
      },
      required: ['target', 'x1', 'y1', 'x2', 'y2'],
      title: () => '滑动',
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), duration_ms: z.number().int().nullish(), real_input: Real }), args)
        return act(exec, a.target, a.real_input, (frame, real) => deps.screens.swipe(frame, a.x1, a.y1, a.x2, a.y2, a.duration_ms ?? 400, real))
      },
    }),
    tool({
      name: 'screen_scroll',
      description: '在 (x, y) 处滚动：amount 正数往下、负数往上，单位是滚轮的一格。',
      properties: { target: TARGET, x: { type: 'number' }, y: { type: 'number' }, amount: { type: 'integer', description: '格数，例如 3 或 -3。' }, real_input: REAL_INPUT },
      required: ['target', 'x', 'y', 'amount'],
      title: a => `滚动 ${String(a['amount'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, x: z.number(), y: z.number(), amount: z.number().int(), real_input: Real }), args)
        // Wheel notches: positive = down the page, which is a negative wheel delta.
        return act(exec, a.target, a.real_input, (frame, real) => deps.screens.scroll(frame, a.x, a.y, -a.amount, real))
      },
    }),
    tool({
      name: 'screen_key',
      description: '按键。桌面：enter、esc、tab、space、backspace、delete、方向键、f1–f12、字母数字，组合键用 +，例如 ctrl+a、alt+f4。模拟器：back、home、enter、esc、tab、方向键、menu、recent。',
      properties: { target: TARGET, key: { type: 'string', description: '按键，例如 enter、esc、ctrl+a、back。' }, real_input: REAL_INPUT },
      required: ['target', 'key'],
      title: a => `按键 ${String(a['key'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, key: z.string().min(1).max(40), real_input: Real }), args)
        return act(exec, a.target, a.real_input, (frame, real) => deps.screens.key(frame, a.key, real))
      },
    }),
    tool({
      name: 'screen_type',
      description: '在当前输入框里输入文字（先点一下输入框）。桌面支持中文；模拟器只能输入英文、数字和符号。不要输入密码。',
      properties: { target: TARGET, text: { type: 'string', description: '要输入的文字。' }, real_input: REAL_INPUT },
      required: ['target', 'text'],
      title: () => '输入文字',
      execute: async (args, exec) => {
        const a = parse(z.object({ target: Target, text: z.string().max(2000), real_input: Real }), args)
        return act(exec, a.target, a.real_input, (frame, real) => deps.screens.type(frame, a.text, real))
      },
    }),
    tool({
      name: 'window_list',
      description: '列出桌面上可见的窗口（从最上面的开始：标题、进程和进程号、位置大小、在第几块屏幕、是不是对话框、有没有被挡住）和各块屏幕，用来找游戏或脚本的窗口和被挡住的报错框。要操作其中一个窗口：游戏画面用 screen_tap 等（target=window，在后台进行，不占用用户的鼠标键盘，被挡住也可以），有按钮、输入框的普通程序用 cua（有这个工具时）。在后台桌面运行的脚本，background 设为 true 列后台桌面里的窗口。',
      properties: {
        filter: { type: 'string', description: '只看标题或进程名里含这段文字的。' },
        background: { type: 'boolean', description: '列后台桌面（Windows 子会话）里的窗口，而不是用户桌面上的。' },
      },
      readOnly: true,
      title: () => '查看窗口',
      execute: async args => {
        const a = parse(z.object({ filter: z.string().nullish(), background: z.boolean().nullish() }), args)
        const want = (a.filter ?? '').toLowerCase()
        const desk: Desk = a.background === true ? 'back' : 'main'
        const all = await deps.screens.windows(desk)
        const monitors = await deps.screens.monitors(desk).catch(() => [])
        const listed = all.flatMap((w, i) => want === '' || w.title.toLowerCase().includes(want) || (w.process ?? '').toLowerCase().includes(want)
          ? [{ title: w.title, process: w.process, pid: w.pid, x: w.x, y: w.y, width: w.width, height: w.height, ...(monitors.length > 1 && !w.minimized ? { monitor: monitorOf(w, monitors) } : {}), minimized: w.minimized, dialog: w.dialog === true, covered: !w.minimized && coveredShare(w, all.slice(0, i)) >= 0.25 }]
          : [])
        return { windows: listed.slice(0, 40), monitors: monitors.map((m, i) => ({ monitor: i + 1, x: m.x, y: m.y, width: m.width, height: m.height, primary: m.primary })) }
      },
    }),
    tool({
      name: 'window_focus',
      description: '把一个窗口切到最前面，会占用用户的桌面：只有要用整个桌面（target=desktop、monitor）操作它时才需要；截图、后台操作（target=window）不用先切。需要桌面可以操作。后台桌面里的窗口 background 设为 true。',
      properties: {
        title: { type: 'string', description: '窗口标题里的一段文字。' },
        background: { type: 'boolean', description: '后台桌面（Windows 子会话）里的窗口。' },
      },
      required: ['title'],
      title: a => `切换窗口：${String(a['title'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ title: z.string().min(1), background: z.boolean().nullish() }), args)
        const back = a.background === true
        const frame: Frame = back
          ? { target: 'background', label: '后台桌面', lockKey: 'backdesk', originX: 0, originY: 0, scale: 1, width: 1, height: 1 }
          : { target: 'desktop', label: '桌面', lockKey: 'desktop', originX: 0, originY: 0, scale: 1, width: 1, height: 1 }
        const release = await permit(exec, frame)
        try {
          // Starting to work on the person's desktop: everything else out of the way first (Win+D), this window kept.
          const cleared = back ? undefined : await clearFirst(exec, 'window', (await deps.screens.findWindow(a.title)).hwnd)
          const found = await deps.screens.focus(a.title, back ? 'back' : 'main')
          return { ok: true, window: found.title, ...(cleared === undefined || cleared.length === 0 ? {} : { cleared_desktop: cleared.slice(0, 20) }) }
        } finally {
          release()
        }
      },
    }),
    tool({
      name: 'intervention_done',
      description: '处理脚本异常时最后调用（只在「干预助手」会话里）：resolved = 已经恢复，脚本继续；retry = 需要重新运行这个任务（例如更新了脚本、游戏重启了）；give-up = 处理不了，交给用户。summary 写清楚原因、做了什么、用户需要做什么。',
      properties: {
        result: { type: 'string', enum: ['resolved', 'retry', 'give-up'] },
        summary: { type: 'string', description: '一两句话的说明。' },
      },
      required: ['result', 'summary'],
      title: a => `处理结论：${String(a['result'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ result: z.enum(['resolved', 'retry', 'give-up']), summary: z.string().min(1).max(2000) }), args)
        return { ok: true, message: await deps.interventions.done(sessionOf(exec), a.result, a.summary) }
      },
    }),
    tool({
      name: 'background_desktop_status',
      description: '后台桌面（Windows 子会话）的状态：开没开、登没登录、会话号、分辨率，以及里面开着的窗口。后台桌面里的程序不占用用户的鼠标键盘：设成「在后台桌面运行」的脚本连同游戏在这里运行；也可以用 background_program_start 在这里打开程序。看窗口用 window_list（background=true），截图用 screen_capture（target=background 或 background_window）。',
      properties: {},
      readOnly: true,
      title: () => '查看后台桌面',
      execute: async () => {
        const desk = deps.backdesk?.()
        if (desk === undefined) return { available: false, why: '后台桌面没有加载（只有 Windows 有）' }
        const status = await desk.status()
        const windows = desk.ready ? (await deps.screens.windows('back').catch(() => [])).filter(w => !w.minimized || w.title !== '').slice(0, 20).map(w => ({ title: w.title, process: w.process, pid: w.pid, minimized: w.minimized })) : []
        return {
          available: status.state !== 'unsupported',
          state: status.state,
          text: status.text,
          ...(status.session === undefined ? {} : { session: status.session }),
          size: `${status.settings.width}x${status.settings.height}`,
          signed_in: desk.ready,
          ...(desk.ready ? { windows } : { note: status.state === 'off' ? '用户还没开启后台桌面：请他在「设置 → 后台桌面」点「开启后台桌面」' : 'background_program_start 会先登录（没保存密码时要用户在弹出的窗口里输入）' }),
        }
      },
    }),
    tool({
      name: 'background_program_start',
      description: '在后台桌面（Windows 子会话）里打开一个程序（游戏、启动器、脚本的界面），不占用用户的鼠标键盘；没登录时先登录。程序自己运行，不等它结束，返回进程号。之后用 window_list（background=true）看它的窗口、screen_capture（target=background）截图、background_window 目标点击输入。跑脚本的任务不要用它：用 script_run（脚本设成「在后台桌面运行」时会自动在这里运行，用 script_launch_set 切换）。',
      properties: {
        path: { type: 'string', description: '程序的完整路径（.exe），例如 E:\\Games\\March7thAssistant\\March7th Assistant.exe。' },
        arguments: { type: 'string', description: '命令行参数，照在命令行里写的样子（可选）。' },
        working_dir: { type: 'string', description: '工作目录（可选，默认是程序所在的文件夹）。' },
      },
      required: ['path'],
      timeoutMs: 240_000,
      title: a => `在后台桌面打开：${String(a['path'] ?? '')}`,
      execute: async (args, exec) => {
        const a = parse(z.object({ path: z.string().min(1), arguments: z.string().nullish(), working_dir: z.string().nullish() }), args)
        const desk = deps.backdesk?.()
        if (desk === undefined) throw new Error('后台桌面没有加载（只有 Windows 有）')
        if (!existsSync(a.path) || !statSync(a.path).isFile()) throw new Error(`找不到程序：${a.path}`)
        const cwd = a.working_dir ?? dirname(a.path)
        if (!existsSync(cwd)) throw new Error(`找不到工作目录：${cwd}`)
        const steps: string[] = []
        const { session } = await desk.prepare({ signal: exec.signal ?? AbortSignal.timeout(240_000), onStatus: text => steps.push(text) })
        const pid = await desk.startProgram(a.path, { ...(a.arguments == null ? {} : { args: a.arguments }), cwd })
        return { pid, session, ...(steps.length === 0 ? {} : { steps }), next: '过几秒用 window_list（background=true）看它的窗口出来没有，再用 screen_capture（target=background）截图确认' }
      },
    }),
    tool({
      name: 'background_program_stop',
      description: '结束后台桌面里的一个程序（连同它开的子进程），用 background_program_start 返回的进程号或 window_list（background=true）里的 pid。只能结束后台桌面里的程序；正在运行的脚本任务用 script_stop。',
      properties: {
        pid: { type: 'number', description: '进程号。' },
        force: { type: 'boolean', description: '直接强制结束（默认先请它退出）。' },
      },
      required: ['pid'],
      title: a => `结束后台桌面里的程序：${String(a['pid'] ?? '')}`,
      execute: async args => {
        const a = parse(z.object({ pid: z.number().int().positive(), force: z.boolean().nullish() }), args)
        const desk = deps.backdesk?.()
        if (desk === undefined || !desk.ready) throw new Error('后台桌面没有在运行')
        const there = await desk.call<Array<{ pid: number; name: string }> | null>('processes', {})
        const found = (there ?? []).find(p => p.pid === a.pid)
        if (found === undefined) throw new Error(`后台桌面里没有进程 ${a.pid}`)
        const code = await desk.call<number>('kill', { pid: a.pid, force: a.force === true }, 20_000)
        if (code === 0) return { stopped: a.pid, process: found.name }
        return { stopped: false, pid: a.pid, process: found.name, note: a.force === true ? `没能结束（taskkill 退出码 ${code}）` : '它没有退出（可能在问要不要保存）：截图看看，或者 force=true 强制结束' }
      },
    }),
  ]
}
