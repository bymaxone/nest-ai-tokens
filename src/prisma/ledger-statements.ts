/**
 * @fileoverview The parameterized statements `PrismaAiTokensStore` runs against the usage ledger and
 * the price table. Each builds its statement only: the store decides when and on which executor it runs.
 * @layer prisma
 */

import type { AiOperation, LedgerFilter, NewPriceVersion, ProviderId, ServiceTier } from '../shared'
import { buildWhere } from './adapter-sql'
import { empty, sql, type Sql } from './sql'

/** The page of usage records a filter selects, oldest first. */
export function usageQuerySql(filter: LedgerFilter): Sql {
  const limit = filter.limit === undefined ? empty : sql`LIMIT ${filter.limit}`
  const offset = filter.offset === undefined ? empty : sql`OFFSET ${filter.offset}`
  return sql`
      SELECT * FROM "ai_usage_records" WHERE ${buildWhere(filter)}
      ORDER BY "createdAt" ASC ${limit} ${offset}
    `
}

/** The pending holds created before a cutoff, oldest first, without the ids a sweep already failed to release. */
export function expiredHoldsSql(
  olderThan: Date,
  limit: number,
  excludeIds: readonly string[] = []
): Sql {
  const exclusion =
    excludeIds.length === 0 ? empty : sql`AND NOT ("id" = ANY(${excludeIds}::text[]))`
  return sql`
      SELECT * FROM "ai_usage_records"
      WHERE "status" = 'pending' AND "createdAt" < ${olderThan} ${exclusion}
      ORDER BY "createdAt" ASC LIMIT ${limit}
    `
}

/** The cost and token totals of the records a filter selects. */
export function costSummarySql(filter: LedgerFilter): Sql {
  return sql`
      SELECT
        COALESCE(SUM("rawCostNanoUsd"), 0)::bigint AS "raw",
        COALESCE(SUM("billedCostNanoUsd"), 0)::bigint AS "billed",
        COALESCE(SUM("surchargeNanoUsd"), 0)::bigint AS "surcharge",
        COALESCE(SUM("totalTokens"), 0)::bigint AS "tokens",
        COUNT(*)::int AS "records"
      FROM "ai_usage_records" WHERE ${buildWhere(filter)}
    `
}

/** The price row in force at an instant. */
export function resolveRateSql(
  provider: ProviderId,
  model: string,
  operation: AiOperation,
  serviceTier: ServiceTier,
  at: Date
): Sql {
  return sql`
      SELECT * FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model} AND "operation" = ${operation}
        AND "serviceTier" = ${serviceTier} AND "effectiveFrom" <= ${at}
        AND ("effectiveTo" IS NULL OR "effectiveTo" > ${at})
      ORDER BY "effectiveFrom" DESC LIMIT 1
    `
}

/** The earliest start after an instant among the rows of a tuple that can answer; a row that ends where it began never does. */
export function nextPriceFromSql(
  provider: ProviderId,
  model: string,
  operation: AiOperation,
  serviceTier: ServiceTier,
  after: Date
): Sql {
  return sql`
      SELECT MIN("effectiveFrom") AS "next" FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model} AND "operation" = ${operation}
        AND "serviceTier" = ${serviceTier} AND "effectiveFrom" > ${after}
        AND ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom")
    `
}

/**
 * Makes room for a price taking effect at `effectiveFrom`: the row in force at that instant ends there, and a row dated at or after
 * it ends where it began, so it never answers. A row already ended at or before `effectiveFrom` is untouched, so after the
 * statement no row of the tuple is open and none is inverted.
 */
export function closeOpenPriceSql(
  input: NewPriceVersion,
  serviceTier: ServiceTier,
  effectiveFrom: Date
): Sql {
  return sql`
        UPDATE "ai_model_prices"
        SET "effectiveTo" = CASE WHEN "effectiveFrom" >= ${effectiveFrom} THEN "effectiveFrom" ELSE ${effectiveFrom} END
        WHERE "provider" = ${input.provider} AND "model" = ${input.model} AND "operation" = ${input.operation}
          AND "serviceTier" = ${serviceTier} AND ("effectiveTo" IS NULL OR "effectiveTo" > ${effectiveFrom})
      `
}

/** Looks for any row of a price tuple. */
export function existingPriceSql(input: NewPriceVersion, serviceTier: ServiceTier): Sql {
  return sql`
        SELECT "id" FROM "ai_model_prices"
        WHERE "provider" = ${input.provider} AND "model" = ${input.model} AND "operation" = ${input.operation}
          AND "serviceTier" = ${serviceTier}
        LIMIT 1
      `
}

/** Every price row of a model, newest first, optionally of one tier. */
export function priceHistorySql(
  provider: ProviderId,
  model: string,
  operation: AiOperation,
  serviceTier?: ServiceTier
): Sql {
  const tier = serviceTier === undefined ? empty : sql`AND "serviceTier" = ${serviceTier}`
  return sql`
      SELECT * FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model} AND "operation" = ${operation} ${tier}
      ORDER BY "effectiveFrom" DESC
    `
}

/** The holds that are pending now, counted over the partial pending-status index. */
export function activeHoldsSql(): Sql {
  return sql`SELECT COUNT(*)::int AS "holds" FROM "ai_usage_records" WHERE "status" = 'pending'`
}

/** The cheapest statement that proves the database answers: it reads no table. */
export function pingSql(): Sql {
  return sql`SELECT 1`
}
