/**
 * @fileoverview The body of a refund to the debit's source, run inside the wallet transaction:
 * the replay judgment, the resolution of the debit, and the restoring entry with its allocations.
 * Split out of the store class so each step stays small; none holds state.
 * @layer prisma
 */

import type { NewWalletEntry, WalletEntry, WalletRef } from '../shared'
import { LedgerIdempotencyConflict } from '../server/services/ledger-idempotency-conflict'
import type { SqlExecutor } from './raw-client'
import { sql } from './sql'
import { mapWalletEntryRow, walletEntryMatches, WalletMissingError, type WalletEntryRow } from './adapter-sql'
import { splitByWeights } from './refund-split'
import { sourceRefusal } from './wallet-refusals'
import { applyBalanceDelta, expireRestoredParts, fundedAllocations, getWalletWithin, insertAllocations, insertWalletEntry, lockedBalance, restorableOf, sourceDebit } from './wallet-writes'

/** Run a refund to its source inside the wallet transaction `tx`. */
export async function refundWithin(tx: SqlExecutor, ref: WalletRef, entry: NewWalletEntry, debitEntryId: string | undefined, now: Date): Promise<WalletEntry> {
  const wallet = await getWalletWithin(tx, ref)
  if (wallet === undefined) throw new WalletMissingError()
  const balance = await lockedBalance(tx, wallet.id)
  const replayed = await replayedRefund(tx, ref, wallet.id, entry, debitEntryId)
  if (replayed !== undefined) return replayed
  const debit = await sourceDebit(tx, wallet.id, entry, debitEntryId)
  if (debit.idempotencyKey.startsWith('hold:') || debit.idempotencyKey.startsWith('record:')) throw sourceRefusal('a debit the library wrote itself (hold: / record:) cannot be refunded to its source')
  const left = await restorableOf(tx, wallet.id, debit, entry.amountNanoUsd)
  return restoreAllocations(tx, wallet.id, entry, debit, left.available, balance, now)
}

async function replayedRefund(tx: SqlExecutor, ref: WalletRef, walletId: string, entry: NewWalletEntry, debitEntryId: string | undefined): Promise<WalletEntry | undefined> {
  // A replay is judged on the stored row's own fields, before the source is resolved: a debit that appeared later with the same usage id
  // cannot make a retry ambiguous, and a plain refund with this key is a conflict.
  const prior = await tx.query<WalletEntryRow[]>(sql`SELECT * FROM "ai_wallet_entries" WHERE "walletId" = ${walletId} AND "idempotencyKey" = ${entry.idempotencyKey} LIMIT 1`)
  if (prior[0] !== undefined) {
    if (walletEntryMatches(prior[0], entry, true) && (debitEntryId === undefined || debitEntryId === prior[0].refundsEntryId)) return mapWalletEntryRow(prior[0])
    throw new LedgerIdempotencyConflict(ref.tenantId, entry.idempotencyKey)
  }
  return undefined
}

async function restoreAllocations(tx: SqlExecutor, walletId: string, entry: NewWalletEntry, debit: WalletEntry, available: bigint, balance: bigint, now: Date): Promise<WalletEntry> {
  const funded = await fundedAllocations(tx, debit.id)
  const weights = funded.map((allocation) => allocation.amountNanoUsd - allocation.restored)
  weights.push(available - weights.reduce((sum, weight) => sum + weight, 0n))
  const shares = splitByWeights(weights, entry.amountNanoUsd)
  const stored = await insertWalletEntry(tx, walletId, entry, sql`${balance + entry.amountNanoUsd}::bigint`, debit.id)
  const parts = funded.map((allocation, index) => ({ ...allocation, part: shares[index] ?? 0n })).filter((allocation) => allocation.part > 0n)
  await insertAllocations(tx, stored.id, parts.map((allocation) => ({ grantEntryId: allocation.grantEntryId, amountNanoUsd: -allocation.part })))
  await applyBalanceDelta(tx, walletId, entry.amountNanoUsd)
  await expireRestoredParts(tx, walletId, stored.id, parts, balance + entry.amountNanoUsd, now)
  return stored
}
