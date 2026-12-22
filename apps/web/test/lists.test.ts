import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findLast } from '../src/lists.ts'

test('the last item that passes, also where the browser has no findLast of its own', () => {
  const own = Object.getOwnPropertyDescriptor(Array.prototype, 'findLast')!
  Reflect.deleteProperty(Array.prototype, 'findLast')
  try {
    assert.equal(findLast([1, 2, 3, 4, 5], n => n % 2 === 0), 4)
    assert.equal(findLast([1, 3], n => n % 2 === 0), undefined)
    assert.equal(findLast([], () => true), undefined)
  } finally {
    Object.defineProperty(Array.prototype, 'findLast', own)
  }
})
