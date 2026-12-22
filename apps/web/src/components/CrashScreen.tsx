import { Component, type ReactNode } from 'react'
import type { AdgClient } from '@adg/client-core'
import { describeError, exportErrorLog, recordPageError } from '../error-log.ts'

/**
 * What the window shows when the page itself fails to render (boot.css's
 * failed startup screen), instead of nothing: React drops the whole tree on an
 * error no component catches. The error also goes to the console, which the
 * desktop app copies into dsh.log, and into the exported error log, which can
 * be had here too: 设置 → 关于 is out of reach. Reloading opens the start page,
 * not the page that failed, or it would fail again.
 */
export class CrashScreen extends Component<{ client: AdgClient; children: ReactNode }, { error: Error | null; said?: string }> {
  override state: { error: Error | null; said?: string } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown, info: { componentStack?: string | null }) {
    recordPageError(`界面出错：${describeError(error)}${info.componentStack ?? ''}`)
    console.error(`界面出错：${error instanceof Error ? error.stack ?? error.message : String(error)}${info.componentStack ?? ''}`)
  }

  private readonly exportLog = () => {
    exportErrorLog(this.props.client).then(({ name }) => this.setState({ said: `已导出：${name}` }), e => this.setState({ said: `没能导出：${String(e)}` }))
  }

  private readonly reload = () => {
    history.replaceState(null, '', location.pathname + location.search)
    location.reload()
  }

  override render() {
    const { error } = this.state
    if (error === null) return this.props.children
    const detail = `${error.message}\n\n${(error.stack ?? '').split('\n').slice(1, 8).join('\n')}`
    return (
      <div className="boot failed">
        <div className="boot-center">
          <h1 className="boot-name">MultiGameAssistant</h1>
          <p className="boot-stage" role="alert"><span>界面出错了</span></p>
          <div className="boot-detail"><pre tabIndex={0}>{detail}</pre></div>
          <div className="boot-actions">
            <button type="button" className="primary" onClick={this.reload}>重新载入</button>
            <button type="button" onClick={this.exportLog}>导出报错日志</button>
            <button type="button" onClick={() => void navigator.clipboard?.writeText(detail)}>复制错误信息</button>
          </div>
          {this.state.said !== undefined && <p className="boot-said" role="status">{this.state.said}</p>}
        </div>
      </div>
    )
  }
}
