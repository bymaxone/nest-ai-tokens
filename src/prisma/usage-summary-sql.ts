/**
 * @fileoverview The SQL behind `PrismaAiTokensStore.summarize`: one `SELECT … GROUP BY` over the usage ledger whose
 * group keys, totals and cache savings equal what `UsageReportService` computes in memory over the same rows.
 * @layer prisma
 *
 * Every group expression is a constant of this file, picked by the closed {@link ReportGroupBy} union; no caller text
 * reaches the statement except as a bound parameter of the filter. The timestamp columns hold a UTC wall clock with
 * no zone, so the day, week and month keys read the column as it is: an `AT TIME ZONE` would move the key by the
 * session's zone. Money and token sums are returned as text and read as `bigint`, never through `Number`.
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { TOKEN_CATEGORIES } from '../shared'
import type { LedgerFilter, TokenCategory, UsageSummary } from '../shared'
import type { ReportGroupBy } from '../server/interfaces/ledger-store.interface'
import { buildWhere } from './adapter-sql'
import { empty, identifier, identifiers, join, sql, type Sql } from './sql'

/** The SQL expression of a group key, equal to the in-memory `dimensionValue` of the same dimension. */
const GROUP_EXPRESSIONS: Record<ReportGroupBy, Sql> = {
  day: sql`to_char("occurredAt", 'YYYY-MM-DD')`,
  week: sql`to_char(date_trunc('week', "occurredAt"), 'YYYY-MM-DD')`,
  month: sql`to_char("occurredAt", 'YYYY-MM')`,
  feature: sql`"feature"`,
  provider: sql`"provider"`,
  model: sql`"model"`,
  operation: sql`"operation"`,
  serviceTier: sql`"serviceTier"`,
  scope: sql`"scopeType" || ':' || "scopeId"`,
  beneficiary: sql`COALESCE("beneficiaryType" || ':' || "beneficiaryId", '')`,
  systemCostCategory: sql`COALESCE("systemCostCategory", '')`,
  tag: sql`"tag"`
}

/**
 * The cache savings of one record: `cacheReadTokens × (inputRate − cacheReadRate) / 1e6`, truncated toward zero per
 * record before the sum, as `BigInt` division does. The rate is the one in force at the record's `occurredAt`, found by
 * the rule of `resolveRateSql` and of the in-memory report, so both paths price a ledger alike even after a price
 * change inside the period. That rate can differ from the one the record was charged at if a retroactive price is added
 * later. A record with no `priceVersionId`, or with no price row in force, adds 0. The product is `numeric` because it
 * can pass the range of `bigint`.
 */
const CACHE_SAVINGS = sql`CASE WHEN "ai_usage_records"."priceVersionId" IS NULL THEN 0 ELSE COALESCE((
          SELECT div(
            "ai_usage_records"."cacheReadTokens"::numeric
              * ("p"."inputNanoUsdPerMillion" - "p"."cacheReadNanoUsdPerMillion"),
            1000000::numeric)
          FROM "ai_model_prices" "p"
          WHERE "p"."provider" = "ai_usage_records"."provider" AND "p"."model" = "ai_usage_records"."model"
            AND "p"."operation" = "ai_usage_records"."operation"
            AND "p"."serviceTier" = "ai_usage_records"."serviceTier"
            AND "p"."effectiveFrom" <= "ai_usage_records"."occurredAt"
            AND ("p"."effectiveTo" IS NULL OR "p"."effectiveTo" > "ai_usage_records"."occurredAt")
          ORDER BY "p"."effectiveFrom" DESC LIMIT 1
        ), 0) END`

/** The alias a group dimension is selected under; no column of the ledger has it, so a `GROUP BY` reads the expression. */
function groupAlias(dimension: ReportGroupBy): string {
  return `g${dimension}`
}

/** The alias a token category total is selected under. */
function tokenAlias(category: TokenCategory): string {
  return `t${category}`
}

/** The `GROUP BY` and `ORDER BY` over the aliases of the given dimensions, which are not empty. */
function groupingOf(dimensions: readonly ReportGroupBy[], limit: number | undefined): Sql {
  const aliases = identifiers(dimensions.map(groupAlias))
  const grouped = sql`GROUP BY ${aliases} ORDER BY ${aliases}`
  if (limit === undefined) return grouped
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new AiTokensException('AI_TOKENS_STORE_ERROR', undefined, {})
  return sql`${grouped} LIMIT ${limit}`
}

/**
 * The dimensions of a group-by list, each once and in the order given: naming a dimension twice groups as naming it once.
 *
 * @param groupBy The dimensions asked for.
 * @returns The distinct dimensions.
 */
export function distinctGroups(groupBy: readonly ReportGroupBy[]): ReportGroupBy[] {
  return [...new Set(groupBy)]
}

/**
 * The statement that totals the records a filter selects, one row per group. An empty list gives one grand-total row
 * when something matches and none when nothing does; a list that names `tag` gives a record one row per tag and a record with no tag none.
 * `limit` and `offset` of the filter are not read: a summary covers every matching record.
 *
 * @param filter The ledger filter; its tenant is always part of the `WHERE`.
 * @param groupBy The dimensions to group by.
 * @param limit At most this many groups, the first in key order, bound as a value; it has no effect on a grand total.
 * @returns The statement.
 * @throws {AiTokensException} `AI_TOKENS_STORE_ERROR`, the code a statement the database refuses is answered with, for a limit that is not a
 * positive safe integer.
 */
export function usageSummarySql(
  filter: LedgerFilter,
  groupBy: readonly ReportGroupBy[],
  limit?: number
): Sql {
  const dimensions = distinctGroups(groupBy)
  const keys = dimensions.map(
    (dimension) => sql`${GROUP_EXPRESSIONS[dimension]} AS ${identifier(groupAlias(dimension))}`
  )
  const tokens = TOKEN_CATEGORIES.map(
    (category) =>
      sql`COALESCE(SUM(${identifier(`${category}Tokens`)}), 0)::text AS ${identifier(tokenAlias(category))}`
  )
  const totals = [
    sql`COUNT(*)::text AS "records"`,
    sql`COALESCE(SUM("totalTokens"), 0)::text AS "totalTokens"`,
    ...tokens,
    sql`COALESCE(SUM("rawCostNanoUsd"), 0)::text AS "rawCost"`,
    sql`COALESCE(SUM("surchargeNanoUsd"), 0)::text AS "surcharge"`,
    sql`COALESCE(SUM("billedCostNanoUsd"), 0)::text AS "billedCost"`,
    sql`COALESCE(SUM("cacheSavings"), 0)::text AS "cacheSavings"`
  ]
  const fanOut = dimensions.includes('tag')
    ? sql`CROSS JOIN LATERAL unnest("matched"."tags") AS "fan"("tag")`
    : empty
  const grouping =
    dimensions.length === 0 ? sql`HAVING COUNT(*) > 0` : groupingOf(dimensions, limit)
  return sql`
      SELECT ${join([...keys, ...totals], ', ')}
      FROM (
        SELECT "ai_usage_records".*, ${CACHE_SAVINGS} AS "cacheSavings"
        FROM "ai_usage_records" WHERE ${buildWhere(filter)}
      ) "matched" ${fanOut}
      ${grouping}
    `
}

/** One row of {@link usageSummarySql}: every figure as text, every group key as text. */
export type UsageSummaryRow = Record<string, string>

/** Reads a total that a `number` field of the summary holds, refusing one a `number` would round. */
function safeCount(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new AiTokensException('AI_TOKENS_STORE_ERROR', undefined, {})
  return Number(value)
}

/**
 * The summary a row stands for.
 *
 * @param row The row, with its figures as text.
 * @param groupBy The dimensions the statement grouped by.
 * @returns The summary.
 * @throws {AiTokensException} `AI_TOKENS_STORE_ERROR` when a token total or the record count is above `Number.MAX_SAFE_INTEGER`.
 */
export function mapUsageSummaryRow(
  row: UsageSummaryRow,
  groupBy: readonly ReportGroupBy[]
): UsageSummary {
  const figure = (name: string): bigint => BigInt(row[name] ?? 0)
  const group = Object.fromEntries(
    distinctGroups(groupBy).map((dimension) => [dimension, row[groupAlias(dimension)] ?? ''])
  )
  const tokens = Object.fromEntries(
    TOKEN_CATEGORIES.map((category) => [category, safeCount(figure(tokenAlias(category)))])
  ) as Record<TokenCategory, number>
  return {
    group,
    records: safeCount(figure('records')),
    totalTokens: safeCount(figure('totalTokens')),
    tokens,
    rawCostNanoUsd: figure('rawCost'),
    surchargeNanoUsd: figure('surcharge'),
    billedCostNanoUsd: figure('billedCost'),
    cacheSavingsNanoUsd: figure('cacheSavings')
  }
}
