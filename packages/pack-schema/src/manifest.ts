/**
 * `adg.script.yaml`: the machine-readable half of a Script Pack
 *. The other half, `SKILL.md`, is prose for the agent.
 *
 * M1 consumes identity, source, install, config and detect. The run-time
 * sections (launch, tasks, logs, intervention, update) are validated as open
 * objects so packs can already carry them; their schemas tighten in the
 * milestones that execute them (M2 runner, M3 monitor, M5 intervene).
 */
import { ScriptFamily, ScriptId } from '@adg/protocol'
import { z } from 'zod'
import { ScriptRoutine } from './routine.ts'

/** One runtime requirement, checked by the installer's environment checks. */
export const Requirement = z.object({
  /** e.g. `dotnet-desktop-runtime`, `vcredist`, `adb`, `python`, `node`, `emulator`. */
  kind: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** Version range: `>=8`, `>=3.11`, or an exact version. */
  version: z.string().optional(),
  arch: z.enum(['x64', 'x86', 'arm64']).optional(),
  /** Preferred provider, e.g. `mumu` for an emulator. */
  prefer: z.string().optional(),
  /** Reported but never blocks. */
  optional: z.boolean().optional(),
  /** Shown to the user next to the requirement. */
  note: z.string().optional(),
})
export type Requirement = z.infer<typeof Requirement>

/** A file the pack is allowed to write: the only writes the guard permits. */
export const ConfigFile = z.object({
  /** Relative to the install directory; `*` matches within one path segment. */
  path: z.string().min(1).refine(p => !p.split(/[\\/]/).includes('..') && !/^([A-Za-z]:|[\\/])/.test(p), 'must stay inside the install directory'),
  format: z.enum(['json', 'yaml', 'toml', 'ini', 'text']),
  /** Carried over to the new version on update (default true). */
  keepOnUpdate: z.boolean().optional(),
})
export type ConfigFile = z.infer<typeof ConfigFile>

const open = z.record(z.string(), z.unknown())

/** A path relative to the script directory that cannot escape it. */
const RelativePath = z.string().min(1).refine(p => !p.split(/[\\/]/).includes('..') && !/^([A-Za-z]:|[\\/])/.test(p), 'must stay inside the script directory')

/** One task parameter; values are substituted as `{name}` in args and patch values. */
const Regex = z.string().min(1).refine(value => { try { new RegExp(value); return true } catch { return false } }, 'invalid regular expression')

/**
 * The parameter's values come from a list in one of the script's config
 * files (read from the local copy), e.g. MXU instances:
 * `{ file: config/mxu-MaaEnd.json, list: [instances], value: name, detail: controllerName }`.
 */
export const ParamChoices = z.object({
  /** One of `config.files`. */
  file: z.string().min(1),
  /** Keys leading to the array. */
  list: z.array(z.string().min(1)).min(1),
  /** Field of each item that is the parameter's value. */
  value: z.string().min(1),
  /** Field shown to people (default: `value`). */
  label: z.string().optional(),
  /** Field shown beside it, e.g. the controller. */
  detail: z.string().optional(),
  /** Only items whose `field` matches (a regular expression, case-insensitive). */
  where: z.object({ field: z.string().min(1), match: Regex }).optional(),
  /**
   * New items may be made by copying an existing one (the first that
   * matches `where`), so the structure stays the script's own; `set` fields
   * are templates over `{name}` and `{uuid}`.
   */
  create: z.object({ set: z.record(z.string(), z.string()) }).optional(),
})
export type ParamChoices = z.infer<typeof ParamChoices>

export const TaskParam = z.object({
  type: z.enum(['string', 'integer', 'number', 'boolean']),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  /** Allowed values (for `string` / `integer`). */
  enum: z.array(z.union([z.string(), z.number()])).min(1).optional(),
  /** Allowed values read from the script's config. */
  choices: ParamChoices.optional(),
  description: z.string().optional(),
})
export type TaskParam = z.infer<typeof TaskParam>

/** A key, an array index, or the array item whose `field` equals `equals` (a template). */
export const PathSegment = z.union([
  z.string().min(1),
  z.number().int().min(0),
  z.object({ where: z.object({ field: z.string().min(1), equals: z.string() }) }),
])
export type PathSegment = z.infer<typeof PathSegment>

/**
 * One config edit made for a run: set `value` at `path` (an array, so keys
 * containing dots stay intact). String values are templates.
 */
export const ConfigPatch = z.object({
  file: RelativePath,
  /** A missing file is skipped with a warning unless required. */
  required: z.boolean().default(false),
  /**
   * Apply only then. `emulator-managed`: MultiGameAssistant started the
   * emulator (MuMu), so the script's own "start the emulator" goes off; with a
   * manual ADB address the script keeps starting its emulator itself.
   */
  when: z.enum(['emulator-managed']).optional(),
  set: z.array(z.object({
    path: z.array(PathSegment).min(1),
    value: z.unknown(),
    /** What this change does, for people: shown in the script's guide (e.g. 「启动 MAA 后直接开始任务」). */
    note: z.string().optional(),
  })).min(1),
})
export type ConfigPatch = z.infer<typeof ConfigPatch>

/** What a task occupies while it runs; the orchestrator serializes conflicts. */
export const Resources = z.object({
  /** `desktop`: takes the mouse and keyboard; `window`: background window input; `adb`: an emulator; `none`. */
  input: z.enum(['desktop', 'window', 'adb', 'none']).default('none'),
  /** Emulator provider to prefer for `adb` (e.g. `mumu`). */
  emulator: z.string().optional(),
  /** Game account; two runs on one account never overlap. */
  account: z.string().optional(),
})
export type Resources = z.infer<typeof Resources>

export const Task = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  title: z.string().min(1),
  description: z.string().optional(),
  /** What a user might say for this task; helps the agent match requests. */
  utterances: z.array(z.string()).default([]),
  params: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), TaskParam).default({}),
  /** Arguments appended to `launch.args`; templates. */
  args: z.array(z.string()).default([]),
  /** Config edits made before launch. */
  patches: z.array(ConfigPatch).default([]),
  resources: Resources.default({ input: 'none' }),
  /**
   * How success is judged from the script's own output: `exit-code` (0 is
   * success; a `done` log line also counts), or `done-log` (a `done` log rule
   * must match; for GUIs whose exit code says nothing).
   */
  success: z.enum(['exit-code', 'done-log']).default('exit-code'),
  /** Typical duration, e.g. `40m`; runs far beyond it are flagged. */
  expectedDuration: z.string().regex(/^\d+(s|m|h)$/).optional(),
})
export type Task = z.infer<typeof Task>

export const Launch = z.object({
  /** Program to start, relative to the script directory. */
  exe: RelativePath,
  args: z.array(z.string()).default([]),
  /** Working directory relative to the script directory (default: the script directory). */
  cwd: RelativePath.optional(),
  /** Stop the program once a `done` log rule matches (for GUIs that stay open). */
  stopAfterDone: z.boolean().default(false),
  /** Seconds to wait after a `done` match before stopping. */
  stopGraceSeconds: z.number().int().min(0).max(600).default(10),
  /**
   * The script's own settings window, opened in a settings session: the
   * local config is put in place, the user changes settings there, and what
   * the script saves is kept in the local copy. Omitted: the main program
   * (`exe` + `args`) is opened instead, which suits GUIs that are their own
   * settings window; declare it when the main program starts working on its own.
   */
  settings: z.object({
    exe: RelativePath,
    args: z.array(z.string()).default([]),
  }).optional(),
})
export type Launch = z.infer<typeof Launch>

/**
 * How a log's bytes are decoded. `auto`: each line as UTF-8 when valid,
 * otherwise as GBK/GB18030 (what Windows programs print in the console code
 * page on Chinese systems).
 */
export const LogEncoding = z.enum(['auto', 'utf-8', 'gbk', 'utf-16le'])
export type LogEncoding = z.infer<typeof LogEncoding>

export const LogSource = z.union([
  z.object({ stdout: z.literal(true), encoding: LogEncoding.default('auto') }),
  z.object({ path: RelativePath, encoding: LogEncoding.default('auto') }),
])
export type LogSource = z.infer<typeof LogSource>

export const LogRule = z.object({
  /** Regular expression tested against each line. */
  match: z.string().min(1).refine(value => { try { new RegExp(value); return true } catch { return false } }, 'invalid regular expression'),
  /**
   * `done`: the run's work finished successfully; `error`: something failed
   * (the run fails unless a later `done` overrides it, and the monitor raises
   * an incident); `warning`: worth recording (an incident, not pushed by
   * default) without failing the run, e.g. errors the script retries itself;
   * `progress` / `info` are shown only.
   */
  level: z.enum(['info', 'progress', 'done', 'warning', 'error']),
  tag: z.string().optional(),
})
export type LogRule = z.infer<typeof LogRule>

const Duration = z.string().regex(/^\d+(s|m|h)$/, 'a duration like 90s, 8m or 2h')

export const Logs = z.object({
  sources: z.array(LogSource).min(1).default([{ stdout: true, encoding: 'auto' }]),
  rules: z.array(LogRule).default([]),
  /** No new script log line for this long counts as stalled (monitor incident, `recovery` on `stalled`). */
  stallAfter: Duration.optional(),
})
export type Logs = z.infer<typeof Logs>

/**
 * L0 recovery: what the monitor does by itself when a
 * rule tag matches, the run stalls, or the run fails. Entries for the same
 * event run in order; `max` limits how often per run chain (a run and its
 * restarts). Anything not handled here is pushed to the user.
 */
const Scalar = z.union([z.string(), z.number(), z.boolean()])

/**
 * One way the script is told to start the game: the value at `path` equals
 * `equals`, or (`some`) the list at `path` (or the one object there) has an
 * item whose fields all match: a value, or `{ match }` (a regular
 * expression, case-insensitive), e.g. an enabled 「启动游戏」 task.
 */
export const SelfLaunchCondition = z.object({
  file: z.string().min(1),
  path: z.array(PathSegment).min(1),
  equals: Scalar.optional(),
  some: z.record(z.string().min(1), z.union([Scalar, z.object({ match: Regex })])).optional(),
  /** What it is, for people: 「实例里勾选了启动游戏」. */
  note: z.string().optional(),
}).refine(c => (c.equals === undefined) !== (c.some === undefined), 'selfLaunch 的条件要写 equals 或 some 其中一个')
export type SelfLaunchCondition = z.infer<typeof SelfLaunchCondition>

/**
 * The game a script plays, so MultiGameAssistant can start it for scripts that
 * do not, and leave it alone for those that do.
 */
export const Game = z.object({
  name: z.string().optional(),
  /** Started in the emulator before `adb` tasks. */
  android: z.object({ package: z.string().regex(/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/, 'an Android package name like com.example.game') }).optional(),
  /** The PC game for `desktop` tasks: its process name; the program's path is a per-user setting. */
  pc: z.object({
    process: z.string().min(1).optional(),
    /** Names to look for when finding the program (installed programs, shortcuts, folders): the game's, its launcher's. */
    keywords: z.array(z.string().min(2)).optional(),
  }).optional(),
  /**
   * When the script starts the game itself: `always`, `never`, or when any
   * of these conditions holds in the config the run uses (task parameters
   * fill `{placeholders}` in `where` segments, e.g. the chosen instance).
   */
  selfLaunch: z.union([
    z.enum(['always', 'never']),
    z.array(SelfLaunchCondition).min(1),
  ]).default('never'),
  /** Seconds to give the game after starting it, before the script starts. */
  startupSeconds: z.number().int().min(0).max(600).default(30),
})
export type Game = z.infer<typeof Game>

/**
 * How the script, with its game, does in the background desktop (后台桌面: a Windows child session where
 * `desktop` and `window` tasks run without taking the person's mouse and keyboard). Absent: not known yet.
 */
export const Background = z.object({
  /** `yes`: tried there and works; `no`: does not (say why in `note`). */
  support: z.enum(['yes', 'no']),
  /** The screen size the game needs, like `1920x1080`: the background desktop is set to it for these runs. */
  resolution: z.string().regex(/^\d{3,4}x\d{3,4}$/, 'a size like 1920x1080').refine(size => {
    const [width, height] = size.split('x').map(Number)
    return width! >= 800 && width! <= 3840 && height! >= 600 && height! <= 2160
  }, 'between 800x600 and 3840x2160').optional(),
  /** For people, short: why not, or what to set first (in the game or the script) for it to work there. */
  note: z.string().min(1).max(300).optional(),
})
export type Background = z.infer<typeof Background>

export const Recovery = z.object({
  /** A log rule tag, `stalled`, or `failed`. */
  on: z.string().min(1),
  /**
   * `reconnect-adb`: reconnect the run's emulator over ADB (starting the
   * instance again if it is down); `restart`: stop the run and start the same
   * task again; `stop`: stop the run.
   */
  do: z.enum(['reconnect-adb', 'restart', 'stop']),
  max: z.number().int().min(1).max(10).default(1),
})
export type Recovery = z.infer<typeof Recovery>

/** A text people read in the guide. */
const Text = z.string().trim().min(1)

/** A key in one of the script's config files, as `ConfigPatch` writes it. */
const KeyRef = z.object({
  /** One of `config.files` (a path it lists, or a file its `*` matches). */
  file: z.string().min(1),
  path: z.array(PathSegment).min(1),
})

/**
 * The user guide: what someone needs to use the script, written for them in
 * plain words (the 脚本 page shows it). What each task and parameter does is
 * the tasks' own `title` / `description` and their params' `description`;
 * what a run changes for itself is the tasks' patches, explained by each
 * change's `note`. Notes for the agent (evidence, limits, open questions)
 * belong in SKILL.md, not here.
 */
export const Guide = z.object({
  /** What the script does and how (on an emulator, or holding the mouse), in a few sentences. */
  overview: Text,
  /** One-time setup before the first run, in order: what to set in the script's own window. */
  setup: z.array(Text).default([]),
  /** What to check before each run. */
  checks: z.array(Text).default([]),
  /** The script's features and how each is turned on. */
  features: z.array(z.object({
    title: Text,
    description: Text.optional(),
    /** How to turn it on in the script's own window: where it is and what to pick. */
    enable: Text,
    /** The config keys behind that setting and the value that turns it on. */
    config: z.array(KeyRef.extend({ value: z.unknown() })).default([]),
    /** Tasks that do it, by id. */
    tasks: z.array(z.string()).default([]),
  })).default([]),
  /** The config files: what each holds and the keys that matter. */
  config: z.array(z.object({
    file: z.string().min(1),
    /** What the file holds and when the script reads it. */
    about: Text,
    keys: z.array(z.object({
      path: z.array(PathSegment).min(1),
      /** What the key does. */
      meaning: Text,
      /** Its values and what each means, e.g. 「True 开，False 关」. */
      values: Text.optional(),
      /** Its default, as the script writes it. */
      default: z.union([z.string(), z.number(), z.boolean()]).optional(),
      /** What to set it to for use with MultiGameAssistant, and why. */
      advice: Text.optional(),
    })).default([]),
  })).default([]),
  /** Common problems: what is seen (a log message in the script's own words, or a symptom), what it means, what to do. */
  troubleshooting: z.array(z.object({
    problem: Text,
    cause: Text.optional(),
    fix: Text,
    /** The log rule it comes from (a rule's tag). */
    tag: z.string().optional(),
  })).default([]),
})
export type Guide = z.infer<typeof Guide>

/** An MCP server name: the namespace its tools are called under (`script_mcp_call server=…`). */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/**
 * One MCP (Model Context Protocol) server the script provides, through which
 * the agent can drive the script directly (its tools) instead of, or beside,
 * starting tasks with `script_run`. Either read from the script's own MCP
 * config file (`from`, so it follows the script's updates) or written out
 * here (`transport` with `command` or `url`). Strings may use `{dir}` (the
 * script directory); a relative `command` is found in the script directory.
 */
export const McpServer = z.object({
  name: z.string().regex(MCP_SERVER_NAME, 'letters, digits, _ and -, at most 32'),
  /** The entry in one of the script's MCP config files (`.mcp.json`, `.vscode/mcp.json`…): `server` defaults to `name`. */
  from: z.object({ file: RelativePath, server: z.string().min(1).optional() }).optional(),
  /** `stdio`: a program the app starts; `http` (Streamable HTTP) / `sse`: a service at `url`. */
  transport: z.enum(['stdio', 'http', 'sse']).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: RelativePath.optional(),
  url: z.string().regex(/^https?:\/\//, 'an http(s) URL').optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** The service runs inside the script's own program: start the script (its window or a task) before connecting. */
  needsRunning: z.boolean().default(false),
  /** What the server can do, for the agent. */
  description: z.string().optional(),
}).superRefine((server, issues) => {
  if (server.from !== undefined) return
  if (server.transport === undefined) issues.addIssue({ code: 'custom', path: ['transport'], message: 'give transport (stdio, http or sse), or from: the script\'s MCP config file' })
  else if (server.transport === 'stdio' && server.command === undefined) issues.addIssue({ code: 'custom', path: ['command'], message: 'a stdio server needs command' })
  else if (server.transport !== 'stdio' && server.url === undefined) issues.addIssue({ code: 'custom', path: ['url'], message: `a ${server.transport} server needs url` })
})
export type McpServer = z.infer<typeof McpServer>

/**
 * How the agent uses the script over MCP. `servers` empty with `note`: the
 * script has MCP configuration but it is not usable here (and why).
 */
export const Mcp = z.object({
  servers: z.array(McpServer).default([]),
  /** For the agent: what to do over MCP rather than with tasks, in which order, what to check first. */
  usage: z.string().optional(),
  /** Notes on particular tools: what each is for, its arguments, the task it stands for. */
  tools: z.array(z.object({
    name: z.string().min(1),
    /** Which server's (default: the only one). */
    server: z.string().regex(MCP_SERVER_NAME).optional(),
    use: z.string().min(1),
    /** The pack task it does the same as, by id. */
    task: z.string().optional(),
  })).default([]),
  /** Why `servers` is empty though the script has MCP configuration. */
  note: z.string().optional(),
})
export type Mcp = z.infer<typeof Mcp>

/** Whether `file` is one of the declared config files (`*` matches within one path segment). */
export function declaresFile(files: readonly { path: string }[], file: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
  return files.some(f => {
    if (!f.path.includes('*')) return norm(f.path) === norm(file)
    const pattern = norm(f.path).split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
    return new RegExp(`^${pattern}$`).test(norm(file))
  })
}

export const ScriptManifest = z.object({
  id: ScriptId,
  name: z.string().min(1),
  description: z.string().optional(),
  family: ScriptFamily.optional(),
  /** Pack schema revision this file was written for. */
  schema: z.literal(1).default(1),
  source: z.object({
    github: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
    homepage: z.url().optional(),
    release: z.object({
      /** Glob(s) for the release asset to install, tried in order; `{version}` is the tag without a leading `v`. */
      asset: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
      channel: z.enum(['stable', 'prerelease']).default('stable'),
    }).optional(),
    /**
     * The project's resource on Mirror酱 (mirrorchyan.com): with the user's
     * CDK, updates download from there (incremental when possible) instead of GitHub.
     */
    mirrorchyan: z.object({
      rid: z.string().min(1).max(100),
      /** Uploaded per system and architecture (asked with os=windows, arch=x64). */
      platform: z.boolean().default(true),
    }).optional(),
  }).default({}),
  install: z.object({
    requires: z.array(Requirement).default([]),
    /** Path inside the extracted archive to treat as the install root, when the archive nests it. */
    root: z.string().optional(),
    /**
     * Where an imported directory's version is written, so it can be checked
     * for updates: a file (its `json` key path, or the first group of
     * `pattern`), or a program's file version. Without it the usual places
     * are tried (interface.json, version.txt…, the programs' file versions).
     */
    version: z.union([
      z.object({ file: RelativePath, json: z.array(z.string().min(1)).min(1).optional(), pattern: Regex.optional() }),
      z.object({ exe: RelativePath }),
    ]).optional(),
  }).default({ requires: [] }),
  config: z.object({ files: z.array(ConfigFile).default([]) }).default({ files: [] }),
  /** How an existing directory is recognized as this script (local import). */
  detect: z.object({
    /** Every listed path must exist, relative to the directory. */
    files: z.array(z.string().min(1)).min(1),
  }).optional(),
  launch: Launch.optional(),
  tasks: z.array(Task).default([]),
  logs: Logs.default({ sources: [{ stdout: true, encoding: 'auto' }], rules: [] }),
  recovery: z.array(Recovery).default([]),
  /** The game's 日常 / 周常 this script does, and how a run shows each was done (routine.ts). */
  routines: z.array(ScriptRoutine).default([]),
  game: Game.optional(),
  /** How it does in the background desktop (后台桌面). */
  background: Background.optional(),
  /** The user guide shown on the 脚本 page. */
  guide: Guide.optional(),
  /** The script's MCP servers and how the agent drives the script through them. */
  mcp: Mcp.optional(),
  intervention: open.optional(),
  update: open.optional(),
}).superRefine((manifest, issues) => {
  const ids = new Set<string>()
  manifest.tasks.forEach((task, index) => {
    if (ids.has(task.id)) issues.addIssue({ code: 'custom', path: ['tasks', index, 'id'], message: `duplicate task id ${task.id}` })
    ids.add(task.id)
    if (manifest.launch === undefined) issues.addIssue({ code: 'custom', path: ['launch'], message: 'tasks need a launch section' })
  })
  const routineIds = new Set<string>()
  manifest.routines.forEach((routine, index) => {
    if (routineIds.has(routine.id)) issues.addIssue({ code: 'custom', path: ['routines', index, 'id'], message: `duplicate routine id ${routine.id}` })
    routineIds.add(routine.id)
    routine.tasks?.forEach((task, at) => {
      if (!ids.has(task)) issues.addIssue({ code: 'custom', path: ['routines', index, 'tasks', at], message: `no task ${task}` })
    })
  })
  const tags = new Set(['stalled', 'failed', ...manifest.logs.rules.map(r => r.tag ?? r.level)])
  manifest.recovery.forEach((entry, index) => {
    if (!tags.has(entry.on)) issues.addIssue({ code: 'custom', path: ['recovery', index, 'on'], message: `no log rule has tag ${entry.on} (use a rule tag, stalled or failed)` })
  })
  const mcp = manifest.mcp
  if (mcp !== undefined) {
    const names = new Set<string>()
    mcp.servers.forEach((server, index) => {
      if (names.has(server.name)) issues.addIssue({ code: 'custom', path: ['mcp', 'servers', index, 'name'], message: `duplicate MCP server ${server.name}` })
      names.add(server.name)
    })
    mcp.tools.forEach((tool, index) => {
      if (tool.server !== undefined && !names.has(tool.server)) issues.addIssue({ code: 'custom', path: ['mcp', 'tools', index, 'server'], message: `no MCP server ${tool.server}` })
      if (tool.server === undefined && names.size > 1) issues.addIssue({ code: 'custom', path: ['mcp', 'tools', index, 'server'], message: 'several MCP servers: say which one' })
      if (tool.task !== undefined && !ids.has(tool.task)) issues.addIssue({ code: 'custom', path: ['mcp', 'tools', index, 'task'], message: `no task ${tool.task}` })
    })
    if (mcp.servers.length === 0 && (mcp.note ?? '').trim() === '') issues.addIssue({ code: 'custom', path: ['mcp', 'note'], message: 'no MCP servers: say why in note' })
  }
  const guide = manifest.guide
  if (guide === undefined) return
  const file = (name: string, path: (string | number)[]) => {
    if (!declaresFile(manifest.config.files, name)) issues.addIssue({ code: 'custom', path, message: `${name} is not one of config.files` })
  }
  guide.features.forEach((feature, index) => {
    feature.config.forEach((key, k) => file(key.file, ['guide', 'features', index, 'config', k, 'file']))
    feature.tasks.forEach((task, t) => {
      if (!ids.has(task)) issues.addIssue({ code: 'custom', path: ['guide', 'features', index, 'tasks', t], message: `no task ${task}` })
    })
  })
  guide.config.forEach((entry, index) => file(entry.file, ['guide', 'config', index, 'file']))
  guide.troubleshooting.forEach((entry, index) => {
    if (entry.tag !== undefined && !tags.has(entry.tag)) issues.addIssue({ code: 'custom', path: ['guide', 'troubleshooting', index, 'tag'], message: `no log rule has tag ${entry.tag}` })
  })
})
export type ScriptManifest = z.infer<typeof ScriptManifest>
export type ScriptManifestInput = z.input<typeof ScriptManifest>
