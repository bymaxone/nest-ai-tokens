/**
 * @fileoverview The statement that lists the expired pending holds: with no exclusion its text is the one the store always ran, and
 * with the ids a sweep already failed to release it leaves those out, as one bound array.
 * @layer prisma
 */

import { expiredHoldsSql } from './ledger-statements'

const CUTOFF = new Date('2026-01-01T00:00:00.000Z')

describe('expiredHoldsSql', () => {
  /** Invariant: the scan of a sweep that has failed nothing is unchanged. */
  it('adds no exclusion when no id is given', () => {
    const none = expiredHoldsSql(CUTOFF, 100)
    expect(none.text).not.toContain('ANY')
    expect(none.values).toEqual([CUTOFF, 100])
    expect(expiredHoldsSql(CUTOFF, 100, []).text).toBe(none.text)
  })

  /** Invariant: the failed ids are one bound array, never text, and the order and the limit stay. */
  it('leaves out the given ids, bound as one text array', () => {
    const statement = expiredHoldsSql(CUTOFF, 100, ['h1', 'h2'])
    expect(statement.text).toContain('AND NOT ("id" = ANY(')
    expect(statement.text).toContain('::text[]))')
    expect(statement.text).toMatch(/ORDER BY "createdAt" ASC LIMIT \$/)
    expect(statement.values).toEqual([CUTOFF, ['h1', 'h2'], 100])
    expect(statement.text).not.toContain('h1')
  })
})
