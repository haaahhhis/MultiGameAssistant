import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { UI_STATE_FILE, UiStateStore } from '../src/ui-state.ts'

test('the window\'s marks (the tour was seen) outlive a restart, whatever address the page has next time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-ui-state-'))
  const first = new UiStateStore(dir)
  assert.deepEqual(first.get(), { values: {} })
  await first.set({ 'tour.main': '1' })
  await first.set({ 'tour.games': '1', 'tour.main': '1' })
  assert.deepEqual(new UiStateStore(dir).get(), { values: { 'tour.main': '1', 'tour.games': '1' } }, 'read back after a restart')
  await first.set({ 'tour.games': null })
  assert.deepEqual(JSON.parse(readFileSync(join(dir, UI_STATE_FILE), 'utf8')), { 'tour.main': '1' }, 'null removes a mark')
  await assert.rejects(first.set({ 'bad key!': '1' }))
})

test('a broken file reads as no marks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adg-ui-state-'))
  writeFileSync(join(dir, UI_STATE_FILE), '{not json')
  assert.deepEqual(new UiStateStore(dir).get(), { values: {} })
})
