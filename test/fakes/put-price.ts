/**
 * @fileoverview A test helper that writes a price through the locked port method with no rule beyond the date, for specs
 * that hold a store as `IPricingStore` or `IAiTokensStore`.
 * @layer test
 */

import type { IPricingStore } from '@bymax-one/nest-ai-tokens'
import type { NewPriceVersion, PriceVersion } from '@bymax-one/nest-ai-tokens/shared'

/**
 * Insert `input` as the new open row at its own date, or now when it has none.
 *
 * @param store The store to write through.
 * @param input The price to insert.
 * @returns The inserted row.
 */
export function putPrice(store: IPricingStore, input: NewPriceVersion): Promise<PriceVersion> {
  return store.upsertPriceVersion(input, () => ({
    effectiveFrom: input.effectiveFrom ?? new Date()
  }))
}
