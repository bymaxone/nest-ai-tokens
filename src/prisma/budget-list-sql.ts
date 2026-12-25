/**
 * @fileoverview The statement of the budget listing the admin layer asks of the store: one page of a tenant's budgets in the order
 * `(createdAt, id)`. Statement only; the store runs it.
 * @layer prisma
 */

import type { BudgetListQuery } from '../server'
import { join, sql, type Sql } from './sql'

/**
 * One page of the budgets of `query.tenantId`, oldest first, after `query.after` when given. The tenant is the first predicate of every
 * statement, so no budget of another tenant is read; the order is served by the `(tenantId, createdAt, id)` index of migration 0006. A
 * budget with no features counts every feature, so a feature filter keeps it too. Without `includeExpired`, a budget whose `expiresAt`
 * is at or before `query.now` is left out.
 */
export function budgetsByTenantSql(query: BudgetListQuery): Sql {
  const parts: Sql[] = [sql`"tenantId" = ${query.tenantId}`]
  if (query.scopeType !== undefined) parts.push(sql`"scopeType" = ${query.scopeType}`)
  if (query.scopeId !== undefined) parts.push(sql`"scopeId" = ${query.scopeId}`)
  if (query.feature !== undefined)
    parts.push(sql`(cardinality("features") = 0 OR ${query.feature} = ANY("features"))`)
  if (!query.includeExpired) parts.push(sql`("expiresAt" IS NULL OR "expiresAt" > ${query.now})`)
  if (query.after !== undefined)
    parts.push(sql`("createdAt", "id") > (${query.after.createdAt}, ${query.after.id})`)
  return sql`SELECT * FROM "ai_budgets" WHERE ${join(parts, ' AND ')} ORDER BY "createdAt", "id" LIMIT ${query.limit}::int`
}
