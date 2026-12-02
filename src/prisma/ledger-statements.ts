/**
 * @fileoverview The parameterized statements `PrismaAiTokensStore` runs against the usage ledger and
 * the price table. Each builds its statement only: the store decides when and on which executor it runs.
 * @layer prisma
 */

import type { AiOperation, LedgerFilter, NewPriceVersion, ProviderId, ServiceTier } from '../shared'
import { PRICE_COLUMNS_SQL, buildWhere, priceValues } from './adapter-sql'
import { empty, join, sql, type Sql } from './sql'

/** The page of usage records a filter selects, oldest first. */
export function usageQuerySql(filter: LedgerFilter): Sql {
  const limit = filter.limit === undefined ? empty : sql`LIMIT ${filter.limit}`
  const offset = filter.offset === undefined ? empty : sql`OFFSET ${filter.offset}`
  return sql`
      SELECT * FROM "ai_usage_records" WHERE ${buildWhere(filter)}
      ORDER BY "createdAt" ASC ${limit} ${offset}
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
export function resolveRateSql(provider: ProviderId, model: string, operation: AiOperation, serviceTier: ServiceTier, at: Date): Sql {
  return sql`
      SELECT * FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model} AND "operation" = ${operation}
        AND "serviceTier" = ${serviceTier} AND "effectiveFrom" <= ${at}
        AND ("effectiveTo" IS NULL OR "effectiveTo" >= ${at})
      ORDER BY "effectiveFrom" DESC LIMIT 1
    `
}

/** Ends the open price row of a tuple at the instant its successor takes effect. */
export function closeOpenPriceSql(input: NewPriceVersion, serviceTier: ServiceTier, effectiveFrom: Date): Sql {
  return sql`
        UPDATE "ai_model_prices" SET "effectiveTo" = ${effectiveFrom}
        WHERE "provider" = ${input.provider} AND "model" = ${input.model} AND "operation" = ${input.operation}
          AND "serviceTier" = ${serviceTier} AND "effectiveTo" IS NULL
      `
}

/** Inserts a price row and returns it. */
export function insertPriceSql(input: NewPriceVersion, serviceTier: ServiceTier, effectiveFrom: Date): Sql {
  return sql`
        INSERT INTO "ai_model_prices" (${PRICE_COLUMNS_SQL}) VALUES (${join(priceValues(input, serviceTier, effectiveFrom))})
        RETURNING *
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
export function priceHistorySql(provider: ProviderId, model: string, operation: AiOperation, serviceTier?: ServiceTier): Sql {
  const tier = serviceTier === undefined ? empty : sql`AND "serviceTier" = ${serviceTier}`
  return sql`
      SELECT * FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model} AND "operation" = ${operation} ${tier}
      ORDER BY "effectiveFrom" DESC
    `
}
