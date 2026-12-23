import type { UiPlugin } from '../../plugins.ts'
import { AboutPage } from './AboutPage.tsx'
import { ApiKeysPage } from './ApiKeysPage.tsx'
import { BetaPage } from './BetaPage.tsx'
import { CompactionPage } from './CompactionPage.tsx'
import { MemoryPage } from './MemoryPage.tsx'
import { PermissionsPage } from './PermissionsPage.tsx'
import { PersonaPage } from './PersonaPage.tsx'
import { UsagePage } from './UsagePage.tsx'

export const settingsPlugin: UiPlugin = {
  id: 'settings-credentials',
  title: '模型',
  requires: ['credentials', 'models'],
  settingsPages: [{ id: 'api-keys', title: '模型', order: 0, component: ApiKeysPage }],
}

export const permissionsPlugin: UiPlugin = {
  id: 'permissions',
  title: '权限',
  requires: ['permissions'],
  settingsPages: [{ id: 'permissions', title: '权限', order: 1, component: PermissionsPage }],
}

export const personaPlugin: UiPlugin = {
  id: 'persona',
  title: '回复风格',
  requires: ['persona'],
  settingsPages: [{ id: 'persona', title: '回复风格', order: 2, component: PersonaPage }],
}

export const compactionPlugin: UiPlugin = {
  id: 'compaction',
  title: '对话压缩',
  requires: ['compaction'],
  settingsPages: [{ id: 'compaction', title: '对话压缩', order: 3, component: CompactionPage }],
}

export const memoryPlugin: UiPlugin = {
  id: 'memory',
  title: '记忆',
  requires: ['memory'],
  settingsPages: [{ id: 'memory', title: '记忆', order: 2.5, component: MemoryPage }],
}

/** 用量: tokens by agent and time, from the trajectories, with costs at the person's prices. */
export const usagePlugin: UiPlugin = {
  id: 'usage',
  title: '用量',
  requires: ['usage'],
  settingsPages: [{ id: 'usage', title: '用量', order: 0.5, component: UsagePage }],
}

/** 测试版功能: what is still being tried out, off until turned on here. */
export const betaPlugin: UiPlugin = {
  id: 'beta',
  title: '测试版功能',
  requires: ['beta'],
  settingsPages: [{ id: 'beta', title: '测试版功能', order: 90, component: BetaPage }],
}

/** Version, license and source: always there, nothing on the host needed. */
export const aboutPlugin: UiPlugin = {
  id: 'about',
  title: '关于',
  requires: [],
  settingsPages: [{ id: 'about', title: '关于', order: 100, component: AboutPage }],
}
