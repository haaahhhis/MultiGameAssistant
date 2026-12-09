/**
 * `uiState@1`: small marks the window keeps about itself (the beginner's tour
 * was seen), kept by the host in its data folder. Not in the page's
 * localStorage: the desktop app's service listens on any free port, so the
 * page's address — and with it localStorage — is new at every start and
 * every update.
 */
import { z } from 'zod'

export const UI_STATE_CAPABILITY = 'uiState'

/** `tour.main`, `tour.games` …: letters, digits, dots, dashes. */
export const UiStateKey = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
export const UiStateValues = z.record(UiStateKey, z.string().max(1000))
export type UiStateValues = z.infer<typeof UiStateValues>

export const UiStateRequests = {
  'uiState/get': {
    capability: UI_STATE_CAPABILITY,
    params: z.object({}),
    result: z.object({ values: UiStateValues }),
  },
  /** Set some values; `null` removes one. Returns them all. */
  'uiState/set': {
    capability: UI_STATE_CAPABILITY,
    params: z.object({ values: z.record(UiStateKey, z.string().max(1000).nullable()) }),
    result: z.object({ values: UiStateValues }),
  },
} as const
