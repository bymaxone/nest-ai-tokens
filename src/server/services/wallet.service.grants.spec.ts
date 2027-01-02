/**
 * @fileoverview The wallet service: settlement adjustments, grant burn-down, refunds restored to the source grants, and the contract
 * every wallet store keeps, run against the in-memory fake.
 * @layer server
 */

import type { WalletEntry } from '../../shared'
import type { IWalletStore } from '../interfaces'
import { WalletService } from './wallet.service'
import { InMemoryWalletStore, WalletMissingError } from '../../../test/fakes/in-memory-wallet-store'
import { runWalletStoreContract } from '../../../test/contracts/wallet-store.contract'
import {
  OPTIONS,
  REF,
  expectRejectCode,
  makeService
} from '../../../test/fakes/wallet-service-fixtures'

describe('WalletService.settleAdjustment (capture ±delta, §11.2)', () => {
  /** A positive settlement adjustment credits the balance (refund of an over-reservation). */
  it('credits the balance on a positive adjustment', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 1_000n, idempotencyKey: 'g1', reason: 'seed' })
    const entry = await service.settleAdjustment(REF, {
      amountNanoUsd: 500n,
      usageRecordId: 'rec-1',
      idempotencyKey: 'capture:rec-1',
      reason: 'refund'
    })
    expect(entry.type).toBe('adjustment')
    // Kills CE→false and EqualityOperator on the usageRecordId conditional spread:
    expect(entry.usageRecordId).toBe('rec-1')
    expect((await service.getBalance(REF)).nanoUsd).toBe(1_500n)
  })

  /** A negative settlement adjustment debits the balance unconditionally (past zero). */
  it('debits the balance on a negative adjustment without a guard', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 1_000n, idempotencyKey: 'g1', reason: 'seed' })
    await service.settleAdjustment(REF, {
      amountNanoUsd: -2_000n,
      idempotencyKey: 'capture:rec-2',
      reason: 'top-up'
    })
    expect((await service.getBalance(REF)).nanoUsd).toBe(-1_000n)
  })

  /** A zero settlement adjustment is rejected. */
  it('rejects a zero settlement adjustment', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.settleAdjustment(REF, { amountNanoUsd: 0n, idempotencyKey: 'z', reason: 'noop' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })
})

describe('WalletService — grant burn-down (§9.3)', () => {
  /** A clock before every expiry the cases below set, so no grant has lapsed whatever day the suite runs. */
  const CLOCK = new Date('2026-06-01T00:00:00.000Z')

  /** With 'expiry' order, a debit draws from the soonest-expiring grant first. */
  it("allocates soonest-expiring first ('expiry')", async () => {
    const { service, store } = makeService({ burnOrder: 'expiry', now: () => CLOCK })
    await service.grant(REF, {
      amountNanoUsd: 50n,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      idempotencyKey: 'g-late',
      reason: 'a'
    })
    const soon = await service.grant(REF, {
      amountNanoUsd: 50n,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      idempotencyKey: 'g-soon',
      reason: 'b'
    })
    const debit = await service.debit(REF, {
      amountNanoUsd: 30n,
      idempotencyKey: 'd1',
      reason: 'x'
    })
    expect(store.allocationsOf(debit.id)).toEqual([
      { debitEntryId: debit.id, grantEntryId: soon.id, amountNanoUsd: 30n }
    ])
  })

  /** With 'priority' order, the lowest-priority grant is burned first. */
  it("allocates by priority ('priority')", async () => {
    const { service, store } = makeService({ burnOrder: 'priority' })
    const high = await service.grant(REF, {
      amountNanoUsd: 50n,
      priority: 1,
      idempotencyKey: 'g-hi',
      reason: 'a'
    })
    await service.grant(REF, {
      amountNanoUsd: 50n,
      priority: 5,
      idempotencyKey: 'g-lo',
      reason: 'b'
    })
    const debit = await service.debit(REF, {
      amountNanoUsd: 20n,
      idempotencyKey: 'd1',
      reason: 'x'
    })
    expect(store.allocationsOf(debit.id)).toEqual([
      { debitEntryId: debit.id, grantEntryId: high.id, amountNanoUsd: 20n }
    ])
  })

  /** With 'fifo' order, the first-created grant is burned first. */
  it("allocates first-created first ('fifo')", async () => {
    const { service, store } = makeService({ burnOrder: 'fifo' })
    const first = await service.grant(REF, {
      amountNanoUsd: 50n,
      idempotencyKey: 'g-1',
      reason: 'a'
    })
    await service.grant(REF, { amountNanoUsd: 50n, idempotencyKey: 'g-2', reason: 'b' })
    const debit = await service.debit(REF, {
      amountNanoUsd: 20n,
      idempotencyKey: 'd1',
      reason: 'x'
    })
    expect(store.allocationsOf(debit.id)).toEqual([
      { debitEntryId: debit.id, grantEntryId: first.id, amountNanoUsd: 20n }
    ])
  })

  /** A debit spanning two grants creates two allocations summing to the debit. */
  it('splits a debit across two grants', async () => {
    const { service, store } = makeService({ now: () => CLOCK })
    await service.grant(REF, {
      amountNanoUsd: 20n,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      idempotencyKey: 'g-1',
      reason: 'a'
    })
    await service.grant(REF, {
      amountNanoUsd: 20n,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      idempotencyKey: 'g-2',
      reason: 'b'
    })
    const debit = await service.debit(REF, {
      amountNanoUsd: 30n,
      idempotencyKey: 'd1',
      reason: 'x'
    })
    const trail = store.allocationsOf(debit.id)
    expect(trail).toHaveLength(2)
    expect(trail.reduce((sum, a) => sum + a.amountNanoUsd, 0n)).toBe(30n)
  })

  /** An expired grant with a remainder is negated by an exact expiry entry and excluded from allocation. */
  it('writes a lazy expiry entry negating the unspent remainder', async () => {
    let clock = new Date('2026-06-01T00:00:00.000Z')
    const { service, store } = makeService({ now: () => clock })
    const effectiveAt = new Date('2026-05-01T00:00:00.000Z')
    const expiring = await service.grant(REF, {
      amountNanoUsd: 100n,
      effectiveAt,
      expiresAt: new Date('2026-07-01T00:00:00.000Z'),
      idempotencyKey: 'g-exp',
      reason: 'a'
    })
    const fresh = await service.grant(REF, {
      amountNanoUsd: 100n,
      effectiveAt,
      idempotencyKey: 'g-fresh',
      reason: 'b'
    })
    await service.debit(REF, { amountNanoUsd: 30n, idempotencyKey: 'd1', reason: 'x' }) // burns the expiring grant first
    clock = new Date('2026-08-01T00:00:00.000Z')
    const debit = await service.debit(REF, {
      amountNanoUsd: 10n,
      idempotencyKey: 'd2',
      reason: 'y'
    })
    const expiryEntry = store.entriesOf(REF).find((entry) => entry.type === 'expiry')
    expect(expiryEntry?.amountNanoUsd).toBe(-70n)
    expect(store.allocationsOf(debit.id)).toEqual([
      { debitEntryId: debit.id, grantEntryId: fresh.id, amountNanoUsd: 10n }
    ])
    expect(store.allocationsOf(debit.id).some((a) => a.grantEntryId === expiring.id)).toBe(false)
  })

  /** A refund after expiry restores balance without resurrecting the expired grant. */
  it('refund does not resurrect an expired grant', async () => {
    let clock = new Date('2026-06-01T00:00:00.000Z')
    const { service, store } = makeService({ now: () => clock })
    const effectiveAt = new Date('2026-05-01T00:00:00.000Z')
    const expiring = await service.grant(REF, {
      amountNanoUsd: 100n,
      effectiveAt,
      expiresAt: new Date('2026-07-01T00:00:00.000Z'),
      idempotencyKey: 'g-exp',
      reason: 'a'
    })
    await service.grant(REF, {
      amountNanoUsd: 100n,
      effectiveAt,
      idempotencyKey: 'g-fresh',
      reason: 'b'
    })
    clock = new Date('2026-08-01T00:00:00.000Z')
    await service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' }) // sweeps the expired grant
    await service.refund(REF, { amountNanoUsd: 40n, idempotencyKey: 'r1', reason: 'goodwill' })
    const open = await store.openGrants(REF, 'expiry')
    expect(open.some((grant) => grant.id === expiring.id)).toBe(false)
    expect((await service.getBalance(REF)).nanoUsd).toBe(130n) // 100 fresh − 10 debit + 40 refund
  })
})

runWalletStoreContract('in-memory fake', () => {
  // An injected clock stamps every entry's persisted append instant deterministically, so the
  // balance-contribution decision never depends on the wall clock at read time; `advance` moves it.
  let clock = new Date('2026-06-15T00:00:00.000Z')
  const store = new InMemoryWalletStore({ now: () => clock })
  return {
    store,
    skew: (ref, value): Promise<void> => {
      store.forceBalance(ref, value)
      return Promise.resolve()
    },
    now: (): Promise<Date> => Promise.resolve(clock),
    advance: (ms): Promise<void> => {
      clock = new Date(clock.getTime() + ms)
      return Promise.resolve()
    }
  }
})

/** The wallet-missing signal is structurally branded for cross-bundle detection. */
describe('WalletMissingError', () => {
  it('brands the missing-wallet signal', () => {
    expect(new WalletMissingError().isWalletMissing).toBe(true)
  })
})

describe('WalletService.refund — restore to the source grants', () => {
  const start = new Date('2030-01-01T00:00:00.000Z')

  /** A service over a pinned clock, with two grants burned by a host debit of 150 under usage id `u-1`. */
  async function burned(): Promise<{
    service: WalletService
    store: InMemoryWalletStore
    debit: WalletEntry
  }> {
    const { service, store } = makeService({ now: () => start })
    await service.grant(REF, {
      amountNanoUsd: 100n,
      idempotencyKey: 'g1',
      reason: 'g',
      expiresAt: new Date('2031-01-01T00:00:00.000Z')
    })
    await service.grant(REF, {
      amountNanoUsd: 100n,
      idempotencyKey: 'g2',
      reason: 'g',
      expiresAt: new Date('2032-01-01T00:00:00.000Z')
    })
    const debit = await service.debit(REF, {
      amountNanoUsd: 150n,
      usageRecordId: 'u-1',
      idempotencyKey: 'd1',
      reason: 'd'
    })
    return { service, store, debit }
  }

  /** Restoring to the source puts the amount back on the burned grants and leaves the entry linked to its debit. */
  it('restores the burned grants and links the refund to the debit', async () => {
    const { service, store, debit } = await burned()
    const refund = await service.refund(REF, {
      amountNanoUsd: 90n,
      usageRecordId: 'u-1',
      idempotencyKey: 'r1',
      reason: 'r',
      restore: 'source'
    })
    expect(refund.refundsEntryId).toBe(debit.id)
    expect(
      (await store.openGrants(REF, 'fifo', start)).map((grant) => grant.remainingNanoUsd).sort()
    ).toEqual([60n, 80n])
    expect((await service.getBalance(REF)).nanoUsd).toBe(140n)
  })

  /** A named debit is passed to the store as given. */
  it('restores the debit named by id', async () => {
    const { service, debit } = await burned()
    const refund = await service.refund(REF, {
      amountNanoUsd: 10n,
      idempotencyKey: 'r1',
      reason: 'r',
      restore: 'source',
      debitEntryId: debit.id
    })
    expect(refund.refundsEntryId).toBe(debit.id)
  })

  /** The default refund is unallocated: no link to a debit and no allocation. */
  it.each([undefined, 'unallocated' as const])(
    'keeps the unallocated refund when restore is %s',
    async (restore) => {
      const { service, store } = await burned()
      const refund = await service.refund(REF, {
        amountNanoUsd: 90n,
        idempotencyKey: 'r1',
        reason: 'r',
        ...(restore === undefined ? {} : { restore })
      })
      expect(refund.refundsEntryId).toBeUndefined()
      expect(store.allocationsOf(refund.id)).toEqual([])
    }
  )

  /** A debitEntryId names the debit to restore, so without restore: 'source' it contradicts the call and is refused. */
  it.each([undefined, 'unallocated' as const])(
    'refuses a debitEntryId when restore is %s',
    async (restore) => {
      const { service, debit } = await burned()
      await expectRejectCode(
        service.refund(REF, {
          amountNanoUsd: 1n,
          idempotencyKey: 'r1',
          reason: 'r',
          debitEntryId: debit.id,
          ...(restore === undefined ? {} : { restore })
        }),
        'AI_TOKENS_INVALID_CONFIG'
      )
      expect((await service.getBalance(REF)).nanoUsd).toBe(50n)
    }
  )

  /** An unknown restore mode is refused rather than read as the default. */
  it('refuses a restore mode it does not know', async () => {
    const { service } = await burned()
    await expectRejectCode(
      service.refund(REF, {
        amountNanoUsd: 1n,
        idempotencyKey: 'r1',
        reason: 'r',
        restore: 'sourse' as never
      }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** A store without refundToSource makes the call fail; it never becomes an unallocated refund. */
  it('refuses restore source on a store that cannot do it, and writes nothing', async () => {
    const { store } = makeService()
    const bare = {
      getWallet: store.getWallet.bind(store),
      appendEntry: jest.fn(),
      conditionalDebit: jest.fn(),
      openGrants: jest.fn(),
      listEntries: jest.fn(),
      reconcile: jest.fn()
    } as unknown as IWalletStore
    const service = new WalletService(bare, OPTIONS)
    await expectRejectCode(
      service.refund(REF, {
        amountNanoUsd: 1n,
        idempotencyKey: 'r1',
        reason: 'r',
        restore: 'source'
      }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(Reflect.get(bare, 'appendEntry')).not.toHaveBeenCalled()
  })
})
