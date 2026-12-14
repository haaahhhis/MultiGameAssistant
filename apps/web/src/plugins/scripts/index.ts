import type { UiPlugin } from '../../plugins.ts'
import { BackdeskSettingsPage } from './BackdeskSettingsPage.tsx'
import { EmulatorSettingsPage } from './EmulatorSettingsPage.tsx'
import { InstallSettingsPage } from './InstallSettingsPage.tsx'
import { ScriptsPage } from './ScriptsPage.tsx'

export const scriptsPlugin: UiPlugin = {
  id: 'scripts',
  title: '脚本库',
  milestone: 'M1',
  requires: ['scripts'],
  pages: [{ id: 'scripts', title: '脚本', icon: 'package', order: 10, agent: 'scripts', component: ScriptsPage }],
  settingsPages: [{ id: 'script-install', title: '脚本安装', order: 10, component: InstallSettingsPage }],
}

export const emulatorsPlugin: UiPlugin = {
  id: 'emulators',
  title: '模拟器',
  milestone: 'M2',
  requires: ['emulators'],
  settingsPages: [{ id: 'emulators', title: '模拟器', order: 11, component: EmulatorSettingsPage }],
}

export const backdeskPlugin: UiPlugin = {
  id: 'backdesk',
  title: '后台桌面',
  milestone: 'M5',
  requires: ['backdesk'],
  settingsPages: [{ id: 'backdesk', title: '后台桌面', order: 12, component: BackdeskSettingsPage }],
}
