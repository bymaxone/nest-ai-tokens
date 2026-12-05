/**
 * @fileoverview The arithmetic of a refund to source for the in-memory wallet store: how a refund is shared across the grants that funded a
 * debit, and which credits count against what the debit has left. Pure functions over entries; the store owns the state they read.
 * @layer test
 */

import type { WalletEntry } from '@bymax-one/nest-ai-tokens/shared'
import { defined } from './defined'

/** Order two grants by `seq NULLS FIRST, createdAt, id`, as the SQL store does: the order a split breaks its ties in. */
export function compareEntryOrder(a: WalletEntry, b: WalletEntry): number {
  // Sequences start at 1, so reading a missing one as 0 puts it first.
  const bySequence = Number((a.seq ?? 0n) - (b.seq ?? 0n))
  return (
    bySequence ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

/** The credits that carry the debit's usage id but no link to it: they count against what the debit has left. */
export function unlinkedCredits(all: readonly WalletEntry[], debit: WalletEntry): bigint {
  if (debit.usageRecordId === undefined) return 0n
  return all
    .filter(
      (other) =>
        other.usageRecordId === debit.usageRecordId &&
        other.refundsEntryId === undefined &&
        (other.type === 'refund' ||
          (other.type === 'adjustment' &&
            other.amountNanoUsd > 0n &&
            !other.idempotencyKey.startsWith('activate:')))
    )
    .reduce((sum, other) => sum + other.amountNanoUsd, 0n)
}

/** Share `amount` across `weights` in proportion, the leftover units going to the largest remainders (ties to the earlier slot). */
function largestRemainder(weights: readonly bigint[], amount: bigint): bigint[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0n)
  const shares = weights.map((weight) => (amount * weight) / total)
  let rest = amount - shares.reduce((sum, share) => sum + share, 0n)
  const byRemainder = weights
    .map((weight, index) => ({ index, remainder: (amount * weight) % total }))
    .sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1
    )
  for (const { index } of byRemainder) {
    if (rest === 0n) break
    shares[index] = defined(shares[index]) + 1n
    rest -= 1n
  }
  return shares
}

/** The allocation rows of the entries a store holds, by entry id. */
type AllocationsByEntry = ReadonlyMap<
  string,
  readonly { grantEntryId: string; amountNanoUsd: bigint }[]
>

/**
 * Split a refund across the grants that funded a debit, weighted by what each still has room for, plus one slot for the part no grant funded
 * (credited unallocated). Largest remainder over the sum of the weights; the refund never exceeds that sum, so no part exceeds its weight.
 */
export function splitRefund(
  allocations: AllocationsByEntry,
  grantOf: (grantId: string) => WalletEntry,
  debit: WalletEntry,
  earlier: readonly WalletEntry[],
  left: bigint,
  amount: bigint
): { grant: WalletEntry; part: bigint }[] {
  const byGrant = new Map<string, bigint>()
  for (const allocation of allocations.get(debit.id) ?? [])
    byGrant.set(
      allocation.grantEntryId,
      (byGrant.get(allocation.grantEntryId) ?? 0n) + allocation.amountNanoUsd
    )
  const funded = [...byGrant]
    .map(([grantEntryId, amountNanoUsd]) => ({ grantEntryId, amountNanoUsd }))
    .sort((a, b) => compareEntryOrder(grantOf(a.grantEntryId), grantOf(b.grantEntryId)))
  const restoredOn = (grantId: string): bigint =>
    earlier.reduce(
      (sum, refund) =>
        sum +
        (allocations.get(refund.id) ?? [])
          .filter((a) => a.grantEntryId === grantId)
          .reduce((inner, a) => inner - a.amountNanoUsd, 0n),
      0n
    )
  const weights = funded.map(
    (allocation) => allocation.amountNanoUsd - restoredOn(allocation.grantEntryId)
  )
  weights.push(left - weights.reduce((sum, weight) => sum + weight, 0n))
  const shares = largestRemainder(weights, amount)
  return funded.flatMap((allocation, index) =>
    defined(shares[index]) > 0n
      ? [{ grant: grantOf(allocation.grantEntryId), part: defined(shares[index]) }]
      : []
  )
}
