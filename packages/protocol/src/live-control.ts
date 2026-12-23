/**
 * `live-control@1`: live control (实时操作) — a model that takes video or
 * pictures watches a window's moving picture and plays it for a while when an
 * agent calls `screen_live`. It is sent pictures and text only, never sound. The model is chosen in 设置 → 模型, apart from the agents'
 * own. Served by `@adg/live`, while it is turned on in 设置 → 测试版功能 (beta.ts).
 */
import { z } from 'zod'

export const LIVE_CONTROL_CAPABILITY = 'live-control'

/** How the last moments are shown to the model: as one short video, or as a few pictures one after another. */
export const LiveControlSend = z.enum(['video', 'pictures'])
export type LiveControlSend = z.infer<typeof LiveControlSend>

export const LiveControlSettings = z.object({
  /** The model that watches; none: `screen_live` says it is not set up. Same shape as ModelSelection (methods.ts), which imports this file. */
  model: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullable(),
  /** Absent: what the model's service is known to take, a video where nothing is known. Of no account for a Live model on a connection of its own. */
  send: LiveControlSend.optional(),
})
export type LiveControlSettings = z.infer<typeof LiveControlSettings>

export const LiveControlTest = z.object({
  /** It sees every frame. */
  ok: z.boolean(),
  /** What that means, for people. */
  text: z.string(),
  /** Frames of the test clip (or test pictures) whose label it read, of how many. */
  seen: z.number(),
  total: z.number(),
  /** Until its first words, and until the end of its answer. */
  firstMs: z.number(),
  ms: z.number(),
})
export type LiveControlTest = z.infer<typeof LiveControlTest>

export const LiveControlRequests = {
  'liveControl/get': { capability: LIVE_CONTROL_CAPABILITY, params: z.object({}), result: LiveControlSettings },
  'liveControl/set': { capability: LIVE_CONTROL_CAPABILITY, params: LiveControlSettings, result: LiveControlSettings },
  /** Show the chosen model a short made-up clip (nothing of the screen) and see whether it reads every frame. */
  'liveControl/test': { capability: LIVE_CONTROL_CAPABILITY, params: z.object({}), result: LiveControlTest },
} as const

export const LiveControlNotifications = {
  'liveControl/changed': LiveControlSettings,
} as const
