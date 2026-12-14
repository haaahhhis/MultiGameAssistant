/**
 * @adg/pack-schema — the Script Pack and Game Pack contracts shared by host
 * plugins and UIs.
 *
 * A Script Pack (`<pack dir>/<id>/`) is `adg.script.yaml` (this schema) plus
 * `SKILL.md` for the agent; a Game Pack is `game.yaml` plus `GAME.md`. Core
 * code only reads packs; nothing here names a particular script or game.
 */
export {
  Background, ConfigFile, ConfigPatch, declaresFile, Game, Guide, Launch, LogEncoding, LogRule, Logs, LogSource, Mcp, MCP_SERVER_NAME, McpServer, ParamChoices, PathSegment, Recovery, Requirement, Resources, ScriptManifest, SelfLaunchCondition, Task, TaskParam,
  type ScriptManifestInput,
} from './manifest.ts'
export { guideIssues, guideView, keyText, valueText } from './guide.ts'
export { renderTask, TaskInputError, type RenderedTask } from './render.ts'
export { PackError, parseManifest, strayKeys } from './parse.ts'
export { GAME_GUIDE_FILE, GAME_MANIFEST_FILE, GameManifest, GameSource, HoyoSource, parseGameManifest, PoolSource, SmwSource, SraSource, SteamSource, type GameManifestInput } from './game.ts'
export { GameRoutine, RoutinePeriod, routineLogs, ScriptRoutine, WeeklyReset } from './routine.ts'
export { parseJsonc, stripJsonc } from './jsonc.ts'
export { chooseAsset, expand, globToRegExp, versionOfTag, type AssetChoice } from './match.ts'
export { isScriptLauncher, launchCommand, type LaunchCommand } from './launch.ts'
export { patternIssues } from './patterns.ts'

/** File names inside a pack directory. */
export const MANIFEST_FILE = 'adg.script.yaml'
export const SKILL_FILE = 'SKILL.md'
