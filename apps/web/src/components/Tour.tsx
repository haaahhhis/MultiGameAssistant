/**
 * The beginner's tour: a spotlight on one part of the window at a time, with
 * a card beside it that says what it is for. Two tours: the main one, the
 * first time the app opens (助手 and handing it work, models, installing,
 * downloading and writing script packs, pipelines, timed runs), and the games
 * page's, the first time that page is open after it (adding games, having
 * the agent find what you want about them). Each shows once in this browser;
 * 「设置 → 关于」 opens either again (startTour).
 *
 * The way from one page to the next is part of the tour: a `click` step lights
 * the button to press and waits for the person to press it (「帮我点」 presses
 * it for them), so they learn where things are, not just what they are. Each
 * step about a feature says whether it calls the model (`cost`).
 *
 * What a step points at is found by selector, so a page that is not there, or
 * not loaded in time, leaves the card in the middle instead. `go` puts the
 * window where the step expects it when it is not (going back a step).
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AdgClient } from '@adg/client-core'
import type { PageContribution } from '../plugins.ts'
import { useStore } from '../hooks.ts'

export type TourName = 'main' | 'games'

interface TourContext {
  readonly pages: ReadonlySet<string>
  readonly capabilities: ReadonlySet<string>
}

/** Whether what the step shows calls the model: always, never, or depending on how it is used. */
type Cost = 'token' | 'free' | 'mixed'

const COST_LABEL: Record<Cost, { label: string; title: string }> = {
  token: { label: '消耗 token', title: '要调用大模型，按所用模型的价格计费' },
  free: { label: '不用模型', title: '直接运行，不调用大模型，不消耗 token' },
  mixed: { label: '部分消耗 token', title: '有的操作不用模型，有的要调用大模型：见说明' },
}

export interface TourStep {
  readonly title: string
  /** Paragraphs, one per line. */
  readonly body: string
  /** Where the step expects the window: opened when the address is not this (e.g. after going back a step). */
  readonly go?: string
  /** Called until it returns true, before the target is looked for (e.g. to open the first game). */
  readonly prepare?: () => boolean
  /** What to point at: the first selector that matches. None: the card alone, in the middle. */
  readonly target?: readonly string[]
  /** The person presses the target to go on; 「帮我点」 presses it for them. */
  readonly click?: boolean
  readonly cost?: Cost
  /** Only when this holds (the page or capability it is about is there). */
  readonly when?: (context: TourContext) => boolean
  /** The last step's button. */
  readonly done?: string
}

const click = (selector: string): boolean => {
  const element = document.querySelector<HTMLElement>(selector)
  if (element === null) return false
  if (!element.classList.contains('active')) element.click()
  return true
}

const hasAgents = (c: TourContext) => c.capabilities.has('agents')
const hasBackdesk = (c: TourContext) => c.capabilities.has('backdesk')

const MAIN_STEPS: readonly TourStep[] = [
  {
    title: '欢迎使用多游戏助手',
    body: '这里有几个 agent 替你管各个游戏的日常：装脚本、排流程、按时运行，出错时接手处理，还帮你盯着游戏的活动和卡池。\n每一步标题旁标着这项功能要不要大模型：「消耗 token」要调用模型、按量计费；「不用模型」直接运行，不花钱；「部分消耗 token」看具体怎么用。\n亮起来的按钮要你点一下才会跳过去，也可以点「帮我点」。随时按 Esc 跳过教程。',
  },
  {
    title: '打开助手',
    body: '左上角的头像在游戏页和助手之间切换。现在是游戏页，点它切到助手。',
    go: '#/p/games',
    target: ['[data-tour="home"] button'],
    click: true,
  },
  {
    title: '派发任务',
    body: '在这里用一句话说要做的事，比如「帮我装 MAA」「每天早上 6 点跑明日方舟日常」「查一下原神这期卡池」。\n助手会把事情交给负责的 agent 去做，进展和结果都回到这个对话里；需要你确认的会在右下角问你。\n和助手、各个 agent 的每次对话都要调用模型。',
    go: '#/a/main',
    target: ['.composer'],
    cost: 'token',
  },
  {
    title: '各司其职的 agent',
    body: '干预助手：脚本出错、卡住时接手。\n游戏助手：读活动、资讯和卡池，写日报。\n脚本助手：安装、介绍脚本，写脚本包。\n编排助手：把脚本排成流水线，定时运行。\n点它们的头像能看各自的对话，也可以直接和它们说话。头像上的灰点在闪表示正在做，蓝点表示做完了你还没看。',
    go: '#/a/main',
    target: ['.rail-items'],
    cost: 'token',
    when: hasAgents,
  },
  {
    title: '打开设置',
    body: 'agent 要有模型才能工作，模型在设置里配。点左下角的「设置」。',
    go: '#/a/main',
    target: ['[data-tour="settings"]'],
    click: true,
    when: c => c.capabilities.has('credentials') && c.capabilities.has('models'),
  },
  {
    title: '打开模型设置',
    body: '点「模型」。',
    go: '#/settings',
    target: ['[data-tour="settings-api-keys"]'],
    click: true,
    when: c => c.capabilities.has('credentials') && c.capabilities.has('models'),
  },
  {
    title: '配置大模型',
    body: '先在这里接一个模型服务：填 DeepSeek API Key，或添加自定义 API（Claude、ChatGPT 等）。每个 agent 用哪个模型、主模型不可用时换哪个，也在这一页设置，改了立即生效。\n填 Key、选模型本身不花钱；之后 agent 每次工作按所用模型的价格消耗 token，便宜的模型适合日常的事。',
    go: '#/settings/api-keys',
    target: ['.settings-content .providers-section', '.settings-content .card', '.settings-content'],
    when: c => c.capabilities.has('credentials') && c.capabilities.has('models'),
  },
  {
    title: '打开后台桌面',
    body: '玩 PC 游戏的脚本要点电脑桌面，运行时会占用你的鼠标键盘。放到「后台桌面」里运行就不会。点「后台桌面」。',
    go: '#/settings',
    target: ['[data-tour="settings-backdesk"]'],
    click: true,
    when: hasBackdesk,
  },
  {
    title: '开启后台桌面',
    body: '后台桌面是 Windows 自带的「子会话」：用你自己的账户登录的另一个桌面，脚本和游戏在里面运行，你照常用电脑，鼠标键盘互不干扰。\n第一次用点「开启后台桌面」：Windows 会请求一次管理员权限，随时可以在这一页「还原」。Windows 家庭版用不了。',
    go: '#/settings/backdesk',
    target: ['[data-tour="backdesk-status"]', '.settings-content'],
    cost: 'free',
    when: hasBackdesk,
  },
  {
    title: '保存登录密码，再自检一次',
    body: '后台桌面要用你的 Windows 账户登录。点「保存登录密码…」，在弹出的小窗口里输入这个账户的密码（不是 PIN），以后没人在电脑前时定时任务也能自己登录；账户没有设密码就点「这个账户没有密码」。密码只存在本机的 Windows 凭据管理器里，不会发给模型。\n然后点「开始自检」真的试一遍。之后在脚本页「启动游戏」里打开「在后台桌面运行」，这个脚本连同游戏就在后台桌面里跑；agent 也会按需要自己切换。',
    go: '#/settings/backdesk',
    target: ['[data-tour="backdesk-password"]', '[data-tour="backdesk-status"]', '.settings-content'],
    cost: 'free',
    when: hasBackdesk,
  },
  {
    title: '打开脚本助手',
    body: '脚本的事归脚本助手。点左边亮起来的脚本助手头像。',
    target: ['[data-tour="agent-scripts"]'],
    click: true,
    when: c => hasAgents(c) && c.pages.has('scripts'),
  },
  {
    title: '打开脚本页',
    body: '窗口上方是这个 agent 的几个页面：对话和它管的功能。点「脚本」。',
    go: '#/a/scripts',
    target: ['[data-tour="tab-scripts"]'],
    click: true,
    when: c => hasAgents(c) && c.pages.has('scripts'),
  },
  {
    title: '安装脚本',
    body: '脚本页管理所有游戏脚本：可以从 GitHub、Mirror酱 安装，或导入电脑上已有的脚本目录。文件统一放进工具目录，以后更新只留新版本。\n下载、安装、导入都不用模型。要运行安装程序（.exe）的脚本可以交给 agent 去装，那一步会消耗 token。',
    go: '#/p/scripts',
    target: ['[data-tour="script-install"]'],
    cost: 'mixed',
    when: c => c.pages.has('scripts'),
  },
  {
    title: '安装脚本包',
    body: '脚本包写明了一个脚本怎么装、有哪些任务、运行前要改哪些设置。\n左边「可安装的脚本包」是已经写好脚本包的脚本，点「安装」一步装好。装好后在脚本详情里按任务运行，按脚本包跑脚本不用模型。',
    go: '#/p/scripts',
    target: ['[data-tour="script-list"]'],
    cost: 'free',
    when: c => c.pages.has('scripts'),
  },
  {
    title: '打开技能页',
    body: '云端的脚本包在技能页里下载。点上方的「技能」。',
    go: '#/p/scripts',
    target: ['[data-tour="tab-skills"]'],
    click: true,
    when: c => c.pages.has('skills'),
  },
  {
    title: '打开技能库',
    body: '点「技能库」。',
    go: '#/p/skills',
    target: ['[data-tour="skill-hub-button"]'],
    click: true,
    when: c => c.pages.has('skills'),
  },
  {
    title: '下载云端脚本包',
    body: '技能库从 GitHub 仓库下载别人写好的脚本包、游戏包和技能。按游戏或脚本名搜索，点下载即可；有新版本时会在这里提示。在「仓库」里可以加别的仓库，只加你信得过的。\n浏览、下载都不用模型。',
    go: '#/p/skills/hub',
    target: ['[data-tour="skill-hub"]', '[data-tour="skill-actions"]'],
    cost: 'free',
    when: c => c.pages.has('skills'),
  },
  {
    title: '回到脚本页',
    body: '自己生成脚本包在脚本页。点上方的「脚本」。',
    go: '#/p/skills/hub',
    target: ['[data-tour="tab-scripts"]'],
    click: true,
    when: c => c.pages.has('scripts') && c.pages.has('skills'),
  },
  {
    title: '自己生成脚本包',
    body: '没有现成脚本包的脚本（比如自己导入的），在左边选中它，在「脚本包」卡片里点「让 agent 分析」：脚本助手读它的文档和代码，写出任务、参数和使用说明，你接受后就能用。\n已经有脚本包的，跑过几次后点「优化脚本」，agent 用运行记录把它改得更好。\n分析和优化都由 agent 完成，会消耗 token；写好之后按脚本包运行就不再用模型。',
    go: '#/p/scripts',
    target: ['[data-tour="pack-card"]', '[data-tour="script-list"]'],
    cost: 'token',
    when: c => c.pages.has('scripts'),
  },
  {
    title: '打开编排助手',
    body: '流水线归编排助手。点左边亮起来的编排助手头像。',
    target: ['[data-tour="agent-pipelines"]'],
    click: true,
    when: c => hasAgents(c) && c.pages.has('pipelines'),
  },
  {
    title: '打开编排页',
    body: '点上方的「编排」。',
    go: '#/a/pipelines',
    target: ['[data-tour="tab-pipelines"]'],
    click: true,
    when: c => hasAgents(c) && c.pages.has('pipelines'),
  },
  {
    title: '编排运行',
    body: '流水线把几个脚本的任务排成一个流程，比如先开模拟器，再依次跑各个游戏的日常。点「新建流水线」，从左边把脚本的任务加到画布上、连成先后顺序，保存后可以马上「运行」，也可以设好时间每天自动跑。\n脚本任务、等待、发消息、人工确认这些步骤直接运行，不用模型；「agent 步骤」和让编排助手帮你排流程会消耗 token。',
    go: '#/p/pipelines',
    target: ['[data-tour="pipeline-actions"]'],
    cost: 'mixed',
    when: c => c.pages.has('pipelines'),
  },
  {
    title: '打开定时',
    body: '所有定时的事都在一个地方。点左下角的「定时」。',
    target: ['[data-tour="schedule"]'],
    click: true,
    when: c => c.capabilities.has('pipelines'),
  },
  {
    title: '定时与出错处理',
    body: '所有 agent 的定时任务、提醒和按时运行的流水线都在这里新建和修改。\n按时跑流水线不用模型；到点让 agent 做一件事的定时任务、提醒会消耗 token。\n脚本出错、卡住时，脚本包里写了的自动处理（重连模拟器、重新运行）不用模型；处理不了的交给干预助手，会消耗 token，还处理不了的推送到飞书或 QQ。',
    go: '#/schedule',
    target: ['.agent-schedule'],
    cost: 'mixed',
    when: c => c.capabilities.has('pipelines'),
  },
  {
    title: '回到助手',
    body: '点左上角的头像回到助手。',
    go: '#/schedule',
    target: ['[data-tour="home"] button'],
    click: true,
    when: c => c.pages.has('games'),
  },
  {
    title: '切到游戏页',
    body: '在助手里再点一下左上角，就切到游戏页：打开软件时的首页。接下来介绍怎么添加游戏，怎么让 agent 找你想要的游戏内容。\n这个教程以后可以在「设置 → 关于」里重新打开。',
    go: '#/a/main',
    target: ['[data-tour="home"] button'],
    click: true,
    when: c => c.pages.has('games'),
    done: '继续',
  },
]

const GAME_STEPS: readonly TourStep[] = [
  {
    title: '全部活动',
    body: '所有游戏的活动和卡池排在一条时间线上，一眼看到什么快结束了；游戏旁边的数字是快结束、还没做完的活动个数。\n活动来自各个游戏的数据站，每天自动刷新，不用模型。',
    go: '#/p/games',
    prepare: () => click('[data-tour="games-overview"]'),
    target: ['[data-tour="games-overview"]'],
    cost: 'free',
  },
  {
    title: '添加游戏',
    body: '点「更多游戏」。',
    go: '#/p/games',
    target: ['[data-tour="games-add"]'],
    click: true,
  },
  {
    title: '选择要关注的游戏',
    body: '勾上想关注的游戏，马上显示在游戏页上；列表里没有的，输入名字添加。打开新游戏时，会问你要不要从技能库下载它的游戏包和脚本包。\n勾选、添加、下载都不用模型。按名字新加的游戏还没有数据来源，要让 agent 去找，那一步会消耗 token。',
    go: '#/p/games',
    prepare: () => document.querySelector('.catalog-dialog') !== null || (click('[data-tour="games-add"]') && false),
    target: ['.catalog-dialog'],
    cost: 'mixed',
  },
  {
    title: '关闭',
    body: '看完点右上角的 × 关闭。',
    target: ['.catalog-dialog .dialog-close'],
    click: true,
  },
  {
    title: '打开一个游戏',
    body: '点左边的一个游戏，打开它的页面。',
    go: '#/p/games',
    target: ['[data-tour="game"]'],
    click: true,
  },
  {
    title: '让 agent 找活动',
    body: '「让 agent 上网查活动」会读官网公告、Wiki，把活动和卡池记进日历；「让 agent 进游戏读取」会看游戏画面，读剩余时间和没做完的事（只看，不花游戏里的东西）。\n刚按名字添加、什么来源都没有的游戏，点「让 agent 去找」，它会找到这个游戏的 Wiki 和官网，找到能自动读的以后每天自动刷新。\n这几个按钮都由 agent 完成，会消耗 token。',
    go: '#/p/games',
    prepare: () => document.querySelector('.game-view') !== null || (click('[data-tour="game"]') && false) || document.querySelector('.games-body .empty') !== null,
    target: ['.game-view .game-unknown', '.game-view .game-actions', '.game-view'],
    cost: 'token',
  },
  {
    title: '数据来源',
    body: '带圆点的来源每天自动读，刷新按钮也一样，不用模型。\n其他来源点名字让 agent 去读；看到有用的网页（公告、Wiki、帖子），点「添加网址」交给 agent 读一遍，把里面的活动记下来。这两样会消耗 token。',
    go: '#/p/games',
    target: ['.game-view .game-sources-card'],
    cost: 'mixed',
  },
  {
    title: '切到助手',
    body: '想找别的内容，切到助手直接问。点左上角的头像。',
    go: '#/p/games',
    target: ['[data-tour="home"] button'],
    click: true,
  },
  {
    title: '想找什么，直接问',
    body: '在这里直接问，比如「帮我查一下鸣潮这期的卡池和活动」「崩坏：星穹铁道下个版本什么时候更新」。\n助手会交给游戏助手上网查，查到的活动和卡池会记进游戏页。游戏助手每天写的日报在它的「日报」页，日报的总结也由模型来写。这些都会消耗 token。',
    go: '#/a/main',
    target: ['.composer'],
    cost: 'token',
    done: '开始使用',
  },
]

const SEEN_KEY = 'adg.tourSeen'
/** The host's marks (uiState@1): `tour.main`, `tour.games` = '1' once seen. */
const HOST_KEY: Readonly<Record<TourName, string>> = { main: 'tour.main', games: 'tour.games' }
const TOURS: readonly TourName[] = ['main', 'games']

function writeSeen(seen: Partial<Record<TourName, boolean>>): void {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)) } catch { /* private mode */ }
}

function readSeen(): Partial<Record<TourName, boolean>> {
  try {
    const saved = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as unknown
    return saved !== null && typeof saved === 'object' ? saved as Partial<Record<TourName, boolean>> : {}
  } catch {
    return {}
  }
}

const START_EVENT = 'adg-tour'

/** Open a tour again (「设置 → 关于」). */
export function startTour(name: TourName): void {
  window.dispatchEvent(new CustomEvent<TourName>(START_EVENT, { detail: name }))
}

/**
 * Starts the main tour once the app is connected and has its pages, the first
 * time; the games tour the first time the games page is open after that. A
 * tour skipped part way marks the games one seen too: someone who said no to
 * the tour does not want the next one pushed at them.
 *
 * Seen is remembered by the host (uiState@1), not only in localStorage: the
 * desktop app's page has a new address at every start and every update, and
 * would show the tour again each time. Nothing opens by itself until the
 * host's marks have been read.
 */
export function TourHost({ client, pages, onGames }: { client: AdgClient; pages: readonly PageContribution[]; onGames: boolean }) {
  const status = useStore(client.connection.status)
  const capabilities = useStore(client.capabilities)
  const [seen, setSeen] = useState(readSeen)
  /** The host's marks have been read (or it keeps none): until then nothing opens by itself. */
  const [loaded, setLoaded] = useState(false)
  const [active, setActive] = useState<{ name: TourName; steps: readonly TourStep[] } | null>(null)
  /** The tour was skipped: say where it can be opened again. */
  const [skipped, setSkipped] = useState(false)
  const ready = status.state === 'open' && pages.length > 0 && loaded
  const hostKeeps = capabilities.has('uiState')

  // Seen here or on the host counts; a mark only this page has goes to the host too.
  useEffect(() => {
    if (loaded || status.state !== 'open' || capabilities.size === 0) return
    if (!hostKeeps) { setLoaded(true); return }
    let live = true
    client.connection.call('uiState/get', {}).then(({ values }) => {
      if (!live) return
      setSeen(local => {
        const merged = Object.fromEntries(TOURS.map(name => [name, local[name] === true || values[HOST_KEY[name]] === '1']))
        const missing = TOURS.filter(name => local[name] === true && values[HOST_KEY[name]] !== '1')
        if (missing.length > 0) void client.connection.call('uiState/set', { values: Object.fromEntries(missing.map(name => [HOST_KEY[name], '1'])) }).catch(() => {})
        writeSeen(merged)
        return merged
      })
      setLoaded(true)
    }).catch(() => { if (live) setLoaded(true) })
    return () => { live = false }
  }, [client, loaded, status.state, capabilities, hostKeeps])
  const pageKey = pages.map(p => p.id).join(',')

  const open = (name: TourName) => {
    const context: TourContext = { pages: new Set(pages.map(p => p.id)), capabilities }
    const steps = (name === 'main' ? MAIN_STEPS : GAME_STEPS).filter(s => s.when?.(context) ?? true)
    if (steps.length > 0) setActive({ name, steps })
  }
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    const onStart = (e: Event) => openRef.current((e as CustomEvent<TourName>).detail)
    window.addEventListener(START_EVENT, onStart)
    return () => window.removeEventListener(START_EVENT, onStart)
  }, [])
  // Let the first page settle before the tour covers it.
  useEffect(() => {
    if (active !== null || !ready) return
    const name: TourName | null = seen.main !== true ? 'main' : seen.games !== true && onGames && pageKey.split(',').includes('games') ? 'games' : null
    if (name === null) return
    const timer = setTimeout(() => openRef.current(name), 900)
    return () => clearTimeout(timer)
  }, [active, ready, seen, onGames, pageKey])

  const end = (name: TourName, finished: boolean) => {
    const next = { ...seen, [name]: true, ...(finished ? {} : { games: true }) }
    writeSeen(next)
    if (hostKeeps) {
      void client.connection.call('uiState/set', { values: Object.fromEntries(TOURS.filter(t => next[t] === true).map(t => [HOST_KEY[t], '1'])) }).catch(() => {})
    }
    setSeen(next)
    setActive(null)
    if (!finished) setSkipped(true)
  }
  if (active === null) return skipped ? <SkippedNote onClose={() => setSkipped(false)} /> : null
  return <Tour key={active.name} steps={active.steps} onEnd={finished => end(active.name, finished)} />
}

/** After 「跳过教程」: where it is found again. */
function SkippedNote({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return createPortal(
    <div className="dialog-backdrop" onPointerDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dialog tour-skipped" role="dialog" aria-modal="true" aria-labelledby="tour-skipped-title">
        <h3 id="tour-skipped-title">已跳过新手教程</h3>
        <p>以后可以在「设置 → 关于」里重新查看。</p>
        <div className="button-row end">
          <button className="small-button" onClick={() => { onClose(); location.hash = '#/settings/about' }}>打开「关于」</button>
          <button className="primary small-button" autoFocus onClick={onClose}>知道了</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Space between the target and its ring, and between the ring and the card. */
const PAD = 6
const GAP = 12
const MARGIN = 12
/** How long a step looks for its target before showing its card in the middle. */
const SEEK_MS = 3000

interface Box { left: number; top: number; width: number; height: number }

/** The card beside the target: right, below, left or above, whichever fits first; over its corner when none does. */
function placeCard(r: Box | null, cw: number, ch: number, vw: number, vh: number): { left: number; top: number } {
  if (r === null) return { left: (vw - cw) / 2, top: (vh - ch) / 2 }
  const clampX = (x: number) => Math.min(Math.max(x, MARGIN), vw - cw - MARGIN)
  const clampY = (y: number) => Math.min(Math.max(y, MARGIN), vh - ch - MARGIN)
  const right = r.left + r.width
  const bottom = r.top + r.height
  const candidates = [
    { left: right + GAP, top: clampY(r.top) },
    { left: clampX(r.left), top: bottom + GAP },
    { left: r.left - GAP - cw, top: clampY(r.top) },
    { left: clampX(r.left), top: r.top - GAP - ch },
  ]
  const fits = (c: { left: number; top: number }) => c.left >= MARGIN && c.left + cw <= vw - MARGIN && c.top >= MARGIN && c.top + ch <= vh - MARGIN
  return candidates.find(fits) ?? { left: clampX(right - cw - GAP), top: clampY(bottom - ch - GAP) }
}

/** A rounded rectangle, as a path to cut out of the shade. */
function hole({ left: x, top: y, width: w, height: h }: Box): string {
  if (w < 1 || h < 1) return ''
  const r = Math.min(10, w / 2, h / 2)
  return `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`
}

function Tour({ steps, onEnd }: { steps: readonly TourStep[]; onEnd: (finished: boolean) => void }) {
  const [index, setIndex] = useState(0)
  const [shown, setShown] = useState(false)
  const target = useRef<Element | null>(null)
  const spot = useRef<HTMLDivElement>(null)
  const shade = useRef<SVGPathElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const ended = useRef(false)
  const step = steps[index]!
  const last = index === steps.length - 1

  const finish = (finished: boolean) => {
    if (ended.current) return
    ended.current = true
    onEnd(finished)
  }
  /** On from step `from`, once: a press on the target and 「帮我点」 can both say so. */
  const advanceFrom = (from: number) => {
    if (from === steps.length - 1) finish(true)
    else setIndex(i => (i === from ? from + 1 : i))
  }

  // Put the window where the step expects it, do what it needs there, then find what it points at.
  useEffect(() => {
    target.current = null
    setShown(false)
    if (step.go !== undefined && location.hash !== step.go) location.hash = step.go
    const started = Date.now()
    let prepared = step.prepare === undefined
    let timer: ReturnType<typeof setTimeout>
    const seek = () => {
      if (!prepared) prepared = step.prepare!()
      const found = !prepared ? null : (step.target ?? []).reduce<Element | null>((hit, selector) => hit ?? document.querySelector(selector), null)
      if (found !== null || (prepared && step.target === undefined) || Date.now() - started > SEEK_MS) {
        target.current = found
        found?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        setShown(true)
        return
      }
      timer = setTimeout(seek, 80)
    }
    timer = setTimeout(seek, step.go === undefined ? 60 : 120)
    return () => clearTimeout(timer)
  }, [step])

  // A step that waits for a press: the press itself (the app acts on it first) moves the tour on.
  useEffect(() => {
    if (step.click !== true) return
    const onClick = (e: MouseEvent) => {
      if (target.current !== null && e.target instanceof Node && target.current.contains(e.target)) setTimeout(() => advanceFrom(index), 0)
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, index])

  // Follow the target as the page lays itself out, scrolls or resizes: the ring on it, the card beside it.
  // The ring glides from one target to the next (at once when the system asks for less motion).
  useEffect(() => {
    let frame = 0
    let at: Box | null = null
    const still = window.matchMedia('(prefers-reduced-motion: reduce)')
    const tick = () => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const element = target.current
      let box: Box | null = null
      if (element?.isConnected === true) {
        const b = element.getBoundingClientRect()
        const left = Math.max(b.left - PAD, 4)
        const top = Math.max(b.top - PAD, 4)
        const width = Math.min(b.right + PAD, vw - 4) - left
        const height = Math.min(b.bottom + PAD, vh - 4) - top
        if (width > 0 && height > 0) box = { left, top, width, height }
      }
      const goal = box ?? { left: vw / 2, top: vh / 2, width: 0, height: 0 }
      const ease = (from: number, to: number) => (still.matches || Math.abs(to - from) < 0.5 ? to : from + (to - from) * 0.22)
      at = at === null ? goal : { left: ease(at.left, goal.left), top: ease(at.top, goal.top), width: ease(at.width, goal.width), height: ease(at.height, goal.height) }
      const s = spot.current
      if (s !== null) {
        s.style.left = `${at.left}px`
        s.style.top = `${at.top}px`
        s.style.width = `${at.width}px`
        s.style.height = `${at.height}px`
        s.classList.toggle('empty', box === null)
      }
      // The dimmed window with the target cut out of it.
      shade.current?.setAttribute('d', `M0 0H${vw}V${vh}H0Z${hole(at)}`)
      const c = card.current
      if (c !== null) {
        const p = placeCard(box, c.offsetWidth, c.offsetHeight, vw, vh)
        c.style.left = `${Math.round(p.left)}px`
        c.style.top = `${Math.round(p.top)}px`
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [])

  // 「帮我点」: press the lit button for them; nothing to press, just go on.
  const press = () => {
    const element = target.current
    if (element instanceof HTMLElement && element.isConnected) element.click()
    setTimeout(() => advanceFrom(index), 0)
  }
  const next = () => (step.click === true && shown ? press() : advanceFrom(index))
  const back = () => setIndex(i => Math.max(0, i - 1))
  const keys = useRef({ next, back, finish })
  keys.current = { next, back, finish }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') keys.current.finish(false)
      else if (e.key === 'ArrowRight') keys.current.next()
      else if (e.key === 'ArrowLeft') keys.current.back()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const waiting = step.click === true && shown && target.current !== null
  const cost = step.cost === undefined ? null : COST_LABEL[step.cost]
  return createPortal(
    <div className="tour" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      {/* Takes every click but the ones on the lit part; a step that only shows something covers that too. */}
      <svg className="tour-shade" aria-hidden="true"><path ref={shade} fillRule="evenodd" /></svg>
      <div ref={spot} className={`tour-spot empty ${waiting ? 'press' : ''}`} />
      <div ref={card} className={`tour-card ${shown ? 'shown' : ''}`}>
        <div className="tour-meta">
          <span className="tour-count">{index + 1} / {steps.length}</span>
          <span className="tour-dots" aria-hidden="true">{steps.map((_, i) => <i key={i} className={i === index ? 'on' : i < index ? 'past' : ''} />)}</span>
          <button className="link-button small" onClick={() => finish(false)}>跳过教程</button>
        </div>
        <div className="tour-title">
          <h3 id="tour-title">{step.title}</h3>
          {cost !== null && <span className={`tour-cost ${step.cost}`} title={cost.title}>{cost.label}</span>}
        </div>
        <div className="tour-body">{step.body.split('\n').map((line, i) => <p key={i}>{line}</p>)}</div>
        {waiting && <p className="tour-hint">点亮起来的按钮继续</p>}
        <div className="tour-actions">
          {index > 0 && <button className="small-button" onClick={back}>上一步</button>}
          <button key={index} className="primary small-button" autoFocus onClick={next}>{waiting ? '帮我点' : last ? step.done ?? '完成' : '下一步'}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
