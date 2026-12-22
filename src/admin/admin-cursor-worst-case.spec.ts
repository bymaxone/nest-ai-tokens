/**
 * @fileoverview The longest group key a summary can carry: two dimensions of the longest texts a record may be written under, at the
 * widest UTF-8 width a text without a control character reaches, must still fit one cursor, and a control character is why it is refused.
 * @layer test
 */

import { MAX_RECORD_TEXT_LENGTH } from '../server/utils/argument-guards'
import { encodeCursor, MAX_CURSOR_LENGTH, queryId } from './admin-cursor'
import { MAX_TEXT_LENGTH } from './admin-validation'

/** The widest measure a position starts with: the smallest 64-bit integer. */
const MEASURE = '-9223372036854775808'

/** A text of `length` UTF-16 units that UTF-8 writes in three bytes each, the widest a text without a control character reaches. */
const wide = (length: number): string => '\u20ac'.repeat(length)

/** A text of `length` control characters, which JSON writes in six bytes each. */
const controls = (length: number): string => '\u0001'.repeat(length)

/** The cursor that follows a group of the two texts, which is refused when it is longer than a cursor may be. */
function cursorOf(first: string, second: string): string {
  return encodeCursor(queryId({ q: 'worst' }), [MEASURE, first, second])
}

describe('the longest group key of a summary', () => {
  it('is bounded like the identifier a read accepts', () => {
    expect(MAX_RECORD_TEXT_LENGTH).toBe(MAX_TEXT_LENGTH)
  })

  it('fits one cursor when both texts are as long as a record text may be', () => {
    const cursor = cursorOf(wide(MAX_RECORD_TEXT_LENGTH), wide(MAX_RECORD_TEXT_LENGTH))
    expect(cursor.length).toBeLessThanOrEqual(MAX_CURSOR_LENGTH)
  })

  /** A `scope` group is `type:id`, so its key carries the longest type (`tenant`) before an id as long as a record text may be. */
  it('fits one cursor when one group is a scope with the longest type and the other a text as long as a record text may be', () => {
    const scope = `tenant:${wide(MAX_RECORD_TEXT_LENGTH)}`
    expect(cursorOf(scope, wide(MAX_RECORD_TEXT_LENGTH)).length).toBeLessThanOrEqual(
      MAX_CURSOR_LENGTH
    )
  })

  it('does not fit one cursor when the texts are as long and hold control characters, which is why those are refused', () => {
    expect(() =>
      cursorOf(controls(MAX_RECORD_TEXT_LENGTH), controls(MAX_RECORD_TEXT_LENGTH))
    ).toThrow()
  })

  it('does not fit one cursor when the texts are far longer than a record text may be', () => {
    expect(() =>
      cursorOf(wide(MAX_RECORD_TEXT_LENGTH * 2), wide(MAX_RECORD_TEXT_LENGTH * 2))
    ).toThrow()
  })
})
