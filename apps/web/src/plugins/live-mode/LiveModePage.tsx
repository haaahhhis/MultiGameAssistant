/**
 * 实时模式: turn on, talk, and a model that hears and sees plays the window
 * chosen here, until it is turned off (@adg/live, mode.ts). The model is
 * chosen in 设置 → 模型 like every other.
 */
import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import { liveModeKind, type LiveModeEntry, type LiveModeState, type LiveModeWindow } from '@adg/protocol'
import type { PageProps } from '../../plugins.ts'
import { Icon } from '../../components/Icons.tsx'
import { Select } from '../../components/Select.tsx'
import { useNow, useStore } from '../../hooks.ts'
import { errorText } from '../scripts/data.ts'
import { systemVoice } from './sound.ts'
import { liveMode, useLiveModeState } from './store.ts'
import './live-mode.css'

const LAST_WINDOW = 'adg.live-mode.window'

const PHASES: Readonly<Record<LiveModeState['phase'], string>> = { off: '没有开启', starting: '正在连接，连上再说话…', listening: '在听，可以说话', hearing: '听到你在说话…', thinking: '听完了，正在想…', acting: '正在操作', reconnecting: '连接断了，正在重连…' }
const WHO: Readonly<Record<LiveModeEntry['kind'], string>> = { heard: '你', said: '它', did: '操作', note: '' }

export function LiveModePage({ client, openSettings }: PageProps) {
  const page = liveMode(client)
  useLiveModeState(client, true)
  const { state, here, busy, error } = useStore(page.view)
  const on = state !== undefined && state.phase !== 'off'
  const inTurns = liveModeKind(state?.settings.model?.model ?? '') === 'turns'
  const reads = useChineseVoice()
  return (
    <section className="main live-mode-page">
      <header className="page-header">
        <div className="breadcrumb"><h1>实时模式</h1></div>
        <span className="badge">测试版</span>
      </header>
      <div className="live-mode-body">
        {state !== undefined && (
          <section className="card">
            {on
              ? <Running client={client} state={state} here={here} />
              : <Off client={client} state={state} busy={busy} openSettings={openSettings} />}
            {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
            {!on && error === null && state.ended !== undefined && <div className="notice info left"><Icon name="info" /><span>上次关掉的原因：{state.ended}</span></div>}
            <label className="check-label">
              <input type="checkbox" checked={state.settings.speak} disabled={busy || on} onChange={e => void page.save({ ...state.settings, speak: e.target.checked })} />
              它说话时出声（关掉后只显示文字{on ? '；下次开启时才能改' : ''}）
            </label>
            {inTurns && state.settings.speak && !reads && <p className="muted small">这个模型没有自己的声音，要用 Windows 自带的语音读出来，而这台电脑没有中文语音，所以中文回答只显示文字。要听声音，在 Windows「设置 → 时间和语言 → 语音」里添加中文语音，再重新打开本软件。</p>}
          </section>
        )}
        {state !== undefined && state.log.length > 0 && <Log state={state} />}
        <section className="card">
          <h3>怎么用</h3>
          <ul className="live-mode-help muted small">
            <li>选好游戏窗口，点「开启」，直接说要做什么，例如「把每日任务领了」「往前走，看到怪就打」。说完停一下就行，不用点闭麦：它听出你说完了，会显示「正在想」。声音直接交给模型听，不先转成文字；记录里「你」说的话是模型回答时自己写下的。</li>
            {inTurns && <li>现在选的模型是一次一问：你说完一句，这句话和当时的画面才一起发过去，等几秒它才动手；每做完一步再看一次画面，直到做完。想要反应快，换成一直连着的模型。</li>}
            <li>说「停」或再说一句话，它会马上停下手里的操作{inTurns && reads && state?.settings.speak === true ? '（它正在读出回答时听不到你，这时动一下鼠标）' : ''}。动一下鼠标或切到别的窗口，它也会停下，等你再开口。</li>
            <li>说「退出实时模式」、回到这里点「退出」或关掉本软件就会关掉；10 分钟没有人说话也会自己关掉。</li>
            <li>最好戴耳机：游戏里的人说话从音箱放出来，它可能当成是你说的。</li>
            <li>{inTurns ? '有人说话时，那段声音和这个窗口的画面会发给所选模型的服务，操作时每一步也会发一次画面，按它的价格计费；没人说话、也不在操作时什么都不发' : '开着的时候，麦克风的声音和这个窗口的画面会一直发给所选模型的服务，按它的价格计费'}。本软件不保存声音和画面，说过的话和操作记录只留到本软件关闭。</li>
            <li>开着时占用鼠标键盘：流水线里要操作屏幕的脚本会等它关掉，手动运行的脚本和 agent 会提示桌面被占用。从看到画面到操作要晚{inTurns ? '几秒' : '一两秒'}，格挡、音游这类要马上反应的做不好。</li>
          </ul>
        </section>
      </div>
    </section>
  )
}

function Off({ client, state, busy, openSettings }: { client: AdgClient; state: LiveModeState; busy: boolean; openSettings: PageProps['openSettings'] }) {
  const { windows, error, refresh, listed } = useWindows(client)
  const [picked, setPicked] = useState<string>('')
  // The game of last time, by its program: its window has another number each time.
  const kept = windows.find(w => w.process !== undefined && w.process === readLast())
  const value = windows.some(w => String(w.hwnd) === picked) ? picked : kept === undefined ? '' : String(kept.hwnd)
  const chosen = windows.find(w => String(w.hwnd) === value)
  const start = () => {
    if (chosen === undefined) return
    if (chosen.process !== undefined) try { localStorage.setItem(LAST_WINDOW, chosen.process) } catch { /* private mode */ }
    void liveMode(client).start(chosen.hwnd)
  }
  const { model } = state.settings
  return (
    <>
      <div className="card-head">
        <div>
          <h3>用说话让它玩</h3>
          <p className="muted small">开启后你直接说话，它听着、看着游戏窗口，自己点击和按键，也会开口回答。</p>
        </div>
      </div>
      {model === null ? (
        <div className="notice info left">
          <Icon name="info" />
          <span>先选一个自己就能听声音、看视频的模型（例如 gemini-3.8-flash，或反应更快的 Gemini live 模型、千问 Omni 实时模型）。<button className="link-button" onClick={() => openSettings('api-keys')}>去「设置 → 模型 → 实时模式」选</button></span>
        </div>
      ) : (
        <p className="muted small live-mode-model">模型：{model.model} <button className="link-button" onClick={() => openSettings('api-keys')}>更换</button></p>
      )}
      <div className="live-mode-start">
        <Select aria-label="要操作的窗口" value={value} disabled={busy} placeholder={!listed ? '正在找窗口…' : windows.length === 0 ? '没有找到窗口：先打开游戏' : '选择游戏窗口'} onChange={setPicked}
          options={windows.map(w => ({ value: String(w.hwnd), label: w.title, hint: [w.process, w.minimized ? '最小化了，开启时会打开' : undefined].filter(t => t !== undefined).join('，') }))} />
        <button type="button" title="重新列出窗口" aria-label="重新列出窗口" disabled={busy} onClick={refresh}><Icon name="refresh" /></button>
        {busy
          ? <button type="button" className="inverse" onClick={() => void liveMode(client).stop()}>取消</button>
          : <button type="button" className="primary live-mode-toggle" disabled={model === null || chosen === undefined} onClick={start}><Icon name="mic" />开启</button>}
      </div>
      {busy && <p className="muted small" role="status">正在开启：第一次会问你要麦克风的权限。连上后会切到游戏窗口，然后就可以说话了。</p>}
      {error !== null && <div className="error small">{error}</div>}
    </>
  )
}

function Running({ client, state, here }: { client: AdgClient; state: LiveModeState; here: boolean }) {
  const page = liveMode(client)
  const now = useNow(1000)
  const seconds = Math.max(0, Math.floor((now - (state.since ?? now)) / 1000))
  return (
    <>
      <div className="card-head">
        <div>
          <h3 className="live-mode-phase"><span className={`live-mode-dot ${state.muted ? 'muted' : state.phase}`} />{state.muted ? '闭麦了，听不到你说话' : PHASES[state.phase]}</h3>
          <p className="muted small">
            「{state.window}」 · {state.model} · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            {state.tokens.input + state.tokens.output > 0 && ` · 已用 ${compact(state.tokens.input)} 输入、${compact(state.tokens.output)} 输出 tokens`}
          </p>
        </div>
        <Controls client={client} state={state} here={here} />
      </div>
      {here ? <Level client={client} muted={state.muted} /> : <p className="muted small">麦克风在打开它的那个窗口里。</p>}
      {page.view.get().error === null && state.phase === 'listening' && state.log.length === 0 && <p className="muted small">可以说话了。回到游戏窗口，它会看着那里。</p>}
    </>
  )
}

function Controls({ client, state, here }: { client: AdgClient; state: LiveModeState; here: boolean }) {
  const page = liveMode(client)
  return (
    <div className="key-actions">
      {here && state.phase !== 'starting' && (
        <button type="button" aria-pressed={state.muted} onClick={() => void page.mute(!state.muted)}><Icon name={state.muted ? 'mic-off' : 'mic'} />{state.muted ? '打开麦克风' : '闭麦'}</button>
      )}
      <button type="button" className="inverse live-mode-toggle" onClick={() => void page.stop()}><Icon name="power" />退出</button>
    </div>
  )
}

/** Whether the microphone hears anything at all. */
function Level({ client, muted }: { client: AdgClient; muted: boolean }) {
  const level = useStore(liveMode(client).level)
  // Speech is around 0.005–0.1: shown on the scale ears use.
  const share = muted || level <= 0 ? 0 : Math.max(0, Math.min(1, 1 + Math.log10(level) / 3))
  return <div className="live-mode-level" role="meter" aria-label="麦克风音量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}><span style={{ transform: `scaleX(${share})` }} /></div>
}

function Log({ state }: { state: LiveModeState }) {
  return (
    <section className="card">
      <h3>{state.phase === 'off' ? '上次的记录' : '记录'}</h3>
      <ol className="live-mode-log">
        {[...state.log].reverse().map(entry => (
          <li key={entry.id} className={entry.kind}>
            <time>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
            <span className="live-mode-who">{WHO[entry.kind]}</span>
            <span>{entry.text}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** On every other page while it is on: what it is doing, and the way out. */
export function LiveModeCard({ client, onOpen }: { client: AdgClient; onOpen: () => void }) {
  const available = useStore(client.capabilities).has('live-mode')
  useLiveModeState(client, available)
  const { state, here } = useStore(liveMode(client).view)
  if (!available || state === undefined || state.phase === 'off') return null
  return (
    <div className="approval-card live-mode-card" role="status" aria-label="实时模式开着">
      <button type="button" className="live-mode-card-text" onClick={onOpen}>
        <span className="live-mode-phase"><span className={`live-mode-dot ${state.muted ? 'muted' : state.phase}`} />实时模式 · {state.muted ? '闭麦了' : PHASES[state.phase]}</span>
        <span className="muted small">「{state.window}」</span>
      </button>
      <Controls client={client} state={state} here={here} />
    </div>
  )
}

/** Whether this computer can read Chinese out. */
function useChineseVoice(): boolean {
  const [found, setFound] = useState(() => systemVoice(true) !== undefined)
  useEffect(() => {
    if (typeof speechSynthesis === 'undefined') return
    const look = () => setFound(systemVoice(true) !== undefined)
    // The list comes only after it was first asked for.
    look()
    speechSynthesis.addEventListener('voiceschanged', look)
    return () => speechSynthesis.removeEventListener('voiceschanged', look)
  }, [])
  return found
}

function useWindows(client: AdgClient) {
  const status = useStore(client.connection.status)
  const [windows, setWindows] = useState<readonly LiveModeWindow[]>([])
  const [listed, setListed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(r => r + 1)
  useEffect(() => {
    // Back from opening the game: it is in the list now.
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('liveMode/windows', {}).then(r => { if (live) { setWindows(r.windows); setError(null) } }, e => { if (live) setError(errorText(e)) }).finally(() => { if (live) setListed(true) })
    return () => { live = false }
  }, [client, status.state, revision])
  return { windows, error, refresh, listed }
}

function readLast(): string | null {
  try { return localStorage.getItem(LAST_WINDOW) } catch { return null }
}

const compact = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000) / 10} 万` : String(n))
