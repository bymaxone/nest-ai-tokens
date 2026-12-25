/**
 * @fileoverview The statements and row mappers of the wallet reads the admin layer asks of the store: one page of an owner's entries with
 * the usage record each points at, and what an owner's pending holds reserve. Statements only; the store runs them.
 * @layer prisma
 */

import type { AiOperation, WalletRef } from '../shared'
import type {
  WalletEntriesAfterQuery,
  WalletEntryWithUsage,
  WalletHeld
} from '../server/interfaces/wallet-store.interface'
import { mapWalletEntryRow, walletEntryOrderSql, type WalletEntryRow } from './adapter-sql'
import type { SqlClient } from './raw-client'
import { join, sql, type Sql } from './sql'

/** The usage columns of a row whose entry points at no usage record, or at one the join did not find: all of them `NULL` together. */
interface NoUsageColumns {
  usageRowId: null
  usageFeature: null
  usageProvider: null
  usageModel: null
  usageOperation: null
  usageTotalTokens: null
}

/** The usage columns of a row whose join found its record. Each column is `NOT NULL` in `ai_usage_records` (migration 0001), so all are set. */
interface FoundUsageColumns {
  usageRowId: string
  usageFeature: string
  usageProvider: string
  usageModel: string
  usageOperation: AiOperation
  usageTotalTokens: number
}

/** A wallet entry row with the usage record it points at: every usage column set, or every usage column `NULL`. */
export type WalletEntryWithUsageRow = WalletEntryRow & (FoundUsageColumns | NoUsageColumns)

/** What the sum of an owner's pending holds returns. */
export interface WalletHeldRow {
  nanoUsd: bigint
  count: number
}

/**
 * The wallet of an owner as a scalar subquery: its id, or no value (and so no row) when the owner has no wallet. The wallet is looked up
 * by the three parts of its key, so no entry of another tenant's wallet can be reached through it.
 */
function walletIdOf(ref: WalletRef): Sql {
  return sql`(SELECT "id" FROM "ai_wallets" WHERE "tenantId" = ${ref.tenantId} AND "ownerType" = ${ref.ownerType} AND "ownerId" = ${ref.ownerId})`
}

/**
 * What the owner's pending holds reserve: the sum of what the open, enforced, non-system holds billed, and how many they are. The wallet
 * is not read: a hold is a usage record of the owner's scope, and the records of other tenants fall out on `tenantId`.
 */
export function walletHeldSql(ref: WalletRef): Sql {
  return sql`SELECT COALESCE(SUM("billedCostNanoUsd"), 0)::bigint AS "nanoUsd", COUNT(*)::int AS "count" FROM "ai_usage_records" WHERE "tenantId" = ${ref.tenantId} AND "scopeType" = ${ref.ownerType} AND "scopeId" = ${ref.ownerId} AND "status" = 'pending' AND "enforced" AND NOT "isSystemCost"`
}

/** The held amount of a row, which is `{ 0, 0 }` for an owner with no hold. */
export function mapWalletHeldRow(row: WalletHeldRow | undefined): WalletHeld {
  return { nanoUsd: row?.nanoUsd ?? 0n, count: row?.count ?? 0 }
}

/** The predicates every page of entries shares, with the wallet as the first. */
function entryFilters(ref: WalletRef, query: WalletEntriesAfterQuery): Sql[] {
  const parts: Sql[] = [sql`e."walletId" = ${walletIdOf(ref)}`]
  if (query.kinds !== undefined) parts.push(sql`e."type" = ANY(${query.kinds}::text[])`)
  if (query.from !== undefined) parts.push(sql`e."createdAt" >= ${query.from}`)
  if (query.to !== undefined) parts.push(sql`e."createdAt" < ${query.to}`)
  return parts
}

/** One ordered, limited select of an owner's entries under the shared predicates and one more. */
function branch(parts: Sql[], extra: Sql | null, order: Sql, limit: number): Sql {
  const where = join(extra === null ? parts : [...parts, extra], ' AND ')
  return sql`SELECT e.* FROM "ai_wallet_entries" e WHERE ${where} ORDER BY ${order} LIMIT ${limit}::int`
}

const ASCENDING_LEGACY = sql`"createdAt" ASC, "id" ASC`
const DESCENDING_LEGACY = sql`"createdAt" DESC, "id" DESC`
const ASCENDING_SEQ = sql`"seq" ASC, "createdAt" ASC, "id" ASC`
const DESCENDING_SEQ = sql`"seq" DESC, "createdAt" DESC, "id" DESC`

/**
 * The page's rows, at most `limit`, in the order of the entries. The order is `seq` with the rows that have none (written before migration
 * 0004) first when ascending and last when descending. One predicate over that order cannot use the index, so a position is read as at most
 * two branches that can: the rows after it among those that have a `seq`, and the rows that have none. `seq` is unique inside a wallet, so a
 * position that has one needs no tie-break on the other columns. The rows with a `seq` are read through the unique index on `(walletId, seq)`,
 * bounded by the position's `seq`; the rows without one through `ai_wallet_entries_order_idx`, bounded by the position's `(createdAt, id)`.
 */
function pageSql(parts: Sql[], query: WalletEntriesAfterQuery): Sql {
  const { limit, after } = query
  const ascending = query.order === 'asc'
  const whole = walletEntryOrderSql(query.order)
  if (after === undefined) return branch(parts, null, whole, limit)
  if (after.seq !== null) {
    const moved = ascending
      ? sql`e."seq" > ${after.seq}::bigint`
      : sql`e."seq" < ${after.seq}::bigint`
    const among = branch(parts, moved, ascending ? ASCENDING_SEQ : DESCENDING_SEQ, limit)
    if (ascending) return among
    const legacy = branch(parts, sql`e."seq" IS NULL`, DESCENDING_LEGACY, limit)
    return sql`SELECT * FROM ((${among}) UNION ALL (${legacy})) c ORDER BY ${whole} LIMIT ${limit}::int`
  }
  const before = ascending
    ? sql`(e."createdAt", e."id") > (${after.createdAt}, ${after.id})`
    : sql`(e."createdAt", e."id") < (${after.createdAt}, ${after.id})`
  const legacy = branch(
    parts,
    sql`e."seq" IS NULL AND ${before}`,
    ascending ? ASCENDING_LEGACY : DESCENDING_LEGACY,
    limit
  )
  if (!ascending) return legacy
  const sequenced = branch(parts, sql`e."seq" IS NOT NULL`, ASCENDING_SEQ, limit)
  return sql`SELECT * FROM ((${legacy}) UNION ALL (${sequenced})) c ORDER BY ${whole} LIMIT ${limit}::int`
}

/**
 * One page of an owner's entries, each with the usage record it points at. The page is chosen first, by the wallet's index and its limit, and
 * only then does each of its rows look its usage record up by primary key, with the tenant as a condition of the join, so a record of another
 * tenant is never read into the answer. An owner without a wallet is an empty page; no wallet is created.
 */
export function walletEntriesAfterSql(ref: WalletRef, query: WalletEntriesAfterQuery): Sql {
  const page = pageSql(entryFilters(ref, query), query)
  const order =
    query.order === 'desc'
      ? sql`p."seq" DESC NULLS LAST, p."createdAt" DESC, p."id" DESC`
      : sql`p."seq" ASC NULLS FIRST, p."createdAt" ASC, p."id" ASC`
  return sql`SELECT p.*, u."id" AS "usageRowId", u."feature" AS "usageFeature", u."provider" AS "usageProvider", u."model" AS "usageModel", u."operation" AS "usageOperation", u."totalTokens" AS "usageTotalTokens" FROM (${page}) p LEFT JOIN "ai_usage_records" u ON u."id" = p."usageRecordId" AND u."tenantId" = ${ref.tenantId} ORDER BY ${order}`
}

/** An entry and its usage record from a joined row; the usage is `null` when the join found none. */
export function mapWalletEntryWithUsageRow(row: WalletEntryWithUsageRow): WalletEntryWithUsage {
  const usage =
    row.usageRowId === null
      ? null
      : {
          recordId: row.usageRowId,
          feature: row.usageFeature,
          provider: row.usageProvider,
          model: row.usageModel,
          operation: row.usageOperation,
          totalTokens: row.usageTotalTokens
        }
  return { entry: mapWalletEntryRow(row), usage }
}

/** One page of a wallet's entries with their usage: the statement of `query` sent through `prisma`, each row mapped. */
export async function listWalletEntriesAfter(
  prisma: SqlClient,
  ref: WalletRef,
  query: WalletEntriesAfterQuery
): Promise<WalletEntryWithUsage[]> {
  const rows = await prisma.query<WalletEntryWithUsageRow[]>(walletEntriesAfterSql(ref, query))
  return rows.map(mapWalletEntryWithUsageRow)
}
