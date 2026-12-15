/**
 * `backdesk@1`: the background desktop (后台桌面) — a Windows child session
 * where desktop scripts run without taking the person's mouse and keyboard.
 * Served by `@adg/backdesk`.
 */
import { z } from 'zod'

export const BACKDESK_CAPABILITY = 'backdesk'

/** What decides whether the background desktop can work on this PC (read on the PC, nothing changed). */
export const BackdeskCheck = z.object({
  /** e.g. "Windows 10 Enterprise LTSC 2021 19044.3324（21H2）". */
  os: z.string(),
  /** Windows Home has no Remote Desktop host, so no child sessions. */
  home: z.boolean(),
  /** Windows offers child sessions (Windows 8.1 / 10 and later). */
  api: z.boolean(),
  /** Child sessions are turned on (the one-time setup). */
  enabled: z.boolean(),
  /** This app's own session is a Remote Desktop one (the PC is used remotely). */
  remoteSession: z.boolean(),
  /** The app runs as administrator. */
  elevated: z.boolean(),
  /** The helper's integrity level: `low` means Windows treats it as untrusted and refuses it. */
  integrity: z.string(),
  /** Incoming Remote Desktop connections are refused (fDenyTSConnections), by the setting or a policy. */
  connectionsDenied: z.boolean(),
  /** The Remote Desktop service runs Windows' own termsrv.dll (not RDP Wrapper or the like). */
  termsrvNative: z.boolean(),
  termService: z.string(),
  /** The child session keeps drawing while its window is minimized. */
  drawsMinimized: z.boolean(),
  /** Remote sessions use the graphics card (policy), not software rendering. */
  hardwareGraphics: z.boolean(),
  adapters: z.array(z.string()),
  /** The Windows account the background desktop signs in with. */
  account: z.string(),
  savedPassword: z.boolean(),
  /** Windows lets accounts without a password sign in remotely (LimitBlankPasswordUse off; its default is on). */
  blankPasswordAllowed: z.boolean(),
})
export type BackdeskCheck = z.infer<typeof BackdeskCheck>

export const BackdeskSettings = z.object({
  /** The background desktop's screen size: games pick their window size from it. */
  width: z.number().int().min(800).max(3840),
  height: z.number().int().min(600).max(2160),
})
export type BackdeskSettings = z.infer<typeof BackdeskSettings>

export const BackdeskSelfTestItem = z.object({
  name: z.string(),
  state: z.enum(['pass', 'fail', 'skip', 'info']),
  detail: z.string(),
  ms: z.number().optional(),
})
export type BackdeskSelfTestItem = z.infer<typeof BackdeskSelfTestItem>

export const BackdeskSelfTest = z.object({
  running: z.boolean(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  items: z.array(BackdeskSelfTestItem),
  /** The log to send when asking for help: every item, the environment and the helper's own log lines. */
  file: z.string(),
})
export type BackdeskSelfTest = z.infer<typeof BackdeskSelfTest>

export const BackdeskStatus = z.object({
  /**
   * `unsupported`: not on this PC (see `text`); `off`: not set up yet; `idle`: set up, not signed in;
   * `starting`: signing in or starting its helper; `ready`: signed in, its helper answering; `error`: the last start failed.
   */
  state: z.enum(['unsupported', 'off', 'idle', 'starting', 'ready', 'error']),
  /** What is happening or wrong, for people. */
  text: z.string(),
  check: BackdeskCheck.optional(),
  settings: BackdeskSettings,
  /** The child session's number while one exists. */
  session: z.number().optional(),
  /** Its window is on the screen (it is hidden otherwise; the session keeps running). */
  windowVisible: z.boolean(),
  /** The one-time setup was done by this app (and can be undone). */
  setupDone: z.boolean(),
  /** The account turned out to have no password (found when the person left it empty when saving it). */
  noPassword: z.boolean(),
  /** Runs in it now. */
  runs: z.number(),
  selfTest: BackdeskSelfTest.optional(),
  /** The app's log of the background desktop (and the helper's beside it). */
  logFile: z.string(),
})
export type BackdeskStatus = z.infer<typeof BackdeskStatus>

export const BackdeskRequests = {
  'backdesk/status': {
    capability: BACKDESK_CAPABILITY,
    /** `refresh`: read the PC's settings again. */
    params: z.object({ refresh: z.boolean().optional() }),
    result: BackdeskStatus,
  },
  /** The one-time Windows setup (administrator prompt), or (`undo`) put back what it changed. */
  'backdesk/setup': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({ undo: z.boolean().optional() }),
    result: BackdeskStatus,
  },
  /** Sign in and start its helper. Returns at once; `backdesk/changed` tells how it goes. */
  'backdesk/start': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({ show: z.boolean().optional() }),
    result: BackdeskStatus,
  },
  /** Show or hide its window (the session keeps running either way). */
  'backdesk/window': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({ visible: z.boolean() }),
    result: BackdeskStatus,
  },
  /** Sign the background desktop out (what runs in it ends). Refused while a run uses it unless `force`. */
  'backdesk/logoff': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({ force: z.boolean().optional() }),
    result: BackdeskStatus,
  },
  /**
   * Ask for the Windows password in a window on the PC (`forget`: delete the saved one). `blank`: the
   * account has no password, and Windows lets it sign in (`allowed`, saved empty) or does not (`blocked`).
   */
  'backdesk/password': {
    capability: BACKDESK_CAPABILITY,
    /** `forget`: delete it. `none`: the account has no password; checked with Windows and saved empty, no window. */
    params: z.object({ forget: z.boolean().optional(), none: z.boolean().optional() }),
    result: z.object({ saved: z.boolean(), blank: z.enum(['allowed', 'blocked']).optional() }),
  },
  /**
   * Let accounts without a password sign in remotely, the background desktop included (as administrator;
   * recorded so 「还原」 puts it back), or limit that again.
   */
  'backdesk/blank/set': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({ allow: z.boolean() }),
    result: BackdeskStatus,
  },
  'backdesk/settings/set': {
    capability: BACKDESK_CAPABILITY,
    params: BackdeskSettings.partial(),
    result: BackdeskSettings,
  },
  /**
   * Check every step (sign-in, helper, programs, windows, screenshots, input, the person's mouse left alone…)
   * and write the results to a log. Returns at once; progress comes with `backdesk/changed`.
   */
  'backdesk/selftest': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({
      /** Also try with the background desktop's window disconnected (it is connected again after). */
      disconnect: z.boolean().optional(),
      /** Also lock the screen for a moment (the person has to sign in again). */
      lockScreen: z.boolean().optional(),
    }),
    result: BackdeskStatus,
  },
  /** Open the folder with its logs in Explorer on the PC. */
  'backdesk/logs/open': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({}),
    result: z.object({ path: z.string() }),
  },
  /**
   * The newest self-check log (before any, the end of the everyday log), to copy and send: also when its
   * folder cannot be opened on the PC.
   */
  'backdesk/logs/read': {
    capability: BACKDESK_CAPABILITY,
    params: z.object({}),
    result: z.object({ path: z.string(), text: z.string() }),
  },
} as const

export const BackdeskNotifications = {
  'backdesk/changed': BackdeskStatus,
} as const
