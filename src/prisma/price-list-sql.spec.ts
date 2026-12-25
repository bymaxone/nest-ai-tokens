/**
 * @fileoverview The statement of the price listing: filters bound as values, the model prefix escaped for a literal match, the scheduled
 * rows only when asked for, and the page cut by the six-column position.
 * @layer prisma
 */

import { modelPrefixPattern, priceListSql } from './price-list-sql'

const AT = new Date('2026-12-01T00:00:00.000Z')
const FROM = new Date('2026-06-01T00:00:00.000Z')

describe('modelPrefixPattern', () => {
  /** Invariant: a `%`, `_` or `\` in a prefix matches itself, and the pattern ends open so the prefix still matches a longer id. */
  it.each([
    ['gpt-4', 'gpt-4%'],
    ['', '%'],
    ['a%b', 'a\\%b%'],
    ['a_b', 'a\\_b%'],
    ['a\\b', 'a\\\\b%'],
    ['\\%_', '\\\\\\%\\_%'],
    ['100%_off\\', '100\\%\\_off\\\\%']
  ])('turns %j into %j', (prefix, pattern) => {
    expect(modelPrefixPattern(prefix)).toBe(pattern)
  })
})

describe('priceListSql', () => {
  /** Invariant: with no filter and no cursor, the in-force rows are read in key order with the limit bound, and no scheduled row. */
  it('reads the rows in force at the instant, in key order, with the limit bound', () => {
    const { text, values } = priceListSql({ at: AT, includeScheduled: false, limit: 26 })
    expect(text).toBe(
      'SELECT * FROM ((SELECT DISTINCT ON ("provider", "model", "operation", "serviceTier") * FROM "ai_model_prices" WHERE "effectiveFrom" <= ($1::timestamptz AT TIME ZONE \'UTC\') AND ("effectiveTo" IS NULL OR "effectiveTo" > ($2::timestamptz AT TIME ZONE \'UTC\')) ORDER BY "provider", "model", "operation", "serviceTier", "effectiveFrom" DESC, "id" DESC)) p ORDER BY "provider", "model", "operation", "serviceTier", "effectiveFrom", "id" LIMIT $3::int'
    )
    expect(values).toEqual([AT, AT, 26])
  })

  /** Invariant: the scheduled rows join only when asked for, and a row that ends where it begins is not among them. */
  it('adds the rows that start after the instant, never one that ends where it began', () => {
    const { text } = priceListSql({ at: AT, includeScheduled: true, limit: 5 })
    expect(text).toContain(
      'UNION ALL SELECT * FROM "ai_model_prices" WHERE "effectiveFrom" > ($3::timestamptz AT TIME ZONE \'UTC\') AND ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom")'
    )
    expect(priceListSql({ at: AT, includeScheduled: false, limit: 5 }).text).not.toContain('UNION')
  })

  /** Invariant: each filter is a bound value in both parts, and the prefix is bound as an escaped pattern, never spliced into the text. */
  it('binds the filters and the escaped prefix in both parts of the statement', () => {
    const { text, values } = priceListSql({
      at: AT,
      provider: 'openai',
      modelPrefix: "x_%'; --",
      operation: 'chat',
      serviceTier: 'standard',
      includeScheduled: true,
      limit: 3
    })
    const filter =
      '"provider" = $N AND "model" LIKE $N ESCAPE \'\\\' AND "operation" = $N AND "serviceTier" = $N'
    expect(text.replace(/\$\d+/g, '$N').split(filter)).toHaveLength(3)
    expect(values).toEqual([
      AT,
      AT,
      'openai',
      "x\\_\\%'; --%",
      'chat',
      'standard',
      AT,
      'openai',
      "x\\_\\%'; --%",
      'chat',
      'standard',
      3
    ])
    expect(text).not.toContain("'; --")
  })

  /** Invariant: the cursor bounds each part by tuple and the outer statement by the whole key, so a tuple's row in force stays right. */
  it('bounds the parts by tuple and the page by the whole position', () => {
    const { text, values } = priceListSql({
      at: AT,
      includeScheduled: true,
      limit: 2,
      after: {
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'chat',
        serviceTier: 'standard',
        effectiveFrom: FROM,
        id: 'p7'
      }
    })
    const tuple = '("provider", "model", "operation", "serviceTier") >= ($N, $N, $N, $N)'
    expect(text.replace(/\$\d+/g, '$N').split(tuple)).toHaveLength(3)
    expect(text).toContain(
      ') p WHERE ("provider", "model", "operation", "serviceTier", "effectiveFrom", "id") > ($'
    )
    expect(values.slice(-7)).toEqual(['openai', 'gpt-4o', 'chat', 'standard', FROM, 'p7', 2])
  })
})
