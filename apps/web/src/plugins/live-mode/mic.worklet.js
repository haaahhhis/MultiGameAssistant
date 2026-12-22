/*
 * The microphone, in pieces of 80 ms as 16-bit samples. Runs in the audio
 * thread, so it goes on at its pace while the page is behind a game. A file
 * of its own: the page's rules allow no script made up on the spot.
 */
const PIECE = 1280

class Mic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.piece = new Int16Array(PIECE)
    this.length = 0
  }

  process(inputs) {
    const samples = inputs[0]?.[0]
    if (samples === undefined) return true
    for (const sample of samples) {
      this.piece[this.length++] = Math.max(-1, Math.min(1, sample)) * 32767
      if (this.length < PIECE) continue
      this.port.postMessage(this.piece.buffer, [this.piece.buffer])
      this.piece = new Int16Array(PIECE)
      this.length = 0
    }
    return true
  }
}

registerProcessor('adg-mic', Mic)
