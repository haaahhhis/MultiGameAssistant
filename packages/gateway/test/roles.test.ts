import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAIN_AGENT, mainDuty } from '../src/index.ts'
import { hiddenTools, keeps, LIGHT, REPORT_SHAPE, SessionRoles, shownSections, subAgentSpec, teamPrompt } from '../src/roles.ts'

const INTERVENE = { id: 'intervene', name: '干预', description: '脚本出错、卡住时处理', order: 10, titles: ['干预'] }
const GAMES = { id: 'games', name: '游戏', description: '读游戏活动和资讯', order: 20, titles: ['游戏信息', '日报'] }

test('an agent keeps what its role names of the app tools; dsh tools stay, but nobody forks', () => {
  const spec = { tools: ['script_*', 'agent_delegate'] }
  const app = new Set(['script_run', 'screen_click', 'agent_delegate'])
  assert.deepEqual(hiddenTools(spec, app, ['script_run', 'screen_click', 'agent_delegate', 'read', 'subagent', 'subagent_fork', 'wait_agent']), ['screen_click', 'subagent_fork', 'wait_agent'])
})

test('MGA leads and children use settlement delivery while other coordination tools retain their scope', () => {
  const tools = ['wait_agent', 'list_agents', 'subagent', 'script_runs']
  const app = new Set(['script_runs'])
  assert.deepEqual(hiddenTools(GAMES, app, tools, true), ['wait_agent'])
  assert.deepEqual(hiddenTools(subAgentSpec(GAMES), app, tools), ['wait_agent', 'list_agents', 'subagent'])
  const prompt = teamPrompt(GAMES, { id: 'main', name: '助手', description: '' }, [])
  assert.doesNotMatch(prompt, /wait_agent/)
  assert.match(prompt, /结束当前轮次/)
})

test("助手's sub-agents can look at the screen and the background desktop, not operate them; its own conversation hands screenshots out", () => {
  const app = new Set(['screen_capture', 'screen_tap', 'screen_type', 'window_list', 'window_focus', 'background_desktop_status', 'background_program_start'])
  const child = hiddenTools(subAgentSpec(MAIN_AGENT), app, [...app])
  for (const tool of ['screen_capture', 'background_desktop_status', 'window_list']) assert.ok(!child.includes(tool), `its sub-agent has ${tool}`)
  for (const tool of ['screen_tap', 'screen_type', 'window_focus', 'background_program_start']) assert.ok(child.includes(tool), `${tool} stays the other agents'`)
  const home = hiddenTools(MAIN_AGENT, app, [...app], true)
  assert.ok(home.includes('screen_capture'), 'a sub-agent takes the screenshot')
  assert.ok(!home.includes('background_desktop_status'), 'looking up the state stays')
})

test("dsh's computer use goes to the sub-agents of the agents that operate the screen, and to 助手's for ordinary programs", () => {
  const cua = ['cua', 'cua_run_code']
  const app = new Set(['screen_tap'])
  const scripts = { id: 'scripts', name: '脚本', description: '', order: 30, tools: ['script_*', 'screen_*'] }
  assert.deepEqual(hiddenTools(subAgentSpec(scripts), app, cua), [])
  assert.deepEqual(hiddenTools(scripts, app, cua, true), cua, 'not in its own conversation')
  assert.deepEqual(hiddenTools(subAgentSpec(MAIN_AGENT), app, ['screen_tap', ...cua]), ['screen_tap'], 'programs, not the game screens')
  assert.deepEqual(hiddenTools(MAIN_AGENT, app, cua, true), cua, 'nor in 助手 own conversation')
  assert.deepEqual(hiddenTools(subAgentSpec({ ...scripts, tools: ['script_*'] }), app, cua), cua)
})

test('an agent reads how to use the tools it has, not the others', () => {
  const both = 'Start with `subagent` or `subagent_fork` together'
  const sections = [
    { name: 'persona', text: 'p' }, { name: 'tool:write', text: 'w' }, { name: 'tool:read', text: 'r' },
    { name: 'tool:subagent', text: both }, { name: 'computer-use:dsh-cua', text: 'c' },
  ]
  const home = shownSections(sections, tool => ['write', 'subagent_fork', 'cua', 'cua_run_code'].includes(tool))
  assert.deepEqual(home.map(s => s.name), ['persona', 'tool:read', 'tool:subagent'])
  assert.equal(home.at(-1)?.text, 'Start with `subagent` together')
  assert.deepEqual(shownSections(sections, tool => tool === 'subagent').map(s => s.name), ['persona', 'tool:write', 'tool:read', 'computer-use:dsh-cua'])
  assert.deepEqual(shownSections(sections, () => false), sections)
})

test("the concrete work is not in an agent's one conversation; its sub-agents have it", () => {
  const scripts = { id: 'scripts', name: '脚本', description: '', order: 30, tools: ['script_*', 'screen_*', 'pipeline_*'], duty: '# 你的角色：脚本\n只管脚本' }
  const app = new Set(['script_run', 'script_stop', 'script_install', 'script_config_set', 'script_list', 'screen_capture', 'screen_tap', 'pipeline_run', 'pipeline_status'])
  const visible = [...app, 'pwsh', 'write', 'edit', 'workflow', 'read', 'grep', 'web_search', 'subagent', 'agent_message']
  const hidden = hiddenTools(scripts, app, visible, true)
  for (const tool of ['pwsh', 'write', 'edit', 'workflow', 'screen_capture', 'screen_tap', 'script_install', 'script_config_set']) assert.ok(hidden.includes(tool), `${tool} is hands-on`)
  for (const tool of ['read', 'grep', 'web_search', 'script_list', 'pipeline_run', 'pipeline_status', 'script_run', 'script_stop', 'subagent', 'agent_message']) assert.ok(!hidden.includes(tool), `${tool} stays`)
  assert.deepEqual(hiddenTools(scripts, app, visible), [], 'another of its sessions is a one-off')
  const child = subAgentSpec(scripts)
  for (const tool of ['pwsh', 'write', 'screen_tap', 'script_run']) assert.ok(!hiddenTools(child, app, visible).includes(tool), `its sub-agent has ${tool}`)
  assert.match(child.duty ?? '', /只管脚本/, 'it works to its parent\'s duty')
  assert.doesNotMatch(child.duty ?? '', /你的角色：脚本/, 'without being told it is its parent')
  assert.ok(hiddenTools(child, app, ['intervention_done']).includes('intervention_done'), 'concluding is its parent\'s')
})

test("a sub-agent has its parent's tools for the work, and none for working with others", () => {
  const scripts = { id: 'scripts', name: '脚本', description: '', order: 30, tools: ['script_*', 'agent_delegate', 'notice_act'] }
  const child = subAgentSpec(scripts)
  const app = new Set(['script_run', 'screen_click', 'agent_delegate', 'notice_act'])
  const hidden = hiddenTools(child, app, ['script_run', 'screen_click', 'agent_delegate', 'notice_act', 'read', 'send_message', 'subagent', 'subagent_fork', 'ask_user_question', 'schedule_create'])
  assert.deepEqual(hidden.toSorted(), ['agent_delegate', 'ask_user_question', 'notice_act', 'schedule_create', 'screen_click', 'subagent', 'subagent_fork'])
  assert.equal(child.subAgentOf, '脚本')
  assert.match(child.duty ?? '', /「脚本」的子 agent/)
  assert.doesNotMatch(child.duty ?? '', /助手/, 'it is not told it is the main agent')
})

test("a sub-agent of the agent pipelines belong to saves and times them too; other timers stay its lead's", () => {
  const pipelines = { id: 'pipelines', name: '编排', description: '', order: 40, tools: ['pipeline_save', 'pipeline_get', 'schedule_set', 'schedule_task_*'] }
  const app = new Set(['pipeline_save', 'pipeline_get', 'pipeline_draft', 'schedule_set', 'schedule_task_save', 'schedule_task_list'])
  const visible = [...app, 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'read']
  assert.deepEqual(hiddenTools(pipelines, app, visible, true), ['pipeline_draft'], 'in its own conversation: everything of pipelines and timers but the draft tool')
  const hidden = hiddenTools(subAgentSpec(pipelines), app, visible)
  for (const tool of ['pipeline_save', 'pipeline_get', 'schedule_set', 'read']) assert.ok(!hidden.includes(tool), `its sub-agent has ${tool}`)
  for (const tool of ['pipeline_draft', 'schedule_task_save', 'schedule_task_list', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) assert.ok(hidden.includes(tool), `${tool} is not a sub-agent's`)
  // A lead without it (脚本) gives its sub-agents none of it.
  const scripts = subAgentSpec({ id: 'scripts', name: '脚本', description: '', order: 30, tools: ['script_*'] })
  for (const tool of ['pipeline_save', 'schedule_set']) assert.ok(hiddenTools(scripts, app, visible).includes(tool), `脚本's sub-agent has no ${tool}`)
  // 助手 names the pipeline tools it keeps one by one: it neither saves nor drafts, it hands the work to 编排.
  const main = hiddenTools({ tools: ['pipeline_get', 'schedule_task_*'] }, app, visible, true)
  for (const tool of ['pipeline_save', 'pipeline_draft', 'schedule_set']) assert.ok(main.includes(tool), `助手 has no ${tool}`)
  for (const tool of ['pipeline_get', 'schedule_task_save', 'schedule_create']) assert.ok(!main.includes(tool), `助手 keeps ${tool}`)
})

test('dsh tools nobody in the app uses are hidden everywhere; jobs and to-dos only in an agent\'s one conversation', () => {
  const app = new Set(['script_list', 'history_export'])
  const unused = ['plugin_manager', 'present', 'create_goal', 'update_goal', 'get_goal', 'list_subagent_models']
  const visible = [...app, ...unused, 'job_list', 'job_output', 'job_kill', 'todo_write', 'read', 'web_fetch', 'schedule_create', 'send_message']
  const lead = { tools: ['script_*', 'history_export'] }
  assert.deepEqual(hiddenTools(lead, app, visible, true), [...unused, 'job_list', 'job_output', 'job_kill', 'todo_write'])
  assert.deepEqual(hiddenTools(lead, app, visible), unused, 'another of its sessions runs commands: their jobs and a to-do list stay')
  const child = hiddenTools(subAgentSpec({ id: 'main', name: '助手', description: '', order: 0, ...lead }), app, visible)
  assert.ok(child.includes('history_export'), 'a sub-agent exports nothing: its conversation is not the user\'s chat')
  for (const tool of ['job_list', 'todo_write', 'read']) assert.ok(!child.includes(tool), `its sub-agent keeps ${tool}`)
})

test('a lead sets the goal, the limits and when it is done; its sub-agent reports what can be checked', () => {
  const child = subAgentSpec({ id: 'scripts', name: '脚本', description: '', order: 30, tools: ['script_*'] })
  assert.ok(child.duty!.includes(REPORT_SHAPE), 'the report laid out the same way every time')
  for (const part of ['结论：', '证据：', '没做成的和原因：', '需要决定的：']) assert.ok(REPORT_SHAPE.includes(part), part)
  assert.match(child.duty!, /「边界」「完成标准」的，照着做：越过边界的事不做/)
  assert.match(child.duty!, /怎么做、用什么工具由你决定/)
  const lead = teamPrompt({ id: 'scripts', name: '脚本', description: '' }, { id: 'main', name: '助手', description: '' }, [])
  assert.match(lead, /目标.*边界.*完成标准.*带回/)
  assert.match(lead, /不写一步步怎么做/)
  assert.match(lead, /核对它带回的证据.*不要自己重做一遍/)
  assert.match(lead, /收不回的事.*先让它查清楚交回，你决定以后再让它做/)
  assert.match(lead, /一次调用就做完、在别处运行的小事也自己做.*script_run、script_stop/, 'and small things it does itself')
})

test('a lead keeps the one-call actions; installing and settings stay with its sub-agents', () => {
  const app = new Set([...LIGHT, 'script_install', 'script_config_set', 'pack_propose', 'screen_tap'])
  const lead = { tools: [...app] }
  const hidden = hiddenTools(lead, app, [...app], true)
  for (const tool of LIGHT) assert.ok(!hidden.includes(tool), `${tool} is one call that runs elsewhere`)
  assert.deepEqual(hidden.toSorted(), ['pack_propose', 'screen_tap', 'script_config_set', 'script_install'])
})

test('the agents know each other by what to hand each; the UI keeps the short description', () => {
  const roles = new SessionRoles(undefined)
  roles.register({ ...GAMES, handles: '游戏本身的事交给它：查活动、写日报。不运行脚本。' })
  roles.register(INTERVENE)
  assert.deepEqual(roles.members(), [
    { id: 'intervene', name: '干预', description: '脚本出错、卡住时处理' },
    { id: 'games', name: '游戏', description: '游戏本身的事交给它：查活动、写日报。不运行脚本。' },
  ])
  assert.equal(roles.list()[1]!.description, '读游戏活动和资讯')
  const prompt = teamPrompt({ id: 'scripts', name: '脚本', description: '' }, { id: 'main', name: '助手', description: '' }, roles.members())
  assert.match(prompt, /- 「游戏」（games）：游戏本身的事交给它：查活动、写日报。不运行脚本。/)
})

test('an agent is told who it is, who else there is, and how to tell who is talking', () => {
  const main = { id: 'main', name: '助手', description: '和用户对话' }
  const scripts = { id: 'scripts', name: '脚本', description: '安装脚本' }
  const games = { id: 'games', name: '游戏', description: '读活动' }
  const lead = teamPrompt(scripts, main, [scripts, games])
  assert.match(lead, /你是「脚本」（scripts）/)
  assert.match(lead, /上级是「助手」（main）/)
  assert.match(lead, /同事：\n- 「游戏」（games）：读活动/)
  assert.doesNotMatch(lead, /- 「脚本」/, 'not its own colleague')
  assert.match(lead, /没有任何标注：用户本人/)
  assert.match(lead, /不等于用户同意/)
  const top = teamPrompt(main, main, [scripts, games])
  assert.match(top, /最上级/)
  assert.match(top, /下面的主 agent：\n- 「脚本」（scripts）：安装脚本\n- 「游戏」/)
  assert.match(teamPrompt(scripts, main, [scripts]), /现在没有其他同事/)
})

test('roles are listed in order, without their title prefixes, and leave with their plugin', () => {
  let changes = 0
  const roles = new SessionRoles(undefined, () => changes++)
  const dropGames = roles.register(GAMES)
  const dropIntervene = roles.register(INTERVENE)
  assert.deepEqual(roles.list(), [
    { id: 'intervene', name: '干预', description: '脚本出错、卡住时处理', order: 10 },
    { id: 'games', name: '游戏', description: '读游戏活动和资讯', order: 20 },
  ])
  dropGames()
  assert.deepEqual(roles.list().map(r => r.id), ['intervene'])
  assert.equal(changes, 3, 'each registration and removal is announced')
  const replaced = roles.register({ ...INTERVENE, name: '异常' })
  dropIntervene()
  assert.equal(roles.list()[0]!.name, '异常', 'a stale removal does not take a newer registration away')
  replaced()
  assert.deepEqual(roles.list(), [])
})

test("a session's role is the one it was opened with, kept across starts", async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-roles-')), 'session-roles.json')
  const roles = new SessionRoles(file)
  roles.register(INTERVENE)
  roles.register(GAMES)
  await roles.tag('s1', 'games')
  assert.equal(roles.of('s1', '随便起的名字'), 'games', 'the tag wins over the title')
  assert.equal(roles.of('s2', null), undefined, 'untagged and untitled: the main agent')
  const again = new SessionRoles(file)
  again.register(GAMES)
  await again.loaded
  assert.equal(again.of('s1', null), 'games', 'read back after a restart')
})

test('who asked for a session is kept with its role, and older files still read', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'adg-roles-')), 'session-roles.json')
  writeFileSync(file, JSON.stringify({ old: 'games' }))
  const roles = new SessionRoles(file)
  roles.register(INTERVENE)
  roles.register(GAMES)
  await roles.tag('s1', 'intervene', '监控')
  assert.equal(roles.of('old', null), 'games', 'a role saved alone, as before')
  assert.equal(roles.requestedBy('old'), undefined)
  assert.equal(roles.requestedBy('s1'), '监控')
  const again = new SessionRoles(file)
  again.register(INTERVENE)
  await again.loaded
  assert.equal(again.of('s1', null), 'intervene')
  assert.equal(again.requestedBy('s1'), '监控', 'read back after a restart')
})

test("a role keeps the tools it names, a family by its prefix, and all of them when it names none", () => {
  const tools = ['screen_*', 'script_run', 'intervention_done']
  assert.equal(keeps(tools, 'screen_tap'), true)
  assert.equal(keeps(tools, 'script_run'), true)
  assert.equal(keeps(tools, 'script_run_log'), false, 'a name without * is exact')
  assert.equal(keeps(tools, 'pipeline_run'), false)
  assert.equal(keeps(undefined, 'pipeline_run'), true)
})

test("only a session's tag names its agent's role (narrowing), not its title", async () => {
  const roles = new SessionRoles(undefined)
  roles.register({ ...INTERVENE, tools: ['screen_*'], duty: '处理事故' })
  await roles.tag('s1', 'intervene')
  assert.equal(roles.tagged('s1'), 'intervene')
  assert.equal(roles.tagged('s2'), undefined)
  assert.equal(roles.of('s2', '干预：x'), 'intervene', 'listed under it by its title')
  assert.equal(roles.spec('intervene')?.duty, '处理事故')
  assert.deepEqual(Object.keys(roles.list()[0]!).sort(), ['description', 'id', 'name', 'order'], 'the protocol gets no tools or duty')
})

test('sessions from before roles fall under the role whose title prefix they have', () => {
  const roles = new SessionRoles(undefined)
  roles.register(INTERVENE)
  roles.register(GAMES)
  assert.equal(roles.of('a', '干预：MAA · 日常：出错'), 'intervene')
  assert.equal(roles.of('b', '日报：11月3日'), 'games')
  assert.equal(roles.of('c', '飞书：张三'), undefined, 'a chat channel is the main agent')
  assert.equal(roles.of('d', '帮我看看干预：怎么回事'), undefined, 'only a prefix counts')
  assert.equal(roles.of('e', '今天跑什么'), undefined)
})

test("a role whose plugin is not loaded gives its sessions back to the main agent", async () => {
  const roles = new SessionRoles(undefined)
  const drop = roles.register(INTERVENE)
  await roles.tag('s1', 'intervene')
  assert.equal(roles.of('s1', '干预：x'), 'intervene')
  drop()
  assert.equal(roles.of('s1', '干预：x'), undefined)
})

test('the built-in browser is named to sub-agents that have it, and to agents whose sub-agents do, when it is there', () => {
  const games = { id: 'games', name: '游戏', description: '', order: 20, tools: ['game_*', 'browser_*'] }
  const intervene = { id: 'intervene', name: '干预', description: '', order: 40, tools: ['screen_*'] }
  assert.match(subAgentSpec(games).duty!, /内置浏览器（browser_\* 工具）/)
  assert.doesNotMatch(subAgentSpec(intervene).duty!, /内置浏览器/)
  const main = { id: 'main', name: '助手', description: '' }
  assert.match(teamPrompt(games, main, [games], { browser: true }), /开子 agent 用内置浏览器去读/)
  assert.doesNotMatch(teamPrompt(games, main, [games]), /内置浏览器/, 'no browser in this app (dsh\'s own): not mentioned')
  assert.doesNotMatch(teamPrompt(intervene, main, [intervene], { browser: true }), /内置浏览器/)
})

test('every lead decides its sub-agents\' lasting changes; a sub-agent only leaves them', () => {
  const app = new Set(['pending_changes', 'script_list'])
  const lead = { id: 'games', name: '游戏', description: '', order: 20, tools: ['game_*'] }
  assert.ok(!hiddenTools(lead, app, [...app], true).includes('pending_changes'), 'whatever its tools say')
  const child = subAgentSpec(lead)
  assert.ok(hiddenTools(child, app, [...app]).includes('pending_changes'))
  assert.match(child.duty!, /由「游戏」决定：任务里「允许直接做的改动」没写到的那类（用户在软件里点的事不算，都可以直接做），你调用时软件只记成待定改动、不执行/)
  const team = teamPrompt(lead, { id: 'main', name: '助手', description: '' }, [])
  assert.match(team, /先记成待定改动交回给你，你用 pending_changes 决定：用户已经明确要这样改的直接 apply/)
  assert.match(team, /加一行「允许直接做的改动：…」/)
})

test("助手 is told to have a sub-agent operate a program's window only where there is computer use", () => {
  const roles = [{ name: '脚本助手', description: '脚本' }]
  assert.match(mainDuty(roles, true), /普通程序的窗口也开自己的子 agent 去做/)
  assert.doesNotMatch(mainDuty(roles, false), /普通程序的窗口/)
  assert.doesNotMatch(mainDuty(roles, false), /\n\n\n/, 'no gap where it was')
})
