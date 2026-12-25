/**
 * @fileoverview The statement of the price listing the admin layer asks of the store: for each (provider, model, operation, serviceTier)
 * the row in force at an instant and, when asked, the rows that start after it, one page at a time in key order. Statement only; the
 * store runs it.
 * @layer prisma
 */

import type { AiOperation, PriceListQuery, PricedModel, ServiceTier } from '../server'
import { join, sql, type Sql } from './sql'

/**
 * A model prefix as a `LIKE` pattern that matches the text itself: `\`, `%` and `_` are escaped, in that order so the escape character is
 * not escaped twice, and `%` ends the pattern. It is read with `ESCAPE '\'`.
 */
export function modelPrefixPattern(prefix: string): string {
  return `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
}

/** The predicates every row of the listing meets: the filters asked for and the tuples at or after the one the cursor names. */
function listFilters(query: PriceListQuery): Sql[] {
  const parts: Sql[] = []
  if (query.provider !== undefined) parts.push(sql`"provider" = ${query.provider}`)
  if (query.modelPrefix !== undefined)
    parts.push(sql`"model" LIKE ${modelPrefixPattern(query.modelPrefix)} ESCAPE '\\'`)
  if (query.operation !== undefined) parts.push(sql`"operation" = ${query.operation}`)
  if (query.serviceTier !== undefined) parts.push(sql`"serviceTier" = ${query.serviceTier}`)
  const { after } = query
  // A bound on the tuple only: a tuple's row in force is chosen among all of its rows, so the bound on the whole key waits for the outer
  // statement.
  if (after !== undefined)
    parts.push(
      sql`("provider", "model", "operation", "serviceTier") >= (${after.provider}, ${after.model}, ${after.operation}, ${after.serviceTier})`
    )
  return parts
}

/** The filters as a `WHERE` continuation: each one follows an `AND`, or nothing when there are none. */
function andFilters(query: PriceListQuery): Sql {
  const filters = listFilters(query)
  return filters.length === 0 ? sql`` : sql` AND ${join(filters, ' AND ')}`
}

/**
 * One page of price rows ordered by `(provider, model, operation, serviceTier, effectiveFrom, id)`. A tuple's row in force is the one
 * with the latest `effectiveFrom` among those that began at or before `query.at` and end after it, so a row that ends where it began never
 * answers. The library's own writes close every row of the tuple that starts at or after a new start to an empty interval, so two rows
 * of one tuple with the same `effectiveFrom` are never both in force; the `id DESC` tie-break only orders rows the library did not write. With `includeScheduled`, the rows that begin after `query.at` follow, except those that end
 * where they begin. The filter on the model is a prefix compared literally. Prices belong to no tenant, so no tenant predicate applies.
 * The page is cut by the exact six-column position of `query.after`, and the tuple bound inside the two parts keeps the existing index
 * on `(provider, model, operation, serviceTier, effectiveFrom)` in use for the walk.
 */
export function priceListSql(query: PriceListQuery): Sql {
  const filters = andFilters(query)
  const { at } = query
  const inForce = sql`(SELECT DISTINCT ON ("provider", "model", "operation", "serviceTier") * FROM "ai_model_prices" WHERE "effectiveFrom" <= ${at} AND ("effectiveTo" IS NULL OR "effectiveTo" > ${at})${filters} ORDER BY "provider", "model", "operation", "serviceTier", "effectiveFrom" DESC, "id" DESC)`
  const scheduled = query.includeScheduled
    ? sql` UNION ALL SELECT * FROM "ai_model_prices" WHERE "effectiveFrom" > ${at} AND ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom")${filters}`
    : sql``
  const { after } = query
  const position =
    after === undefined
      ? sql``
      : sql` WHERE ("provider", "model", "operation", "serviceTier", "effectiveFrom", "id") > (${after.provider}, ${after.model}, ${after.operation}, ${after.serviceTier}, ${after.effectiveFrom}, ${after.id})`
  return sql`SELECT * FROM (${inForce}${scheduled}) p${position} ORDER BY "provider", "model", "operation", "serviceTier", "effectiveFrom", "id" LIMIT ${query.limit}::int`
}

/** A row of the models a provider has a price for. */
export interface PricedModelRow {
  model: string
  operation: string
  serviceTier: string
}

/** The statement that lists each (model, operation, serviceTier) a provider has a price for, whatever its dates. */
export function pricedModelsSql(provider: string): Sql {
  return sql`
    SELECT DISTINCT "model", "operation", "serviceTier" FROM "ai_model_prices" WHERE "provider" = ${provider}
  `
}

/** The model a row names. */
export function mapPricedModelRow(row: PricedModelRow): PricedModel {
  return {
    model: row.model,
    operation: row.operation as AiOperation,
    serviceTier: row.serviceTier as ServiceTier
  }
}
