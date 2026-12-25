/**
 * @fileoverview The view of a price row, and the way a price row's keyset position is written into a cursor and read back out of it. Rates are
 * the integer nano-USD per million tokens the ledger rates with, written as decimal strings.
 * @layer admin
 */

import { AI_OPERATIONS, SERVICE_TIERS } from '@bymax-one/nest-ai-tokens'
import type { PriceListCursor, PriceVersion } from '@bymax-one/nest-ai-tokens'
import { invalidCursor } from './admin-cursor'
import { isStorableInstant } from './admin-validation'
import { nanoUsdText } from './admin-money'
import { oneOf } from './admin-usage-query'
import type { PriceView } from './admin-views.types'

function optionalRate(rate: bigint | undefined): string | null {
  return rate === undefined ? null : nanoUsdText(rate)
}

/**
 * The view of a price row judged at an instant.
 *
 * @param row What the store returned.
 * @param at The instant asked for: a row that starts after it is `scheduled`, any other is `current`.
 * @returns The view.
 */
export function priceView(row: PriceVersion, at: Date): PriceView {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    operation: row.operation,
    serviceTier: row.serviceTier,
    inputNanoUsdPerMillion: nanoUsdText(row.inputNanoUsdPerMillion),
    outputNanoUsdPerMillion: nanoUsdText(row.outputNanoUsdPerMillion),
    cacheReadNanoUsdPerMillion: nanoUsdText(row.cacheReadNanoUsdPerMillion),
    cacheWrite5mNanoUsdPerMillion: nanoUsdText(row.cacheWrite5mNanoUsdPerMillion),
    cacheWrite1hNanoUsdPerMillion: nanoUsdText(row.cacheWrite1hNanoUsdPerMillion),
    reasoningNanoUsdPerMillion: nanoUsdText(row.reasoningNanoUsdPerMillion),
    audioInNanoUsdPerMillion: nanoUsdText(row.audioInNanoUsdPerMillion),
    audioOutNanoUsdPerMillion: nanoUsdText(row.audioOutNanoUsdPerMillion),
    imageInNanoUsdPerMillion: nanoUsdText(row.imageInNanoUsdPerMillion),
    imageOutNanoUsdPerMillion: nanoUsdText(row.imageOutNanoUsdPerMillion),
    tierThresholdTokens: row.tierThresholdTokens ?? null,
    tierInputNanoUsdPerMillion: optionalRate(row.tierInputNanoUsdPerMillion),
    tierOutputNanoUsdPerMillion: optionalRate(row.tierOutputNanoUsdPerMillion),
    unitRates: Object.fromEntries(
      Object.entries(row.unitRates ?? {}).map(([unit, rate]) => [unit, nanoUsdText(rate)])
    ),
    currency: row.currency,
    effectiveFrom: row.effectiveFrom.toISOString(),
    effectiveTo: row.effectiveTo === null ? null : row.effectiveTo.toISOString(),
    state: row.effectiveFrom.getTime() > at.getTime() ? 'scheduled' : 'current',
    source: row.source
  }
}

/**
 * The position of a row in the order `(provider, model, operation, serviceTier, effectiveFrom, id)`, as the values of a cursor,
 * and after them the instant the page was judged at, so that the pages that follow are judged at the same instant.
 *
 * @param row The last row of a page.
 * @param at The instant the page was judged at.
 * @returns Seven strings.
 */
export function pricePosition(row: PriceVersion, at: Date): string[] {
  return [
    row.provider,
    row.model,
    row.operation,
    row.serviceTier,
    row.effectiveFrom.toISOString(),
    row.id,
    at.toISOString()
  ]
}

/**
 * The position a cursor of a price listing holds.
 *
 * @param position The values of a decoded cursor.
 * @returns The key to resume after, and the instant the earlier page was judged at.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `cursor` when it does not hold what {@link pricePosition} writes.
 */
export function priceAfter(position: readonly string[]): { after: PriceListCursor; at: Date } {
  if (position.length !== 7) throw invalidCursor()
  const [provider, model, operation, serviceTier, effectiveFrom, id, judged] = position as [
    string,
    string,
    string,
    string,
    string,
    string,
    string
  ]
  const from = instantText(effectiveFrom)
  const at = instantText(judged)
  return {
    after: {
      provider,
      model,
      operation: oneOf('cursor', operation, AI_OPERATIONS),
      serviceTier: oneOf('cursor', serviceTier, SERVICE_TIERS),
      effectiveFrom: from,
      id
    },
    at
  }
}

/** A canonical ISO instant read back from a cursor. */
function instantText(text: string): Date {
  const date = new Date(text)
  if (!isStorableInstant(date.getTime()) || date.toISOString() !== text) throw invalidCursor()
  return date
}
