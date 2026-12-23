import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LiveHelper } from '../src/index.ts'

// Compiles and runs the real helper. Recording and input need an interactive desktop, so they are checked on a real machine.
test('the native helper compiles, makes a video with a picture of its last frame, and says what is wrong', { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-live-'))
  const helper = await LiveHelper.open(dir)
  try {
    const look = await helper.sample(['11', '22', '33'], 'video')
    assert.equal(look.frames, 3)
    const video = Buffer.from(look.video, 'base64')
    assert.equal(video.subarray(4, 8).toString('latin1'), 'ftyp')
    assert.ok(video.includes('avc1'), 'H.264')
    assert.deepEqual([...Buffer.from(look.still, 'base64').subarray(0, 2)], [0xFF, 0xD8])
    assert.deepEqual(look.earlier, [])
    // As pictures: spread over the frames, the newest apart, and no video made.
    const pictures = await helper.sample(['11', '22', '33', '44', '55', '66', '77', '88', '99'], 'pictures')
    assert.deepEqual([pictures.video, pictures.at, pictures.earlier.map(p => p.at)], ['', 800, [0, 200, 400, 600]])
    assert.equal(new Set([...pictures.earlier.map(p => p.still), pictures.still]).size, 5)
    assert.deepEqual([...Buffer.from(pictures.earlier[0]!.still, 'base64').subarray(0, 2)], [0xFF, 0xD8])
    assert.equal((await helper.sample(['11', '22'], 'pictures')).earlier.length, 1)
    const newest = await helper.sample(['44'], 'newest')
    assert.deepEqual([newest.frames, newest.video, newest.earlier], [1, '', []])
    await assert.rejects(helper.start(1), /窗口已经关掉了/)
    await assert.rejects(helper.look('video'), /还没有画面/)
    await assert.rejects(helper.call('nope'), /unknown op/)
  } finally {
    await helper.close()
    await rm(dir, { recursive: true, force: true })
  }
  await assert.rejects(helper.state(), /助手退出了/)
})

const W = 384, H = 216
type Paint = (x: number, y: number, t: number) => readonly [number, number, number]
/** A world of coloured blobs, going past to the left by `speed` pixels a frame. */
const world = (speed: number): Paint => (x, y, t) => {
  const u = x + t * speed
  return [128 + 90 * Math.sin(u / 9) * Math.cos(y / 11), 110 + 80 * Math.sin((u + y) / 14 + 1), 120 + 100 * Math.cos(u / 17 - y / 8)]
}
const inside = (x: number, y: number, cx: number, cy: number, hw: number, hh = hw) => Math.abs(x - cx) <= hw && Math.abs(y - cy) <= hh

test('a click goes where the thing still is, not along with the world behind it; only what has left its place is followed', { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-live-'))
  const helper = await LiveHelper.open(dir)
  /** Thirty frames (three seconds) of it, then where the place of the first is in the last. */
  const follow = async (paint: Paint, x: number, y: number) => {
    await helper.call('stop')
    for (let t = 0; t < 30; t++) {
      const px = Buffer.alloc(W * H * 4)
      for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) { const c = paint(u, v, t), p = (v * W + u) * 4; for (let k = 0; k < 3; k++) px[p + k] = Math.max(0, Math.min(255, Math.round(c[k]!))) }
      await helper.call('feed', { at: t * 100, width: W, height: H, px: px.toString('base64') })
    }
    const { found, x: nx, y: ny } = await helper.track(0, x, y)
    return found ? [nx, ny] : 'lost'
  }
  /** A see-through plate with a cross on it, in front of the world. */
  const plate = (cx: number, cy: number, hw: number, hh: number, speed: number, cross = 5): Paint => (x, y, t) => {
    const w = world(speed)(x, y, t)
    if (inside(x, y, cx, cy, cross) && (Math.abs(x - cx) <= 1 || Math.abs(y - cy) <= 1)) return [250, 250, 250]
    return inside(x, y, cx, cy, hw, hh) ? [w[0] * 0.6 + 10, w[1] * 0.6 + 10, w[2] * 0.6 + 14] : w
  }
  try {
    for (const speed of [1, 4, 9]) {
      assert.deepEqual(await follow(plate(200, 100, 7, 7, speed), 200, 100), [200, 100], `icon, ${speed}`)
      // In the corners, where the picture ends beside them.
      assert.deepEqual(await follow(plate(6, 6, 5, 5, speed), 5.5, 6.25), [5.5, 6.25], `corner, ${speed}`)
      assert.deepEqual(await follow(plate(W - 6, 6, 5, 5, speed), W - 6, 6), [W - 6, 6], `other corner, ${speed}`)
      // Beside the cross, where the plate is empty.
      assert.deepEqual(await follow(plate(200, 100, 30, 12, speed, 8), 212, 100), [212, 100], `empty spot, ${speed}`)
    }
    // A little beside a button of which only the outline and the letters are its own: it was meant, not the world there.
    const outline = (speed: number): Paint => (x, y, t) => (inside(x, y, 200, 100, 30, 12) && !inside(x, y, 200, 100, 29, 11) ? [250, 250, 250] : plate(200, 100, 30, 12, speed, 4)(x, y, t))
    for (const speed of [1, 4, 9]) for (const [x, y] of [[200, 86], [185, 85], [215, 115], [233, 100]] as const) {
      assert.deepEqual(await follow(outline(speed), x, y), [x, y], `beside a button at ${x}, ${y}, ${speed}`)
    }
    // Aimed a little above it, where nothing but its letters are near: it was meant, not the world there.
    for (const speed of [1, 4, 9]) assert.deepEqual(await follow(plate(200, 100, 30, 12, speed), 200, 86), [200, 86], `just above, ${speed}`)
    // It glows: every pixel of it changes.
    const glow: Paint = (x, y, t) => (inside(x, y, 100, 60, 30, 12) ? (inside(x, y, 100, 60, 8, 2) ? [20, 20, 20] : [0, 150 + 100 * Math.sin(t / 3), 90 + 60 * Math.sin(t / 3)]) : [60, 60, 70])
    assert.deepEqual(await follow(glow, 100, 60), [100, 60])
    // A thing of the world goes with it, and so does one that moves by itself; to the edge, too.
    const coin = (at: (t: number) => number, behind: Paint): Paint => (x, y, t) => (Math.hypot(x - at(t), y - 110) <= 9 ? (Math.hypot(x - at(t), y - 110) <= 4 ? [30, 30, 200] : [40, 220, 250]) : behind(x, y, t))
    const near = (place: unknown, x: number) => assert.ok(Array.isArray(place) && Math.abs(place[0] - x) <= 2 && Math.abs(place[1] - 110) <= 2, `${JSON.stringify(place)}, not ${x}`)
    near(await follow(coin(t => 300 - t * 4, world(4)), 300, 110), 184)
    near(await follow(coin(t => 60 + t * 5, () => [70, 90, 80]), 60, 110), 205)
    near(await follow(coin(t => 10 + t * 5, () => [70, 90, 80]), 10, 110), 155)
    // Gone, with something else in its place.
    assert.equal(await follow((x, y, t) => (t < 12 ? plate(200, 100, 20, 20, 0)(x, y, t) : (x + y) % 7 < 3 ? [250, 250, 250] : [0, 0, 160]), 200, 100), 'lost')
    // The same over a world that moved until then.
    assert.equal(await follow((x, y, t) => (t < 20 ? plate(200, 100, 7, 7, 4)(x, y, t) : (x * 3 + y) % 11 < 4 ? [250, 250, 250] : [0, 0, 160]), 200, 100), 'lost')
  } finally {
    await helper.close()
    await rm(dir, { recursive: true, force: true })
  }
})
