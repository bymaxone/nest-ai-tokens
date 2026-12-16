/**
 * @fileoverview The bodies of the wallet transactions `PrismaAiTokensStore` opens: appending an entry, the conditional debit, and
 * the reconcile of a wallet. Each takes the transaction it runs in and none holds state; the store keeps opening the transaction
 * and mapping its errors. They run against PostgreSQL, so the end-to-end suites judge them.
 * @layer prisma
 */

import type { NewWalletEntry, Wallet, WalletEntry, WalletRef } from '../shared'
import type { AppendEntryOptions } from '../server'
import { LedgerIdempotencyConflict } from '../server/services/ledger-idempotency-conflict'
import type { SqlExecutor } from './raw-client'
import { sql } from './sql'
import {
  DB_NOW_SQL,
  WalletMissingError,
  effectiveAtSql,
  entryDeltaSql,
  firstOrThrow,
  mapWalletEntryRow,
  mapWalletRow,
  pendingGrantsSql,
  walletAutoCreatable,
  walletBalanceDelta,
  walletEntryMatches,
  type WalletEntryRow,
  type WalletRow
} from './adapter-sql'
import { reconcileWalletSql } from './wallet-statements'
import {
  activateDueGrants,
  applyBalanceDelta,
  burnDown,
  ensureWallet,
  getWalletWithin,
  insertAllocations,
  insertWalletEntry,
  lockWallet,
  lockedBalance,
  sweepExpiredGrants
} from './wallet-writes'

/** Append one entry inside `tx`: the wallet row first, then the entry, its allocations and the balance it moves. */
export async function appendEntryWithin(
  tx: SqlExecutor,
  ref: WalletRef,
  entry: NewWalletEntry,
  allocations: { grantEntryId: string; amountNanoUsd: bigint }[],
  options?: AppendEntryOptions
): Promise<WalletEntry> {
  const wallet = await ensureWallet(tx, ref, walletAutoCreatable(entry))
  if (wallet === null) throw new WalletMissingError()
  // The wallet row first, as every other writer takes it: the sequence and the balance after the entry are read under it.
  const balance = await lockedBalance(tx, wallet.id)
  const effectiveAt = effectiveAtSql(entry, options?.effectiveAtDefaulted === true)
  const stored = await insertWalletEntry(
    tx,
    wallet.id,
    entry,
    sql`${balance}::bigint + ${entryDeltaSql(entry, effectiveAt)}`,
    undefined,
    effectiveAt
  )
  await insertAllocations(tx, stored.id, allocations)
  await applyBalanceDelta(tx, wallet.id, walletBalanceDelta(stored))
  return stored
}

/** Debit `entry` inside `tx` when the wallet can cover it, or return the entry an earlier call with the same key stored; `null` when it cannot. */
export async function debitWithin(
  tx: SqlExecutor,
  ref: WalletRef,
  entry: NewWalletEntry,
  overdraftNanoUsd: bigint,
  burnOrder: 'expiry' | 'priority' | 'fifo',
  now?: Date,
  onReplay?: () => void
): Promise<WalletEntry | null> {
  const wallet = (await getWalletWithin(tx, ref)) ?? null
  if (wallet === null) return null
  await lockWallet(tx, wallet.id)
  const replay = await walletReplay(tx, wallet.id, ref, entry)
  if (replay !== undefined) {
    onReplay?.()
    return replay
  }
  await activateDueGrants(tx, wallet.id, now)
  await sweepExpiredGrants(tx, wallet.id, now)
  const cost = -entry.amountNanoUsd
  const reserved = await tx.query<WalletRow[]>(sql`
    UPDATE "ai_wallets" SET "balanceNanoUsd" = "balanceNanoUsd" - ${cost}, "updatedAt" = ${DB_NOW_SQL}
    WHERE "id" = ${wallet.id} AND "balanceNanoUsd" - ${pendingGrantsSql(wallet.id, now)} - ${cost} >= ${-overdraftNanoUsd} RETURNING *
  `)
  if (reserved[0] === undefined) return null
  const debit = await insertWalletEntry(
    tx,
    wallet.id,
    entry,
    sql`${firstOrThrow(reserved).balanceNanoUsd}::bigint`
  )
  await insertAllocations(tx, debit.id, await burnDown(tx, wallet.id, cost, burnOrder, now))
  return debit
}

/** Activate the due grants, sweep the expired ones and recompute the balance of `walletId` inside `tx`. */
export async function reconcileWithin(
  tx: SqlExecutor,
  walletId: string,
  now?: Date
): Promise<Wallet> {
  await lockWallet(tx, walletId)
  await activateDueGrants(tx, walletId, now)
  await sweepExpiredGrants(tx, walletId, now)
  const rows = await tx.query<WalletRow[]>(reconcileWalletSql(walletId, now))
  return mapWalletRow(firstOrThrow(rows))
}

/** Return the existing entry on a matching replay, throw the conflict, or `undefined` when new. */
async function walletReplay(
  tx: SqlExecutor,
  walletId: string,
  ref: WalletRef,
  entry: NewWalletEntry
): Promise<WalletEntry | undefined> {
  const rows = await tx.query<WalletEntryRow[]>(
    sql`SELECT * FROM "ai_wallet_entries" WHERE "walletId" = ${walletId} AND "idempotencyKey" = ${entry.idempotencyKey} LIMIT 1`
  )
  if (rows[0] === undefined) return undefined
  if (walletEntryMatches(rows[0], entry)) return mapWalletEntryRow(rows[0])
  throw new LedgerIdempotencyConflict(ref.tenantId, entry.idempotencyKey)
}
