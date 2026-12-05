/**
 * @fileoverview Activation and expiry cases of the wallet-store contract: late-credited grants, reserved key
 * namespaces, and the sweep of expired grants.
 * @layer test
 */

import {
  bindEntriesWithKey,
  bindGrantDueIn,
  debitEntry,
  grantEntry,
  type WalletKit
} from './wallet-store.contract.kit'

/** Contract cases, registered by the runner above. */
function walletStoreCases5a(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  /** A grant credited late expires like any other: one expiry entry, and its remainder leaves the balance. */
  it('expires a grant that was credited late', async () => {
    const c = await make()
    const now = await c.now()
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'brief',
        amountNanoUsd: 100n,
        effectiveAt: new Date(now.getTime() + 1_500),
        expiresAt: new Date(now.getTime() + 4_500)
      })
    )
    await c.advance(2_000)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(30n, { idempotencyKey: 'in-window' }), 0n)
    ).not.toBeNull()
    await c.advance(3_000)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'after-expiry' }), 0n)
    ).toBeNull()
    const expiries = await entriesWithKey(c.store, 'expiry', 'expiry:')
    expect(expiries).toHaveLength(1)
    expect(expiries[0]?.amountNanoUsd).toBe(-70n)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(0n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases5b(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  /** A grant that lapses before it ever became due is never credited, so nothing is activated or expired for it. */
  it('never credits a grant that expired before it was due to be used', async () => {
    const c = await make()
    const now = await c.now()
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'missed',
        amountNanoUsd: 100n,
        effectiveAt: new Date(now.getTime() + 1_000),
        expiresAt: new Date(now.getTime() + 1_500)
      })
    )
    await c.advance(2_500)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'late' }), 0n)
    ).toBeNull()
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(0)
    expect(await entriesWithKey(c.store, 'expiry', 'expiry:')).toHaveLength(0)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(0n)
  })

  /** A grant stored with `effectiveAt` equal to its `expiresAt`, which is what the service writes for one already lapsed on its clock, is never credited, before or after that instant. */
  it('never credits a grant whose effectiveAt is its expiresAt', async () => {
    const c = await make()
    const at = new Date((await c.now()).getTime() + 1_500)
    const entry = await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'lapsed', amountNanoUsd: 100n, effectiveAt: at, expiresAt: at })
    )
    expect(entry.balanceAfterNanoUsd).toBe(0n)
    await c.advance(2_500)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'late' }), 0n)
    ).toBeNull()
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(0)
    expect(await entriesWithKey(c.store, 'expiry', 'expiry:')).toHaveLength(0)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(0n)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases5(kit: WalletKit): void {
  walletStoreCases5a(kit)
  walletStoreCases5b(kit)
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases6(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  const grantDueIn = bindGrantDueIn(kit)
  /** A due grant that nothing has credited yet is credited exactly once, however many debits race for it. */
  it('credits a due grant exactly once when debits race', async () => {
    const c = await make()
    await grantDueIn(c, 'due-later', 100n, 1_500)
    await c.advance(2_000)
    const [a, b] = await Promise.all([
      c.store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'r-a' }), 0n),
      c.store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'r-b' }), 0n)
    ])
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(1)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(20n)
  })

  /** After activation the two ways of computing a balance agree: the debit path and `reconcile`. */
  it('agrees with reconcile after the debit path has credited a late grant', async () => {
    const c = await make()
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'base', amountNanoUsd: 50n }))
    await grantDueIn(c, 'late', 100n, 1_500)
    await c.advance(2_000)
    await c.store.conditionalDebit(ref, debitEntry(70n, { idempotencyKey: 'spend' }), 0n)
    const lazy = (await c.store.getWallet(ref))?.balanceNanoUsd
    const reconciled = await c.store.reconcile(ref)
    expect(lazy).toBe(80n)
    expect(reconciled.balanceNanoUsd).toBe(80n)
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(1)
  })

  /** Reconcile on its own credits a due grant the same way, once, and a later debit does not credit it again. */
  it('credits a due grant once whether reconcile or a debit gets there first', async () => {
    const c = await make()
    await grantDueIn(c, 'late', 100n, 1_500)
    await c.advance(2_000)
    expect((await c.store.reconcile(ref)).balanceNanoUsd).toBe(100n)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(25n, { idempotencyKey: 'after' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(75n)
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(1)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases7a(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  const grantDueIn = bindGrantDueIn(kit)
  /**
   * A stored balance written by an earlier reconcile can already count a grant that is credited late. The
   * debit that credits it must leave the balance at the sum of the entries, not add the grant a second time.
   */
  it('does not credit a grant twice when the stored balance already counts it', async () => {
    const c = await make()
    await grantDueIn(c, 'late', 100n, 1_500)
    await c.advance(2_000)
    await c.skew(ref, 100n)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'once' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(90n)
    expect(await entriesWithKey(c.store, 'adjustment', 'activate:')).toHaveLength(1)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases7b(kit: WalletKit): void {
  const { ref, make } = kit
  const grantDueIn = bindGrantDueIn(kit)
  /** A stored balance that has drifted to some other value is re-derived from the ledger by the next activation. */
  it('corrects a drifted stored balance when a grant is credited', async () => {
    const c = await make()
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'base', amountNanoUsd: 50n }))
    await grantDueIn(c, 'late', 100n, 1_500)
    await c.advance(2_000)
    await c.skew(ref, 12_345n)
    expect(
      await c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'repair' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(140n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases7c(kit: WalletKit): void {
  const { ref, make } = kit
  /** The key `activate:<grantId>` belongs to the store: a caller's entry cannot use it, as a refund or as a debit. */
  it('rejects a caller entry whose key is in the activation namespace', async () => {
    const c = await make()
    const grant = await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 100n })
    )
    const reserved = { response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } } }

    await expect(
      c.store.appendEntry(ref, {
        ...debitEntry(1n, { idempotencyKey: `activate:${grant.id}` }),
        type: 'refund',
        amountNanoUsd: 1n
      })
    ).rejects.toMatchObject(reserved)
    await expect(
      c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: `activate:${grant.id}` }), 0n)
    ).rejects.toMatchObject(reserved)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(100n)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases7(kit: WalletKit): void {
  walletStoreCases7a(kit)
  walletStoreCases7b(kit)
  walletStoreCases7c(kit)
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases8(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  /** The key `expiry:<grantId>` belongs to the store as well: a caller's entry cannot take it, so an expired grant always leaves the balance. */
  it('rejects a caller entry whose key is in the expiry namespace', async () => {
    const c = await make()
    const grant = await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 100n })
    )
    const reserved = { response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } } }

    await expect(
      c.store.appendEntry(ref, {
        ...debitEntry(1n, { idempotencyKey: `expiry:${grant.id}` }),
        type: 'refund',
        amountNanoUsd: 1n
      })
    ).rejects.toMatchObject(reserved)
    await expect(
      c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: `expiry:${grant.id}` }), 0n)
    ).rejects.toMatchObject(reserved)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(100n)
  })

  /** A caller that tried the activation key of a scheduled grant does not stop the store from crediting it. */
  it('still credits a scheduled grant after a caller tried its activation key', async () => {
    const c = await make()
    const at = new Date((await c.now()).getTime() + 1_500)
    const scheduled = await c.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'sched', amountNanoUsd: 100n, effectiveAt: at })
    )
    await expect(
      c.store.appendEntry(ref, {
        ...debitEntry(1n, { idempotencyKey: `activate:${scheduled.id}` }),
        type: 'refund',
        amountNanoUsd: 1n
      })
    ).rejects.toBeDefined()
    await c.advance(2_000)

    expect(
      await c.store.conditionalDebit(ref, debitEntry(1n, { idempotencyKey: 'after' }), 0n)
    ).not.toBeNull()
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(99n)
    const markers = await entriesWithKey(c.store, 'adjustment', 'activate:')
    expect(markers.map((m) => m.reason)).toEqual(['grant activated'])
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases9a(kit: WalletKit): void {
  const { ref, make } = kit
  /** A due grant that is not credited yet is not open; once a debit credits it, it burns in order with an exact trail. */
  it('burns a late-credited grant in order and keeps the allocation trail exact', async () => {
    const c = await make()
    const now = await c.now()
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'soon',
        amountNanoUsd: 30n,
        expiresAt: new Date(now.getTime() + 3_600_000)
      })
    )
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'late',
        amountNanoUsd: 30n,
        effectiveAt: new Date(now.getTime() + 1_500),
        expiresAt: new Date(now.getTime() + 7_200_000)
      })
    )
    await c.advance(2_000)
    expect((await c.store.openGrants(ref, 'expiry')).map((g) => g.idempotencyKey)).toEqual(['soon'])
    const debit = await c.store.conditionalDebit(
      ref,
      debitEntry(40n, { idempotencyKey: 'span' }),
      0n
    )
    expect(debit).not.toBeNull()
    const open = await c.store.openGrants(ref, 'expiry')
    expect(open.map((g) => [g.idempotencyKey, g.remainingNanoUsd])).toEqual([['late', 20n]])
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(20n)
  })
}

/** Contract cases, registered by the runner above. */
function walletStoreCases9b(kit: WalletKit): void {
  const { ref, make } = kit
  const entriesWithKey = bindEntriesWithKey(kit)
  /** Two debits sweeping the same expired grant at once both succeed and write its expiry entry once. */
  it('sweeps an expired grant once when debits race', async () => {
    const c = await make()
    const now = await c.now()
    await c.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'old',
        amountNanoUsd: 60n,
        effectiveAt: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 1_500)
      })
    )
    await c.store.appendEntry(ref, grantEntry({ idempotencyKey: 'fresh', amountNanoUsd: 100n }))
    await c.advance(2_000)
    const [a, b] = await Promise.all([
      c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 's-a' }), 0n),
      c.store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 's-b' }), 0n)
    ])
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(await entriesWithKey(c.store, 'expiry', 'expiry:')).toHaveLength(1)
    expect((await c.store.getWallet(ref))?.balanceNanoUsd).toBe(80n)
  })
}

/** Contract cases, registered by the runner above. */
export function walletStoreCases9(kit: WalletKit): void {
  walletStoreCases9a(kit)
  walletStoreCases9b(kit)
}
