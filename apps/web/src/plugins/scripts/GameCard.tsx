import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { RequestResult } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { useStore } from '../../hooks.ts'
import { pickPath } from '../../pickPath.ts'
import { programsChanged } from '../../components/ProgramAvatar.tsx'
import { errorText } from './data.ts'
import { Select } from '../../components/Select.tsx'

type View = RequestResult<'configs/launch'>
type Found = RequestResult<'configs/launch/locate'>
type Apps = RequestResult<'games/android/locate'>
type AppIcon = { mediaType: string; data: string }

const iconSrc = (icon: AppIcon) => `data:${icon.mediaType};base64,${icon.data}`

/** Who starts the game before a run: the script itself, or MultiGameAssistant when the script does not. */
export function GameCard({ client, scriptId, scriptName, openSession }: { client: AdgClient; scriptId: string; scriptName: string; openSession: (sessionId: string) => void }) {
  const status = useStore(client.connection.status)
  const [view, setView] = useState<View | null>(null)
  const [exe, setExe] = useState('')
  const [process, setProcess] = useState('')
  const [pkg, setPkg] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [found, setFound] = useState<Found | null>(null)
  const [locating, setLocating] = useState(false)
  const [apps, setApps] = useState<Apps | null>(null)
  const [findingApps, setFindingApps] = useState(false)
  /** The saved package's name and icon, as last read from the emulator. */
  const [app, setApp] = useState<RequestResult<'games/android/app'> | null>(null)

  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('configs/launch', { scriptId }).then(v => {
      if (!live) return
      setView(v)
      setExe(v.settings.pcExe ?? '')
      setProcess(v.settings.pcProcess ?? '')
      setPkg(v.settings.androidPackage ?? '')
    }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, scriptId, status.state])

  const savedPackage = view?.settings.androidPackage ?? view?.game.androidPackage
  useEffect(() => {
    if (status.state !== 'open' || savedPackage === undefined) { setApp(null); return }
    let live = true
    client.connection.call('games/android/app', { package: savedPackage }).then(a => { if (live) setApp(a) }, () => { if (live) setApp(null) })
    return () => { live = false }
  }, [client, savedPackage, status.state, apps])

  const set = async (patch: Omit<Parameters<typeof client.connection.call<'configs/launch/set'>>[1], 'scriptId'>) => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      setView(await client.connection.call('configs/launch/set', { scriptId, ...patch }))
      setSaved(true)
      // The game's and the script's avatars may now have a program (or an app in the emulator) to take their icon from.
      if ('pcExe' in patch || 'androidPackage' in patch) programsChanged()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const saveExe = async (path: string) => {
    setExe(path)
    await set({ pcExe: path })
  }

  // One click: look, and keep it when there is exactly one.
  const locate = async () => {
    setLocating(true)
    setError(null)
    setSaved(false)
    setFound(null)
    try {
      const result = await client.connection.call('configs/launch/locate', { scriptId })
      setFound(result)
      if (result.candidates.length === 1) await saveExe(result.candidates[0]!.path)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLocating(false)
    }
  }

  const savePackage = async (value: string) => {
    setPkg(value)
    await set({ androidPackage: value })
  }

  // Like MAA's 客户端类型, but from what is installed: one strong match is kept at once.
  const findApps = async () => {
    setFindingApps(true)
    setError(null)
    setSaved(false)
    setApps(null)
    try {
      const result = await client.connection.call('games/android/locate', { scriptId })
      setApps(result)
      const strong = result.candidates.filter(c => c.score >= 80)
      if (strong.length === 1 && result.candidates.length === 1) await savePackage(strong[0]!.package)
      programsChanged()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setFindingApps(false)
    }
  }

  const askAgent = async () => {
    setError(null)
    try {
      // 助手's one conversation, where the user talks to it.
      const { sessionId } = await client.connection.call('agents/home', { agentId: 'main', focus: { scripts: [scriptId] } })
      await client.connection.call('session/prompt', {
        sessionId, requestId: `locate-${Date.now()}`, mode: 'queue',
        text: `帮我找到「${scriptName}」（脚本 id: ${scriptId}）要玩的 PC 游戏${view?.game.name === undefined ? '' : `「${view.game.name}」`}装在哪里：先用 game_locate；没找到就在各个磁盘上搜索名为 ${found?.exe ?? view?.game.pcProcess ?? '游戏进程名'} 的程序（可以问我装在哪个盘）。找到后告诉我路径和你怎么确认的，再用 game_path_set 保存。`,
      })
      openSession(sessionId)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const pick = async () => {
    setError(null)
    try {
      const path = await pickPath(client, { kind: 'file', title: '选择游戏程序', defaultPath: exe.trim() === '' ? undefined : exe.trim(), filterName: '程序', extensions: ['exe'] })
      if (path !== null) await saveExe(path)
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (view === null) return error === null ? null : <section className="card"><div className="notice error left"><Icon name="alert" /><span>{error}</span></div></section>
  const { settings, game, uses } = view
  if (!uses.adb && !uses.desktop) return null
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h3>启动游戏{game.name === undefined ? '' : `：${game.name}`}</h3>
          <p className="muted small">有的脚本不会自己打开游戏或模拟器。运行前，本应用会先启动模拟器（模拟器任务），再按这里的设置启动游戏；游戏已经开着、或脚本自己会启动时不会重复启动。{game.selfLaunch}。</p>
        </div>
      </div>
      {uses.desktop && (
        <>
          <label className="check-label"><input type="checkbox" checked={settings.background === true} disabled={busy || (view.background?.support === 'no' && settings.background !== true)} onChange={e => void set({ background: e.target.checked })} />在后台桌面运行（不占用鼠标键盘）</label>
          <p className="muted small">要操作桌面的任务会连同游戏在另一个 Windows 桌面里运行，你可以照常用电脑。第一次用先在「设置 → 后台桌面」开启并自检；Windows 家庭版用不了。</p>
          {view.background === undefined
            ? <p className="muted small">脚本包还没说明它在后台桌面能不能用：先试一次，有问题看运行记录。</p>
            : view.background.support === 'yes'
              ? <p className="muted small">脚本包说明：可以在后台桌面运行{view.background.resolution === undefined ? '' : `，游戏要 ${view.background.resolution.replace('x', '×')}（后台桌面会自动调成这个分辨率）`}{view.background.note === undefined ? '' : `。${view.background.note}`}</p>
              : <div className="notice error left small"><Icon name="alert" /><span>脚本包说明它在后台桌面不能用{view.background.note === undefined ? '' : `：${view.background.note}`}</span></div>}
        </>
      )}
      <label className="field-label" htmlFor={`launch-mode-${scriptId}`}>运行前由谁启动游戏</label>
      <Select id={`launch-mode-${scriptId}`} value={settings.mode} disabled={busy} onChange={mode => void set({ mode: mode as 'auto' | 'platform' | 'off' })} options={[
        { value: 'auto', label: '自动（推荐）', hint: '脚本自己不会启动游戏时，由本应用启动' },
        { value: 'platform', label: '总是由本应用启动', hint: '游戏没开时先打开它' },
        { value: 'off', label: '不启动', hint: '交给脚本或我自己' },
      ]} />
      {settings.mode !== 'off' && uses.adb && (
        <>
          <label className="field-label" htmlFor={`launch-pkg-${scriptId}`}>模拟器里的游戏包名（模拟器任务）</label>
          <div className="key-input">
            {app?.icon !== undefined && <img className="app-icon" src={iconSrc(app.icon)} alt="" title={app.label} draggable={false} />}
            <input id={`launch-pkg-${scriptId}`} className="text-input plain" value={pkg} onChange={e => setPkg(e.target.value)} placeholder={game.androidPackage ?? '例如 com.example.game（不填就不在模拟器里启动游戏）'} spellCheck={false} />
            <button className="small-button" disabled={busy} onClick={() => void set({ androidPackage: pkg.trim() === '' ? null : pkg.trim() })}>保存</button>
          </div>
          {app?.label !== undefined && <p className="muted small">模拟器里的「{app.label}」{settings.androidPackage === undefined ? '（脚本包默认的包名）' : ''}</p>}
          <div className="button-row">
            <button className="small-button" disabled={busy || findingApps} onClick={() => void findApps()}>{findingApps ? '正在查找…' : '在模拟器里查找'}</button>
            {game.androidPackage !== undefined && <span className="muted small">默认 {game.androidPackage}；装的是 B 服、国际服等其他版本时，查找一下或在上面改。</span>}
          </div>
          {findingApps && <p className="muted small">模拟器没开时会先启动它，然后读出装了哪些应用（第一次要读每个应用的名字和图标，会慢一些）。</p>}
          {apps !== null && apps.candidates.length === 0 && (
            <p className="muted small">模拟器（{apps.device}）里装了 {apps.installed} 个应用，没有一个像{game.name ?? '这个游戏'}。先在模拟器里装好游戏，或者直接填包名。</p>
          )}
          {apps !== null && apps.candidates.length === 1 && settings.androidPackage === apps.candidates[0]!.package && (
            <p className="muted small">在模拟器（{apps.device}）里找到并保存了：{apps.candidates[0]!.label ?? apps.candidates[0]!.package}（{apps.candidates[0]!.client === undefined ? '' : `${apps.candidates[0]!.client}，`}{apps.candidates[0]!.package}）</p>
          )}
          {apps !== null && (apps.candidates.length > 1 || (apps.candidates.length === 1 && settings.androidPackage !== apps.candidates[0]!.package)) && (
            <div className="candidate-list">
              <span className="muted small">在模拟器（{apps.device}）里找到 {apps.candidates.length} 个，选你玩的那个：</span>
              {apps.candidates.map(c => (
                <button key={c.package} className={`candidate app-candidate ${settings.androidPackage === c.package ? 'chosen' : ''}`} disabled={busy} onClick={() => void savePackage(c.package)}>
                  {c.icon === undefined ? <span className="app-icon blank">{[...(c.label ?? c.package)][0]}</span> : <img className="app-icon" src={iconSrc(c.icon)} alt="" draggable={false} />}
                  <span className="app-candidate-text">
                    <span>{c.label ?? c.package}{c.client === undefined ? '' : `（${c.client}）`}</span>
                    <span className="mono">{c.package}</span>
                    <span className="muted small">{c.reason}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {settings.mode !== 'off' && uses.desktop && (
        <>
          <label className="field-label" htmlFor={`launch-exe-${scriptId}`}>PC 游戏程序位置（占用鼠标键盘的任务）</label>
          <div className="key-input">
            <input id={`launch-exe-${scriptId}`} className="text-input" value={exe} onChange={e => setExe(e.target.value)} placeholder="例如 D:\Games\Endfield\Endfield.exe（也可以是游戏启动器）" spellCheck={false} />
            <button className="small-button" disabled={busy} onClick={() => void set({ pcExe: exe.trim() === '' ? null : exe.trim().replace(/^"|"$/g, '') })}>保存</button>
          </div>
          <div className="button-row">
            <button className="small-button" disabled={busy || locating} onClick={() => void locate()}>{locating ? '正在查找…' : '自动查找'}</button>
            <button className="small-button" disabled={busy || locating} onClick={() => void pick()}>选择文件…</button>
            <button className="link-button small" disabled={locating} onClick={() => void askAgent()}>让 agent 找</button>
          </div>
          {found !== null && found.exe === undefined && <p className="muted small">脚本包没有写游戏的进程名：先在下面填进程名，或用「选择文件…」/ 让 agent 找。</p>}
          {found !== null && found.exe !== undefined && found.candidates.length === 0 && (
            <p className="muted small">没找到 {found.exe}（查了正在运行的程序、以前运行过的程序、Windows 搜索、已安装程序、游戏启动器记下的目录、开始菜单和桌面快捷方式、各盘的常见游戏目录）。可以「选择文件…」，或「让 agent 找」在整个磁盘上搜。</p>
          )}
          {found !== null && found.candidates.length === 1 && <p className="muted small">找到并保存了：{found.candidates[0]!.path}（{found.candidates[0]!.source}）</p>}
          {found !== null && found.candidates.length > 1 && (
            <div className="candidate-list">
              <span className="muted small">找到 {found.candidates.length} 个，选一个：</span>
              {found.candidates.map(c => (
                <button key={c.path} className={`candidate ${settings.pcExe === c.path ? 'chosen' : ''}`} disabled={busy} onClick={() => void saveExe(c.path)}>
                  <span className="mono">{c.path}</span><span className="muted small">{c.source}</span>
                </button>
              ))}
            </div>
          )}
          <label className="field-label" htmlFor={`launch-proc-${scriptId}`}>游戏进程名（判断游戏是否已经开着）</label>
          <div className="key-input">
            <input id={`launch-proc-${scriptId}`} className="text-input" value={process} onChange={e => setProcess(e.target.value)} placeholder={game.pcProcess ?? '默认是上面程序的文件名'} spellCheck={false} />
            <button className="small-button" disabled={busy} onClick={() => void set({ pcProcess: process.trim() === '' ? null : process.trim() })}>保存</button>
          </div>
          <p className="muted small">填的是启动器时，进程名要填游戏本身的（在任务管理器「详细信息」里看）。</p>
        </>
      )}
      {saved && <div className="muted small">已保存，下次运行生效。</div>}
      {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
    </section>
  )
}
