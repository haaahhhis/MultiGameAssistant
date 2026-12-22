/**
 * What model services do differently on the same Chat Completions interface,
 * told by their address: whether they take a video in the request itself, and
 * how they are told not to think, which is what makes them slow. From their
 * documentation as of 2026-12; whether a model really sees every frame is
 * what the test on the settings page is for.
 *
 * Not used by live control: the realtime connections of 千问 (Qwen-Omni-Realtime
 * takes a picture only after sound; the live mode does use it, qwen-voice.ts)
 * and 智谱 (GLM-Realtime has tools in voice calls only).
 */
import type { LiveControlSend } from '@adg/protocol'

export interface Service {
  /** How it is shown the last moments unless the person chooses. */
  readonly send: LiveControlSend
  /** Request fields for as little thinking as it can do. */
  readonly least?: Readonly<Record<string, unknown>>
  /** More about the video, in the `video_url` object. */
  readonly video?: Readonly<Record<string, unknown>>
  /** A recording is written as a data URL, not as bare base64 the way OpenAI does. */
  readonly soundAsUrl?: boolean
}

const SERVICES: ReadonlyArray<readonly [hosts: RegExp, service: Service]> = [
  // 阿里云百炼. It looks twice a second by itself, so every frame of the clip (a second each) is seen.
  [/(^|\.)aliyuncs\.com$/, { send: 'video', least: { enable_thinking: false }, soundAsUrl: true }],
  // 火山方舟 (豆包). Looks once a second by itself.
  [/(^|\.)(volces|volcengine)\.com$/, { send: 'video', least: { thinking: { type: 'disabled' } } }],
  // 硅基流动: how many frames it takes is up to the request.
  [/(^|\.)siliconflow\.(cn|com)$/, { send: 'video', least: { enable_thinking: false }, video: { detail: 'high', fps: 1, max_frames: 16 } }],
  // Kimi K3 always thinks; low is the least there is.
  [/(^|\.)(moonshot\.(cn|ai)|kimi\.com)$/, { send: 'video', least: { reasoning_effort: 'low' } }],
  // 智谱: a video only by a public address, pictures in the request.
  [/(^|\.)(bigmodel\.cn|z\.ai)$/, { send: 'pictures', least: { thinking: { type: 'disabled' } } }],
  // 阶跃星辰: the same.
  [/(^|\.)stepfun\.(com|ai)$/, { send: 'pictures' }],
]

/** Any other service, relays included: a video, as Gemini takes it through them. */
const OTHER: Service = { send: 'video' }

export function serviceOf(baseURL: string): Service {
  const { hostname } = new URL(baseURL)
  return SERVICES.find(([hosts]) => hosts.test(hostname))?.[1] ?? OTHER
}
