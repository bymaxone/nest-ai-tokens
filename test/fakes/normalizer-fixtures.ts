/**
 * @fileoverview Assertions and an arbitrary shared by the normalizer specs: the input-side and output-side reconciliation invariants
 * of spec section 5.5 and a bounded natural number.
 * @layer test
 */

import fc from 'fast-check'
import type { NormalizedUsage } from '../../src/shared/types/normalized-usage'

/** Assert the spec §5.5 input-side reconciliation invariant. */
export function expectInputInvariant(usage: NormalizedUsage, providerTotalInput: number): void {
  const sum =
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWrite5mTokens +
    usage.cacheWrite1hTokens +
    usage.audioInTokens +
    usage.imageInTokens
  expect(sum).toBe(providerTotalInput)
}

/** Assert the spec §5.5 output-side reconciliation invariant. */
export function expectOutputInvariant(usage: NormalizedUsage, providerTotalOutput: number): void {
  expect(usage.outputTokens + usage.reasoningTokens).toBe(providerTotalOutput)
}

export const nat = fc.nat({ max: 1_000_000 })
