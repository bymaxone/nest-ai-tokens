/**
 * @fileoverview Basic cases of the wallet-store contract: stored `effectiveAt`, concurrent and idempotent
 * debits, key conflicts, and the credit of grants at their effective time.
 * @layer test
 */

import { defined, implementing } from '../fakes/defined'
import {
  bindEntriesWithKey,
  bindGrantDueIn,
  debitEntry,
  grantEntry,
  type WalletKit
} from './wallet-store.contract.kit'

/** Contract cases, registered by the runner above. */
function walletStoreCases1a(kit: WalletKit): void {
  const { ref, make } = kit
  /** A defaulted `effectiveAt` the store's clock has not reached is stored as no later than `createdAt`, and the grant counts at once. */
  it('stores a defaulted effectiveAt no later than the entry it stamps', async () => {
    const { store } = await make()
    const ahead = new Date('2099-01-01T00:00:00.000Z')
    const entry = await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'defaulted', effectiveAt: ahead }),
      [],
      { effectiveAtDefaulted: true }
    )
    expect(entry.effectiveAt.getTime()).toBeLessThanOrEqual(entry.createdAt.getTime())
    expect(entry.balanceAfterNanoUsd).toBe(100n)
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(100n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases1b(kit: WalletKit): void {
  const { ref, make } = kit
  /** A defaulted `effectiveAt` already past is kept, and a given one is kept even when the store's clock has not reached it. */
  it('keeps an effectiveAt that is earlier or that the host gave', async () => {
    const { store } = await make()
    const past = new Date('2020-01-01T00:00:00.000Z')
    const ahead = new Date('2099-01-01T00:00:00.000Z')
    const earlier = await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'past', effectiveAt: past }),
      [],
      { effectiveAtDefaulted: true }
    )
    const given = await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'given', effectiveAt: ahead })
    )
    expect(earlier.effectiveAt).toEqual(past)
    expect(given.effectiveAt).toEqual(ahead)
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(100n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases1c(kit: WalletKit): void {
  const { ref, make } = kit
  /** A debit and a refund to its source are stored with the `effectiveAt` they carry. */
  it('stores the effectiveAt a debit and a refund carry', async () => {
    const { store, now } = await make()
    const debited = new Date('2098-02-03T04:05:06.000Z')
    const refunded = new Date('2099-03-04T05:06:07.000Z')
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g' }))
    const debit = defined(
      await store.conditionalDebit(
        ref,
        debitEntry(40n, { idempotencyKey: 'd', effectiveAt: debited }),
        0n
      )
    )
    const entry = grantEntry({
      type: 'refund',
      amountNanoUsd: 40n,
      idempotencyKey: 'r',
      effectiveAt: refunded
    })
    const refund = await implementing(store, 'refundToSource').refundToSource(ref, {
      entry,
      debitEntryId: debit.id,
      now: await now()
    })
    expect(debit.effectiveAt).toEqual(debited)
    expect(refund.effectiveAt).toEqual(refunded)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases1(kit: WalletKit): void {
  walletStoreCases1a(kit)
  walletStoreCases1b(kit)
  walletStoreCases1c(kit)
}

/** Contract cases, registered by the runner above. */
function walletStoreCases2a(kit: WalletKit): void {
  const { ref, make } = kit
  /** Two concurrent debits against a balance with headroom for one: exactly one wins. */
  it('lets exactly one of two concurrent debits win', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    const [a, b] = await Promise.all([
      store.conditionalDebit(ref, debitEntry(80n, { idempotencyKey: 'd-a' }), 0n),
      store.conditionalDebit(ref, debitEntry(80n, { idempotencyKey: 'd-b' }), 0n)
    ])
    expect([a, b].filter((entry) => entry === null)).toHaveLength(1)
    const wallet = await store.getWallet(ref)
    expect(wallet?.balanceNanoUsd).toBe(20n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases2b(kit: WalletKit): void {
  const { ref, make } = kit
  /** The overdraft boundary is exact: the balance may reach `-overdraft`, never below. */
  it('honors the overdraft boundary to the nano-USD', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    const tooFar = await store.conditionalDebit(
      ref,
      debitEntry(151n, { idempotencyKey: 'over' }),
      50n
    )
    expect(tooFar).toBeNull()
    const exact = await store.conditionalDebit(
      ref,
      debitEntry(150n, { idempotencyKey: 'edge' }),
      50n
    )
    expect(exact).not.toBeNull()
    const wallet = await store.getWallet(ref)
    expect(wallet?.balanceNanoUsd).toBe(-50n)
    const beyond = await store.conditionalDebit(
      ref,
      debitEntry(1n, { idempotencyKey: 'beyond' }),
      50n
    )
    expect(beyond).toBeNull()
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases2c(kit: WalletKit): void {
  const { ref, make } = kit
  /** A debit replay with a matching payload returns the stored entry and never double-charges. */
  it('replays a debit idempotently', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    const first = await store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    const replay = await store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    expect(replay?.id).toBe(first?.id)
    const wallet = await store.getWallet(ref)
    expect(wallet?.balanceNanoUsd).toBe(70n)
  })

  /** `onReplay` is called once for an entry written under a key already stored, and never for a fresh write. */
  it('tells a debit and an append when they are replays, and not when they are fresh', async () => {
    const { store } = await make()
    const calls: string[] = []
    const watch = (label: string): { onReplay: () => void } => ({
      onReplay: (): void => void calls.push(label)
    })
    await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }),
      [],
      watch('fresh grant')
    )
    await store.conditionalDebit(
      ref,
      debitEntry(30n, { idempotencyKey: 'd1' }),
      0n,
      undefined,
      watch('fresh debit')
    )
    expect(calls).toEqual([])
    await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }),
      [],
      watch('grant replay')
    )
    await store.conditionalDebit(
      ref,
      debitEntry(30n, { idempotencyKey: 'd1' }),
      0n,
      undefined,
      watch('debit replay')
    )
    expect(calls).toEqual(['grant replay', 'debit replay'])
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases2(kit: WalletKit): void {
  walletStoreCases2a(kit)
  walletStoreCases2b(kit)
  walletStoreCases2c(kit)
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases3(kit: WalletKit): void {
  const { ref, make } = kit
  /** A debit key reused with a different payload is a conflict, not a silent replay. */
  it('conflicts on a debit key reuse with a different payload', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    await store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    await expect(
      store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'd1' }), 0n)
    ).rejects.toMatchObject({ isAiTokensLedgerConflict: true })
  })

  /**
   * A grant that is not spendable at its PERSISTED append instant — future-effective or
   * born already expired — contributes nothing to the materialized balance, while a
   * normal grant contributes in full. The decision keys off the append instant (the
   * stored `createdAt` / `CURRENT_TIMESTAMP`), so it is identical and deterministic on
   * every store regardless of the read-time clock.
   */
  it('excludes a future-effective or born-expired grant from the materialized balance', async () => {
    const { store } = await make()
    await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'future',
        amountNanoUsd: 500n,
        effectiveAt: new Date('2999-01-01T00:00:00.000Z')
      })
    )
    await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'born-expired',
        amountNanoUsd: 500n,
        effectiveAt: new Date('2000-01-01T00:00:00.000Z'),
        expiresAt: new Date('2000-02-01T00:00:00.000Z')
      })
    )
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(0n) // neither grant is spendable at append
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'live', amountNanoUsd: 100n }))
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(100n) // only the spendable grant counts
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases4(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  const grantDueIn = bindGrantDueIn(kit)
  /** Credit follows the grant's effective time: not before it, and without any later grant call, from it. */
  it('credits a grant at its effectiveAt and not before', async () => {
    const c = await make()
    await grantDueIn(c, 'soon', 40n, 2_000)
    await grantDueIn(c, 'later', 60n, 4_000)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'early' }), 0n)
    ).toBeNull()
    await c.advance(2_500)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(50n, { idempotencyKey: 'too-much' }), 0n)
    ).toBeNull()
    expect(
      await c.store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'first' }), 0n)
    ).not.toBeNull()
    await c.advance(2_000)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(60n, { idempotencyKey: 'second' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(0n)
  })

  /** A grant stamped a moment ahead of the store's clock is spendable once that clock reaches it, not never. */
  it('makes a grant that is a moment ahead of the store clock spendable once the clock reaches it', async () => {
    const c = await make()
    await grantDueIn(c, 'ahead', 100n, 1_500)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'now' }), 0n)
    ).toBeNull()
    await c.advance(2_000)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'then' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(90n)
  })

  /** A grant that is due when it is appended is credited then, once, and needs no later activation. */
  it('credits a grant that is due at append once, without an activation entry', async () => {
    const c = await make()
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'due', amountNanoUsd: 100n }))
    await c.store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    await c.store.conditionalDebit(ref, debitEntry(20n, { idempotencyKey: 'd2' }), 0n)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(50n)
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(0)
  })
}
