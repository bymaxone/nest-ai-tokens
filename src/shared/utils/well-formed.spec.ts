/**
 * @fileoverview The well-formed text check agrees with the engine's own `String.prototype.isWellFormed` on every kind of string a
 * caller can pass: a lone high or low surrogate anywhere, a valid pair, U+FFFD and plain text.
 * @layer shared
 */

import { isWellFormedText } from './well-formed'

/** The engine's own answer; the library's `lib` target predates the method, so it is reached through a cast. */
function engineAnswer(value: string): boolean {
  return (value as unknown as { isWellFormed(): boolean }).isWellFormed()
}

const SAMPLES: readonly [label: string, value: string][] = [
  ['empty', ''],
  ['plain ascii', 'tenant-1'],
  ['U+FFFD', 'a�b'],
  ['a valid pair', 'a😀b'],
  ['a pair at the start', '😀'],
  ['a lone high surrogate in the middle', 'a\ud800b'],
  ['a lone low surrogate in the middle', 'a\udc00b'],
  ['a lone high surrogate at the end', 'a\ud800'],
  ['a lone low surrogate at the start', '\udc00a'],
  ['a low surrogate before a high one', '\ude00\ud83d'],
  ['two high surrogates in a row', '\ud83d😀'],
  ['the lowest surrogate', '\ud800'],
  ['the highest surrogate', '\udfff'],
  ['the code point before the range', '퟿'],
  ['the code point after the range', '']
]

describe('isWellFormedText', () => {
  it.each(SAMPLES)('agrees with String.prototype.isWellFormed on %s', (_label, value) => {
    expect(isWellFormedText(value)).toBe(engineAnswer(value))
  })

  it.each([
    ['a lone high surrogate', 'a\ud800b'],
    ['a lone low surrogate', 'a\udc00b']
  ])('refuses %s', (_label, value) => {
    expect(isWellFormedText(value)).toBe(false)
  })

  it.each([
    ['U+FFFD', 'a�b'],
    ['a valid pair', 'a😀b']
  ])('accepts %s', (_label, value) => {
    expect(isWellFormedText(value)).toBe(true)
  })
})
