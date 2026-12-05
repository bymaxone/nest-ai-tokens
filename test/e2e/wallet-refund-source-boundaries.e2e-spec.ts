/**
 * @fileoverview E2E for the tenant boundary of every lookup of the refund to its source and for the room a debit has left, against real PostgreSQL: a second wallet, a second debit or a second entry kind tells each wallet, type and sign predicate of its statements apart. The statements live in `wallet-writes.ts`, which the unit and Stryker gates do not run.
 * @layer test
 */

import { debitEntry, grantEntry } from '../contracts/wallet-store.contract'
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
  debited
} from './wallet-refund-source-boundaries.kit'

useBoundaryFixture()

describe('refund to source: the tenant boundary of every lookup', () => {
  /** A foreign wallet holding the sweep's key for this wallet's grant must not make the grant look swept: it is not expired, so no expiry is written. */
  it('does not read another wallet’s entry as the sweep of this wallet’s grant', async () => {
    const a = freshRef()
    const b = freshRef()
    const { grant, debit } = await debited(a, 100n, 'u-1')
    await pg.store.appendEntry(b, grantEntry({ idempotencyKey: 'seed' }))
    const walletB = defined(await pg.store.getWallet(b)).id
    await rawEntry(walletB, {
      id: 'foreign-expiry',
      type: 'adjustment',
      amount: 0n,
      key: `expiry:${grant.id}`
    })
    const refund = await pg.store.refundToSource(a, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(await allocationsOf(refund.id)).toEqual({ [grant.id]: -100n })
    const kinds = (await pg.store.listEntries(a, { limit: 100 })).entries.map((entry) => entry.type)
    expect(kinds).not.toContain('expiry')
    expect(await pg.store.balanceAt(a, new Date())).toBe(100n)
  })

  /** A debit named by id is a debit of this wallet only: a grant, or a negative adjustment, of the same wallet is not one. */
  it('refuses an entry that is not a debit, naming why', async () => {
    const ref = freshRef()
    const { grant } = await debited(ref, 40n, 'u-1', 100n)
    const adjustment = await pg.store.appendEntry(ref, {
      ...grantEntry({ idempotencyKey: 'neg' }),
      type: 'adjustment',
      amountNanoUsd: -50n
    })
    for (const id of [grant.id, adjustment.id]) {
      const body = await bodyOf(
        pg.store.refundToSource(ref, {
          entry: refundOf(10n, `r-${id}`, 'u-1'),
          debitEntryId: id,
          now: new Date()
        })
      )
      expect(body).toContain(REFUSED)
      expect(body).toContain('the debit to restore is not a debit of this wallet')
    }
  })

  /** A debit of another wallet with the same id is not this wallet's debit. */
  it('refuses a debit id of another wallet', async () => {
    const a = freshRef()
    const b = freshRef()
    await debited(a, 100n, 'u-1')
    const other = await debited(b, 100n, 'u-1')
    const body = await bodyOf(
      pg.store.refundToSource(a, {
        entry: refundOf(10n, 'r1', 'u-1'),
        debitEntryId: other.debit.id,
        now: new Date()
      })
    )
    expect(body).toContain('the debit to restore is not a debit of this wallet')
  })

  /** Another wallet's debit with the same usage id does not make this wallet's debit ambiguous. */
  it('names the one debit of this wallet by usage id when another wallet has one too', async () => {
    const a = freshRef()
    const b = freshRef()
    const mine = await debited(a, 100n, 'shared')
    await debited(b, 100n, 'shared')
    const refund = await pg.store.refundToSource(a, {
      entry: refundOf(100n, 'r1', 'shared'),
      now: new Date()
    })
    expect(refund.refundsEntryId).toBe(mine.debit.id)
  })

  /** Neither an id nor a usage id: refused, and the reason says so rather than that no debit matched. */
  it('refuses a refund that names no debit by either handle', async () => {
    const ref = freshRef()
    await debited(ref, 100n, 'u-1')
    const body = await bodyOf(
      pg.store.refundToSource(ref, { entry: refundOf(10n, 'r1'), now: new Date() })
    )
    expect(body).toContain(REFUSED)
    expect(body).toContain('a source refund names a debit by id or by usageRecordId')
  })

  /** An unlinked refund of another wallet that carries the same usage id does not eat into this debit's room. */
  it('does not count another wallet’s unlinked refund against this debit', async () => {
    const a = freshRef()
    const b = freshRef()
    const { debit } = await debited(a, 100n, 'shared')
    await pg.store.appendEntry(b, grantEntry({ idempotencyKey: 'seed', amountNanoUsd: 100n }))
    await pg.store.appendEntry(b, refundOf(40n, 'plain', 'shared'))
    const refund = await pg.store.refundToSource(a, {
      entry: refundOf(100n, 'r1', 'shared'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(refund.amountNanoUsd).toBe(100n)
  })
})

describe('refund to source: the room a debit has left', () => {
  /** A credit that is linked to the debit but is not a refund is not a refund's room. */
  it('counts only refunds among the entries linked to the debit', async () => {
    const ref = freshRef()
    const { walletId, debit } = await debited(ref, 100n, 'u-1')
    await rawEntry(walletId, {
      id: 'linked-adjustment',
      type: 'adjustment',
      amount: 30n,
      key: 'linked-adjustment',
      refundsEntryId: debit.id
    })
    const refund = await pg.store.refundToSource(ref, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(refund.amountNanoUsd).toBe(100n)
  })

  /** A refund linked to another debit of the wallet does not take this debit's room. */
  it('counts only the refunds linked to this debit, not those of another debit', async () => {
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
        debitEntry(100n, { idempotencyKey: 'd2', usageRecordId: 'u-2' }),
        0n
      )
    )
    await pg.store.refundToSource(ref, {
      entry: refundOf(60n, 'r2', 'u-2'),
      debitEntryId: d2.id,
      now: new Date()
    })
    const refund = await pg.store.refundToSource(ref, {
      entry: refundOf(100n, 'r1', 'u-1'),
      debitEntryId: d1.id,
      now: new Date()
    })
    expect(refund.amountNanoUsd).toBe(100n)
  })

  /** A refund of the other debit that burned the same grant is not what was restored to this debit's share of it. */
  it('restores a debit’s share of a grant by the refunds linked to it, not by every refund that touched the grant', async () => {
    const ref = freshRef()
    const grant = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 200n, expiresAt: FUTURE })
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
        debitEntry(100n, { idempotencyKey: 'd2', usageRecordId: 'u-2' }),
        0n
      )
    )
    const other = await pg.store.refundToSource(ref, {
      entry: refundOf(60n, 'r2', 'u-2'),
      debitEntryId: d2.id,
      now: new Date()
    })
    const mine = await pg.store.refundToSource(ref, {
      entry: refundOf(40n, 'r1', 'u-1'),
      debitEntryId: d1.id,
      now: new Date()
    })
    expect(await allocationsOf(other.id)).toEqual({ [grant.id]: -60n })
    expect(await allocationsOf(mine.id)).toEqual({ [grant.id]: -40n })
  })

  /**
   * A debit of 100 with an unlinked +20 activation adjustment, a +30 adjustment, a -30 adjustment and a 0 adjustment of its usage id: only the +30 takes
   * room, so 70 is the most a refund can restore.
   */
  it('counts only the positive, non-activation adjustments of the usage id', async () => {
    const ref = freshRef()
    const { walletId, debit } = await debited(ref, 100n, 'u-1')
    await rawEntry(walletId, {
      id: 'activation',
      type: 'adjustment',
      amount: 20n,
      key: 'activate:some-grant',
      usage: 'u-1'
    })
    await rawEntry(walletId, {
      id: 'positive',
      type: 'adjustment',
      amount: 30n,
      key: 'positive',
      usage: 'u-1'
    })
    await rawEntry(walletId, {
      id: 'negative',
      type: 'adjustment',
      amount: -30n,
      key: 'negative',
      usage: 'u-1'
    })
    await rawEntry(walletId, {
      id: 'zero',
      type: 'adjustment',
      amount: 0n,
      key: 'zero',
      usage: 'u-1'
    })
    const over = await bodyOf(
      pg.store.refundToSource(ref, {
        entry: refundOf(71n, 'over', 'u-1'),
        debitEntryId: debit.id,
        now: new Date()
      })
    )
    expect(over).toContain('the refund is above what the debit has left to restore')
    const exact = await pg.store.refundToSource(ref, {
      entry: refundOf(70n, 'exact', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(exact.amountNanoUsd).toBe(70n)
  })

  /** Nothing and less than nothing are refused as a refund of the source, not left to the split to throw. */
  it('refuses a refund of zero and of a negative amount as a typed refusal', async () => {
    const ref = freshRef()
    const { debit } = await debited(ref, 100n, 'u-1')
    for (const amount of [0n, -5n]) {
      const body = await bodyOf(
        pg.store.refundToSource(ref, {
          entry: refundOf(amount, `r${String(amount)}`, 'u-1'),
          debitEntryId: debit.id,
          now: new Date()
        })
      )
      expect(body).toContain(REFUSED)
      expect(body).toContain('the refund is above what the debit has left to restore')
    }
  })
})
