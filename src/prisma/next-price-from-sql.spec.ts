/**
 * @fileoverview The statement that names when the next price of a tuple starts: it looks only at the rows of the given tuple that
 * start after the instant, ignores a row that ends where it began, and binds every value instead of writing it into the text.
 * @layer prisma
 */

import { nextPriceFromSql } from './ledger-statements'

const AFTER = new Date('2026-01-01T00:00:00.000Z')

describe('nextPriceFromSql', () => {
  /** Invariant: the earliest later start of one tuple, counting only rows that can answer. */
  it('takes the earliest start after the instant among the rows of the tuple that can answer', () => {
    const statement = nextPriceFromSql('openai', 'gpt-5', 'chat', 'standard', AFTER)
    expect(statement.text).toContain('SELECT MIN("effectiveFrom") AS "next" FROM "ai_model_prices"')
    expect(statement.text).toContain(`"effectiveFrom" > ($5::timestamptz AT TIME ZONE 'UTC')`)
    expect(statement.text).toContain('("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom")')
  })

  /** Invariant: the tuple and the instant are bound, in the order the predicates read them. */
  it('binds the tuple and the instant and writes none of them into the text', () => {
    const statement = nextPriceFromSql('openai', 'gpt-5', 'chat', 'standard', AFTER)
    expect(statement.values).toEqual(['openai', 'gpt-5', 'chat', 'standard', AFTER])
    expect(statement.text).not.toContain('gpt-5')
  })
})
