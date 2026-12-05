/**
 * @fileoverview Listing and ordering cases of the wallet-store contract: `reconcile`, the cross-wallet debit
 * listing, `balanceAfter` chaining and the balance at an instant.
 * @layer test
 */

import type { WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import type { IWalletStore } from '@bymax-one/nest-ai-tokens'
import { runRefundToSourceContract } from './wallet-refund-source.contract'
import { defined, implementing } from '../fakes/defined'
import {
  bindCodeOf,
  bindRefundOf,
  bindRemainingOf,
  debitEntry,
  grantEntry,
  type WalletKit
} from './wallet-store.contract.kit'

/** Seed three wallets (two tenants) with a grant and the debits, a refund and a non-matching key the listing is checked against. */
async function seedPrefixedDebits(
  store: IWalletStore,
  ref: WalletRef,
  other: WalletRef,
  foreign: WalletRef
): Promise<void> {
  for (const wallet of [ref, other, foreign])
    await store.appendEntry(wallet, grantEntry({ idempotencyKey: 'g', amountNanoUsd: 1_000n }))
  await store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'hold:call-1' }), 0n)
  await store.conditionalDebit(other, debitEntry(20n, { idempotencyKey: 'record:call-2' }), 0n)
  await store.conditionalDebit(foreign, debitEntry(30n, { idempotencyKey: 'hold:call-3' }), 0n)
  await store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'capture:call-4' }), 0n)
  await store.appendEntry(ref, {
    ...grantEntry({ idempotencyKey: 'record:not-a-debit', amountNanoUsd: 5n }),
    type: 'refund'
  })
}

/** Assert what the cross-wallet debit listing returns for two prefixes, one prefix and no prefix. */
async function expectPrefixedListing(store: IWalletStore, future: Date): Promise<void> {
  const listed = await implementing(store, 'findDebitsBefore').findDebitsBefore({
    keyPrefixes: ['hold:', 'record:'],
    olderThan: future,
    limit: 50
  })
  expect(
    listed
      .map(({ ref: wallet, entry }) => [
        wallet.tenantId,
        wallet.ownerId,
        entry.idempotencyKey,
        entry.amountNanoUsd
      ])
      .sort()
  ).toEqual([
    ['wallet-contract', 'u1', 'hold:call-1', -10n],
    ['wallet-contract', 'u2', 'record:call-2', -20n],
    ['wallet-contract-2', 'u1', 'hold:call-3', -30n]
  ])
  expect(listed.every(({ entry }) => entry.type === 'debit')).toBe(true)
  expect(
    (
      await implementing(store, 'findDebitsBefore').findDebitsBefore({
        keyPrefixes: ['hold:'],
        olderThan: future,
        limit: 50
      })
    )
      .map(({ entry }) => entry.idempotencyKey)
      .sort()
  ).toEqual(['hold:call-1', 'hold:call-3'])
  expect(
    await implementing(store, 'findDebitsBefore').findDebitsBefore({
      keyPrefixes: [],
      olderThan: future,
      limit: 50
    })
  ).toEqual([])
}

/** Contract cases, registered by the runner above. */
function walletStoreCases10a(kit: WalletKit): void {
  const { ref, make } = kit
  /** `reconcile` recomputes and repairs a materialized balance skewed out of band. */
  it('reconciles a skewed materialized balance', async () => {
    const { store, skew } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    await store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    await skew(ref, 999_999n)
    const before = await store.getWallet(ref)
    expect(before?.balanceNanoUsd).toBe(999_999n)
    const reconciled = await store.reconcile(ref)
    expect(reconciled.balanceNanoUsd).toBe(70n)
  })
}

/*
 * Invariant: the cross-wallet listing of debits names every debit whose key starts with one of the prefixes, in every
 * wallet of every tenant, with the wallet it belongs to, and nothing else: a credit, a refund and a debit under another
 * key are left out. It is the sweep's only way to find a debit no ledger row stands behind.
 */
function walletStoreCases10b(kit: WalletKit): void {
  const { ref, make } = kit
  it('lists the debits of every wallet whose key has one of the prefixes, with their wallets', async () => {
    const { store, now } = await make()
    const other: WalletRef = { tenantId: 'wallet-contract', ownerType: 'user', ownerId: 'u2' }
    const foreign: WalletRef = { tenantId: 'wallet-contract-2', ownerType: 'user', ownerId: 'u1' }
    await seedPrefixedDebits(store, ref, other, foreign)
    const future = new Date((await now()).getTime() + 3_600_000)
    await expectPrefixedListing(store, future)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases10(kit: WalletKit): void {
  walletStoreCases10a(kit)
  walletStoreCases10b(kit)
}

/** Contract cases, registered by the runner above. */
function walletStoreCases11a(kit: WalletKit): void {
  const { ref, make } = kit
  /** The listing is bounded by the instants, strictly below the upper one and from the lower one on, on the store's own clock. */
  it('lists only the debits created inside the bounds', async () => {
    const c = await make()
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'g', amountNanoUsd: 1_000n }))
    await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'hold:early' }), 0n)
    await c.advance(50)
    const between = await c.now()
    await c.advance(50)
    await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'hold:late' }), 0n)
    const future = new Date((await c.now()).getTime() + 3_600_000)
    const keys = async (query: { olderThan: Date; newerThan?: Date }): Promise<string[]> =>
      (
        await implementing(c.store, 'findDebitsBefore').findDebitsBefore({
          keyPrefixes: ['hold:'],
          limit: 50,
          ...query
        })
      ).map(({ entry }) => entry.idempotencyKey)
    expect(await keys({ olderThan: between })).toEqual(['hold:early'])
    expect(await keys({ olderThan: future, newerThan: between })).toEqual(['hold:late'])
    expect((await keys({ olderThan: future })).sort()).toEqual(['hold:early', 'hold:late'])
    expect(await keys({ olderThan: new Date(0) })).toEqual([])
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases11b(kit: WalletKit): void {
  const { ref, make } = kit
  /** Pages follow one total order and every debit appears once whatever the page size, which is what the sweep's cursor relies on. */
  it.each([1, 2, 5])(
    'pages the debits in order, every one once, with a page of %i',
    async (limit) => {
      const { store, now } = await make()
      await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g', amountNanoUsd: 10_000n }))
      for (const key of ['hold:c', 'record:a', 'hold:b', 'record:e', 'hold:d'])
        await store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: key }), 0n)
      const future = new Date((await now()).getTime() + 3_600_000)
      const seen: string[] = []
      let after: { createdAt: Date; id: string } | undefined
      for (let round = 0; round < 10; round++) {
        const page = await implementing(store, 'findDebitsBefore').findDebitsBefore({
          keyPrefixes: ['hold:', 'record:'],
          olderThan: future,
          limit,
          ...(after === undefined ? {} : { after })
        })
        if (page.length === 0) break
        expect(page.length).toBeLessThanOrEqual(limit)
        seen.push(...page.map(({ entry }) => entry.idempotencyKey))
        const last = defined(page[page.length - 1]).entry
        after = { createdAt: last.createdAt, id: last.id }
      }
      expect([...seen].sort()).toEqual(['hold:b', 'hold:c', 'hold:d', 'record:a', 'record:e'])
      expect(new Set(seen).size).toBe(5)
    }
  )
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases11(kit: WalletKit): void {
  const { ref, make } = kit
  const codeOf = bindCodeOf(kit)
  const refundOf = bindRefundOf(kit)
  const remainingOf = bindRemainingOf(kit)
  walletStoreCases11a(kit)
  walletStoreCases11b(kit)
  runRefundToSourceContract({ ref, make, codeOf, refundOf, remainingOf })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases12a(kit: WalletKit): void {
  const { ref, make } = kit
  const refundOf = bindRefundOf(kit)
  /** Every entry carries the balance right after it and a strictly increasing sequence; the last equals the wallet. */
  it('chains balanceAfter in sequence order and ends on the wallet balance', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    await store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'd1' }), 0n)
    await store.appendEntry(ref, refundOf(10n, { idempotencyKey: 'r1' }))
    await store.appendEntry(ref, {
      ...grantEntry({ idempotencyKey: 'adj' }),
      type: 'adjustment',
      amountNanoUsd: -5n
    })
    const entries = (await store.listEntries(ref)).entries
    expect(entries.map((entry) => entry.balanceAfterNanoUsd)).toEqual([100n, 70n, 80n, 75n])
    const seqs = entries.map((entry) => defined(entry.seq))
    expect(seqs.every((seq, index) => index === 0 || seq > defined(seqs[index - 1]))).toBe(true)
    expect(defined(entries[entries.length - 1]).balanceAfterNanoUsd).toBe(
      (await store.getWallet(ref))?.balanceNanoUsd
    )
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases12b(kit: WalletKit): void {
  const { ref, make } = kit
  const refundOf = bindRefundOf(kit)
  /** `desc` is the exact reverse of `asc`, and a page of it is a page of that reverse. */
  it('lists in the exact reverse order for desc', async () => {
    const { store } = await make()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    for (const key of ['a', 'b', 'c'])
      await store.appendEntry(ref, refundOf(1n, { idempotencyKey: key }))
    const asc = (await store.listEntries(ref, { order: 'asc' })).entries.map((entry) => entry.id)
    const desc = (await store.listEntries(ref, { order: 'desc' })).entries.map((entry) => entry.id)
    expect(desc).toEqual([...asc].reverse())
    expect(
      (await store.listEntries(ref, { order: 'desc', limit: 2 })).entries.map((entry) => entry.id)
    ).toEqual(desc.slice(0, 2))
    expect((await store.listEntries(ref)).entries.map((entry) => entry.id)).toEqual(asc)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases12c(kit: WalletKit): void {
  const { ref, make } = kit
  /** A sweep's expiry entry carries the balance the sweep leaves, and the wallet ends on it. */
  it('writes the balance the sweep leaves on its expiry entry', async () => {
    const c = await make()
    const soon = new Date((await c.now()).getTime() + 200)
    await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'brief', amountNanoUsd: 100n, expiresAt: soon })
    )
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'lasting', amountNanoUsd: 50n }))
    await c.advance(400)
    await c.store.reconcile(ref)
    const entries = (await c.store.listEntries(ref)).entries
    expect(entries.map((entry) => [entry.type, entry.balanceAfterNanoUsd])).toEqual([
      ['grant', 100n],
      ['grant', 150n],
      ['expiry', 50n]
    ])
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(50n)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases12(kit: WalletKit): void {
  walletStoreCases12a(kit)
  walletStoreCases12b(kit)
  walletStoreCases12c(kit)
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases13(kit: WalletKit): void {
  const { ref, make } = kit
  /** Activating several due grants: each activation entry carries the running balance, and the last equals the wallet. */
  it('writes the running balance on each activation of one debit', async () => {
    const c = await make()
    const soon = new Date((await c.now()).getTime() + 150)
    for (const [key, amount] of [
      ['f1', 10n],
      ['f2', 20n],
      ['f3', 30n]
    ] as const) {
      await c.store.appendEntry(
        ref,
        grantEntry({ idempotencyKey: key, amountNanoUsd: amount, effectiveAt: soon })
      )
    }
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'now', amountNanoUsd: 100n }))
    await c.advance(300)
    await c.store.conditionalDebit(ref, debitEntry(5n, { idempotencyKey: 'd' }), 0n)
    const entries = (await c.store.listEntries(ref)).entries
    const activations = entries.filter((entry) => entry.idempotencyKey.startsWith('activate:'))
    expect(activations.map((entry) => entry.balanceAfterNanoUsd)).toEqual([110n, 130n, 160n])
    expect(defined(entries[entries.length - 1]).balanceAfterNanoUsd).toBe(
      (await c.store.getWallet(ref))?.balanceNanoUsd
    )
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases14a(kit: WalletKit): void {
  const { ref, make } = kit
  /** The balance a debit at the instant could spend, and the same split by grant: pending out, due in, expired out. */
  it('answers what could be spent, the same by total and by grant', async () => {
    const c = await make()
    const start = await c.now()
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'live', amountNanoUsd: 100n }))
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'later',
        amountNanoUsd: 40n,
        effectiveAt: new Date(start.getTime() + 3_600_000)
      })
    )
    const now = await c.now()
    expect(await implementing(c.store, 'balanceAt').balanceAt(ref, now)).toBe(100n)
    const breakdown = await implementing(c.store, 'balanceBreakdown').balanceBreakdown(ref, now)
    expect(breakdown.nanoUsd).toBe(100n)
    expect(breakdown.buckets.map((bucket) => [bucket.remainingNanoUsd])).toEqual([[100n]])
    expect(breakdown.unallocatedNanoUsd).toBe(0n)
    const overdrawn = await c.store.conditionalDebit(
      ref,
      debitEntry(130n, { idempotencyKey: 'over' }),
      50n
    )
    expect(overdrawn).not.toBeNull()
    const after = await implementing(c.store, 'balanceBreakdown').balanceBreakdown(
      ref,
      await c.now()
    )
    expect(after.nanoUsd).toBe(-30n)
    expect(after.buckets).toEqual([])
    expect(after.unallocatedNanoUsd).toBe(-30n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases14b(kit: WalletKit): void {
  const { ref, make } = kit
  /** A due grant no debit has activated counts, an expired one no sweep has taken does not, and a future instant sees what falls due by then. */
  it('counts a due grant not yet activated, drops an expired one not yet swept, and looks ahead', async () => {
    const c = await make()
    const start = await c.now()
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'brief',
        amountNanoUsd: 30n,
        expiresAt: new Date(start.getTime() + 150)
      })
    )
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'due',
        amountNanoUsd: 100n,
        effectiveAt: new Date(start.getTime() + 150)
      })
    )
    await c.advance(400)
    const now = await c.now()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(30n)
    expect(await implementing(c.store, 'balanceAt').balanceAt(ref, now)).toBe(100n)
    const breakdown = await implementing(c.store, 'balanceBreakdown').balanceBreakdown(ref, now)
    expect(breakdown.nanoUsd).toBe(100n)
    expect(breakdown.buckets.map((bucket) => bucket.remainingNanoUsd)).toEqual([100n])
    expect(breakdown.unallocatedNanoUsd).toBe(0n)
    const hour = 3_600_000
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'later',
        amountNanoUsd: 40n,
        effectiveAt: new Date(now.getTime() + hour)
      })
    )
    expect(await implementing(c.store, 'balanceAt').balanceAt(ref, now)).toBe(100n)
    expect(
      await implementing(c.store, 'balanceAt').balanceAt(ref, new Date(now.getTime() + 2 * hour))
    ).toBe(140n)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases14(kit: WalletKit): void {
  walletStoreCases14a(kit)
  walletStoreCases14b(kit)
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases15(kit: WalletKit): void {
  const { ref, make } = kit
  /** The grants come in burn order, each with its priority, reason and expiry, and a grant with neither reason nor expiry carries neither. */
  it('lists the grants in burn order with their priority, reason and expiry', async () => {
    const c = await make()
    const start = await c.now()
    const hour = 3_600_000
    const at = (hours: number): Date => new Date(start.getTime() + hours * hour)
    const bare = grantEntry({ idempotencyKey: 'bare', amountNanoUsd: 5n, priority: 4 })
    delete bare.reason
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'late',
        amountNanoUsd: 10n,
        priority: 7,
        reason: 'late',
        expiresAt: at(2)
      })
    )
    await c.store.appendEntry(ref, bare)
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'soon',
        amountNanoUsd: 20n,
        priority: 1,
        reason: 'soon',
        expiresAt: at(1)
      })
    )
    const breakdown = await implementing(c.store, 'balanceBreakdown').balanceBreakdown(
      ref,
      await c.now()
    )
    expect(
      breakdown.buckets.map(({ remainingNanoUsd, priority, reason, expiresAt }) => ({
        remainingNanoUsd,
        priority,
        reason,
        expiresAt
      }))
    ).toEqual([
      { remainingNanoUsd: 20n, priority: 1, reason: 'soon', expiresAt: at(1) },
      { remainingNanoUsd: 10n, priority: 7, reason: 'late', expiresAt: at(2) },
      { remainingNanoUsd: 5n, priority: 4, reason: undefined, expiresAt: undefined }
    ])
  })
}
