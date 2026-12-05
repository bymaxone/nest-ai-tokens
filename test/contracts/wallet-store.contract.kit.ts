/**
 * @fileoverview Shared kit of the wallet-store contract suite: the store handle, the entry builders and the
 * helpers the case modules bind to a {@link WalletKit}. `wallet-store.contract.ts` re-exports the public parts.
 * @layer test
 */

import type { NewWalletEntry, WalletEntry, WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import type { IWalletStore } from '@bymax-one/nest-ai-tokens'
import type { RefundSourceContext } from './wallet-refund-source.contract'

/** A store under test plus the store-specific hooks the contract needs. */
export interface WalletContractStore {
  store: IWalletStore
  /** Force the materialized balance to a wrong value to prove `reconcile` repairs it. */
  skew: (ref: WalletRef, value: bigint) => Promise<void>
  /** The store's own clock: the instant it stamps and compares against. */
  now: () => Promise<Date>
  /** Move the store's clock forward by at least `ms` (an injected clock jumps; a database clock is waited out). */
  advance: (ms: number) => Promise<void>
}

/** Build a grant entry for a wallet contract test. */
export function grantEntry(
  over: Partial<NewWalletEntry> & Pick<NewWalletEntry, 'idempotencyKey'>
): NewWalletEntry {
  return {
    walletId: '',
    type: 'grant',
    amountNanoUsd: 100n,
    priority: 0,
    effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
    reason: 'grant',
    ...over
  }
}

/** Build a debit entry (negative amount) for a wallet contract test. */
export function debitEntry(
  amountNanoUsd: bigint,
  over: Partial<NewWalletEntry> & Pick<NewWalletEntry, 'idempotencyKey'>
): NewWalletEntry {
  return {
    walletId: '',
    type: 'debit',
    amountNanoUsd: -amountNanoUsd,
    priority: 0,
    effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
    reason: 'debit',
    ...over
  }
}

/** What the wallet-store cases share with the runner that registers them. */
export interface WalletKit {
  make: () => Promise<WalletContractStore> | WalletContractStore
  ref: WalletRef
}

export function bindEntriesWithKey(
  kit: WalletKit
): (store: IWalletStore, type: WalletEntry['type'], prefix: string) => Promise<WalletEntry[]> {
  const { ref } = kit
  /** Entries of one type, by idempotency-key prefix, in append order. */
  async function entriesWithKey(
    store: IWalletStore,
    type: WalletEntry['type'],
    prefix: string
  ): Promise<WalletEntry[]> {
    const page = await store.listEntries(ref, { type })
    return page.entries.filter((entry) => entry.idempotencyKey.startsWith(prefix))
  }
  return entriesWithKey
}

export function bindGrantDueIn(
  kit: WalletKit
): (
  c: WalletContractStore,
  key: string,
  amountNanoUsd: bigint,
  afterMs: number,
  over?: Partial<NewWalletEntry>
) => Promise<void> {
  const { ref } = kit
  /** A grant whose effectiveAt is `afterMs` after the store's own clock. */
  async function grantDueIn(
    c: WalletContractStore,
    key: string,
    amountNanoUsd: bigint,
    afterMs: number,
    over: Partial<NewWalletEntry> = {}
  ): Promise<void> {
    const at = new Date((await c.now()).getTime() + afterMs)
    await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: key, amountNanoUsd, effectiveAt: at, ...over })
    )
  }
  return grantDueIn
}

export function bindCodeOf(_kit: WalletKit): RefundSourceContext['codeOf'] {
  /** The code of the typed error a store call rejects with, or the name of what it threw. */
  const codeOf = async (call: Promise<unknown>): Promise<string> => {
    const error: unknown = await call.then(
      () => 'resolved',
      (failure: unknown) => failure
    )
    if (error === 'resolved') return 'resolved'
    const body = (error as { getResponse?: () => { error?: { code?: string } } }).getResponse?.()
    if ((error as { isAiTokensLedgerConflict?: boolean }).isAiTokensLedgerConflict === true)
      return 'CONFLICT'
    return body?.error?.code ?? String(error)
  }
  return codeOf
}

export function bindRefundOf(_kit: WalletKit): RefundSourceContext['refundOf'] {
  const refundOf = (
    amount: bigint,
    over: Partial<NewWalletEntry> & Pick<NewWalletEntry, 'idempotencyKey'>
  ): NewWalletEntry => ({
    walletId: '',
    type: 'refund',
    amountNanoUsd: amount,
    priority: 0,
    effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
    reason: 'refund',
    ...over
  })
  return refundOf
}

export function bindRemainingOf(kit: WalletKit): RefundSourceContext['remainingOf'] {
  const { ref } = kit
  const remainingOf = async (store: IWalletStore, now: Date): Promise<Record<string, bigint>> =>
    Object.fromEntries(
      (await store.openGrants(ref, 'fifo', now)).map((grant) => [
        grant.idempotencyKey,
        grant.remainingNanoUsd
      ])
    )

  return remainingOf
}
