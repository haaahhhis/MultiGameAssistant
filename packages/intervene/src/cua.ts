/**
 * dsh's computer use (`cua`, dsh-cua) under the app's rules. dsh gives its agents a way to operate
 * Windows programs by their controls, in the background; what it does not know is who holds the
 * desktop here, what 设置 → 权限 says, and that the app's hands-on work is done by sub-agents, which
 * dsh lets ask the person nothing. So every `cua` operation of the app's agents passes here:
 *
 * - looking (READS) is free; the rest acts, and follows what `screen_tap` follows: an intervention
 *   that only diagnoses acts on nothing, and nobody acts while a script or 实时操作 holds the desktop;
 * - `getApp` needs the person's consent to a program, which dsh asks for in the conversation the
 *   sub-agent works for. The app asks instead, the way it asks everything (a card in that
 *   conversation, 飞书 or QQ, or no question where the area is set to 允许), without dsh's half-minute
 *   limit, and answers dsh with it. dsh keeps the consent for that conversation.
 */
import type { UserQuestionError } from '@deepseek-ai/dsh-user-questions'

/** dsh's tool; `cua_run_code` and `run_code` programs call it, one call per operation. */
export const CUA = 'cua'
const APP_ACCESS = 'cua-app-access'
const FIRST_USE = 'cua-first-use'
/** What changes nothing on the desktop (dsh-cua's protocol). Anything else, newer operations too, acts. */
const READS: ReadonlySet<string> = new Set(['getCapabilities', 'listApps', 'findApps', 'listWindows', 'getState', 'listActions', 'getActionSchema', 'screenshot'])
const DESKTOP = 'desktop'
const LABEL = '桌面'

/** What an operation does, for the person asked about it. */
const WORDS: Readonly<Record<string, string>> = {
  getApp: '打开并操作', launchApp: '再打开一个', activate: '把窗口切到最前面：', show: '恢复窗口：', click: '点击', invoke: '点击控件：', performAction: '操作控件：',
  setValue: '填写', selectText: '选中文字：', typeText: '输入文字：', paste: '粘贴（会改掉剪贴板）：', pressKey: '按键：', sendKeyEvent: '按键：', scroll: '滚动', drag: '拖动', mouseMove: '移动鼠标：', toggleMouse: '按住或松开鼠标：',
}

export interface CuaCall {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: { readonly session: { readonly id: string } }
  readonly definition?: { execute(args: never, exec: never): Promise<unknown> }
}

export interface CuaQuestion {
  readonly id: string
  readonly intent?: { readonly kind: string; readonly approve: string; readonly subject?: { readonly name: string } }
}

export interface CuaDeps<Exec extends CuaCall> {
  /** The refusals of `screen_tap`. @returns whether the session holds this screen already. @throws Error the agent reads. */
  mayAct(sessionId: string, frame: { readonly label: string; readonly lockKey: string }): boolean
  /** Take the desktop for one operation. @returns its release. */
  hold(sessionId: string, key: string): () => void
  /** 设置 → 权限: refuses, or asks where the area is set to ask every time. */
  guard(exec: Exec, what: string): Promise<void>
  approve(exec: Exec, reason: string): Promise<boolean>
  /** The agent whose conversation this one works for (dsh keeps a consent there); undefined when it is gone. */
  rootOf(agent: NonNullable<Exec['agent']>): NonNullable<Exec['agent']> | undefined
  /** dsh's own error for a question nobody answers: its caller goes on without one. */
  unanswered(): UserQuestionError
}

interface Consent {
  /** The program dsh asks about, once it asked. */
  app?: string
  allowed: boolean
}

const MAX_NAMES = 200

export class ComputerUse<Exec extends CuaCall> {
  readonly #deps: CuaDeps<Exec>
  /** Conversation → the consent being settled there. */
  readonly #settling = new Map<string, Consent>()
  /** Conversation → its last `getApp`: one consent at a time, so an answer is the right program's. */
  readonly #turns = new Map<string, Promise<unknown>>()
  /** Session and app handle → the program's name. */
  readonly #names = new Map<string, string>()
  /** The last operation on the desktop: they take turns, so calls made at once do not refuse each other. */
  #last: Promise<void> = Promise.resolve()
  /** One of them holds the desktop now (nothing else can then). */
  #acting = false

  constructor(deps: CuaDeps<Exec>) {
    this.#deps = deps
  }

  /** Run one `cua` call of an agent of the app; `next` dispatches it. @throws Error the agent reads. */
  async run<T>(exec: Exec, next: () => Promise<T>): Promise<T> {
    const { method, params } = (exec.arguments ?? {}) as { method?: unknown; params?: Record<string, unknown> }
    const sessionId = exec.agent?.session.id
    if (sessionId === undefined || typeof method !== 'string' || READS.has(method)) return next()
    const handle = typeof params?.['appHandle'] === 'string' ? params['appHandle'] : undefined
    const target = method === 'getApp' ? params?.['selector'] : handle === undefined ? undefined : this.#names.get(`${sessionId} ${handle}`)
    // Before the person is asked anything; #onDesktop looks again when its turn comes.
    if (!this.#acting) this.#deps.mayAct(sessionId, { label: LABEL, lockKey: DESKTOP })
    await this.#deps.guard(exec, `agent 想要${WORDS[method] ?? `操作（${method}）`}${typeof target === 'string' ? `「${target.slice(0, 200)}」` : '一个程序'}`)
    if (method === 'getApp') await this.#consent(exec, sessionId)
    const result = await this.#onDesktop(sessionId, next)
    if (method === 'getApp') this.#name(sessionId, (result as { value?: { appHandle?: unknown; name?: unknown } } | undefined)?.value)
    return result
  }

  /**
   * dsh asks the person something about computer use in one of the app's conversations.
   * @returns the answer; undefined when the question is not one settled here.
   * @throws UserQuestionError when it goes without an answer.
   */
  answer(sessionId: string, questions: readonly CuaQuestion[]): { answers: { id: string; selected: string[] }[] } | undefined {
    const question = questions[0]
    // What dsh's notice says, the app's own card says about each program.
    if (question?.id === FIRST_USE) throw this.#deps.unanswered()
    if (question?.id !== APP_ACCESS || question.intent?.kind !== 'approval') return undefined
    const consent = this.#settling.get(sessionId)
    if (consent === undefined) return undefined
    consent.app = question.intent.subject?.name ?? '一个程序'
    if (!consent.allowed) throw this.#deps.unanswered()
    return { answers: [{ id: question.id, selected: [question.intent.approve] }] }
  }

  /** Have dsh hold the person's consent to the program `exec` selects, asking them where it has none yet. */
  async #consent(exec: Exec, sessionId: string): Promise<void> {
    const root = this.#deps.rootOf(exec.agent!)
    const { definition } = exec
    if (root === undefined || definition === undefined) return
    const conversation = root.session.id
    const settle = async () => {
      const consent: Consent = { allowed: false }
      this.#settling.set(conversation, consent)
      try {
        // Selected as the conversation's own agent, whom dsh lets ask. The first time only tells what it would ask.
        const select = () => definition.execute(exec.arguments as never, { ...exec, agent: root } as never)
        await select().catch(() => undefined)
        // Nothing asked: consented to before, refused for good in dsh, or no such program. The call itself says which.
        if (consent.app === undefined) return
        const allowed = await this.#deps.approve(exec, `agent 想要操作电脑上的「${consent.app}」：没打开时先打开它，读取它的窗口内容、截图，在里面点击和输入（在后台进行，不占用你的鼠标键盘；只有滚动时会短暂用到你的鼠标，粘贴会改掉剪贴板）。同意后，这个对话里再操作它不会再问`)
        if (!allowed) throw new Error(`用户没有同意操作「${consent.app}」：这一轮不要再试，也不要换别的办法操作它，告诉用户想做什么、需要他做什么`)
        consent.allowed = true
        await this.#onDesktop(sessionId, select)
      } finally {
        this.#settling.delete(conversation)
      }
    }
    const turn = (this.#turns.get(conversation) ?? Promise.resolve()).then(settle, settle)
    this.#turns.set(conversation, turn)
    try {
      await turn
    } finally {
      if (this.#turns.get(conversation) === turn) this.#turns.delete(conversation)
    }
  }

  async #onDesktop<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const before = this.#last
    let done!: () => void
    this.#last = new Promise(resolve => { done = resolve })
    await before
    try {
      // Something may have taken the desktop while the person was deciding, or while this waited its turn.
      const release = this.#deps.mayAct(sessionId, { label: LABEL, lockKey: DESKTOP }) ? () => {} : this.#deps.hold(sessionId, DESKTOP)
      this.#acting = true
      try {
        return await work()
      } finally {
        this.#acting = false
        release()
      }
    } finally {
      done()
    }
  }

  #name(sessionId: string, app: { appHandle?: unknown; name?: unknown } | undefined): void {
    if (typeof app?.appHandle !== 'string' || typeof app.name !== 'string') return
    this.#names.set(`${sessionId} ${app.appHandle}`, app.name)
    while (this.#names.size > MAX_NAMES) this.#names.delete(this.#names.keys().next().value!)
  }
}

/** Beside dsh's own instructions for `cua`, which say how to call it: when to. */
export const CUA_PROMPT = `# 操作电脑上的程序（cua）
cua 按控件操作 Windows 程序。读窗口、点按钮（invoke、click）、填输入框（setValue、typeText）、按键在后台进行，不占用用户的鼠标键盘；scroll 用的是用户真的鼠标，paste 会改掉用户的剪贴板，有别的办法就不用。第一次用之前先读 computer-use 技能。
- 适合：脚本自己的界面、启动器、安装程序、设置窗口这类有按钮、文字、输入框的普通程序。读这类窗口也直接用它，得到的是文字：不先截图，也不用 PowerShell 自己写 UI Automation、窗口消息去读去点（那样绕过了用户的同意）。
- 不适合：游戏画面和模拟器（画面里没有控件）。它们用 screen_capture 看、screen_tap 等操作，对着一个窗口（target=window）也是在后台进行，不占用用户的鼠标键盘。后台桌面里的窗口 cua 也看不到，用 screen_capture 等的 background / background_window。
- 网页：读网页、查资料用 web_fetch 或内置浏览器（browser_*）。只有用户要你在他自己开着的浏览器里做（例如 Chrome 里已经登录的页面）时才用 cua，因为内置浏览器里没有他的登录；只动他说的那个页面，别的窗口和标签页不看、不动。
- 有专门的工具或命令能做的（script_config_set 改配置、script_run 运行……），不去点界面。`
