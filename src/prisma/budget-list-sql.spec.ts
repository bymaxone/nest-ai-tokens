/**
 * @fileoverview The statement of the budget listing: the tenant as the first predicate, each optional filter bound as a value, the
 * order `(createdAt, id)` and the limit.
 * @layer prisma
 */

import { budgetsByTenantSql } from './budget-list-sql'

const NOW = new Date('2026-12-24T00:00:00.000Z')
const AT = new Date('2026-12-01T00:00:00.000Z')

describe('budgetsByTenantSql', () => {
  /** Invariant: the tenant is a condition of every listing, and the order and limit are those of the port. */
  it('reads one tenant in the order (createdAt, id) with the limit bound', () => {
    const { text, values } = budgetsByTenantSql({
      tenantId: 't1',
      includeExpired: true,
      now: NOW,
      limit: 26
    })
    expect(text).toBe(
      'SELECT * FROM "ai_budgets" WHERE "tenantId" = $1 ORDER BY "createdAt", "id" LIMIT $2::int'
    )
    expect(values).toEqual(['t1', 26])
  })

  /** Invariant: each filter is a bound value, so a name or a feature is never spliced into the text. */
  it('binds the scope, the feature, the expiry instant and the resume position', () => {
    const { text, values } = budgetsByTenantSql({
      tenantId: 't1',
      scopeType: 'user',
      scopeId: 'u1',
      feature: "chat'; --",
      includeExpired: false,
      now: NOW,
      limit: 3,
      after: { createdAt: AT, id: 'b9' }
    })
    expect(text).toContain(
      '"tenantId" = $1 AND "scopeType" = $2 AND "scopeId" = $3 AND (cardinality("features") = 0 OR $4 = ANY("features")) AND ("expiresAt" IS NULL OR "expiresAt" > ($5::timestamptz AT TIME ZONE \'UTC\')) AND ("createdAt", "id") > (($6::timestamptz AT TIME ZONE \'UTC\'), $7) ORDER BY'
    )
    expect(values).toEqual(['t1', 'user', 'u1', "chat'; --", NOW, AT, 'b9', 3])
    expect(text).not.toContain('chat')
  })
})
