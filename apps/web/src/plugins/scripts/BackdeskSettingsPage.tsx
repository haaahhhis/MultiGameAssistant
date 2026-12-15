import { useEffect, useState } from 'react'
import type { AdgClient } from '@adg/client-core'
import type { BackdeskStatus } from '@adg/protocol'
import { Icon } from '../../components/Icons.tsx'
import { Select } from '../../components/Select.tsx'
import { useStore } from '../../hooks.ts'
import { errorText } from './data.ts'

const STATE: Record<BackdeskStatus['state'], { label: string; tone: '' | 'ok' | 'warn' }> = {
  unsupported: { label: '这台电脑用不了', tone: 'warn' },
  off: { label: '未开启', tone: '' },
  idle: { label: '已开启，未登录', tone: '' },
  starting: { label: '正在登录…', tone: 'warn' },
  ready: { label: '运行中', tone: 'ok' },
  error: { label: '出错了', tone: 'warn' },
}

const SIZES = [
  { value: '1280x720', label: '1280 × 720' },
  { value: '1600x900', label: '1600 × 900' },
  { value: '1920x1080', label: '1920 × 1080（推荐）' },
  { value: '2560x1440', label: '2560 × 1440' },
]

const ITEM: Record<'pass' | 'fail' | 'skip' | 'info', { label: string; tone: string }> = {
  pass: { label: '通过', tone: 'ok' },
  fail: { label: '失败', tone: 'warn' },
  skip: { label: '跳过', tone: '' },
  info: { label: '信息', tone: '' },
}

/** 后台桌面: a Windows child session where desktop scripts run without taking the mouse and keyboard. */
export function BackdeskSettingsPage({ client }: { client: AdgClient }) {
  const status = useStore(client.connection.status)
  const [data, setData] = useState<BackdeskStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [testDisconnect, setTestDisconnect] = useState(false)
  const [testLock, setTestLock] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => client.connection.on('backdesk/changed', next => setData(next)), [client])
  useEffect(() => {
    if (status.state !== 'open') return
    let live = true
    client.connection.call('backdesk/status', { refresh: true }).then(s => { if (live) setData(s) }, e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, status.state])

  const act = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name)
    setError(null)
    try {
      const result = await fn()
      if (result !== null && typeof result === 'object' && 'state' in result) setData(result as BackdeskStatus)
      else setData(await client.connection.call('backdesk/status', {}))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  if (data === null) {
    return (
      <div className="settings-page">
        <h2>后台桌面</h2>
        {error === null ? <p className="muted">正在读取…</p> : <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
      </div>
    )
  }

  const check = data.check
  const state = STATE[data.state]
  const testing = data.selfTest?.running === true
  const usable = data.state !== 'unsupported' && data.state !== 'off'
  const size = `${data.settings.width}x${data.settings.height}`
  const onlyBasicGraphics = check !== undefined && check.adapters.length > 0 && check.adapters.every(a => /Basic Display|Remote Display|基本显示/i.test(a))

  return (
    <div className="settings-page">
      <h2>后台桌面</h2>
      <p>设成「在后台桌面运行」的脚本（在脚本页「启动游戏」里设置），会连同它的游戏在另一个 Windows 桌面里运行：它点它的，你用你的电脑，鼠标键盘互不干扰。这个桌面是 Windows 自带的「子会话」功能，用你自己的账户登录。</p>

      <section className="card" data-tour="backdesk-status">
        <div className="card-head">
          <div>
            <h3>状态 <span className={`badge ${state.tone}`}>{state.label}</span></h3>
            <p className="muted small">{data.text}{data.session === undefined ? '' : `（子会话 ${data.session}）`}{data.runs > 0 ? `；${data.runs} 个运行正在用它` : ''}</p>
          </div>
          <button className="small-button" disabled={busy !== null} onClick={() => void act('refresh', () => client.connection.call('backdesk/status', { refresh: true }))}>重新检测</button>
        </div>
        <div className="button-row">
          {data.state === 'off' && (
            <button className="small-button primary" disabled={busy !== null} onClick={() => void act('setup', () => client.connection.call('backdesk/setup', {}))}>{busy === 'setup' ? '正在开启…' : '开启后台桌面'}</button>
          )}
          {(data.state === 'idle' || data.state === 'error') && (
            <button className="small-button primary" disabled={busy !== null} onClick={() => void act('start', () => client.connection.call('backdesk/start', { show: true }))}>登录</button>
          )}
          {data.state === 'ready' && (
            <>
              <button className="small-button" disabled={busy !== null} onClick={() => void act('window', () => client.connection.call('backdesk/window', { visible: !data.windowVisible }))}>{data.windowVisible ? '隐藏窗口' : '显示窗口'}</button>
              <button className="small-button" disabled={busy !== null} onClick={() => void act('logoff', () => client.connection.call('backdesk/logoff', { force: false }))}>注销</button>
            </>
          )}
        </div>
        {data.state === 'off' && <p className="muted small">开启时 Windows 会请求管理员权限，只做一次：打开 Windows 的子会话功能，并让这个桌面最小化时继续画面、用显卡画面。随时可以在下面「还原」。</p>}
        {data.state === 'ready' && <p className="muted small">窗口隐藏或最小化时，后台桌面照常运行。关掉窗口也只是隐藏；「注销」才会结束里面的程序。</p>}
      </section>

      {usable && check !== undefined && (
        <section className="card" data-tour="backdesk-password">
          <h3>登录密码</h3>
          <p className="muted small">后台桌面用 Windows 账户「{check.account}」登录，要这个账户的密码（不是 PIN）；账户没有设密码就点「这个账户没有密码」。不保存也能用：每次登录时 Windows 会弹窗让你输入。定时任务常在没人时运行，最好保存。密码在弹出的小窗口里输入，先交给 Windows 核对，再存进本机的 Windows 凭据管理器；它不经过本应用的界面，也不会发给模型。</p>
          <div className="button-row">
            <span className={`badge ${check.savedPassword ? 'ok' : ''}`}>{check.savedPassword ? (data.noPassword ? '已保存（没有密码）' : '已保存') : '没有保存'}</span>
            <button className="small-button" disabled={busy !== null} onClick={() => void act('password', () => client.connection.call('backdesk/password', {}))}>{busy === 'password' ? '请在弹出的窗口里输入…' : check.savedPassword ? '重新保存…' : '保存登录密码…'}</button>
            {!(check.savedPassword && data.noPassword) && (
              <button className="small-button" data-tour="backdesk-no-password" disabled={busy !== null} title="账户没有设密码时用：先由 Windows 确认，再保存空密码，不用弹窗" onClick={() => void act('none', () => client.connection.call('backdesk/password', { none: true }))}>{busy === 'none' ? '正在核对…' : '这个账户没有密码'}</button>
            )}
            {check.savedPassword && <button className="small-button" disabled={busy !== null} onClick={() => void act('forget', () => client.connection.call('backdesk/password', { forget: true }))}>删除</button>}
          </div>
          {(data.noPassword || check.blankPasswordAllowed) && (
            <>
              <div className={`notice ${check.blankPasswordAllowed ? 'info' : 'error'} left small`}>
                <Icon name={check.blankPasswordAllowed ? 'info' : 'alert'} />
                <span>
                  {check.blankPasswordAllowed
                    ? `已允许没有密码的账户登录，后台桌面可以用空密码登录${check.savedPassword ? '' : '（再点「这个账户没有密码」保存）'}。`
                    : '这个账户没有密码，Windows 默认不让没有密码的账户登录后台桌面。两个办法：给账户设一个密码（推荐：Windows 设置 → 账户 → 登录选项 → 密码），或者允许没有密码的账户登录。'}
                  {' '}风险：允许后，能通过网络连到这台电脑的人（远程桌面、文件共享）不用密码就能登录这个账户；只在可信的网络里这样用。「还原」时会改回来。
                </span>
              </div>
              <div className="button-row">
                {check.blankPasswordAllowed
                  ? <button className="small-button" disabled={busy !== null} onClick={() => void act('blank', () => client.connection.call('backdesk/blank/set', { allow: false }))}>{busy === 'blank' ? '正在改回…' : '改回：不允许没有密码的账户登录'}</button>
                  : <button className="small-button" disabled={busy !== null} onClick={() => void act('blank', () => client.connection.call('backdesk/blank/set', { allow: true }))}>{busy === 'blank' ? '正在改…' : '允许没有密码的账户登录…'}</button>}
              </div>
            </>
          )}
        </section>
      )}

      {usable && (
        <section className="card" data-tour="backdesk-selftest">
          <h3>自检</h3>
          <p className="muted small">一步步真的试一遍：登录、启动后台桌面里的助手、运行命令、在后台桌面里打开记事本、截图、输入文字、点击，并确认你的鼠标和窗口没被动。结果写进日志文件，遇到问题时把日志发给开发者就行。自检时请不要动鼠标。</p>
          <label className="check-label"><input type="checkbox" checked={testDisconnect} disabled={testing} onChange={e => setTestDisconnect(e.target.checked)} />也测窗口断开连接后还能不能用（之后会自动重新连上）</label>
          <label className="check-label"><input type="checkbox" checked={testLock} disabled={testing} onChange={e => setTestLock(e.target.checked)} />也测锁屏后还能不能用（会锁住你的屏幕，之后要重新登录 Windows）</label>
          <div className="button-row">
            <button className="small-button primary" disabled={busy !== null || testing} onClick={() => void act('selftest', () => client.connection.call('backdesk/selftest', { disconnect: testDisconnect, lockScreen: testLock }))}>{testing ? '正在自检…' : '开始自检'}</button>
            <button className="small-button" disabled={busy !== null || testing} onClick={() => void act('copy', async () => {
              const { text } = await client.connection.call('backdesk/logs/read', {})
              if (text === '') throw new Error('还没有日志')
              await navigator.clipboard.writeText(text)
              setCopied(true)
              setTimeout(() => setCopied(false), 2500)
              return null
            })}>{copied ? '已复制' : '复制自检日志'}</button>
            <button className="small-button" disabled={busy !== null} onClick={() => void act('logs', () => client.connection.call('backdesk/logs/open', {}))}>打开日志文件夹</button>
          </div>
          <p className="muted small">把复制的日志直接粘贴发给开发者就行；文件夹打不开时也能复制。</p>
          {data.selfTest !== undefined && (
            <>
              <ul className="version-list">
                {data.selfTest.items.map(item => (
                  <li key={item.name}>
                    <span className={`badge ${ITEM[item.state].tone}`}>{ITEM[item.state].label}</span>
                    <span>{item.name}</span>
                    <span className="muted small" style={{ whiteSpace: 'pre-wrap' }}>{item.detail}{item.ms === undefined ? '' : `（${(item.ms / 1000).toFixed(1)} 秒）`}</span>
                  </li>
                ))}
                {testing && <li><span className="badge warn">进行中</span><span className="muted small">下一步…</span></li>}
              </ul>
              <p className="muted small">日志：<span className="mono">{data.selfTest.file}</span></p>
            </>
          )}
          <p className="muted small">平时的记录：<span className="mono">{data.logFile}</span></p>
        </section>
      )}

      {usable && (
        <section className="card">
          <h3>设置</h3>
          <label className="field-label" htmlFor="backdesk-size">后台桌面的分辨率（下次登录时生效；游戏按它决定窗口大小）</label>
          <Select id="backdesk-size" value={SIZES.some(s => s.value === size) ? size : '1920x1080'} disabled={busy !== null} onChange={value => {
            const [width, height] = value.split('x').map(Number)
            void act('size', () => client.connection.call('backdesk/settings/set', { width, height }))
          }} options={SIZES} />
        </section>
      )}

      {check !== undefined && (
        <section className="card">
          <h3>这台电脑</h3>
          <dl className="facts">
            <div><dt>系统</dt><dd title={check.os}>{check.os}</dd></div>
            <div><dt>子会话功能</dt><dd>{!check.api ? '没有' : check.enabled ? '已开启' : '未开启'}</dd></div>
            <div><dt>本应用所在</dt><dd>{check.remoteSession ? '远程桌面会话' : '本机屏幕'}</dd></div>
            <div><dt>权限</dt><dd>{check.elevated ? '管理员' : '普通'}（{check.integrity}）</dd></div>
            <div><dt>远程桌面服务</dt><dd>{check.termService}{check.termsrvNative ? '' : '（被改过）'}</dd></div>
            <div><dt>最小化时继续画</dt><dd>{check.drawsMinimized ? '是' : '否'}</dd></div>
            <div><dt>用显卡画面</dt><dd>{check.hardwareGraphics ? '是' : '否'}</dd></div>
            <div><dt>显卡</dt><dd title={check.adapters.join('、')}>{check.adapters.join('、') || '读不到'}</dd></div>
          </dl>
          {check.remoteSession && <div className="notice info left small"><Icon name="info" /><span>这台电脑本身正被远程桌面使用。能不能从远程会话里再开后台桌面，自检会告诉你。</span></div>}
          {!check.termsrvNative && <div className="notice error left small"><Icon name="alert" /><span>远程桌面服务被 RDP Wrapper 一类的工具改过，后台桌面可能连不上；连不上时先还原它。</span></div>}
          {onlyBasicGraphics && <div className="notice info left small"><Icon name="info" /><span>没有找到独立显卡（只有基本显示适配器）：后台桌面能用，但大多数游戏在这里跑不起来。</span></div>}
          {check.connectionsDenied && <div className="notice info left small"><Icon name="info" /><span>这台电脑不允许远程桌面连接。后台桌面一般不受影响；自检连不上时再看这一项。</span></div>}
        </section>
      )}

      {data.setupDone && (
        <section className="card">
          <h3>还原</h3>
          <p className="muted small">先注销后台桌面，再把开启时改的 Windows 设置还原成原来的样子（要管理员权限）。保存的密码不受影响，可以在上面删除。</p>
          <div className="button-row">
            <button className="small-button" disabled={busy !== null || data.runs > 0} onClick={() => void act('undo', () => client.connection.call('backdesk/setup', { undo: true }))}>{busy === 'undo' ? '正在还原…' : '还原 Windows 设置'}</button>
          </div>
        </section>
      )}

      {error !== null && <div className="notice error left"><Icon name="alert" /><span>{error}</span></div>}
    </div>
  )
}
