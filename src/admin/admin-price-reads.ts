/**
 * @fileoverview The price read of the admin layer: the price rows in effect at an instant, and with a flag the rows that start later. Price
 * rows belong to no tenant, so the read takes none (a `tenantId` is refused) and every caller sees the same rows. It never writes and never falls back to another store
 * method when `listPricesAt` is missing.
 * @layer admin
 */

import { ADMIN_MEMBERS } from './admin-members'
import { AI_OPERATIONS, SERVICE_TIERS, settled } from '@bymax-one/nest-ai-tokens'
import { decodeCursor, encodeCursor, queryId } from './admin-cursor'
import { priceAfter, pricePosition, priceView } from './admin-price-views'
import { bounded, readNow, requireMethod } from './admin-reads-common'
import type { AdminReadContext } from './admin-reads-common'
import { isDate } from '../shared/utils/is-date'
import { oneOf } from './admin-usage-query'
import { abortSignal, invalid, pageLimit, readParams, text } from './admin-validation'
import type { AdminPage, PriceView } from './admin-views.types'

function instantOf(value: unknown): Date | undefined {
  if (value === undefined) return undefined
  const time = isDate(value) ? Date.prototype.getTime.call(value) : Number.NaN
  if (Number.isNaN(time)) throw invalid('at')
  return new Date(time)
}

/** The filters of a price read, each checked. */
function priceFilter(input: ReturnType<typeof readParams>): {
  provider: string | undefined
  modelPrefix: string | undefined
  operation: (typeof AI_OPERATIONS)[number] | undefined
  serviceTier: (typeof SERVICE_TIERS)[number] | undefined
} {
  return {
    provider: input.provider === undefined ? undefined : text('provider', input.provider),
    modelPrefix:
      input.modelPrefix === undefined ? undefined : text('modelPrefix', input.modelPrefix),
    operation:
      input.operation === undefined
        ? undefined
        : oneOf('operation', input.operation, AI_OPERATIONS),
    serviceTier:
      input.serviceTier === undefined
        ? undefined
        : oneOf('serviceTier', input.serviceTier, SERVICE_TIERS)
  }
}

/**
 * One page of the price rows in effect at an instant, ordered by provider, model, operation, tier and start.
 *
 * @param context The context of the read.
 * @param given Optionally `provider`, `modelPrefix`, `operation`, `serviceTier`, `at` (now when absent), `includeScheduled`, `limit`, `cursor`
 * and `signal`. Prices are platform-wide: a `tenantId`, like any other name, is refused.
 * @returns The page: one row for each tuple, and with `includeScheduled` also the rows that start after `at`, marked `scheduled`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED`, `AI_TOKENS_NOT_SUPPORTED` or `AI_TOKENS_STORE_UNAVAILABLE`.
 */
export async function listPrices(
  context: AdminReadContext,
  given: unknown
): Promise<AdminPage<PriceView>> {
  const input = readParams(given, ADMIN_MEMBERS.prices)
  const filter = priceFilter(input)
  const asked = instantOf(input.at)
  const includeScheduled = input.includeScheduled ?? false
  if (typeof includeScheduled !== 'boolean') throw invalid('includeScheduled')
  const limit = pageLimit(input.limit, context.bounds)
  const signal = abortSignal(input.signal)
  const id = queryId({ read: 'prices', includeScheduled, at: asked?.toISOString(), ...filter })
  const resumed =
    input.cursor === undefined ? undefined : priceAfter(decodeCursor(input.cursor, id))
  const after = resumed?.after
  const fetchPage = requireMethod(context.store, 'listPricesAt')
  // Without `at`, a walk stays at the instant its first page was judged at, which every cursor carries.
  const at = asked ?? resumed?.at ?? readNow(context)
  const query = {
    at,
    ...(filter.provider === undefined ? {} : { provider: filter.provider }),
    ...(filter.modelPrefix === undefined ? {} : { modelPrefix: filter.modelPrefix }),
    ...(filter.operation === undefined ? {} : { operation: filter.operation }),
    ...(filter.serviceTier === undefined ? {} : { serviceTier: filter.serviceTier }),
    includeScheduled,
    limit: limit + 1,
    ...(after === undefined ? {} : { after })
  }
  return bounded(context, signal, async () => {
    const rows = await settled(fetchPage(query))
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map((row) => priceView(row, at)),
      nextCursor:
        rows.length > limit && last !== undefined ? encodeCursor(id, pricePosition(last, at)) : null
    }
  })
}
