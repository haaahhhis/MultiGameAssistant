/**
 * The beginner's tour: a spotlight on one part of the window at a time, with
 * a card beside it that says what it is for. Two tours: the main one, the
 * first time the app opens (助手 and handing it work, models, installing,
 * downloading and writing script packs, pipelines), and the games page's,
 * the first time that page is open after it (adding games, having the agent
 * find what you want about them). Each shows once in this browser; 「设置 →
 * 关于」 opens either again (startTour).
 *
 * A step may open a page first (`go`) and click something there
 * (`prepare`); what it points at is found by selector, so a page that is not
 * there, or not loaded in time, leaves the card in the middle instead.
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

export interface TourStep {
  readonly title: string
  /** Paragraphs, one per line. */
  readonly body: string
  /** The address to open first, e.g. `#/p/scripts`. */
  readonly go?: string
  /** Called until it returns true, before the target is looked for (e.g. to open the first game). */
  readonly prepare?: () => boolean
  /** What to point at: the first selector that matches. None: the card alone, in the middle. */
  readonly target?: readonly string[]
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

const MAIN_STEPS: readonly TourStep[] = [
  {
    title: '欢迎使用多游戏助手',
    body: '这里有几个 agent 替你管各个游戏的日常：装脚本、排流程、按时运行，出错时接手处理，还帮你盯着游戏的活动和卡池。\n花一分钟看看各个功能在哪里。随时可以按 Esc 跳过。',
  },
  {
    title: '助手：所有事的入口',
    body: '左上角是助手。点一下在助手和游戏页之间切换。\n头像上的灰点在闪表示它正在做事，蓝点表示做完了你还没看。',
    go: '#/a/main',
    target: ['[data-tour="home"]'],
  },
  {
    title: '派发任务',
    body: '在这里用一句话说要做的事，比如「帮我装 MAA」「每天早上 6 点跑明日方舟日常」「查一下原神这期卡池」。\n助手会把事情交给负责的 agent 去做，进展和结果都回到这个对话里；需要你确认的会在右下角问你。',
    go: '#/a/main',
    target: ['.composer'],
  },
  {
    title: '各司其职的 agent',
    body: '干预助手：脚本出错、卡住时接手。\n游戏助手：读活动、资讯和卡池，写日报。\n脚本助手：安装、介绍脚本，写脚本包。\n编排助手：把脚本排成流水线，定时运行。\n点开它们能看各自的对话，也可以直接和它们说话。',
    go: '#/a/main',
    target: ['.rail-items'],
    when: c => c.capabilities.has('agents'),
  },
  {
    title: '配置大模型',
    body: 'agent 要有模型才能工作。先在这里接一个模型服务：填 DeepSeek API Key，或添加自定义 API（Claude、ChatGPT 等）。\n每个 agent 用哪个模型、主模型不可用时换哪个，也在这一页设置，改了立即生效。',
    go: '#/settings/api-keys',
    target: ['.settings-content .providers-section', '.settings-content .card', '.settings-content'],
    when: c => c.capabilities.has('credentials') && c.capabilities.has('models'),
  },
  {
    title: '安装脚本',
    body: '脚本页管理所有游戏脚本：可以从 GitHub、Mirror酱 安装，或导入电脑上已有的脚本目录。\n文件统一放进工具目录，以后更新只留新版本。',
    go: '#/p/scripts',
    target: ['[data-tour="script-install"]'],
    when: c => c.pages.has('scripts'),
  },
  {
    title: '安装脚本包',
    body: '脚本包写明了一个脚本怎么装、有哪些任务、运行前要改哪些设置，agent 照着它运行脚本。\n左边「可安装的脚本包」是已经写好脚本包的脚本，点「安装」一步装好。',
    go: '#/p/scripts',
    target: ['[data-tour="script-list"]'],
    when: c => c.pages.has('scripts'),
  },
  {
    title: '下载云端脚本包',
    body: '技能库从 GitHub 仓库下载别人写好的脚本包、游戏包和技能。按游戏或脚本名搜索，点下载即可；有新版本时会在这里提示。\n在「仓库」里可以加别的仓库，只加你信得过的。',
    go: '#/p/skills/hub',
    target: ['[data-tour="skill-hub"]', '[data-tour="skill-actions"]'],
    when: c => c.pages.has('skills'),
  },
  {
    title: '自己生成脚本包',
    body: '没有现成脚本包的脚本（比如自己导入的），选中它，在「脚本包」卡片里点「让 agent 分析」：脚本助手读它的文档和代码，写出任务、参数和使用说明，你接受后就能用。\n已经有脚本包的，跑过几次后点「优化脚本」，agent 用运行记录把它改得更好。',
    go: '#/p/scripts',
    target: ['[data-tour="pack-card"]', '[data-tour="script-list"]'],
    when: c => c.pages.has('scripts'),
  },
  {
    title: '编排运行',
    body: '流水线把几个脚本的任务排成一个流程，比如先开模拟器，再依次跑各个游戏的日常。\n点「新建流水线」，从左边把脚本的任务加到画布上、连成先后顺序，保存后可以马上「运行」，也可以设好时间每天自动跑。嫌麻烦就直接让助手帮你排。',
    go: '#/p/pipelines',
    target: ['[data-tour="pipeline-actions"]'],
    when: c => c.pages.has('pipelines'),
  },
  {
    title: '定时',
    body: '所有 agent 的定时任务、提醒和按时运行的流水线都在这里，统一新建和修改。\n运行中出错或卡住，干预助手会接手；处理不了的会推送到飞书或 QQ（在「设置 → 远程连接」里设置）。',
    target: ['[data-tour="schedule"]'],
    when: c => c.capabilities.has('pipelines'),
  },
  {
    title: '接下来：游戏页',
    body: '游戏页是打开软件时的首页。接下来介绍怎么添加游戏，怎么让 agent 帮你找想要的游戏内容。\n这个教程以后可以在「设置 → 关于」里重新打开。',
    go: '#/p/games',
    target: ['[data-tour="home"]'],
    when: c => c.pages.has('games'),
    done: '继续',
  },
]

const GAME_STEPS: readonly TourStep[] = [
  {
    title: '全部活动',
    body: '所有游戏的活动和卡池排在一条时间线上，一眼看到什么快结束了。\n游戏旁边的数字是快结束、还没做完的活动个数。',
    go: '#/p/games',
    prepare: () => click('[data-tour="games-overview"]'),
    target: ['[data-tour="games-overview"]'],
  },
  {
    title: '添加游戏',
    body: '点「更多游戏」：勾上想关注的游戏，马上显示在游戏页上。\n列表里没有的，输入名字添加。打开新游戏时，会问你要不要从技能库下载它的游戏包和脚本包。',
    go: '#/p/games',
    target: ['[data-tour="games-add"]'],
  },
  {
    title: '让 agent 找活动',
    body: '打开一个游戏：「让 agent 上网查活动」会读官网公告、Wiki，把活动和卡池记进日历；「让 agent 进游戏读取」会看游戏画面，读剩余时间和没做完的事（只看，不花东西）。\n刚按名字添加、什么来源都没有的游戏，点「让 agent 去找」，它会找到这个游戏的 Wiki 和官网，以后每天自动刷新。',
    go: '#/p/games',
    prepare: () => click('[data-tour="game"]') || document.querySelector('.games-body .empty') !== null,
    target: ['.game-view .game-unknown', '.game-view .game-actions', '.game-view'],
  },
  {
    title: '数据来源',
    body: '带圆点的来源每天自动读，不用模型；其他的点名字让 agent 去读。\n看到有用的网页（公告、Wiki、帖子），点「添加网址」交给 agent，它会读一遍，把里面的活动记下来。',
    go: '#/p/games',
    target: ['.game-view .game-sources-card'],
  },
  {
    title: '想找什么，直接问',
    body: '想找别的内容，切到助手直接问就行，比如「帮我查一下鸣潮这期的卡池和活动」「崩坏：星穹铁道下个版本什么时候更新」。\n助手会交给游戏助手上网查，查到的活动和卡池会记进游戏页；每天的日报在游戏助手的「日报」里。',
    target: ['[data-tour="home"]'],
    done: '开始使用',
  },
]

const SEEN_KEY = 'adg.tourSeen'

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
 */
export function TourHost({ client, pages, onGames }: { client: AdgClient; pages: readonly PageContribution[]; onGames: boolean }) {
  const status = useStore(client.connection.status)
  const capabilities = useStore(client.capabilities)
  const [seen, setSeen] = useState(readSeen)
  const [active, setActive] = useState<{ name: TourName; steps: readonly TourStep[] } | null>(null)
  const ready = status.state === 'open' && pages.length > 0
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
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(next)) } catch { /* private mode */ }
    setSeen(next)
    setActive(null)
  }
  if (active === null) return null
  return <Tour key={active.name} steps={active.steps} onEnd={finished => end(active.name, finished)} />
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
  const step = steps[index]!
  const last = index === steps.length - 1

  // Open the step's page, do what it needs there, then find what it points at.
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
    timer = setTimeout(seek, step.go === undefined ? 0 : 120)
    return () => clearTimeout(timer)
  }, [step])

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
      const step = (from: number, to: number) => (still.matches || Math.abs(to - from) < 0.5 ? to : from + (to - from) * 0.22)
      at = at === null ? goal : { left: step(at.left, goal.left), top: step(at.top, goal.top), width: step(at.width, goal.width), height: step(at.height, goal.height) }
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

  const next = () => (last ? onEnd(true) : setIndex(i => i + 1))
  const back = () => setIndex(i => Math.max(0, i - 1))
  const keys = useRef({ next, back, onEnd })
  keys.current = { next, back, onEnd }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') keys.current.onEnd(false)
      else if (e.key === 'ArrowRight') keys.current.next()
      else if (e.key === 'ArrowLeft') keys.current.back()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  return createPortal(
    <div className="tour" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <svg className="tour-shade" aria-hidden="true"><path ref={shade} fillRule="evenodd" /></svg>
      <div ref={spot} className="tour-spot empty" />
      <div ref={card} className={`tour-card ${shown ? 'shown' : ''}`}>
        <div className="tour-meta">
          <span className="tour-count">{index + 1} / {steps.length}</span>
          <span className="tour-dots" aria-hidden="true">{steps.map((_, i) => <i key={i} className={i === index ? 'on' : i < index ? 'past' : ''} />)}</span>
          <button className="link-button small" onClick={() => onEnd(false)}>跳过教程</button>
        </div>
        <h3 id="tour-title">{step.title}</h3>
        <div className="tour-body">{step.body.split('\n').map((line, i) => <p key={i}>{line}</p>)}</div>
        <div className="tour-actions">
          {index > 0 && <button className="small-button" onClick={back}>上一步</button>}
          <button key={index} className="primary small-button" autoFocus onClick={next}>{last ? step.done ?? '完成' : '下一步'}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
