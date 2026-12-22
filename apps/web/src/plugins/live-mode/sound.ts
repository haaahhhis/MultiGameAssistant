/**
 * The live mode's sound: the person's microphone out, the model's voice in.
 * Both are 16-bit samples in base64 on the way (protocol/live-mode.ts). The
 * browser converts them to and from the sound card's own rate, and takes the
 * loudspeakers' echo and steady noise out of the microphone.
 */
import { LIVE_MODE_MIC_RATE, LIVE_MODE_VOICE_RATE } from '@adg/protocol'
import micWorklet from './mic.worklet.js?url&no-inline'

export interface Microphone {
  mute(muted: boolean): void
  close(): void
}

/** @throws Error in people's words. `onPiece`: 80 ms of sound, and how loud it was (0–1). `onLost`: the microphone was unplugged. */
export async function openMicrophone(onPiece: (pcm: string, level: number) => void, onLost: () => void): Promise<Microphone> {
  // Browsers give the microphone only to pages of this computer or https.
  if (navigator.mediaDevices === undefined) throw new Error('这个页面用不了麦克风：浏览器只允许在这台电脑上打开的页面（127.0.0.1）用。请在装了本软件的电脑上打开')
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      // No automatic gain: it turns the game's music up as soon as the person pauses, until it is as loud as they are.
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    })
  } catch (error) {
    throw new Error(microphoneProblem(error))
  }
  const context = new AudioContext({ sampleRate: LIVE_MODE_MIC_RATE })
  const [track] = stream.getAudioTracks()
  const close = () => {
    for (const t of stream.getTracks()) t.stop()
    void context.close().catch(() => {})
  }
  try {
    await context.audioWorklet.addModule(micWorklet)
    const mic = new AudioWorkletNode(context, 'adg-mic', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' })
    mic.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      const samples = new Int16Array(event.data)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      onPiece(toBase64(new Uint8Array(event.data)), Math.sqrt(sum / samples.length) / 32768)
    }
    context.createMediaStreamSource(stream).connect(mic)
    await context.resume()
  } catch (error) {
    close()
    throw new Error(`打不开麦克风的声音：${error instanceof Error ? error.message : String(error)}`)
  }
  track?.addEventListener('ended', onLost, { once: true })
  return { mute: muted => { if (track !== undefined) track.enabled = !muted }, close }
}

export function microphoneProblem(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError') return '没有得到麦克风的权限：在 Windows「设置 → 隐私 → 麦克风」里允许桌面应用使用；用浏览器打开的，还要在地址栏旁边允许'
  if (name === 'NotFoundError') return '没有找到麦克风：先接上一个'
  if (name === 'NotReadableError') return '麦克风打不开：可能被别的程序占用了'
  return `麦克风打不开：${error instanceof Error ? error.message : String(error)}`
}

/**
 * A voice of this computer for reading out Chinese or other text. Only one that
 * runs here: some browsers offer voices that send the text to their maker.
 */
export function systemVoice(chinese: boolean): SpeechSynthesisVoice | undefined {
  if (typeof speechSynthesis === 'undefined') return undefined
  const here = speechSynthesis.getVoices().filter(v => v.localService)
  return chinese ? here.find(v => /^zh[-_]CN/i.test(v.lang)) ?? here.find(v => /^zh/i.test(v.lang)) : here.find(v => v.lang.startsWith(navigator.language.slice(0, 2)) && !/^zh/i.test(v.lang)) ?? here.find(v => /^en/i.test(v.lang))
}

/** Plays pieces one after the other. Make it on a click: a page may not make a sound before one. */
export class Voice {
  private readonly context = new AudioContext({ sampleRate: LIVE_MODE_VOICE_RATE })
  private readonly playing = new Set<AudioBufferSourceNode>()
  private until = 0
  /** What is being read out, and when that is over at the latest: some browsers never say that it is. */
  private readonly aloud = new Set<SpeechSynthesisUtterance>()
  private readUntil = 0

  constructor() {
    // The list of voices comes only after it was first asked for.
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.getVoices()
  }

  play(pcm: string): void {
    const bytes = fromBase64(pcm)
    const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1)
    if (samples.length === 0) return
    const buffer = this.context.createBuffer(1, samples.length, LIVE_MODE_VOICE_RATE)
    const channel = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 32768
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.context.destination)
    source.onended = () => this.playing.delete(source)
    this.playing.add(source)
    // The first of an answer waits a moment, so that a late second one leaves no gap.
    const at = Math.max(this.until, this.context.currentTime + 0.06)
    this.until = at + buffer.duration
    source.start(at)
  }

  /** Read out with the computer's own voice, when it has one for the language. */
  read(text: string): void {
    const voice = systemVoice(/\p{Script=Han}/u.test(text))
    if (voice === undefined) return
    const words = new SpeechSynthesisUtterance(text)
    words.voice = voice
    words.lang = voice.lang
    words.rate = 1.15
    words.onend = words.onerror = () => this.aloud.delete(words)
    this.aloud.add(words)
    this.readUntil = Math.max(this.readUntil, performance.now()) + 2000 + text.length * 350
    speechSynthesis.speak(words)
  }

  /** It is reading out now. */
  get reading(): boolean { return this.aloud.size > 0 && performance.now() < this.readUntil }

  /** Be quiet now: what is left no longer holds. */
  clear(): void {
    if (this.aloud.size > 0) speechSynthesis.cancel()
    this.aloud.clear()
    this.readUntil = 0
    for (const source of this.playing) source.stop()
    this.playing.clear()
    this.until = 0
  }

  close(): void {
    this.clear()
    void this.context.close().catch(() => {})
  }
}

function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]!)
  return btoa(text)
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}
