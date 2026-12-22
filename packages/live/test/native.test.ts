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
