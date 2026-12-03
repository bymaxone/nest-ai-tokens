/**
 * @fileoverview The SQL fragments the wallet statements share: the store clock and the grant
 * balance expressions, split out of the row mappers so each file keeps one responsibility.
 * @layer prisma
 */

import { sql, type Sql } from './sql'
import { ACTIVATION_KEY_PREFIX, ACTIVATION_REASON } from '../server/utils/wallet-keys'

/**
 * The database clock as a UTC wall-clock timestamp, the fallback when the caller gives no instant. The entry
 * timestamps are `TIMESTAMP` columns without a zone: the application writes `effectiveAt` and `expiresAt` as UTC
 * instants, so a clock they are compared with must be UTC too whatever zone the database session uses. The wallet entries'
 * `createdAt`, which orders them, and the usage records' `createdAt` and `updatedAt` are written with it as well: the hold reaper compares `createdAt`
 * with an application instant.
 */
export const DB_NOW_SQL = sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`

/**
 * {@link DB_NOW_SQL} rounded to the millisecond, as the `TIMESTAMP(3)` `createdAt` column stores it. A judgment that must agree with the
 * stored row's `createdAt` compares on this clock, since the unrounded one can sit a fraction of a millisecond on the other side of an instant.
 */
export const DB_STORED_NOW_SQL = sql`(${DB_NOW_SQL}::timestamp(3))`

/**
 * The instant a wallet statement judges a grant's `effectiveAt` and `expiresAt` on: the caller's `now` as a bound
 * parameter, so the dates and the comparison share the application's clock, or the database clock when none is given.
 */
export function clockSql(now: Date | undefined): Sql {
  return now === undefined ? DB_NOW_SQL : sql`${now}`
}

/** Whether the grant aliased `g` was due as it was appended (judged on its stored `createdAt`). */
export const DUE_AT_APPEND_SQL = sql`(g."effectiveAt" <= g."createdAt" AND (g."expiresAt" IS NULL OR g."expiresAt" > g."createdAt"))`

/** Whether an `activate:<grantId>` entry has credited the grant aliased `g`. */
export const ACTIVATED_SQL = sql`EXISTS (SELECT 1 FROM "ai_wallet_entries" m WHERE m."walletId" = g."walletId" AND m."idempotencyKey" = ${ACTIVATION_KEY_PREFIX} || g."id" AND m."type" = 'adjustment' AND m."reason" = ${ACTIVATION_REASON} AND m."amountNanoUsd" = g."amountNanoUsd")`

/** Whether the grant aliased `g` is part of the materialized balance: due at append, or activated since. */
export const CREDITED_SQL = sql`(${DUE_AT_APPEND_SQL} OR ${ACTIVATED_SQL})`

/** The unspent remainder of the grant aliased `g`, computed per grant. Used where only a few grants are asked about. */
export const GRANT_REMAINING_SQL = sql`(g."amountNanoUsd" - COALESCE((SELECT SUM(a."amountNanoUsd") FROM "ai_wallet_debit_allocations" a WHERE a."grantEntryId" = g."id"), 0))`

/**
 * Joins, for the grant aliased `g`, its unspent remainder as `r."remaining"`: the grant's amount less the sum of
 * its own allocations, computed once per grant by an index lookup on `allocations(grantEntryId)`. Because it is a
 * lateral aggregate keyed by the grant, it never groups the allocations: a grouped subquery joined on
 * the grant lets the planner choose a join order from a row estimate that goes stale as a wallet grows.
 */
export const GRANT_REMAINING_JOIN_SQL = sql`LEFT JOIN LATERAL (
    SELECT g."amountNanoUsd" - COALESCE(SUM(a."amountNanoUsd"), 0) AS "remaining"
    FROM "ai_wallet_debit_allocations" a WHERE a."grantEntryId" = g."id"
  ) r ON TRUE`

/** The unspent remainder of the grant aliased `g`, read from the {@link GRANT_REMAINING_JOIN_SQL} row `r`. */
export const GRANT_REMAINING_JOINED_SQL = sql`r."remaining"`

/**
 * The signed sum of a wallet's entries (over the outer `w` alias): every entry counts in full except a
 * grant, which counts only if it was due as it was appended; a grant credited later is counted by its
 * activation entry. This is what the materialized balance equals before any grant has expired.
 */
export const SIGNED_BALANCE_SQL = sql`(
  SELECT COALESCE(SUM(g."amountNanoUsd"), 0)
  FROM "ai_wallet_entries" g WHERE g."walletId" = w."id" AND (g."type" <> 'grant' OR ${DUE_AT_APPEND_SQL})
)`

/**
 * The spendable-balance expression for `reconcile` (over the outer `w` alias): the signed sum of the
 * entries minus the unspent remainder of any credited grant that has expired at `now`, like the debit path.
 */
export function spendableBalanceSql(now?: Date): Sql {
  return sql`${SIGNED_BALANCE_SQL} - (
    SELECT COALESCE(SUM(${GRANT_REMAINING_JOINED_SQL}), 0)
    FROM "ai_wallet_entries" g ${GRANT_REMAINING_JOIN_SQL}
    WHERE g."walletId" = w."id" AND g."type" = 'grant' AND ${CREDITED_SQL}
      AND g."expiresAt" IS NOT NULL AND g."expiresAt" <= ${clockSql(now)}
  )`
}

/**
 * The unspent remainder of a wallet's credited grants that are not effective yet at `now`. The materialized
 * balance already counts them, because a grant is credited at append on the store's clock, so a debit must not
 * be funded by them: the open-grants query leaves them out, and a debit they funded would carry no allocation.
 */
export function pendingGrantsSql(walletId: string, now?: Date): Sql {
  return sql`(
    SELECT COALESCE(SUM(${GRANT_REMAINING_JOINED_SQL}), 0)
    FROM "ai_wallet_entries" g ${GRANT_REMAINING_JOIN_SQL}
    WHERE g."walletId" = ${walletId} AND g."type" = 'grant' AND ${CREDITED_SQL}
      AND g."effectiveAt" > ${clockSql(now)} AND (g."expiresAt" IS NULL OR g."expiresAt" > ${clockSql(now)})
  )`
}
