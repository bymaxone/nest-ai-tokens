/**
 * @fileoverview E2E for the replay and wallet resolution of the refund to its source, and for the clock, sequence, lock and burn order of the wallet statements it shares, against real PostgreSQL. The statements live in `wallet-writes.ts`, which the unit and Stryker gates do not run.
 * @layer test
 */

import type { WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import { debitEntry, grantEntry } from '../contracts/wallet-store.contract'
import { PrismaAiTokensStore } from '../../src/prisma'
import { defined } from '../fakes/defined'
import {
  pg,
  useBoundaryFixture,
  FUTURE,
  REFUSED,
  freshRef,
  refundOf,
  bodyOf,
  allocationsOf,
  rawEntry,
  debited,
  balanceColumn
} from './wallet-refund-source-boundaries.kit'

useBoundaryFixture()

describe('refund to source: replay and wallet resolution', () => {
  /** A key another wallet holds is not a replay in this wallet. */
  it('does not read another wallet’s entry with the same key as a replay (I-rs-3)', async () => {
    const a = freshRef()
    const b = freshRef()
    await debited(a, 100n, 'u-1')
    const other = await debited(b, 100n, 'u-1')
    await pg.store.refundToSource(b, {
      entry: refundOf(50n, 'same-key', 'u-1'),
      debitEntryId: other.debit.id,
      now: new Date()
    })
    const refund = await pg.store.refundToSource(a, {
      entry: refundOf(50n, 'same-key', 'u-1'),
      now: new Date()
    })
    expect(refund.walletId).not.toBe(other.walletId)
  })

  /** A replay names the debit it restored: the same key with the same fields against another debit is a conflict, against the same one it is the stored refund. */
  it('replays a refund only against the debit it restored (I-rs-6, I-rs-8)', async () => {
    const ref = freshRef()
    await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 300n, expiresAt: FUTURE })
    )
    const d1 = defined(
      await pg.store.conditionalDebit(
        ref,
        debitEntry(100n, { idempotencyKey: 'd1', usageRecordId: 'u-1' }),
        0n
      )
    )
    const d2 = defined(
      await pg.store.conditionalDebit(
        ref,
        debitEntry(100n, { idempotencyKey: 'd2', usageRecordId: 'u-1' }),
        0n
      )
    )
    const first = await pg.store.refundToSource(ref, {
      entry: refundOf(10n, 'r1', 'u-1'),
      debitEntryId: d1.id,
      now: new Date()
    })
    const again = await pg.store.refundToSource(ref, {
      entry: refundOf(10n, 'r1', 'u-1'),
      debitEntryId: d1.id,
      now: new Date()
    })
    expect(again.id).toBe(first.id)
    const other = await pg.store
      .refundToSource(ref, {
        entry: refundOf(10n, 'r1', 'u-1'),
        debitEntryId: d2.id,
        now: new Date()
      })
      .then(
        () => 'resolved',
        (error: unknown) =>
          (error as { isAiTokensLedgerConflict?: boolean }).isAiTokensLedgerConflict
      )
    expect(other).toBe(true)
  })

  /** Two wallets of one tenant and owner id, of different owner types, are two wallets. */
  it('resolves the wallet by its owner type as well', async () => {
    const team: WalletRef = { tenantId: 'shared-tenant', ownerType: 'team', ownerId: 'x' }
    const user: WalletRef = { tenantId: 'shared-tenant', ownerType: 'user', ownerId: 'x' }
    await pg.store.appendEntry(team, grantEntry({ idempotencyKey: 'g', amountNanoUsd: 10n }))
    const { debit } = await debited(user, 100n, 'u-1')
    const refund = await pg.store.refundToSource(user, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(refund.walletId).toBe(debit.walletId)
  })

  /** Only a grant or a positive adjustment brings a wallet into being; a debit or a negative adjustment on a ref with no wallet is refused and leaves none behind. */
  it('creates no wallet for an entry that can only spend', async () => {
    for (const entry of [
      debitEntry(5n, { idempotencyKey: 'd' }),
      grantEntry({ idempotencyKey: 'a', type: 'adjustment', amountNanoUsd: -5n })
    ]) {
      const ref = freshRef()
      await expect(pg.store.appendEntry(ref, entry)).rejects.toThrow()
      expect(await pg.store.getWallet(ref)).toBeNull()
    }
  })

  /** A ref with no wallet has no debit to restore: the refund is refused as a missing wallet, not as a crash, and balances read zero. */
  it('refuses a refund on a ref with no wallet as a missing wallet, and reads zero balances there (I-rs-1, I-ba-1, I-bb-1)', async () => {
    const ref = freshRef()
    await expect(
      pg.store.refundToSource(ref, {
        entry: refundOf(1n, 'r1', 'u-1'),
        debitEntryId: 'nope',
        now: new Date()
      })
    ).rejects.toMatchObject({ isWalletMissing: true })
    const asOf = new Date('2030-01-01T00:00:00.000Z')
    expect(await pg.store.balanceAt(ref, asOf)).toBe(0n)
    expect(await pg.store.balanceBreakdown(ref, asOf)).toEqual({
      asOf,
      nanoUsd: 0n,
      unallocatedNanoUsd: 0n,
      buckets: []
    })
  })

  /** A refund of another wallet that names this wallet's debit is not a refund of this wallet. */
  it('counts only this wallet’s refunds among those linked to the debit', async () => {
    const a = freshRef()
    const b = freshRef()
    const { debit } = await debited(a, 100n, 'u-1')
    await pg.store.appendEntry(b, grantEntry({ idempotencyKey: 'seed' }))
    await rawEntry(defined(await pg.store.getWallet(b)).id, {
      id: 'foreign-refund',
      type: 'refund',
      amount: 30n,
      key: 'foreign-refund',
      refundsEntryId: debit.id
    })
    const refund = await pg.store.refundToSource(a, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(refund.amountNanoUsd).toBe(100n)
  })
})

describe('wallet statements: the clock, the sequence and the lock', () => {
  /** Two first writes to one new wallet race on its creation; a trigger holds the first insert so both have looked and found nothing. */
  it('lets two first writes to a new wallet both land on the one wallet', async () => {
    const ref = freshRef()
    await pg.prisma.$executeRawUnsafe(
      `CREATE FUNCTION slow_wallet_insert() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$ LANGUAGE plpgsql`
    )
    await pg.prisma.$executeRawUnsafe(
      `CREATE TRIGGER slow_wallet_insert BEFORE INSERT ON "ai_wallets" FOR EACH ROW EXECUTE FUNCTION slow_wallet_insert()`
    )
    try {
      const [x, y] = await Promise.all([
        pg.store.appendEntry(ref, grantEntry({ idempotencyKey: 'a' })),
        pg.storeB.appendEntry(ref, grantEntry({ idempotencyKey: 'b' }))
      ])
      expect(x.walletId).toBe(y.walletId)
    } finally {
      await pg.prisma.$executeRawUnsafe(`DROP TRIGGER slow_wallet_insert ON "ai_wallets"`)
    }
  })

  /** The system entries a refund writes take the sequence one step at a time, so the order stays gapless. */
  it('keeps the order gapless across the expiry a refund writes', async () => {
    const ref = freshRef()
    await pg.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'g',
        amountNanoUsd: 100n,
        expiresAt: new Date(Date.now() + 3_600_000)
      })
    )
    const debit = defined(
      await pg.store.conditionalDebit(
        ref,
        debitEntry(100n, { idempotencyKey: 'd', usageRecordId: 'u-1' }),
        0n
      )
    )
    await pg.store.refundToSource(ref, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date(Date.now() + 7_200_000)
    })
    const seqs = (await pg.store.listEntries(ref, { limit: 100 })).entries.map((entry) => entry.seq)
    expect(seqs).toEqual([1n, 2n, 3n, 4n])
  })

  /** A grant that expires exactly at the clock is swept at it, and is not credited at it. */
  it('sweeps a credited grant at the instant it expires', async () => {
    const ref = freshRef()
    const expiresAt = new Date(Date.now() + 3_600_000)
    await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 100n, expiresAt })
    )
    await pg.store.reconcile(ref, expiresAt)
    const kinds = (await pg.store.listEntries(ref, { limit: 100 })).entries.map(
      (entry) => entry.type
    )
    expect(kinds).toEqual(['grant', 'expiry'])
  })

  it('does not credit a grant at the instant it expires', async () => {
    const ref = freshRef()
    const expiresAt = new Date(Date.now() + 7_200_000)
    await pg.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'g',
        amountNanoUsd: 100n,
        effectiveAt: new Date(Date.now() + 3_600_000),
        expiresAt
      })
    )
    await pg.store.reconcile(ref, expiresAt)
    const kinds = (await pg.store.listEntries(ref, { limit: 100 })).entries.map(
      (entry) => entry.type
    )
    expect(kinds).toEqual(['grant'])
  })

  /** With nothing due, an activation pass leaves the stored balance alone, whatever it holds. */
  it('leaves the stored balance as it is when no grant is due', async () => {
    const ref = freshRef()
    const grant = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 100n })
    )
    await pg.prisma.$executeRawUnsafe(
      `UPDATE "ai_wallets" SET "balanceNanoUsd" = 130 WHERE "id" = '${grant.walletId}'`
    )
    expect(
      await pg.store.conditionalDebit(ref, debitEntry(200n, { idempotencyKey: 'd' }), 0n)
    ).toBeNull()
    expect(await balanceColumn(grant.walletId)).toBe(130n)
  })
})

describe('wallet debit: the burn order and the clock the store is handed', () => {
  /** A store opened with the priority order burns the lower priority first, though the other grant expires sooner. */
  it('burns in the order the store was opened with (I-cd-2)', async () => {
    const ref = freshRef()
    const store = new PrismaAiTokensStore(pg.prisma, { burnOrder: 'priority' })
    const lowPriority = await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'p0',
        amountNanoUsd: 100n,
        priority: 0,
        expiresAt: new Date('2099-06-01T00:00:00.000Z')
      })
    )
    await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'p9',
        amountNanoUsd: 100n,
        priority: 9,
        expiresAt: new Date('2099-01-01T00:00:00.000Z')
      })
    )
    const debit = defined(
      await store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'd' }), 0n)
    )
    expect(await allocationsOf(debit.id)).toEqual({ [lowPriority.id]: 10n })
  })

  /** The buckets of a balance breakdown come in the order the store burns, and the breakdown says the instant it was read at. */
  it('lists the buckets in the store’s burn order and carries the instant asked about (I-bb-16, I-bb-17)', async () => {
    const ref = freshRef()
    const store = new PrismaAiTokensStore(pg.prisma, { burnOrder: 'priority' })
    const lowPriority = await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'p0',
        amountNanoUsd: 100n,
        priority: 0,
        expiresAt: new Date('2099-06-01T00:00:00.000Z')
      })
    )
    const highPriority = await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'p9',
        amountNanoUsd: 100n,
        priority: 9,
        expiresAt: new Date('2099-01-01T00:00:00.000Z')
      })
    )
    const asOf = new Date('2030-01-01T00:00:00.000Z')
    const breakdown = await store.balanceBreakdown(ref, asOf)
    expect(breakdown.buckets.map((bucket) => bucket.grantEntryId)).toEqual([
      lowPriority.id,
      highPriority.id
    ])
    expect(breakdown.asOf).toEqual(asOf)
  })

  /** A refund keyed in the namespace the library writes its own activation and expiry entries under is refused, not stored. */
  it('refuses a refund keyed in the library’s reserved namespace (I-rs-37)', async () => {
    const ref = freshRef()
    const { debit } = await debited(ref, 10n, 'u-1')
    const body = await bodyOf(
      pg.store.refundToSource(ref, {
        entry: refundOf(5n, 'expiry:forged', 'u-1'),
        debitEntryId: debit.id,
        now: new Date()
      })
    )
    expect(body).toContain(REFUSED)
    expect(
      (await pg.store.listEntries(ref, { limit: 100 })).entries.filter(
        (entry) => entry.type === 'refund'
      )
    ).toEqual([])
  })

  /** A debit judged at a clock before the sooner-expiring grant is effective burns the other grant, the one open at that clock. */
  it('burns the grants open at the clock it is handed (I-cd-5)', async () => {
    const ref = freshRef()
    const hour = 3_600_000
    const open = await pg.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'open',
        amountNanoUsd: 100n,
        effectiveAt: new Date(Date.now() - 3 * hour),
        expiresAt: new Date('2099-06-01T00:00:00.000Z')
      })
    )
    await pg.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'later',
        amountNanoUsd: 100n,
        effectiveAt: new Date(Date.now() - hour),
        expiresAt: new Date('2099-01-01T00:00:00.000Z')
      })
    )
    const debit = defined(
      await pg.store.conditionalDebit(
        ref,
        debitEntry(10n, { idempotencyKey: 'd' }),
        0n,
        new Date(Date.now() - 2 * hour)
      )
    )
    expect(await allocationsOf(debit.id)).toEqual({ [open.id]: 10n })
  })
})
