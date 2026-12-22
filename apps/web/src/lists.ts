/**
 * The last item that passes. `Array.prototype.findLast` does the same, but
 * browsers before Chromium 97 lack it, and there the chat view alone failed
 * to open. tsconfig's `lib` (es2022) keeps such functions out of the page.
 */
export function findLast<T, S extends T>(list: readonly T[], test: (item: T) => item is S): S | undefined
export function findLast<T>(list: readonly T[], test: (item: T) => boolean): T | undefined
export function findLast<T>(list: readonly T[], test: (item: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i]!)) return list[i]
  return undefined
}
