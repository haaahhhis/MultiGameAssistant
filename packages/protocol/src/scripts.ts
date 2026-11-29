/**
 * `scripts@1`: the script library — packs, installs from GitHub releases,
 * local imports, side-by-side versions, environment checks.
 * Served by `@adg/script-registry`, not by the gateway itself.
 */
import { z } from 'zod'

export const SCRIPTS_CAPABILITY = 'scripts'

/** How a script is driven. */
export const ScriptFamily = z.enum(['maafw-pi', 'cli', 'gui-config', 'generic-process', 'visual'])
export type ScriptFamily = z.infer<typeof ScriptFamily>

/** Script and pack ids: also directory names under the tools directory. */
export const ScriptId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'use lowercase letters, digits, dot, dash or underscore (max 64)')

/** `owner/repo` on GitHub. */
export const GitHubRepo = z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'use owner/repo')

/** A resource id on Mirror酱, e.g. `MAA`, `BGI`. */
export const MirrorRid = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'use the resource id, e.g. MAA or BGI')

export const ScriptSource = z.discriminatedUnion('kind', [
  /** Installed by MultiGameAssistant into the tools directory. */
  z.object({ kind: z.literal('github'), repo: z.string() }),
  /** Installed into the tools directory from Mirror酱 (`platform`: asked with os and arch; `os` / `arch` each on its own). */
  z.object({ kind: z.literal('mirrorchyan'), rid: z.string(), platform: z.boolean(), os: z.boolean().optional(), arch: z.boolean().optional() }),
  /** A directory the user already had; used in place, never moved or deleted. */
  z.object({ kind: z.literal('local'), path: z.string() }),
])
export type ScriptSource = z.infer<typeof ScriptSource>

export const ScriptVersion = z.object({
  version: z.string(),
  dir: z.string(),
  installedAt: z.number(),
  asset: z.object({ name: z.string(), size: z.number() }).optional(),
  current: z.boolean(),
})
export type ScriptVersion = z.infer<typeof ScriptVersion>

export const EnvStatus = z.enum(['ok', 'missing', 'outdated', 'unknown', 'unsupported'])
export type EnvStatus = z.infer<typeof EnvStatus>

/** One runtime requirement of a script and what was found on this machine. */
export const EnvItem = z.object({
  /** Requirement kind, e.g. `dotnet-desktop-runtime`, `vcredist`, `adb`, `python`. */
  kind: z.string(),
  label: z.string(),
  /** Version range asked for, e.g. `>=8`. */
  required: z.string().optional(),
  status: EnvStatus,
  /** What was found (version or path). */
  found: z.string().optional(),
  detail: z.string().optional(),
  /** How it can be fixed, when it is not `ok`. */
  fix: z.object({
    /** `auto`: downloaded and set up without prompts; `installer`: runs an official installer (UAC); `manual`: instructions only. */
    kind: z.enum(['auto', 'installer', 'manual']),
    description: z.string(),
    needsAdmin: z.boolean(),
  }).optional(),
})
export type EnvItem = z.infer<typeof EnvItem>

export const EnvReport = z.object({
  checkedAt: z.number(),
  /** True when every item is `ok` (unsupported items do not count against it). */
  ok: z.boolean(),
  items: z.array(EnvItem),
})
export type EnvReport = z.infer<typeof EnvReport>

/** What a quick look at a directory found; the analyzer (M2) goes deeper. */
export const ProjectProbe = z.object({
  /** Executables and launch scripts near the top of the tree, relative paths. */
  executables: z.array(z.string()),
  /** Marker files found, e.g. `interface.json`, `pyproject.toml`, `README.md`. */
  markers: z.array(z.string()),
  /** Best guess at the adapter family from the markers alone. */
  family: ScriptFamily.optional(),
})
export type ProjectProbe = z.infer<typeof ProjectProbe>

/** Where an update channel came from: how it was installed, its pack, MultiGameAssistant's list of known projects, or the user. */
export const ChannelFrom = z.enum(['install', 'pack', 'known', 'user'])
export type ChannelFrom = z.infer<typeof ChannelFrom>

/**
 * Where a script's updates can come from, each on its own: with a Mirror酱
 * CDK Mirror酱 is used first, else GitHub; a script only on Mirror酱 can be
 * checked without a CDK but needs one to download.
 */
export const UpdateChannels = z.object({
  github: z.object({ repo: z.string(), from: ChannelFrom }).optional(),
  mirrorchyan: z.object({ rid: z.string(), from: ChannelFrom }).optional(),
})
export type UpdateChannels = z.infer<typeof UpdateChannels>

/** Which version an imported directory holds, and where that was read (`interface.json`, `MAA.exe 的文件属性`, `更新`…). */
export const LocalVersion = z.object({ version: z.string(), from: z.string() })
export type LocalVersion = z.infer<typeof LocalVersion>

/** What the agent wrote about a script (what it is, which game, what it does), on the user's request. */
export const ScriptSummary = z.object({
  state: z.enum(['running', 'done', 'failed']),
  at: z.number(),
  /** The summary; on failure, why. */
  text: z.string().optional(),
  /** The agent session that wrote it. */
  sessionId: z.string().optional(),
})
export type ScriptSummary = z.infer<typeof ScriptSummary>

export const ScriptInfo = z.object({
  id: z.string(),
  name: z.string(),
  source: ScriptSource,
  /** Script Pack describing it, when one matches. */
  packId: z.string().optional(),
  family: ScriptFamily.optional(),
  /** Current version and its directory; local imports use `local`. */
  current: z.string().optional(),
  dir: z.string().optional(),
  versions: z.array(ScriptVersion),
  env: EnvReport.optional(),
  probe: ProjectProbe.optional(),
  update: z.object({ latest: z.string(), available: z.boolean(), checkedAt: z.number() }).optional(),
  /** Where its updates come from. */
  channels: UpdateChannels,
  /** The entry of the known-project list it was recognized as (no pack describes it). */
  known: z.string().optional(),
  /** The version found in a local import's directory; absent when it could not be read. */
  localVersion: LocalVersion.optional(),
  /** The last in-place update of a local import, which can be undone. */
  undo: z.object({ from: z.string().optional(), to: z.string(), at: z.number() }).optional(),
  /** Job currently working on this script. */
  jobId: z.string().optional(),
  addedAt: z.number(),
  summary: ScriptSummary.optional(),
  /**
   * The script was updated after its (non-built-in) pack was written or last
   * checked: `from` the version the pack is for, `to` the version now. The
   * user is asked whether the agent should read the changelog and check it.
   */
  packReview: z.object({ from: z.string().optional(), to: z.string() }).optional(),
  /**
   * 优化脚本: clean runs since it was last optimized (or the offer turned down),
   * when that was, and `due` when the app offers it: `runs` enough of them to
   * learn from, `updated` it went through on a new version.
   */
  optimize: z.object({ runs: z.number(), at: z.number().optional(), due: z.enum(['runs', 'updated']).optional() }).optional(),
})
export type ScriptInfo = z.infer<typeof ScriptInfo>

/** A Script Pack that can be installed or is already in use. */
export const PackSummary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  repo: z.string().optional(),
  /** Its resource id on Mirror酱, when it is published there. */
  mirrorchyan: z.string().optional(),
  family: ScriptFamily.optional(),
  /** Shipped with MultiGameAssistant (false: in the user's pack directory). */
  builtin: z.boolean(),
  /** A script with this pack is in the library. */
  installed: z.boolean(),
  /** The user's own (the agent wrote it, in the user's pack directory): `scripts/packs/remove` deletes it. */
  own: z.boolean().optional(),
  /** Problems loading the pack, if any; the pack is skipped. */
  error: z.string().optional(),
})
export type PackSummary = z.infer<typeof PackSummary>

/**
 * A script's user guide as the 脚本 page shows it, made from its pack: the
 * pack's `guide`, its tasks and parameters, and the config changes its runs
 * make for themselves. Keys are written `Configurations › Default › Start.RunDirectly`;
 * values with run facts in them say so (「模拟器的 ADB 地址」).
 */
export const PackGuide = z.object({
  packId: z.string(),
  name: z.string(),
  builtin: z.boolean(),
  /** The pack has a written guide; without one only its tasks and run changes are known. */
  written: z.boolean(),
  overview: z.string().optional(),
  tasks: z.array(z.object({
    id: z.string(),
    title: z.string(),
    description: z.string().optional(),
    utterances: z.array(z.string()),
    /** `desktop` takes the mouse and keyboard; `adb` an emulator; `window` the game's window in the background. */
    input: z.enum(['desktop', 'window', 'adb', 'none']),
    expectedDuration: z.string().optional(),
    params: z.array(z.object({
      name: z.string(),
      type: z.enum(['string', 'integer', 'number', 'boolean']),
      description: z.string().optional(),
      default: z.string().optional(),
      /** Its allowed values: listed, or where they come from. */
      values: z.string().optional(),
    })),
  })),
  setup: z.array(z.string()),
  checks: z.array(z.string()),
  features: z.array(z.object({
    title: z.string(),
    description: z.string().optional(),
    enable: z.string(),
    config: z.array(z.object({ file: z.string(), key: z.string(), value: z.string() })),
    /** Titles of the tasks that do it. */
    tasks: z.array(z.string()),
  })),
  config: z.array(z.object({
    file: z.string(),
    about: z.string().optional(),
    keys: z.array(z.object({ key: z.string(), meaning: z.string(), values: z.string().optional(), default: z.string().optional(), advice: z.string().optional() })),
    /** What runs set in it for themselves; the file is put back after each run. */
    changes: z.array(z.object({
      key: z.string(),
      value: z.string(),
      note: z.string().optional(),
      /** Only then (e.g. 本应用启动了模拟器时). */
      when: z.string().optional(),
      /** Titles of the tasks that make it. */
      tasks: z.array(z.string()),
    })),
  })),
  troubleshooting: z.array(z.object({ problem: z.string(), cause: z.string().optional(), fix: z.string() })),
})
export type PackGuide = z.infer<typeof PackGuide>

/** What Mirror酱 says about a resource (no CDK needed). */
export const MirrorLookup = z.object({
  rid: z.string(),
  version: z.string(),
  platform: z.boolean(),
  os: z.boolean().optional(),
  arch: z.boolean().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  repo: z.string().optional(),
})
export type MirrorLookup = z.infer<typeof MirrorLookup>

export const MirrorSearchItem = z.object({
  rid: z.string(),
  name: z.string(),
  description: z.string(),
  repo: z.string().optional(),
  url: z.string().optional(),
  /** A script with this resource is in the library. */
  installed: z.boolean(),
  /** A pack or MultiGameAssistant's list knows it (curated). */
  known: z.boolean(),
})
export type MirrorSearchItem = z.infer<typeof MirrorSearchItem>

/** A project MultiGameAssistant knows where to update from without a pack. */
export const KnownProjectSummary = z.object({
  id: z.string(),
  name: z.string(),
  repo: z.string().optional(),
  mirrorchyan: z.string().optional(),
  /** A script with this project is in the library. */
  installed: z.boolean(),
})
export type KnownProjectSummary = z.infer<typeof KnownProjectSummary>

export const ReleaseAsset = z.object({ name: z.string(), size: z.number(), downloadUrl: z.string(), digest: z.string().optional() })
export type ReleaseAsset = z.infer<typeof ReleaseAsset>

export const ReleaseInfo = z.object({
  tag: z.string(),
  name: z.string(),
  prerelease: z.boolean(),
  publishedAt: z.string().optional(),
  url: z.string().optional(),
  assets: z.array(ReleaseAsset),
  /** Asset MultiGameAssistant would pick for this machine. */
  suggestedAsset: z.string().optional(),
  /** Its release notes (markdown), as published. */
  notes: z.string().optional(),
})
export type ReleaseInfo = z.infer<typeof ReleaseInfo>

export const ScriptJobPhase = z.enum(['queued', 'resolving', 'downloading', 'verifying', 'extracting', 'checking', 'running', 'done', 'failed', 'cancelled'])
export type ScriptJobPhase = z.infer<typeof ScriptJobPhase>

/** How the agent is doing with a waiting setup program: `failed` (no model set up, stopped…) says why. */
export const SetupAgent = z.object({ sessionId: z.string(), taskId: z.string().optional(), state: z.enum(['running', 'failed']), reason: z.string().optional() })
export type SetupAgent = z.infer<typeof SetupAgent>

/**
 * A setup program (NSIS / Inno Setup) an install or update downloaded instead of an archive: it waits to be
 * run — by the agent, or by the user in its own window — and the folder it installed into to be imported.
 */
export const PendingSetupInfo = z.object({
  scriptId: z.string(),
  name: z.string(),
  kind: z.enum(['nsis', 'inno', 'kachina']),
  version: z.string(),
  /** Where it installs (prefilled in its window): a new version folder, or a local import's own. */
  dir: z.string(),
  /** Updating a script already in the library. */
  update: z.boolean(),
  at: z.number(),
  agent: SetupAgent.optional(),
})
export type PendingSetupInfo = z.infer<typeof PendingSetupInfo>

export const ScriptJob = z.object({
  id: z.string(),
  kind: z.enum(['install', 'update', 'env-fix']),
  scriptId: z.string(),
  phase: ScriptJobPhase,
  message: z.string().optional(),
  received: z.number().optional(),
  total: z.number().optional(),
  version: z.string().optional(),
  error: z.string().optional(),
  /** The release was a setup program (not an archive), left for the agent to run into `dir`; in that conversation when the app started one. */
  setup: z.object({ kind: z.enum(['nsis', 'inno', 'kachina']), dir: z.string(), sessionId: z.string().optional() }).optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
})
export type ScriptJob = z.infer<typeof ScriptJob>

/**
 * When a script has a newer version (found before a run, or by the check every few hours):
 * `auto` updates it before its next run; `ask` asks the user first and runs the version it has;
 * `off` only shows it on the script's page.
 */
export const ScriptUpdatePolicy = z.enum(['auto', 'ask', 'off'])
export type ScriptUpdatePolicy = z.infer<typeof ScriptUpdatePolicy>

export const InstallSettings = z.object({
  /** GitHub REST API base. */
  apiBase: z.url({ protocol: /^https?$/ }),
  /**
   * Prefix put before release download URLs (ghproxy style, e.g.
   * `https://ghfast.top/`); empty downloads directly.
   */
  downloadMirror: z.string().trim().max(300),
  /** Retry directly when the mirror fails. */
  mirrorFallback: z.boolean(),
  /** Credential holding an optional GitHub token (raises the API rate limit). */
  tokenRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  /** Installed versions kept per script for rollback, including the current one. */
  keepVersions: z.number().int().min(1).max(10),
  /** Offer pre-releases when no stable release exists. */
  includePrereleases: z.boolean(),
  /** Credential holding the user's Mirror酱 CDK: scripts published there update from it (incremental when possible). */
  cdkRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  /** What happens when a script has a newer version. */
  autoUpdate: ScriptUpdatePolicy,
})
export type InstallSettings = z.infer<typeof InstallSettings>

const Empty = z.object({})

/** One of a script's MCP servers (`scripts/mcp`). */
export const ScriptMcpServer = z.object({
  name: z.string(),
  /** `pack`: its pack names it; `discovered`: only in the script's own MCP config file. */
  source: z.enum(['pack', 'discovered']),
  transport: z.enum(['stdio', 'http', 'sse']),
  /** The program it starts, or its address. */
  target: z.string(),
  /** The script's config file it was read from. */
  file: z.string().optional(),
  /** Served by the script's own program while it runs. */
  needsRunning: z.boolean(),
  description: z.string().optional(),
  /** Why it cannot be used as written. */
  problem: z.string().optional(),
  /** Started without asking: a built-in pack's, or approved before. */
  trusted: z.boolean(),
  connected: z.boolean(),
})
export type ScriptMcpServer = z.infer<typeof ScriptMcpServer>

/** A skill the script ships (`scripts/mcp`). */
export const ScriptSkillItem = z.object({
  name: z.string(),
  description: z.string(),
  /** Its folder in the script directory. */
  path: z.string(),
  problem: z.string().optional(),
  /**
   * Among this app's skills: under which name, whether it is the script's current version, whether it was
   * changed here, and whether the app put it there by itself (as soon as it was found).
   */
  imported: z.object({ name: z.string(), current: z.boolean(), changed: z.boolean(), auto: z.boolean().optional() }).optional(),
})
export type ScriptSkillItem = z.infer<typeof ScriptSkillItem>
const ById = z.object({ id: ScriptId })

export const ScriptRequests = {
  /** Library, plus the packs that could be installed. */
  'scripts/list': {
    capability: SCRIPTS_CAPABILITY,
    params: Empty,
    result: z.object({ scripts: z.array(ScriptInfo), packs: z.array(PackSummary), known: z.array(KnownProjectSummary), setups: z.array(PendingSetupInfo).default([]), toolsDir: z.string() }),
  },
  'scripts/get': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: ScriptInfo,
  },
  /** The script's user guide, from its pack; null without a pack. */
  'scripts/guide': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ guide: PackGuide.nullable() }),
  },
  /**
   * An installed script's program icon (the program its pack opens for its settings, else the one it runs),
   * for its avatar on the 脚本 page. No `icon`: not installed, no pack, or not on Windows.
   */
  'scripts/icon': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ icon: z.object({ mediaType: z.string(), data: z.string() }).optional() }),
  },
  /** Search GitHub repositories; packs whose repo matches are marked. */
  'scripts/search': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ query: z.string().trim().min(1).max(200) }),
    result: z.object({ items: z.array(z.object({ repo: z.string(), description: z.string().optional(), stars: z.number(), packId: z.string().optional() })) }),
  },
  /** Recent releases of a repository, newest first, with the suggested asset. */
  'scripts/releases': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ repo: GitHubRepo, limit: z.number().int().min(1).max(30).optional() }),
    result: z.object({ repo: z.string(), packId: z.string().optional(), releases: z.array(ReleaseInfo) }),
  },
  /**
   * Start installing a release from GitHub (`repo`) or Mirror酱
   * (`mirrorchyan`, needs a CDK); progress arrives as `scripts/job`.
   */
  'scripts/install': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({
      repo: GitHubRepo.optional(),
      /** A Mirror酱 resource id, instead of `repo`; tag and asset do not apply. */
      mirrorchyan: MirrorRid.optional(),
      /** Release tag; omitted takes the latest stable (or pre-release, if allowed and none is stable). */
      tag: z.string().min(1).max(200).optional(),
      /** Asset name; omitted takes the suggested one. */
      asset: z.string().min(1).max(300).optional(),
      /** Install this branch's source instead of a release (a repository without releases gets its default branch anyway). */
      branch: z.string().min(1).max(200).optional(),
      /** Script id; omitted uses the matching pack's id, else the repo name. */
      id: ScriptId.optional(),
    }).refine(p => (p.repo === undefined) !== (p.mirrorchyan === undefined), 'give either repo or mirrorchyan'),
    result: z.object({ jobId: z.string(), scriptId: z.string() }),
  },
  /**
   * Compare the current version with the latest release (Mirror酱 with a CDK,
   * else GitHub). A local import is compared by the version found in its
   * directory, against its update source.
   */
  'scripts/checkUpdate': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ current: z.string().optional(), latest: z.string(), available: z.boolean() }),
  },
  /**
   * Install the latest release next to the current one, carrying the pack's
   * config files over. A local import is updated in its own directory: the
   * files it replaces or removes are backed up first (`scripts/restore`
   * puts them back) and the pack's existing config files are left alone.
   */
  'scripts/update': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ jobId: z.string().optional(), upToDate: z.boolean() }),
  },
  /**
   * Set a script's update channels: a value sets it, `null` turns it off,
   * omitted leaves it, `reset` goes back to the automatic one (its pack's,
   * or the known project's). A script installed from GitHub keeps its
   * repository; one installed from Mirror酱 keeps its resource.
   */
  'scripts/source/set': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({
      id: ScriptId,
      repo: GitHubRepo.nullable().optional(),
      mirrorchyan: MirrorRid.nullable().optional(),
      reset: z.array(z.enum(['repo', 'mirrorchyan'])).optional(),
    }),
    result: ScriptInfo,
  },
  /**
   * Whether a library script is on Mirror酱 (no CDK needed): the projects
   * whose GitHub repository is its repository, else whose name matches.
   */
  'scripts/mirrorchyan/match': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ items: z.array(MirrorSearchItem.extend({ by: z.enum(['repo', 'name']) })), from: z.enum(['mirrorchyan', 'builtin']) }),
  },
  /** Whether Mirror酱 has a resource, and its latest version (no CDK needed). */
  'scripts/mirrorchyan/lookup': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ rid: MirrorRid }),
    result: MirrorLookup,
  },
  /**
   * Search Mirror酱's projects by name, game or id (its project list, read
   * at most once a day; MultiGameAssistant's own list when it cannot be read).
   * Only tools with a Windows build Mirror酱 hands out.
   */
  'scripts/mirrorchyan/search': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ query: z.string().trim().max(100) }),
    result: z.object({
      items: z.array(MirrorSearchItem),
      /** `mirrorchyan`: its list, fresh or from today's cache; `builtin`: it could not be read. */
      from: z.enum(['mirrorchyan', 'builtin']),
      fetchedAt: z.number().optional(),
    }),
  },
  /**
   * The script updated past its pack's version (ScriptInfo.packReview): `check`
   * starts the agent on it (changelog first; a changed pack comes back as a
   * draft), `keep` leaves the pack as it is.
   */
  'scripts/packReview': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: z.string(), decision: z.enum(['check', 'keep']) }),
    result: z.object({ sessionId: z.string().optional() }),
  },
  /** Undo a local import's last in-place update: the old files back, the new ones removed. */
  'scripts/restore': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: ScriptInfo,
  },
  /** Make another installed version current; default: the one before the current. */
  'scripts/rollback': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, version: z.string().optional() }),
    result: ScriptInfo,
  },
  /** Register an existing directory in place. */
  /** Open a waiting setup program's own window (its folder prefilled), for the user to install it; then `scripts/import` its folder. */
  'scripts/setup/open': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ dir: z.string() }),
  },
  /** Hand a waiting setup program to the agent (again). */
  'scripts/setup/agent': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({ sessionId: z.string() }),
  },
  /** Give up a waiting setup program: it is deleted, nothing is installed. */
  'scripts/setup/discard': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: Empty,
  },
  'scripts/import': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({
      path: z.string().trim().min(1).max(1000),
      id: ScriptId.optional(),
      name: z.string().trim().min(1).max(100).optional(),
      /** Pack to describe it with; omitted matches by directory contents. */
      packId: ScriptId.optional(),
    }),
    result: ScriptInfo,
  },
  /**
   * Remove from the library. Installed versions are deleted only with
   * `deleteFiles`; an imported directory is never deleted.
   */
  /**
   * 优化脚本 (ScriptInfo.optimize): `run` starts the 脚本 agent on it (pack summed
   * up again, stall time, skills of its own); `keep` turns this offer down.
   */
  'scripts/optimize': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, decision: z.enum(['run', 'keep']) }),
    result: z.object({ sessionId: z.string().optional() }),
  },
  /** Have the agent sum up what the script is (its README, files, pack); the summary lands in `summary`. */
  'scripts/summarize': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId }),
    result: z.object({ sessionId: z.string() }),
  },
  /** Forget a script; its own script pack (one the agent wrote for it, that no other script uses) goes with it. */
  'scripts/remove': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, deleteFiles: z.boolean().optional() }),
    result: Empty,
  },
  /**
   * Delete one of the user's own script packs (`own`). Scripts it describes
   * stay, without its tasks; packs from the 技能库 are deleted there.
   */
  'scripts/packs/remove': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: z.string().min(1) }),
    result: Empty,
  },
  /**
   * What the script offers agents beyond its tasks: its MCP servers (read
   * from its MCP config files and its pack) and the skills it ships.
   */
  'scripts/mcp': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: z.object({
      servers: z.array(ScriptMcpServer),
      /** The pack's notes for the agent on using them. */
      usage: z.string().optional(),
      note: z.string().optional(),
      skills: z.array(ScriptSkillItem),
    }),
  },
  /** Connect to one of the script's MCP servers and list its tools (the user's click: trusted from then on). */
  'scripts/mcp/probe': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, server: z.string().min(1).max(32) }),
    result: z.object({
      ok: z.boolean(),
      tools: z.array(z.object({ name: z.string(), title: z.string().optional(), description: z.string().optional() })).optional(),
      server: z.object({ name: z.string(), version: z.string() }).optional(),
      error: z.string().optional(),
    }),
  },
  /** Put the script's skills (these, or all) among this app's skills, belonging to the script. */
  'scripts/skills/import': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, names: z.array(z.string().min(1).max(200)).max(50).optional() }),
    result: z.object({
      imported: z.array(z.object({ skill: z.string(), name: z.string(), replaced: z.boolean() })),
      skipped: z.array(z.object({ skill: z.string(), reason: z.string() })),
    }),
  },
  /** Check the script's runtime requirements on this machine. */
  'scripts/envCheck': {
    capability: SCRIPTS_CAPABILITY,
    params: ById,
    result: EnvReport,
  },
  /** Fix one requirement; an `installer` fix shows the system UAC prompt. */
  'scripts/envFix': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ id: ScriptId, kind: z.string().min(1).max(64) }),
    result: z.object({ jobId: z.string() }),
  },
  'scripts/jobs': {
    capability: SCRIPTS_CAPABILITY,
    params: Empty,
    result: z.object({ items: z.array(ScriptJob) }),
  },
  'scripts/jobs/cancel': {
    capability: SCRIPTS_CAPABILITY,
    params: z.object({ jobId: z.string() }),
    result: Empty,
  },
  'scripts/settings': {
    capability: SCRIPTS_CAPABILITY,
    params: Empty,
    result: InstallSettings.extend({ tokenConfigured: z.boolean(), cdkConfigured: z.boolean() }),
  },
  /** Try the Mirror酱 CDK: whether it works, and until when. */
  'scripts/mirrorchyan/check': {
    capability: SCRIPTS_CAPABILITY,
    params: Empty,
    result: z.object({ ok: z.boolean(), message: z.string(), expiresAt: z.number().optional() }),
  },
  'scripts/settings/set': {
    capability: SCRIPTS_CAPABILITY,
    params: InstallSettings.partial(),
    result: InstallSettings,
  },
} as const

export const ScriptNotifications = {
  /** The library or a script changed; re-read `scripts/list` (or `scripts/get` for `id`). */
  'scripts/changed': z.object({ id: z.string().optional() }),
  /** A job's progress or outcome. */
  'scripts/job': ScriptJob,
} as const
