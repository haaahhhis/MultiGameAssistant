import type { UiPlugin } from '../../plugins.ts'
import { LiveModePage } from './LiveModePage.tsx'

export const LIVE_MODE_PAGE = 'live-mode'

export const liveModePlugin: UiPlugin = {
  id: 'live-mode',
  title: '实时模式',
  milestone: 'M8',
  requires: ['live-mode'],
  pages: [{ id: LIVE_MODE_PAGE, title: '实时模式', icon: 'mic', order: 5, component: LiveModePage }],
}
