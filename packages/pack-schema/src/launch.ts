/**
 * How a pack's program (`launch.exe`, `launch.settings.exe`, the one `script_help`
 * asks) is started. Scripts often ship a `.bat` / `.cmd` launcher (a Python
 * project's 「启动.bat」) or a `.ps1`: Windows runs a batch file only through
 * cmd.exe — Node refuses to spawn one directly (EINVAL, since its 2024 fix of
 * CVE-2024-27980) — and a PowerShell script through powershell.exe.
 */
export interface LaunchCommand {
  readonly file: string
  readonly args: readonly string[]
  /** Spawn with `windowsVerbatimArguments`: cmd.exe's own quoting is already in `args`. */
  readonly verbatim: boolean
}

/**
 * The command that runs `file` with `args` on `platform`. `comspec` is cmd.exe's
 * path (`process.env.ComSpec`). Batch arguments are quoted as cross-spawn does
 * (MIT): every cmd.exe metacharacter escaped with `^`. A batch file then hands
 * them on (`%*`) with cmd.exe's own parsing, which no escaping survives for a
 * double quote or a line break: an argument with one is refused rather than
 * risk it starting another command.
 */
export function launchCommand(file: string, args: readonly string[], platform: string, comspec?: string): LaunchCommand {
  if (platform === 'win32' && /\.(bat|cmd)$/i.test(file)) {
    const unsafe = args.find(a => /["\r\n]/.test(a))
    if (unsafe !== undefined) throw new Error(`参数「${unsafe.slice(0, 40)}」里有双引号或换行，不能安全地交给批处理启动器 ${file.split(/[\\/]/).at(-1)}`)
    const line = [escapeCommand(file), ...args.map(escapeArgument)].join(' ')
    return { file: comspec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
  }
  if (platform === 'win32' && /\.ps1$/i.test(file)) {
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], verbatim: false }
  }
  return { file, args: [...args], verbatim: false }
}

/** A batch file or PowerShell script rather than a program. */
export const isScriptLauncher = (file: string) => /\.(bat|cmd|ps1)$/i.test(file)

const META = /([()\][%!^"`<>&|;, *?])/g

function escapeCommand(file: string): string {
  return file.replace(META, '^$1')
}

function escapeArgument(arg: string): string {
  // Backslashes before a quote, or at the end (before the closing quote), are doubled; the quote is escaped.
  const quoted = `"${arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`
  return quoted.replace(META, '^$1')
}
