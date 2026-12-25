/**
 * @fileoverview The statement and the row mapper behind `PrismaAiTokensStore.summarize`: the group expressions, the
 * bound filter, the tag fan-out, the grand total, and the refusal of a total a `number` would round.
 * @layer prisma
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { TOKEN_CATEGORIES } from '../shared'
import type { ReportGroupBy } from '../server/interfaces/ledger-store.interface'
import { distinctGroups, mapUsageSummaryRow, usageSummarySql } from './usage-summary-sql'

const FILTER = { tenantId: 'acme' }

/** A statement row with every figure `value`, and the given group keys. */
function row(value: string, groups: Record<string, string> = {}): Record<string, string> {
  const figures: Record<string, string> = {
    records: value,
    totalTokens: value,
    rawCost: value,
    surcharge: value,
    billedCost: value,
    cacheSavings: value
  }
  for (const category of TOKEN_CATEGORIES) figures[`t${category}`] = value
  return { ...figures, ...groups }
}

describe('usageSummarySql', () => {
  /** Invariant: the group expressions are the in-memory keys, read from the UTC wall-clock column as it is. */
  it.each<[ReportGroupBy, string]>([
    ['day', `to_char("occurredAt", 'YYYY-MM-DD')`],
    ['week', `to_char(date_trunc('week', "occurredAt"), 'YYYY-MM-DD')`],
    ['month', `to_char("occurredAt", 'YYYY-MM')`],
    ['scope', `"scopeType" || ':' || "scopeId"`],
    ['beneficiary', `COALESCE("beneficiaryType" || ':' || "beneficiaryId", '')`],
    ['systemCostCategory', `COALESCE("systemCostCategory", '')`],
    ['feature', '"feature"'],
    ['provider', '"provider"'],
    ['model', '"model"'],
    ['operation', '"operation"'],
    ['serviceTier', '"serviceTier"'],
    ['tag', '"tag"']
  ])('groups %s by its key', (dimension, expression) => {
    const text = usageSummarySql(FILTER, [dimension]).text
    expect(text).toContain(`${expression} AS "g${dimension}"`)
    expect(text).toContain(`GROUP BY "g${dimension}" ORDER BY "g${dimension}"`)
    expect(text).not.toContain('AT TIME ZONE')
  })

  /** Invariant: a limit is a bound value after the ordered groups, so the store returns the first groups in key order and no more. */
  it('ends a grouped statement with a bound LIMIT when a limit is given', () => {
    const { text, values } = usageSummarySql(FILTER, ['feature'], 11)
    expect(text.trimEnd().endsWith(`ORDER BY "gfeature" LIMIT $${String(values.length)}`)).toBe(
      true
    )
    expect(values[values.length - 1]).toBe(11)
    expect(text).not.toContain('LIMIT 11')
    expect(
      usageSummarySql(FILTER, ['feature'])
        .text.trimEnd()
        .endsWith('LIMIT $' + String(values.length))
    ).toBe(false)
    expect(usageSummarySql(FILTER, ['feature'], undefined).values).toEqual(
      usageSummarySql(FILTER, ['feature']).values
    )
  })

  /** Invariant: the smallest limit, 1, and the largest safe one are taken, not refused. */
  it.each([1, Number.MAX_SAFE_INTEGER])('takes the limit %p', (limit) => {
    const { values } = usageSummarySql(FILTER, ['feature'], limit)
    expect(values[values.length - 1]).toBe(limit)
  })

  /** Invariant: a grand total is one row at most, so a limit adds nothing to it. */
  it('adds no LIMIT to the grand-total statement', () => {
    expect(usageSummarySql(FILTER, [], 5).text).toBe(usageSummarySql(FILTER, []).text)
  })

  /** Invariant: a limit that is not a positive safe integer never reaches the database. */
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'refuses the limit %p',
    (limit) => {
      expect(() => usageSummarySql(FILTER, ['feature'], limit)).toThrow(AiTokensException)
    }
  )

  /** Invariant: only a tag grouping fans a record out over its tags, and a record with none yields no row. */
  it('fans out over the tags only when grouping by tag', () => {
    expect(usageSummarySql(FILTER, ['feature']).text).not.toContain('unnest')
    const text = usageSummarySql(FILTER, ['tag']).text
    expect(text).toContain('CROSS JOIN LATERAL unnest("matched"."tags") AS "fan"("tag")')
  })

  /** Invariant: no group list gives one grand-total statement that returns no row when nothing matches. */
  it('has no GROUP BY and a HAVING over the count for an empty list', () => {
    const text = usageSummarySql(FILTER, []).text
    expect(text).not.toContain('GROUP BY')
    expect(text).toContain('HAVING COUNT(*) > 0')
    expect(text).not.toMatch(/ORDER BY "[a-zA-Z0-9]+"\s*$/)
    expect(text).toContain('COUNT(*)::text AS "records"')
  })

  /** Invariant: the tenant is a bound value of the inner statement, never text. */
  it('binds the filter and keeps the tenant out of the text', () => {
    const statement = usageSummarySql(FILTER, ['day'])
    expect(statement.values).toContain('acme')
    expect(statement.text).not.toContain('acme')
    expect(statement.text).toContain('FROM "ai_usage_records" WHERE')
  })

  /** Invariant: the savings use the price in force at the record's instant, as the in-memory report does, and none without a price version. */
  it('reads the savings from the price in force at the record instant', () => {
    const text = usageSummarySql(FILTER, []).text
    expect(text).toContain('"ai_usage_records"."priceVersionId" IS NULL THEN 0')
    expect(text).toContain('"p"."effectiveFrom" <= "ai_usage_records"."occurredAt"')
    expect(text).toContain(
      '"p"."effectiveTo" IS NULL OR "p"."effectiveTo" > "ai_usage_records"."occurredAt"'
    )
    expect(text).toContain('ORDER BY "p"."effectiveFrom" DESC LIMIT 1')
    for (const column of ['provider', 'model', 'operation', 'serviceTier'])
      expect(text).toContain(`"p"."${column}" = "ai_usage_records"."${column}"`)
    expect(text).toContain('div(')
    expect(text).toContain('::numeric')
  })

  /** Invariant: every token category is summed under its own alias. */
  it('sums every token category', () => {
    const text = usageSummarySql(FILTER, []).text
    for (const category of TOKEN_CATEGORIES)
      expect(text).toContain(`SUM("${category}Tokens"), 0)::text AS "t${category}"`)
  })

  /** Invariant: every money and count column is summed to text from its own column, so none reaches a `number`. */
  it.each([
    ['totalTokens', 'SUM("totalTokens")'],
    ['rawCost', 'SUM("rawCostNanoUsd")'],
    ['surcharge', 'SUM("surchargeNanoUsd")'],
    ['billedCost', 'SUM("billedCostNanoUsd")'],
    ['cacheSavings', 'SUM("cacheSavings")']
  ])('sums %s as text from its own column', (alias, sum) => {
    expect(usageSummarySql(FILTER, []).text).toContain(`COALESCE(${sum}, 0)::text AS "${alias}"`)
  })

  /** Invariant: naming a dimension twice groups as naming it once. */
  it('groups a repeated dimension once', () => {
    expect(distinctGroups(['day', 'feature', 'day'])).toEqual(['day', 'feature'])
    expect(usageSummarySql(FILTER, ['day', 'day']).text).toBe(usageSummarySql(FILTER, ['day']).text)
  })
})

describe('mapUsageSummaryRow', () => {
  /** Invariant: money and savings are read as bigint, past the range of a number. */
  it('reads money as bigint', () => {
    const big = '9007199254740993'
    const summary = mapUsageSummaryRow(
      {
        ...row('1'),
        rawCost: big,
        surcharge: '2',
        billedCost: '12345678901234567890',
        cacheSavings: '5'
      },
      []
    )
    expect(summary.rawCostNanoUsd).toBe(9007199254740993n)
    expect(summary.surchargeNanoUsd).toBe(2n)
    expect(summary.billedCostNanoUsd).toBe(12345678901234567890n)
    expect(summary.cacheSavingsNanoUsd).toBe(5n)
  })

  /** Invariant: the group holds each dimension's key, an empty text kept as it is. */
  it('maps the group keys', () => {
    const summary = mapUsageSummaryRow(row('3', { gfeature: 'chat', gtag: '' }), ['feature', 'tag'])
    expect(summary.group).toEqual({ feature: 'chat', tag: '' })
    expect(summary.records).toBe(3)
    expect(summary.totalTokens).toBe(3)
    for (const category of TOKEN_CATEGORIES) expect(summary.tokens[category]).toBe(3)
  })

  /** Invariant: a grand total has an empty group, and a missing figure reads as zero. */
  it('reads an empty group and a missing figure as zero', () => {
    const summary = mapUsageSummaryRow({}, [])
    expect(summary.group).toEqual({})
    expect(summary.records).toBe(0)
    expect(summary.rawCostNanoUsd).toBe(0n)
    expect(mapUsageSummaryRow({}, ['day']).group).toEqual({ day: '' })
  })

  /** Invariant: a total a number would round is refused, and the largest exact one is kept. */
  it('refuses a token total above the safe integer range', () => {
    expect(mapUsageSummaryRow(row(String(Number.MAX_SAFE_INTEGER)), []).totalTokens).toBe(
      Number.MAX_SAFE_INTEGER
    )
    const refusal = { response: { error: { code: 'AI_TOKENS_STORE_ERROR' } } }
    for (const figure of [row('9007199254740992'), { ...row('1'), tinput: '9007199254740992' }]) {
      try {
        mapUsageSummaryRow(figure, [])
        throw new Error('not refused')
      } catch (error) {
        expect(error).toBeInstanceOf(AiTokensException)
        expect((error as AiTokensException).getResponse()).toMatchObject(refusal.response)
      }
    }
  })
})
