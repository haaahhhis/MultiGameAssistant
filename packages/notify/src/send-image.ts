/**
 * chat_send_image: 助手 sends a picture to the people on the chat apps (QQ,
 * 飞书) — a file on this computer, or a screenshot of the whole desktop taken
 * there and then. The channel does the sending with its own credentials: the
 * agent never handles the bot's secret or calls the platform itself.
 */
import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { Notify } from './notify.ts'

/** QQ and 飞书 both take pictures up to 10 MB. */
const MAX_BYTES = 10 * 1024 * 1024
const KINDS = new Set(['.png', '.jpg', '.jpeg'])

const Args = z.object({
  path: z.string().trim().min(1).optional(),
  desktop: z.boolean().optional(),
  caption: z.string().trim().max(500).optional(),
})

export function sendImageTool(notify: Notify): ToolDefinition {
  return {
    name: 'chat_send_image',
    description: '把一张图片发给远程连接的人（QQ、飞书），和通知一样发给每个允许的人。path：本机的 PNG / JPG 文件（绝对路径，不超过 10 MB）；desktop: true：当场截用户自己的桌面（这台电脑上他正在用的、所有显示器）发出去，不用自己截图存文件——不是后台桌面：后台桌面（Windows 子会话）的画面用 screen_capture（target=background，send_to_user 设为 true），自己没有这个工具就交给子 agent 截。caption：随图片说的一句话（可选）。屏幕上有私聊、密码、账单、密钥之类时先问主人再发。返回发到了哪里。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片文件的绝对路径（.png / .jpg）。' },
        desktop: { type: 'boolean', description: 'true：截用户自己的整个桌面发出去（不填 path）；不是后台桌面。' },
        caption: { type: 'string', description: '随图片发的一句话。' },
      },
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value): ContentBlock[] => [{ type: 'text', text: String((value as { result: string }).result) }] },
    isConcurrencySafe: () => false,
    execute: async args => {
      const parsed = Args.safeParse(args ?? {})
      if (!parsed.success) throw new Error(`参数无效：${parsed.error.issues.map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`)
      const { path, desktop, caption } = parsed.data
      if ((path === undefined) === (desktop !== true)) throw new Error('path 和 desktop 二选一：发一个文件，或截整个桌面')
      let image: Buffer
      let what: string
      if (desktop === true) {
        if (notify.desktopCapture === undefined) throw new Error('这里截不了桌面（监控没有加载）')
        image = await notify.desktopCapture()
        what = '桌面截图'
      } else {
        if (!isAbsolute(path!)) throw new Error('path 要写绝对路径')
        if (!KINDS.has(extname(path!).toLowerCase())) throw new Error('只能发 PNG 或 JPG 图片')
        const size = await stat(path!).then(s => s.size, () => { throw new Error(`没有这个文件：${path}`) })
        if (size > MAX_BYTES) throw new Error(`图片太大（${(size / 1024 / 1024).toFixed(1)} MB，最多 10 MB）：先缩小或截一部分`)
        image = await readFile(path!)
        what = path!
      }
      if (image.length > MAX_BYTES) throw new Error(`图片太大（${(image.length / 1024 / 1024).toFixed(1)} MB，最多 10 MB）`)
      const reached = await notify.sendImage(image, caption)
      return { result: `已把${what}（${Math.round(image.length / 1024)} KB）发到了${reached.join('、')}` } as never
    },
    presentCall: args => {
      const a = (args ?? {}) as { path?: unknown; desktop?: unknown }
      return { card: 'generic', title: a.desktop === true ? '把桌面截图发到聊天软件' : `把图片发到聊天软件：${String(a.path ?? '')}`, kind: 'other' }
    },
  }
}
