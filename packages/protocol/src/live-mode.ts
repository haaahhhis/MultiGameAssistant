/**
 * `live-mode@1`: live mode (实时模式) — the person turns it on, talks, and one
 * model that takes sound and video itself hears them, watches a window and
 * plays it. No speech is turned into text for it first, and no agent is
 * between them (`live-control@1` is the agents' way to such a control). The
 * page that turned it on sends the microphone and plays the model's voice, or
 * reads out what a model without a voice writes.
 * Served by `@adg/live`, while it is turned on in 设置 → 测试版功能 (beta.ts).
 */
import { z } from 'zod'

export const LIVE_MODE_CAPABILITY = 'live-mode'

export const LiveModeSettings = z.object({
  /** The model that listens and plays; none: the mode cannot be turned on yet. Same shape as ModelSelection (methods.ts), which imports this file. */
  model: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullable(),
  /** Its voice is played; off: what it says is only written. */
  speak: z.boolean(),
})
export type LiveModeSettings = z.infer<typeof LiveModeSettings>

/** `starting`: connecting; `hearing`: somebody is speaking; `thinking`: they have finished, or something was done, and the model has not answered yet; `reconnecting`: the service's connection broke and is made again. */
export const LiveModePhase = z.enum(['off', 'starting', 'listening', 'hearing', 'thinking', 'acting', 'reconnecting'])
export type LiveModePhase = z.infer<typeof LiveModePhase>

export const LiveModeEntry = z.object({
  id: z.number(),
  at: z.number(),
  /** What the person said, what the model said, what it did in the window, or what happened to the mode. */
  kind: z.enum(['heard', 'said', 'did', 'note']),
  text: z.string(),
})
export type LiveModeEntry = z.infer<typeof LiveModeEntry>

export const LiveModeState = z.object({
  settings: LiveModeSettings,
  phase: LiveModePhase,
  /** The window's title and the model, while it is on. */
  window: z.string().optional(),
  model: z.string().optional(),
  /** When it was turned on (epoch ms), while it is on. */
  since: z.number().optional(),
  muted: z.boolean(),
  tokens: z.object({ input: z.number(), output: z.number() }),
  /** The newest entries, oldest first; those of the last time stay until it is turned on again. Kept in memory only. */
  log: z.array(LiveModeEntry),
  /** Why it ended the last time, when not by the person turning it off. */
  ended: z.string().optional(),
})
export type LiveModeState = z.infer<typeof LiveModeState>

export const LiveModeWindow = z.object({ hwnd: z.number(), title: z.string(), process: z.string().optional(), minimized: z.boolean() })
export type LiveModeWindow = z.infer<typeof LiveModeWindow>

/** Microphone: 16-bit little-endian PCM, one channel, 16 kHz. The model's voice: the same at 24 kHz. Base64. */
export const LIVE_MODE_MIC_RATE = 16_000
export const LIVE_MODE_VOICE_RATE = 24_000

/**
 * How a model that takes sound and video itself is talked to, by its name;
 * only these can be chosen. Whether both really reach it is what
 * `liveMode/test` is for. `live`: on a connection that stays open, with a
 * voice of its own, at its maker's service only. `turns`: a request each time
 * somebody has spoken, also through relays; it answers in text. Undefined:
 * not known to take both.
 */
export function liveModeKind(name: string): 'live' | 'turns' | undefined {
  const model = name.toLowerCase()
  if (/tts|image|embedding|moderation|translate|transcribe|duplex/.test(model)) return undefined
  if (/(^|[-/])live([-.]|$)/.test(model) || /omni.*realtime/.test(model)) return 'live'
  return /(^|[-/])gemini-|(^|[-/.\d])omni([-.]|$)/.test(model) ? 'turns' : undefined
}

export const LiveModeRequests = {
  'liveMode/get': { capability: LIVE_MODE_CAPABILITY, params: z.object({}), result: LiveModeState },
  /** @returns the state. Fails for a model that cannot do it, saying why. What is on keeps the model it has. */
  'liveMode/set': { capability: LIVE_MODE_CAPABILITY, params: LiveModeSettings, result: LiveModeState },
  /** Whether the chosen model can be reached, hears and sees, in people's words; fails when no model is chosen. */
  'liveMode/test': { capability: LIVE_MODE_CAPABILITY, params: z.object({}), result: z.object({ ok: z.boolean(), text: z.string() }) },
  /** The windows it can be given, topmost first. */
  'liveMode/windows': { capability: LIVE_MODE_CAPABILITY, params: z.object({}), result: z.object({ windows: z.array(LiveModeWindow) }) },
  /** Turn it on for a window. The connection that asks sends the microphone and gets the voice; the mode ends with it. */
  'liveMode/start': { capability: LIVE_MODE_CAPABILITY, params: z.object({ hwnd: z.number().int() }), result: LiveModeState },
  'liveMode/stop': { capability: LIVE_MODE_CAPABILITY, params: z.object({}), result: LiveModeState },
  'liveMode/mute': { capability: LIVE_MODE_CAPABILITY, params: z.object({ muted: z.boolean() }), result: LiveModeState },
  /** A piece of the microphone; ignored from any other connection than the one that turned it on. */
  'liveMode/audio': { capability: LIVE_MODE_CAPABILITY, params: z.object({ data: z.string().max(200_000) }), result: z.object({}) },
} as const

export const LiveModeNotifications = {
  'liveMode/changed': LiveModeState,
  /** To the connection that turned it on: a piece of the model's voice; or words to be read out, of a model that has none; or neither — be quiet, what is left of it no longer holds. */
  'liveMode/voice': z.object({ data: z.string().optional(), text: z.string().optional() }),
} as const
