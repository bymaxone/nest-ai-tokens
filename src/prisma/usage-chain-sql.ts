/**
 * @fileoverview The statement that finds the tail of a tenant's hash chain. Statement only; the store runs it.
 * @layer prisma
 */

import { sql, type Sql } from './sql'

/**
 * The tenant's last chain hash: the hash that no other record of the tenant names as its predecessor. The tail is
 * found by the chain's own links and not by creation time, because rows stamped by different clocks (a database
 * that changed the zone it stamps in) do not sort in the order they were written. Should the chain already have
 * forked, the newest of the tails is taken, ties broken by id.
 */
export function lastHashSql(tenantId: string): Sql {
  return sql`
    SELECT r."hash" FROM "ai_usage_records" r
    WHERE r."tenantId" = ${tenantId} AND r."hash" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "ai_usage_records" n WHERE n."tenantId" = ${tenantId} AND n."prevHash" = r."hash")
    ORDER BY r."createdAt" DESC, r."id" DESC LIMIT 1
  `
}
