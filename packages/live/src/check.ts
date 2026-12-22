/**
 * Whether a model can do live control: shown a made-up clip with a different
 * number on every frame, does it read them all? Many models and relays take a
 * video without complaint and look at one or two frames of it, or only at the
 * picture beside it, so asking for a yes or no would tell nothing. The same
 * for a model that is sent pictures: some relays pass on only one.
 *
 * A model on an open connection takes no clip: it is shown a few pictures one
 * after another, which tells whether each new one reaches it.
 */
import type { LiveControlTest } from '@adg/protocol'
import { PICTURES } from './helper.ts'
import { notUnderstood, type LiveModel, type Look, type LookKind } from './model.ts'

export const TEST_FRAMES = 12
/** Pictures shown to a model on an open connection. */
export const TEST_PICTURES = 3

/** Different two-digit numbers in no order, so that none can be guessed from the others. */
export function testLabels(random: () => number = Math.random): string[] {
  const pool = Array.from({ length: 90 }, (_, i) => String(i + 10))
  return Array.from({ length: TEST_FRAMES }, () => pool.splice(Math.floor(random() * pool.length), 1)[0]!)
}

type Sample = (labels: readonly string[], kind: LookKind) => Promise<Look>

export async function checkModel(model: LiveModel, sample: Sample, signal: AbortSignal, all: readonly string[] = testLabels()): Promise<LiveControlTest> {
  if (model.takes === 'newest') return checkConnection(model, sample, signal, all.slice(0, TEST_PICTURES))
  const video = model.takes === 'video'
  const labels = video ? all : all.slice(0, PICTURES)
  const look = await sample(labels, model.takes)
  const began = performance.now()
  let first: number | undefined
  let answer = ''
  await model.ask({
    system: `You read numbers from ${video ? 'a video' : 'pictures'}. Answer with the numbers only, separated by spaces, in the order they appear.`,
    text: video
      ? 'Every second of the video shows another two-digit number. Write down all of them, from the first second to the last.'
      : 'Every picture shows another two-digit number. Write down all of them, from the first picture to the last.',
    look, signal,
    onText: text => { first ??= performance.now() - began; answer += text },
  }).catch((error: unknown) => {
    // It may be the video it does not take; its own words seldom say so.
    if (video && notUnderstood(error)) throw new Error(`${(error as Error).message}。如果是因为它不收视频，把「画面怎么发」改成「连续图片」再测一次`)
    throw error
  })
  const ms = Math.round(performance.now() - began)
  const read = new Set(answer.match(/\d+/g) ?? [])
  const seen = labels.filter(label => read.has(label)).length
  const seconds = (ms / 1000).toFixed(1)
  // One missed is a misread digit; far fewer means it does not get every frame.
  const ok = seen >= labels.length - 1
  const clip = video ? `测试视频的 ${labels.length} 帧` : `测试用的 ${labels.length} 张连续图片`
  const unit = video ? '帧' : '张'
  const text = ok
    ? `可以用：${clip}看到了 ${seen} ${unit}，用了 ${seconds} 秒。${(first ?? ms) > 8000 ? '回答偏慢，操作会跟不上画面：把思考强度调低，或换快一些的模型。' : ''}`
    : seen > 1
      ? `不合适：${clip}只看到了 ${seen} ${unit}，看不清东西怎么动。${video ? '把「画面怎么发」改成「连续图片」再测一次，或换一个模型。' : '换一个模型。'}`
      : video
        ? '不能用：这个模型（或中转服务）没有看视频，只看了图片或什么都没看到。把「画面怎么发」改成「连续图片」再测一次，或换一个能输入视频的模型。'
        : '不能用：这个模型（或中转服务）一次只看了一张图片，或什么都没看到。换一个能看图片的模型。'
  return { ok, text, seen, total: labels.length, firstMs: Math.round(first ?? ms), ms }
}

async function checkConnection(model: LiveModel, sample: Sample, signal: AbortSignal, labels: readonly string[]): Promise<LiveControlTest> {
  const times: number[] = []
  let seen = 0
  for (const label of labels) {
    const look = await sample([label], 'newest')
    const began = performance.now()
    let answer = ''
    await model.ask({
      system: 'You are shown pictures, one after another, each with another two-digit number. Answer every picture with exactly one call of the tool act, with one command line: "done" and the number in the newest picture, e.g. "done 57". Never speak.',
      text: 'Which number is in this picture? Call act.',
      look, signal,
      onText: text => { answer += text },
    })
    times.push(performance.now() - began)
    if (new Set(answer.match(/\d+/g)).has(label)) seen++
  }
  const ms = Math.round(times.reduce((a, b) => a + b, 0))
  const rest = times.slice(1)
  const each = (rest.reduce((a, b) => a + b, 0) / rest.length / 1000).toFixed(1)
  const ok = seen === labels.length
  const text = ok
    ? `可以用：连接一直开着，${labels.length} 张测试图都看对了；第一张连同建立连接用了 ${(times[0]! / 1000).toFixed(1)} 秒，之后每张 ${each} 秒。`
    : `不合适：连上了，但 ${labels.length} 张测试图只看对了 ${seen} 张。换一个模型。`
  return { ok, text, seen, total: labels.length, firstMs: Math.round(times[0]!), ms }
}
