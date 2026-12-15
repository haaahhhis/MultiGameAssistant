import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { test } from 'node:test'
import { appRoot } from '../src/index.ts'
import { APP_DATA, APP_FILES, APP_SETTINGS, denialReason, guardDirs, judgeCall, TOOLS, type ProtectedDir } from '../src/policy.ts'

// A dev checkout and its dev home, as on 2026-11-29.
const REPO = 'C:\\Users\\me\\Desktop\\MultiGameAssistant'
const HOME = 'C:\\Users\\me\\AppData\\Local\\MultiGameAssistant-dev'
const DATA = `${HOME}\\adg\\data`
const PROFILES = `${HOME}\\profiles`
const WORKSPACE = `${HOME}\\adg\\workspace`
const SCRIPT = 'E:\\Games\\March7thAssistant'
const APP: ProtectedDir[] = [{ scriptId: APP_DATA, dir: DATA }, { scriptId: APP_SETTINGS, dir: PROFILES }, { scriptId: APP_FILES, dir: REPO }]
const STATE = { scripts: [{ id: 'm7a', dirs: [SCRIPT] }], toolsDirs: [`${HOME}\\adg\\tools`], grants: [], app: APP, workspace: WORKSPACE }
const judge = (toolName: string, args: unknown, cwd?: string, fullAccess = true) => {
  const { protectedDirs, allowed } = guardDirs({ ...STATE, fullAccess })
  return judgeCall({ toolName, args, cwd }, protectedDirs, allowed)?.scriptId
}

test('what 助手\'s sub-agent did at 15:46 is refused, under full access too', () => {
  const page = 'apps\\web\\src\\plugins\\games\\Routines.tsx'
  assert.equal(judge('subagent', { cwd: REPO, prompt: '在该软件实际源码定位「活动」页面，实施最小端到端修复' }, WORKSPACE), APP_FILES, 'no sub-agent sent to work in the app')
  assert.equal(judge('edit', { file_path: join(REPO, page), old_string: 'a', new_string: 'b' }), APP_FILES)
  assert.equal(judge('write', { file_path: 'apps/web/src/plugins/games/RoutinesSummary.tsx', content: '' }, REPO), APP_FILES, 'relative to the session\'s directory')
  assert.equal(judge('run_code', { code: "await fs.promises.writeFile('apps/web/dist/index.html', html)" }, REPO), APP_FILES, 'a program run in the checkout')
  assert.equal(judge('run_code', { code: `require('fs').writeFileSync(${JSON.stringify(join(REPO, page))}, text)` }, WORKSPACE), APP_FILES, 'a program naming the checkout')
  assert.equal(judge('pwsh', { command: 'pnpm --filter @adg/web build' }, REPO), APP_FILES, 'a build writes dist')
  assert.equal(judge('apply_patch', { input: `*** Begin Patch\n*** Update File: ${page}\n@@\n-a\n+b\n*** End Patch` }, REPO), APP_FILES)
  assert.equal(judge('str_replace_editor', { command: 'create', path: join(REPO, 'x.ts'), file_text: '' }), APP_FILES)
})

test('a git stash, pull or reset at the checkout\'s root is refused; reading it is not', () => {
  assert.equal(judge('pwsh', { command: 'git stash push -- apps/web/src/plugins/games/' }, REPO), APP_FILES)
  assert.equal(judge('pwsh', { command: 'git pull' }, WORKSPACE), undefined, 'not in the checkout')
  assert.equal(judge('bash', { command: 'git reset --hard', workdir: REPO }, WORKSPACE), APP_FILES)
  assert.equal(judge('pwsh', { command: `git -C ${REPO} stash` }, WORKSPACE), APP_FILES)
  assert.equal(judge('pwsh', { command: 'git status; git diff --stat' }, REPO), undefined)
  assert.equal(judge('read', { file_path: join(REPO, 'packages', 'guard', 'src', 'index.ts') }), undefined)
  assert.equal(judge('str_replace_editor', { command: 'view', path: REPO }), undefined)
  assert.equal(judge('working_directory', { cd: REPO }, WORKSPACE), undefined, 'looking around is fine; writes there are checked')
})

test('the app\'s data and dsh\'s settings are changed through their tools, not by hand', () => {
  // Run 2 of the unknown-script test: the pack fixed on disk instead of through pack_propose.
  assert.equal(judge('write', { file_path: `${DATA}\\packs\\bluedaily\\adg.script.yaml`, content: '' }), APP_DATA)
  assert.equal(judge('pwsh', { command: `Set-Content "${DATA}\\permissions.json" '{"mode":"full"}'` }), APP_DATA)
  assert.equal(judge('edit', { file_path: `${PROFILES}\\adg\\cordis.patch.yml`, old_string: 'adg-guard', new_string: '' }), APP_SETTINGS)
  // Reading them is fine, a RegExp's exec included.
  assert.equal(judge('run_code', { code: `const t = fs.readFileSync(${JSON.stringify(`${DATA}\\runs\\r1\\log.jsonl`)}, 'utf8'); /完成任务/.exec(t)` }, WORKSPACE), undefined)
})

test('the workspace and the rest of the disk stay open; scripts follow full access', () => {
  assert.equal(judge('write', { file_path: `${WORKSPACE}\\notes.md`, content: '' }, WORKSPACE), undefined)
  assert.equal(judge('run_code', { code: "fs.writeFileSync('out.json', '{}')" }, WORKSPACE), undefined)
  assert.equal(judge('pwsh', { command: 'Set-Content C:\\temp\\out.txt hi' }, WORKSPACE), undefined)
  assert.equal(judge('subagent', { cwd: SCRIPT }, WORKSPACE), undefined, 'a script\'s folder is a place to work')
  // Full access opens the scripts and the tools directory; asking mode keeps them.
  assert.equal(judge('write', { file_path: `${SCRIPT}\\config.yaml`, content: '' }), undefined)
  assert.equal(judge('write', { file_path: `${SCRIPT}\\config.yaml`, content: '' }, WORKSPACE, false), 'm7a')
  assert.equal(judge('write', { file_path: `${HOME}\\adg\\tools\\x.zip`, content: '' }, WORKSPACE, false), TOOLS)
  assert.equal(judge('write', { file_path: join(REPO, 'a.ts'), content: '' }, WORKSPACE, false), APP_FILES)
})

test('which folders are protected: the app always, scripts unless full access, grants only for scripts', () => {
  const ids = (fullAccess: boolean) => guardDirs({ ...STATE, fullAccess }).protectedDirs.map(d => d.scriptId)
  assert.deepEqual(ids(true), [APP_DATA, APP_SETTINGS, APP_FILES])
  assert.deepEqual(ids(false), ['m7a', TOOLS, APP_DATA, APP_SETTINGS, APP_FILES])
  const granted = guardDirs({ ...STATE, fullAccess: false, grants: [{ scriptId: 'm7a', dirs: [SCRIPT] }] })
  assert.deepEqual(granted.protectedDirs.map(d => d.scriptId), [TOOLS, APP_DATA, APP_SETTINGS, APP_FILES])
  assert.deepEqual(granted.allowed, [SCRIPT])
  // A dev home kept inside the checkout: its workspace stays open, nothing else of it.
  const inside = { ...STATE, fullAccess: true, workspace: `${REPO}\\.home\\adg\\workspace` }
  const { protectedDirs, allowed } = guardDirs(inside)
  assert.deepEqual(allowed, [inside.workspace])
  assert.equal(judgeCall({ toolName: 'write', args: { file_path: `${inside.workspace}\\a.md` } }, protectedDirs, allowed), undefined)
  assert.equal(judgeCall({ toolName: 'write', args: { file_path: `${REPO}\\.home\\adg\\data\\x` } }, protectedDirs, allowed)?.scriptId, APP_FILES)
})

test('the refusals say what to do instead, and that full access does not lift them', () => {
  const reason = (scriptId: string) => denialReason({ blocked: true, scriptId, target: 'x' }, '')
  assert.match(reason(APP_FILES), /程序文件.*告诉用户.*完全访问也一样/)
  assert.match(reason(APP_DATA), /pack_propose.*game_routine.*完全访问也一样/)
  assert.match(reason(APP_DATA), /后台桌面的助手.*screen_capture（target=background.*background_desktop_status/, 'not the background desktop\'s helper: its screenshot tool')
  assert.match(reason(APP_SETTINGS), /dsh 配置.*完全访问也一样/)
})

test('the app\'s folder is found wherever it runs from', () => {
  const files = (...paths: string[]) => (path: string) => paths.includes(path)
  // A checkout: packages/guard/lib → the repository's root.
  assert.equal(appRoot(join('C:\\repo', 'packages', 'guard', 'lib'), files(join('C:\\repo', 'packages', 'guard', 'package.json'), join('C:\\repo', 'pnpm-workspace.yaml'))), 'C:\\repo')
  // Installed: <install>/resources/app/node_modules/@adg/guard/lib → <install>.
  const install = 'C:\\Users\\me\\AppData\\Local\\Programs\\MultiGameAssistant'
  const guard = join(install, 'resources', 'app', 'node_modules', '@adg', 'guard')
  assert.equal(appRoot(join(guard, 'lib'), files(join(guard, 'package.json'))), install)
  // The dsh plugin: one bundled package; its lib/ chunks find its own package.json.
  const plugin = join(HOME, 'profiles', 'adg', 'node_modules', 'dsh-multigameassistant')
  assert.equal(appRoot(join(plugin, 'lib'), files(join(plugin, 'package.json'))), plugin)
  // This very checkout.
  assert.equal(appRoot(join(import.meta.dirname, '..', 'src')), join(import.meta.dirname, '..', '..', '..'))
})

test('history_export writes where the user says, never into the app or a script', () => {
  assert.equal(judge('history_export', { path: 'V:\\MultiGameAssistant-logs\\2026-11-29\\15点后', since: '15:00' }), undefined, 'the user’s own folder')
  assert.equal(judge('history_export', { path: `${DATA}\\export`, since: '15:00' }), APP_DATA, 'not the app’s data, under full access too')
  assert.equal(judge('history_export', { path: `${REPO}\\logs`, since: '15:00' }), APP_FILES)
  assert.equal(judge('history_export', { path: `${SCRIPT}\\logs`, since: '15:00' }, undefined, false), 'm7a', 'nor a script’s folder without full access')
})
