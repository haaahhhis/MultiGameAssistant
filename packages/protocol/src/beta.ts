/**
 * `beta@1`: the features still being tried out (测试版功能), each off until the
 * person turns it on in 设置 → 测试版功能. One that is off is not there at all:
 * its capability is not served, so no page of it shows, and the agents have
 * none of its tools. Served by `@adg/live`, whose features they are.
 */
import { z } from 'zod'

export const BETA_CAPABILITY = 'beta'

export const BetaFeatures = z.object({
  /** 实时模式 (`live-mode@1`). */
  liveMode: z.boolean(),
  /** 实时操作 (`live-control@1` and the agents' `screen_live`). */
  liveControl: z.boolean(),
})
export type BetaFeatures = z.infer<typeof BetaFeatures>

export const BetaRequests = {
  'beta/get': { capability: BETA_CAPABILITY, params: z.object({}), result: BetaFeatures },
  /** Turning one off ends what it is doing. Answers once it is done; `capabilities/changed` tells every page. */
  'beta/set': { capability: BETA_CAPABILITY, params: BetaFeatures, result: BetaFeatures },
} as const

export const BetaNotifications = {
  'beta/changed': BetaFeatures,
} as const
