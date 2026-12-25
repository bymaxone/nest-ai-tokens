/**
 * @fileoverview The statement and row mapper of the wallet listing the admin layer asks of the store: one page of wallets in key order,
 * each with what its pending holds reserve, the next expiry of its grants and its last movement. Statement only; the store runs it.
 * @layer prisma
 */

import type {
  WalletOverviewQuery,
  WalletOverviewRow
} from '../server/interfaces/wallet-store.interface'
import {
  GRANT_REMAINING_JOIN_SQL,
  GRANT_REMAINING_JOINED_SQL,
  clockSql
} from './adapter-sql-fragments'
import type { SqlClient } from './raw-client'
import { empty, join, sql, type Sql } from './sql'

/** One row of the listing as the database returns it. */
export interface WalletOverviewSqlRow {
  tenantId: string
  ownerType: string
  ownerId: string
  balanceNanoUsd: bigint
  createdAt: Date
  heldNanoUsd: bigint
  nextExpiresAt: Date | null
  lastMovementAt: Date | null
}

/** The predicates of the page of wallets: the tenant and owner type when asked for, and the keys after the last one returned. */
function walletFilters(query: WalletOverviewQuery): Sql[] {
  const parts: Sql[] = []
  if (query.tenantId !== undefined) parts.push(sql`w."tenantId" = ${query.tenantId}`)
  if (query.ownerType !== undefined) parts.push(sql`w."ownerType" = ${query.ownerType}`)
  const { after } = query
  if (after !== undefined)
    parts.push(
      sql`(w."tenantId", w."ownerType", w."ownerId") > (${after.tenantId}, ${after.ownerType}, ${after.ownerId})`
    )
  return parts
}

/**
 * One page of wallets ordered by `(tenantId, ownerType, ownerId)`. The page is cut first, by the unique key of the wallets and its limit, and
 * only then does each of its rows look its three figures up, so the work follows the page, except for an `ownerType` filter without a
 * tenant: no index leads with the owner type, so that page may walk the key index of the wallets. Held is the sum of the owner's open,
 * enforced, non-system holds; the next expiry is the earliest end among the grants in effect at `query.now` that have not run out, as
 * the balance breakdown reads it, so it can name a grant the stored balance does not include yet; the last movement is the entry last in
 * the order of the entries. Nothing here reads a wallet of another tenant: a hold is matched on the wallet's own tenant, and an entry
 * on the wallet.
 */
export function walletOverviewSql(query: WalletOverviewQuery): Sql {
  const filters = walletFilters(query)
  const where = filters.length === 0 ? empty : sql`WHERE ${join(filters, ' AND ')}`
  const now = clockSql(query.now)
  return sql`SELECT w."tenantId", w."ownerType", w."ownerId", w."balanceNanoUsd", w."createdAt", h."held" AS "heldNanoUsd", nx."expiresAt" AS "nextExpiresAt", lm."createdAt" AS "lastMovementAt" FROM (SELECT * FROM "ai_wallets" w ${where} ORDER BY w."tenantId", w."ownerType", w."ownerId" LIMIT ${query.limit}::int) w LEFT JOIN LATERAL (SELECT COALESCE(SUM(r."billedCostNanoUsd"), 0)::bigint AS "held" FROM "ai_usage_records" r WHERE r."tenantId" = w."tenantId" AND r."scopeType" = w."ownerType" AND r."scopeId" = w."ownerId" AND r."status" = 'pending' AND r."enforced" AND NOT r."isSystemCost") h ON TRUE LEFT JOIN LATERAL (SELECT g."expiresAt" FROM "ai_wallet_entries" g ${GRANT_REMAINING_JOIN_SQL} WHERE g."walletId" = w."id" AND g."type" = 'grant' AND g."effectiveAt" <= ${now} AND g."expiresAt" > ${now} AND ${GRANT_REMAINING_JOINED_SQL} > 0 ORDER BY g."expiresAt" LIMIT 1) nx ON TRUE LEFT JOIN LATERAL (SELECT e."createdAt" FROM "ai_wallet_entries" e WHERE e."walletId" = w."id" ORDER BY e."seq" DESC NULLS LAST, e."createdAt" DESC, e."id" DESC LIMIT 1) lm ON TRUE ORDER BY w."tenantId", w."ownerType", w."ownerId"`
}

/** A wallet of the listing from a row; the owner type is one the store wrote. */
export function mapWalletOverviewRow(row: WalletOverviewSqlRow): WalletOverviewRow {
  return {
    tenantId: row.tenantId,
    ownerType: row.ownerType as WalletOverviewRow['ownerType'],
    ownerId: row.ownerId,
    balanceNanoUsd: row.balanceNanoUsd,
    heldNanoUsd: row.heldNanoUsd,
    nextExpiresAt: row.nextExpiresAt,
    lastMovementAt: row.lastMovementAt,
    createdAt: row.createdAt
  }
}

/** One page of wallet overviews: the statement of `query` sent through `prisma`, each row mapped. */
export async function listWalletOverviews(
  prisma: SqlClient,
  query: WalletOverviewQuery
): Promise<WalletOverviewRow[]> {
  const rows = await prisma.query<WalletOverviewSqlRow[]>(walletOverviewSql(query))
  return rows.map(mapWalletOverviewRow)
}
