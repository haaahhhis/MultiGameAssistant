import { createRoot } from 'react-dom/client'
import { AdgClient } from '@adg/client-core'
import { App, TokenPrompt } from './App.tsx'
import { BootScreen } from './components/BootScreen.tsx'
import { CrashScreen } from './components/CrashScreen.tsx'
import { DialogHost } from './components/Dialog.tsx'
import { TooltipHost } from './components/Tooltip.tsx'
import { gatewayUrl, MOUNTED, readToken, saveToken } from './config.ts'
import { registerPlugin } from './plugins.ts'
import { chatPlugin } from './plugins/chat/index.ts'
import { roadmapPlugins } from './plugins/roadmap/index.ts'
import { feishuPlugin, monitorPlugin } from './plugins/monitor/index.ts'
import { pipelinesPlugin, schedulePlugin } from './plugins/pipelines/index.ts'
import { gamesPlugin } from './plugins/games/index.ts'
import { liveModePlugin } from './plugins/live-mode/index.ts'
import { skillsPlugin } from './plugins/skills/index.ts'
import { backdeskPlugin, emulatorsPlugin, scriptsPlugin } from './plugins/scripts/index.ts'
import { aboutPlugin, betaPlugin, compactionPlugin, memoryPlugin, permissionsPlugin, personaPlugin, settingsPlugin, usagePlugin } from './plugins/settings/index.ts'
import { statusPlugin } from './plugins/status/index.ts'
import { trajectoryPlugin } from './plugins/trajectory/index.ts'
import { watchPageErrors } from './error-log.ts'
import { applyTheme } from './theme.ts'
import { desktop } from './desktop.ts'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '@fontsource-variable/noto-sans-sc'
import '@fontsource/noto-serif-sc/600.css'
import './styles.css'
import './plugins/trajectory/trajectory.css'

watchPageErrors()
applyTheme()
// No desktop window: the page draws a strip of its own where the title bar is (styles.css .own-title-bar).
if (desktop() === undefined) document.documentElement.classList.add('own-title-bar')
// Shown in dsh (the plugin): its look for hover tips.
if (MOUNTED) document.documentElement.classList.add('in-dsh')

// Built-in UI plugins. Each one only appears when its capabilities are served.
registerPlugin(chatPlugin)
registerPlugin(trajectoryPlugin)
registerPlugin(settingsPlugin)
registerPlugin(permissionsPlugin)
registerPlugin(personaPlugin)
registerPlugin(memoryPlugin)
registerPlugin(usagePlugin)
registerPlugin(compactionPlugin)
registerPlugin(betaPlugin)
registerPlugin(aboutPlugin)
registerPlugin(statusPlugin)
registerPlugin(scriptsPlugin)
registerPlugin(emulatorsPlugin)
registerPlugin(backdeskPlugin)
registerPlugin(monitorPlugin)
registerPlugin(feishuPlugin)
registerPlugin(pipelinesPlugin)
registerPlugin(schedulePlugin)
registerPlugin(gamesPlugin)
registerPlugin(skillsPlugin)
registerPlugin(liveModePlugin)
for (const plugin of roadmapPlugins) registerPlugin(plugin)

const root = createRoot(document.getElementById('root')!)

function boot(token: string | null) {
  const client = new AdgClient({ url: gatewayUrl(token), clientInfo: { name: 'adg-web', version: '0.1.0' } })
  client.start()
  root.render(<CrashScreen client={client}><App client={client} /><BootScreen client={client} /><DialogHost /><TooltipHost /></CrashScreen>)
}

// Under dsh's web server its login is the key (config.ts MOUNTED).
const token = MOUNTED ? null : readToken()
if (MOUNTED) {
  boot(null)
} else if (token === null) {
  root.render(<TokenPrompt onSubmit={value => { saveToken(value); boot(value) }} />)
} else {
  boot(token)
}
