/**
 * @adg/live — live control (实时操作), the second way to work a game window.
 * The screenshot tools (@adg/intervene) take a picture, let the agent think,
 * and do one thing. Here a second model watches the window moving, as a
 * video or as pictures, and plays it for a while on its own: recording, input, the model and the
 * loop are all this package's (native.ts, model.ts, pilot.ts), and nothing of
 * the screenshot path is touched. What they share is the agent: it calls
 * `screen_live` with a goal and gets the result back like any tool's.
 *
 * The model is chosen in 设置 → 模型 (`<dataDir>/live.json`), apart from the
 * agents' own, which need not see anything. No sound is recorded or sent for
 * it. Contributes `live-control@1`.
 *
 * Beside it, the live mode (实时模式, mode-host.ts): the person turns it on in
 * the UI and talks to a model that takes sound and video itself, without an
 * agent between them. The same helper and command lines, a model of its own.
 * Contributes `live-mode@1`.
 *
 * Both are still being tried out: off, and then not there at all, until the
 * person turns them on in 设置 → 测试版功能 (switches.ts, `beta@1`).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@adg/gateway'
import type {} from '@adg/intervene'
import type {} from '@adg/runner'
import { LIVE_CONTROL_CAPABILITY, liveModeKind, LiveControlSettings, type RequestParams } from '@adg/protocol'
import { writeFileAtomic } from '@adg/protocol/node'
import { z } from 'zod'
import { checkModel } from './check.ts'
import { GeminiLiveModel, isGeminiLive } from './gemini-live.ts'
import { LiveHelper } from './helper.ts'
import { ChatModel, type LiveModel } from './model.ts'
import { ChatVoice, type ChatVoiceOptions } from './chat-voice.ts'
import { ModeHost } from './mode-host.ts'
import { GeminiVoice, isGeminiVoice } from './gemini-voice.ts'
import { isQwenRealtime, qwenHasTools, QwenVoice } from './qwen-voice.ts'
import { fly } from './pilot.ts'
import { Switches } from './switches.ts'
import { LIVE_TOOL, liveTool } from './tools.ts'

export { checkModel, TEST_FRAMES, testLabels } from './check.ts'
export { GeminiLiveModel, isGeminiLive, type GeminiLiveEndpoint } from './gemini-live.ts'
export { CLIP_MS, FPS, LiveHelper, PICTURES, type Device } from './helper.ts'
export { keyCodes, LineSplitter, MAX_LINE_MS, parseLine, type Command } from './lines.ts'
export { ChatModel, LiveModelRefused, type ChatEndpoint, type LiveModel, type Look, type LookKind, type Tokens } from './model.ts'
export { GeminiVoice, isGeminiVoice, type GeminiVoiceEndpoint } from './gemini-voice.ts'
export { ChatVoice, senseLabels, type ChatVoiceOptions } from './chat-voice.ts'
export { linesPrompt, MODE_PROMPT } from './mode-prompt.ts'
export { commandText, LiveMode, type LiveModeOptions, type ModeDevice, type ModeSnapshot } from './mode.ts'
export { ModeHost, type ModeHostDeps, type ModePeer } from './mode-host.ts'
export { isQwenRealtime, qwenHasTools, QwenVoice, type QwenVoiceEndpoint } from './qwen-voice.ts'
export { serviceOf, type Service } from './services.ts'
export { Switches, type SwitchesDeps } from './switches.ts'
export { loudness, SpeechGate, type SpeechChange } from './speech.ts'
export { fly, livePrompt, systemPrompt, type Flight, type Outcome, type PilotOptions } from './pilot.ts'
export type { VoiceCall, VoiceEvents, VoiceLink, VoiceSetup, VoiceTool } from './voice.ts'
export { DEFAULT_SECONDS, LIVE_TOOL, liveTool, MAX_SECONDS, type LiveToolDeps } from './tools.ts'

export const name = 'adg-live'
export const inject = ['adgRunner', 'adgIntervene']

const ConfigSchema = z.object({
  /** The setting (`live.json`) and the compiled helper (`live/bin/`). */
  dataDir: z.string().min(1),
})
export type Config = z.input<typeof ConfigSchema>

const WHERE = '「设置 → 模型 → 实时操作」'
const MODE_WHERE = '「设置 → 模型 → 实时模式」'

const LIVE_PROMPT = `# 实时操作
画面一直在动、截一张图再点就过时了的事（点会移动的东西、走到某个地方、跟着剧情点选），用 ${LIVE_TOOL}：它把一个窗口交给一直看着画面的模型连续操作一段时间，比反复截图再点快，也点得准。画面静止的界面仍然截图再点。
你自己没有这个工具、把这类事交给别的 agent 或子 agent 时，在任务里写明「用 ${LIVE_TOOL} 实时操作」，不要写成一步步截图点击。
看画面的是另一个模型，不是你：你的模型不能看图片、screen_capture 说截不了图时，${LIVE_TOOL} 照样能用，不用先截图，也不要因此说做不了。这时要知道的内容（数字、文字、最后的样子）写进 goal，让它在完成时报告，以返回的 message 为准。`

export function apply(ctx: Context, config: Config): void {
  const { dataDir } = ConfigSchema.parse(config)
  // Recording and input are Win32.
  if (process.platform !== 'win32') return
  const file = join(dataDir, 'live.json')
  const bin = join(dataDir, 'live', 'bin')
  let settings = readSettings(file)

  /** The chosen model, ready to be asked. @throws Error saying what to set where. */
  const chosen = async (): Promise<{ name: string; model: LiveModel }> => {
    const pick = settings.model
    if (pick === null) throw new Error(`还没有选实时操作用的模型：请用户在${WHERE}里选一个能看视频或图片的模型（例如 Gemini、千问、豆包），再点「测试」。在那之前用 screen_capture 加 screen_tap 一步步做`)
    const route = await ctx.get('adgGateway')?.modelRoute(pick.provider, pick.model, pick.reasoningEffort)
    if (route === undefined) throw new Error(`实时操作选的模型 ${pick.model} 现在不能用：它的模型服务没有配好，或不是自己添加的服务。请用户在${WHERE}里重新选`)
    if (route.api !== 'openai-completions') throw new Error(`实时操作只支持 OpenAI Chat Completions 接口的模型服务，${pick.model} 的服务用的是 ${route.api}。请用户在${WHERE}里换一个，或在模型服务里用 Chat Completions 接口再添加一次`)
    if (route.key === undefined) throw new Error(`模型 ${pick.model} 的服务还没有填 API Key：请用户在「设置 → 模型」里填`)
    // Google's own service: its Live models are not on Chat Completions but on a connection of their own beside it. They think as little as they can.
    if (isGeminiLive(route.baseURL, pick.model)) return { name: pick.model, model: new GeminiLiveModel({ baseURL: route.baseURL, key: route.key, model: pick.model }) }
    return { name: pick.model, model: new ChatModel({ baseURL: route.baseURL, key: route.key, model: pick.model, effort: route.effort, off: route.off, send: settings.send }) }
  }

  /** A helper for one use. */
  const withHelper = async <T>(work: (helper: LiveHelper) => Promise<T>): Promise<T> => {
    const helper = await LiveHelper.open(bin)
    try { return await work(helper) } finally { await helper.close() }
  }

  /** 实时操作: the agents' tool and what they are told about it, and its settings. */
  const openControl = (gateway: Context): (() => void) => {
    const off = new AbortController()
    // The agents think in screenshots unless told; nothing is said while no model is chosen.
    const section = gateway.adgGateway.agentPart('adg-live section', agent => agent.systemPrompt.section({ name: 'adg:live', order: 10_200, interpolate: false, text: () => (settings.model === null ? '' : LIVE_PROMPT) }))
    const tools = gateway.adgGateway.agentPart('adg-live tools', agent => {
      const tool = liveTool({
        findWindow: ({ title, pid }) => (pid === undefined ? ctx.adgIntervene.screens.findWindow(title ?? '') : ctx.adgIntervene.screens.windowOf(pid)),
        emulator: async () => ctx.get('adgEmulators')?.expectedAddress?.(),
        intervention: sessionId => ctx.adgIntervene.interventions.forSession(sessionId),
        locks: ctx.adgRunner.runner.locks,
        approve: async (exec, reason) => {
          const approval = ctx.get('approval')
          if (approval === undefined || exec.agent === undefined) return false
          return (await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, reason, signal: exec.signal })) === 'allowed-once'
        },
        watchInput: exec => gateway.adgGateway.watchInput(exec),
        modelName: async () => (await chosen()).name,
        fly: async ({ hwnd, goal, seconds, signal }) => {
          const { model } = await chosen()
          try {
            return await withHelper(async helper => {
              await helper.start(hwnd)
              return fly({ device: helper, model, goal, seconds, signal: AbortSignal.any([signal, off.signal]) })
            })
          } finally {
            model.close?.()
          }
        },
        saveImage: async (exec, jpeg) => {
          const attachments = ctx.get('attachments')
          const routed = exec.agent?.session.requestHeader()?.config
          const provider = routed?.provider ?? exec.agent?.options.provider
          const model = routed?.model ?? exec.agent?.options.model
          if (attachments === undefined || provider === undefined || model === undefined) return undefined
          const info = await ctx.get('llm')?.resolveModelInfo(provider, model, exec.signal)
          if (info?.inputModalities?.includes('image') !== true) return undefined
          return { ...(await attachments.saveImage({ data: jpeg, mediaType: 'image/jpeg', name: 'live.jpg' })) } as unknown as Record<string, unknown>
        },
      })
      // 设置 → 权限 decides per area (the gateway's guardTool).
      return agent.tools.register({ ...tool, execute: async (args, exec) => { await ctx.get('adgGateway')?.guardTool(exec); return tool.execute(args, exec) } })
    })

    const capability = gateway.adgGateway.register({
      id: LIVE_CONTROL_CAPABILITY,
      version: 1,
      methods: {
        'liveControl/get': async () => settings,
        'liveControl/set': async params => {
          const next = LiveControlSettings.parse(params as RequestParams<'liveControl/set'>)
          await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
          settings = next
          gateway.adgGateway.broadcast('liveControl/changed', next)
          return next
        },
        // Within the page's own limit for a call (a minute), the helper's first build included.
        'liveControl/test': async (_params, call) => {
          const { model } = await chosen()
          try {
            return await withHelper(helper => checkModel(model, (labels, kind) => helper.sample(labels, kind), AbortSignal.any([call.signal, AbortSignal.timeout(45_000)])))
          } finally {
            model.close?.()
          }
        },
      },
    })
    return () => {
      off.abort(new Error('「设置 → 测试版功能」里关掉了实时操作，已经停下'))
      for (const dispose of [section, tools, capability]) dispose()
    }
  }

  /** 实时模式: its settings, and turning it on and off for a window. */
  const openMode = (gateway: Context): (() => Promise<void>) => {
    /** A clip that shows these words one after another, to see whether a model sees it. */
    const sample: ChatVoiceOptions['sample'] = words => withHelper(helper => helper.sample(words, 'video'))
    const mode = new ModeHost({
      file: join(dataDir, 'live-mode.json'),
      windows: () => ctx.adgIntervene.screens.windows(),
      openDevice: () => LiveHelper.open(bin),
      connector: async pick => {
        const kind = liveModeKind(pick.model)
        if (kind === undefined) throw new Error(`实时模式只能用自己就能听声音、看视频的模型，${pick.model} 不是：请选名字里带 gemini 或 omni 的，例如 gemini-3.8-flash、gemini-live-1、qwen3.8-omni-flash-realtime`)
        const route = await gateway.adgGateway.modelRoute(pick.provider, pick.model, pick.reasoningEffort)
        if (route === undefined) throw new Error(`实时模式选的模型 ${pick.model} 现在不能用：它的模型服务没有配好，或不是自己添加的服务。在${MODE_WHERE}里重新选`)
        const { key, baseURL, api, effort, off } = route
        if (key === undefined) throw new Error(`模型 ${pick.model} 的服务还没有填 API Key：在「设置 → 模型」里填`)
        const endpoint = { baseURL, key, model: pick.model }
        if (isGeminiVoice(baseURL, pick.model)) return (setup, events) => new GeminiVoice(endpoint, setup, events)
        if (isQwenRealtime(baseURL, pick.model)) {
          if (!qwenHasTools(pick.model)) throw new Error(`${pick.model} 只能聊天，不能操作窗口：请选 qwen3.8-omni-flash-realtime 或更新的`)
          return (setup, events) => new QwenVoice(endpoint, setup, events)
        }
        if (kind === 'live') throw new Error(`${pick.model} 要一直连着用，只有它自己的服务有这种连接（Google 的 Gemini，或阿里云百炼的千问），中转服务一般没有。通过中转可以改选 gemini-3.8-flash 这类能听声音、看视频的普通模型`)
        if (api !== 'openai-completions') throw new Error(`实时模式只支持 OpenAI Chat Completions 接口的模型服务，${pick.model} 的服务用的是 ${api}`)
        return (_setup, events) => new ChatVoice(new ChatModel({ ...endpoint, effort, off, send: 'video' }), events, { sample })
      },
      permit: async () => {
        // Turned on by the person, so 先问我 has its answer; 不允许 stays not allowed.
        if (await gateway.adgGateway.toolPolicy(LIVE_TOOL) === 'deny') throw new Error('「设置 → 权限」里把「操作屏幕和模拟器」设成了不允许：要用实时模式，先在那里改掉')
      },
      used: (model, tokens) => gateway.adgGateway.recordLiveModeUsage(model, tokens),
      emulator: async () => ctx.get('adgEmulators')?.expectedAddress?.(),
      locks: ctx.adgRunner.runner.locks,
      broadcast: state => gateway.adgGateway.broadcast('liveMode/changed', state),
      log: ctx.logger('adg-live'),
    })
    gateway.effect(() => () => void mode.stop(), 'adg-live mode')
    const capability = gateway.adgGateway.register(mode.registration())
    return async () => {
      // No starting again from here on, and what is on ends as it does when it is turned off.
      capability()
      await mode.stop()
    }
  }

  ctx.inject(['adgGateway'], gateway => {
    const switches = new Switches({
      file: join(dataDir, 'beta.json'),
      open: { liveMode: () => openMode(gateway), liveControl: () => openControl(gateway) },
      changed: features => {
        gateway.adgGateway.broadcast('beta/changed', features)
        gateway.adgGateway.capabilitiesChanged()
      },
    })
    gateway.adgGateway.register(switches.registration())
  })
}

function readSettings(file: string): LiveControlSettings {
  try {
    return LiveControlSettings.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    // Not chosen yet, or a file that cannot be read: nothing chosen.
    return { model: null }
  }
}
