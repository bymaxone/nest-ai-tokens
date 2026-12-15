/**
 * @fileoverview The check that a string is well-formed UTF-16. UTF-8 writes a lone surrogate as U+FFFD, so two strings that differ
 * only in one reach the same bytes, and with them the same hash, lock, Redis key or unique column. The library's `lib` target predates
 * `String.prototype.isWellFormed`, so the check is the pattern the method is defined by.
 * @layer shared
 */

/** A surrogate code point; under the `u` flag a valid pair is one code point, so only a lone surrogate matches. */
const LONE_SURROGATE = /\p{Surrogate}/u

/**
 * Whether `value` holds no lone surrogate. U+FFFD itself and a valid pair are well-formed.
 *
 * @param value The text to check.
 * @returns `true` when the text is well-formed UTF-16.
 */
export function isWellFormedText(value: string): boolean {
  return !LONE_SURROGATE.test(value)
}
