/**
 * Decide whether an agent tool call would change a protected directory: a
 * script's, the tools directory, or the app's own (its program, its data, the
 * dsh settings it runs on).
 *
 * File tools are checked exactly (their paths, relative ones from the
 * session's working directory). Shell commands and `run_code` programs are
 * checked heuristically: one that names a protected path, or runs in one, and
 * contains a writing verb is refused. The heuristic errs toward refusing;
 * reading, listing and running scripts stay allowed, and config edits go
 * through the runner's `script_config_set`, which writes only the files a pack
 * declares. A sub-agent started inside the app's own folders is refused too.
 */
import { isAbsolute, relative, resolve } from 'node:path'

export interface ProtectedDir {
  readonly scriptId: string
  readonly dir: string
}

export interface CallFacts {
  readonly toolName: string
  readonly args: unknown
  /** The session's working directory, for relative paths and commands run without a `workdir`. */
  readonly cwd?: string | undefined
}

export interface Verdict {
  readonly blocked: true
  readonly scriptId: string
  readonly target: string
}

/** The tools directory (every script's downloads and shared components). */
export const TOOLS = '_tools'
/** The app's program: the checkout, the install folder, or the plugin's package (core skills, built-in packs, UI). */
export const APP_FILES = '_app'
/** The app's data and settings (`adg/data`): packs, skills, 日常, permissions, each changed through its own tool. */
export const APP_DATA = '_app_data'
/** The dsh settings the app runs on (its profiles: plugins, the guard itself, presets). */
export const APP_SETTINGS = '_app_settings'
const APP_ENTRIES = new Set([APP_FILES, APP_DATA, APP_SETTINGS])
/** One of the app's own folders, not a script's. */
export const isAppEntry = (scriptId: string) => APP_ENTRIES.has(scriptId)

// history_export (the gateway's) writes a folder of files at its `path`: checked like a file tool's.
const FILE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'str_replace_editor', 'str_replace_based_edit_tool', 'apply_patch', 'notebook_edit', 'history_export'])
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'powershell', 'shell', 'cmd'])
/** Programs that run with the session's tools and Node's own (`fs`, `child_process`). */
const CODE_TOOLS = new Set(['run_code'])
/** Tools that start an agent in a directory. */
const AGENT_TOOLS = new Set(['subagent'])

/**
 * Verbs that change files, in PowerShell, cmd and POSIX shells; git commands that
 * rewrite the working tree (options such as `-C <dir>` before them too); package
 * managers and builds, which write their folder (node_modules, dist, a venv).
 */
const WRITING = /(\bset-content\b|\badd-content\b|\bout-file\b|\bnew-item\b|\bremove-item\b|\bmove-item\b|\bcopy-item\b|\brename-item\b|\bclear-content\b|\bexpand-archive\b|\bcompress-archive\b|\bdel\b|\berase\b|\brd\b|\brmdir\b|\bren\b|\bmove\b|\bcopy\b|\bxcopy\b|\brobocopy\b|\brm\b|\bmv\b|\bcp\b|\btouch\b|\btee\b|\bsed\s+-i\b|\btruncate\b|\bgit\b[^;&|\n]*?\s(apply|checkout|reset|restore|clean|stash|am|merge|pull|switch|rebase|cherry-pick|revert|commit)\b|\b(pnpm|npm|yarn|npx|pip3?|uv|poetry|tsc|vite|esbuild|cargo|msbuild|dotnet)\b|\[io\.file\]::write|\bwritealltext\b|\bwriteallbytes\b|>{1,2})/i

/**
 * What a program writes files with: Node's fs (sync, callback, promises), streams, child processes.
 * A bare `exec(` counts only beside child_process: a RegExp's `.exec(` reads.
 */
const CODE_WRITING = /\b(writeFile|appendFile|rm|rmdir|unlink|rename|mkdir|mkdtemp|copyFile|cp|truncate|symlink|chmod|utimes|createWriteStream|execSync|execFile|execFileSync|spawn|spawnSync|fork)(Sync)?\s*\(|\bopen(Sync)?\s*\([^)]*['"`][wa]|\bchild_process\b[\s\S]*\bexec\s*\(/

export interface GuardState {
  /** 设置 → 权限 → 完全访问: the user's word for every script, not for the app itself. */
  readonly fullAccess: boolean
  readonly scripts: readonly { readonly id: string; readonly dirs: readonly string[] }[]
  readonly toolsDirs: readonly string[]
  /** Scripts the user opened for a while (guard@1). */
  readonly grants: readonly { readonly scriptId: string; readonly dirs: readonly string[] }[]
  /** The app's own folders, the program last (a data folder inside it keeps its own name). */
  readonly app: readonly ProtectedDir[]
  /** The agents' workspace: open when it lies inside one of the app's folders (a dev home in the checkout). */
  readonly workspace?: string | undefined
}

/** What is protected now, and what is open, for judgeCall. */
export function guardDirs(state: GuardState): { protectedDirs: ProtectedDir[]; allowed: string[] } {
  const protectedDirs: ProtectedDir[] = []
  const opened = new Set(state.grants.map(g => g.scriptId))
  if (!state.fullAccess) {
    for (const script of state.scripts) if (!opened.has(script.id)) for (const dir of script.dirs) protectedDirs.push({ scriptId: script.id, dir })
    // After the scripts, so a script's own entry names it; covers shared components and downloads too.
    for (const dir of state.toolsDirs) protectedDirs.push({ scriptId: TOOLS, dir })
  }
  protectedDirs.push(...state.app)
  const workspace = state.workspace
  const allowed = [
    ...(workspace !== undefined && owner(resolve(workspace), state.app) !== undefined ? [workspace] : []),
    ...(state.fullAccess ? [] : state.grants.flatMap(g => g.dirs)),
  ]
  return { protectedDirs, allowed }
}

/**
 * @param protectedDirs - directories the agent may not change; a more specific entry should come first.
 * @param allowedDirs - directories the user opened (a grant); they win over any protected parent.
 */
export function judgeCall(call: CallFacts, protectedDirs: readonly ProtectedDir[], allowedDirs: readonly string[] = []): Verdict | undefined {
  const args = (call.args ?? {}) as Record<string, unknown>
  const allowed = allowedDirs.map(dir => ({ scriptId: '', dir }))
  const inside = (path: string) => (owner(path, allowed) === undefined ? owner(path, protectedDirs) : undefined)
  if (FILE_TOOLS.has(call.toolName)) {
    if (call.toolName === 'str_replace_editor' && args['command'] === 'view') return undefined
    for (const path of filePaths(call.toolName, args)) {
      const hit = inside(resolvePath(path, call.cwd))
      if (hit !== undefined) return { blocked: true, scriptId: hit.scriptId, target: path }
    }
    return undefined
  }
  if (SHELL_TOOLS.has(call.toolName)) {
    const command = typeof args['command'] === 'string' ? args['command'] : ''
    if (!WRITING.test(stripReadonlyRedirects(command))) return undefined
    // Run where it was asked to, else in the session's directory (a `git stash` at the checkout's root).
    const workdir = typeof args['workdir'] === 'string' ? resolvePath(args['workdir'], call.cwd) : call.cwd === undefined ? undefined : resolve(call.cwd)
    const here = workdir === undefined ? undefined : inside(workdir)
    if (here !== undefined) return { blocked: true, scriptId: here.scriptId, target: workdir! }
    return named(command, protectedDirs, allowedDirs)
  }
  if (CODE_TOOLS.has(call.toolName)) {
    const code = typeof args['code'] === 'string' ? args['code'] : ''
    if (!CODE_WRITING.test(code)) return undefined
    // Its relative paths and child processes start in the session's directory.
    const here = call.cwd === undefined ? undefined : inside(resolve(call.cwd))
    if (here !== undefined) return { blocked: true, scriptId: here.scriptId, target: call.cwd! }
    return named(code, protectedDirs, allowedDirs)
  }
  if (AGENT_TOOLS.has(call.toolName) && typeof args['cwd'] === 'string') {
    // Working in a script's folder is fine (its writes are checked); the app's own folders are not a place to work.
    const dir = resolvePath(args['cwd'], call.cwd)
    const hit = inside(dir)
    if (hit !== undefined && isAppEntry(hit.scriptId)) return { blocked: true, scriptId: hit.scriptId, target: args['cwd'] }
  }
  return undefined
}

/** The files a file tool call changes: its path argument, or every file an `apply_patch` adds, updates, moves or deletes. */
function filePaths(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName === 'apply_patch') {
    const patch = [args['input'], args['patch']].find((v): v is string => typeof v === 'string') ?? ''
    return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): *(.+?) *$/gm)].map(m => m[1]!)
  }
  return [args['file_path'], args['path'], args['notebook_path']].filter((v): v is string => typeof v === 'string')
}

/** A protected directory the text names (paths inside an opened directory taken out first). */
function named(text: string, protectedDirs: readonly ProtectedDir[], allowedDirs: readonly string[]): Verdict | undefined {
  let normalized = normalize(text)
  for (const dir of allowedDirs) normalized = normalized.split(normalize(dir)).join('')
  for (const entry of protectedDirs) {
    if (normalized.includes(normalize(entry.dir))) return { blocked: true, scriptId: entry.scriptId, target: entry.dir }
  }
  return undefined
}

/** `2>&1`, `> $null`, `>nul` and `2>/dev/null` redirect output, not files. */
function stripReadonlyRedirects(command: string): string {
  return command.replace(/\d?>&\d/g, '').replace(/\d?>\s*(\$null|nul|\/dev\/null)\b/gi, '')
}

function owner(path: string, dirs: readonly ProtectedDir[]): ProtectedDir | undefined {
  return dirs.find(entry => {
    const rel = relative(resolve(entry.dir), path)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
}

function resolvePath(path: string, cwd: string | undefined): string {
  return cwd === undefined ? resolve(path) : resolve(cwd, path)
}

/** Case-insensitive, separator-insensitive form for substring checks (a JS string's `\\` too). */
function normalize(text: string): string {
  return text.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
}

/** Message the agent receives, telling it what to do instead. */
export function denialReason(verdict: Verdict, scriptName: string): string {
  const always = '这一条不能由 agent 解除，完全访问也一样。'
  if (verdict.scriptId === APP_FILES) {
    return [
      `已拦截：这是 MultiGameAssistant 自己的程序文件（源码、安装目录、内置技能和包），agent 不能修改，也不要在这里开子 agent 去改（${verdict.target}）。`,
      '发现软件本身的问题或缺的功能，告诉用户现象和你的判断，由用户决定怎么改。要补充做法，用 skill_save 另存一个自己的技能。',
      always,
    ].join('')
  }
  if (verdict.scriptId === APP_DATA) {
    return [
      `已拦截：这是 MultiGameAssistant 的数据和设置，不能直接改文件（${verdict.target}）。`,
      '用对应的工具：脚本包用 pack_propose，技能用 skill_save，日常周常用 game_routine，脚本设置用 script_config_set，启动方式用 script_launch_set，后台桌面里开程序用 background_program_start；权限、模型这些设置请用户在软件里改。不要运行这里的程序（例如后台桌面的助手）：后台桌面的画面用 screen_capture（target=background 或 background_window）截，状态和里面的窗口用 background_desktop_status；没有这些工具就在回复里写明需要它们。',
      always,
    ].join('')
  }
  if (verdict.scriptId === APP_SETTINGS) {
    return `已拦截：这是软件运行用的 dsh 配置（插件、权限、预设），agent 不能修改（${verdict.target}）。需要改时告诉用户。${always}`
  }
  return [
    `已拦截：${scriptName} 的脚本目录受保护（${verdict.target}）。`,
    '没有用户的明确授权时，不能修改脚本自己的文件。',
    '要改设置，用 script_config_set 修改脚本包允许的配置文件；要更新脚本，用 script_update。',
    '如果确实需要修改代码，请告诉用户原因，由用户在「脚本」页给这个脚本开启临时修改授权。',
  ].join('')
}
