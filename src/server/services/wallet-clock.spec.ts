/**
 * @fileoverview A grant is judged on one clock: the application's, passed to the store with every call,
 * whatever clock the store's own machine keeps (the database server's, for the SQL store).
 * @layer test
 */

import type { WalletRef } from '../../shared'
import { AiTokensException } from '../errors'
import { WalletService, type WalletServiceOptions } from './wallet.service'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'

const REF: WalletRef = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' }
const OPTIONS: WalletServiceOptions = {
  enabled: true,
  creditRateNanoUsd: 1_000_000_000n,
  overdraftNanoUsd: 0n,
  burnOrder: 'expiry'
}
const START = Date.parse('2030-01-01T00:00:00.000Z')
const SKEW_MS = 2_000

/** An application clock the test moves, and a store whose own clock runs `SKEW_MS` behind it. */
function skewed(): {
  service: WalletService
  store: InMemoryWalletStore
  advance: (ms: number) => void
} {
  let app = START
  const store = new InMemoryWalletStore({ now: () => new Date(app - SKEW_MS) })
  const service = new WalletService(store, OPTIONS, undefined, () => new Date(app))
  return { service, store, advance: (ms): void => void (app += ms) }
}

describe('wallet grants are judged on the application clock', () => {
  /*
   * Invariant: a grant that expired 1 s ago by the application's clock is not spendable, even though a store
   * clock 2 s behind it still reads the grant as live.
   */
  it('refuses a debit against a grant that lapsed by the application clock while the store clock is behind', async () => {
    const { service, advance } = skewed()
    await service.grant(REF, {
      amountNanoUsd: 5n,
      expiresAt: new Date(START + 1_000),
      idempotencyKey: 'g',
      reason: 'r'
    })
    advance(2_000)
    await expect(
      service.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'd', reason: 'r' })
    ).rejects.toBeInstanceOf(AiTokensException)
  })

  /*
   * Invariant: reconcile counts a lapsed grant as gone on the application clock too, so the balance it
   * repairs to equals what a debit would find.
   */
  it('reconciles a lapsed grant to nothing on the application clock', async () => {
    const { service, advance } = skewed()
    await service.grant(REF, {
      amountNanoUsd: 5n,
      expiresAt: new Date(START + 1_000),
      idempotencyKey: 'g',
      reason: 'r'
    })
    advance(2_000)
    expect((await service.reconcile(REF)).nanoUsd).toBe(0n)
  })

  /*
   * Invariant: a grant that has become effective by the application clock is spendable although the store clock
   * has not reached its `effectiveAt`.
   */
  it('credits a grant that became effective by the application clock while the store clock is behind', async () => {
    const { service, advance } = skewed()
    await service.grant(REF, {
      amountNanoUsd: 5n,
      effectiveAt: new Date(START + 1_000),
      idempotencyKey: 'g',
      reason: 'r'
    })
    advance(2_000)
    await expect(
      service.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'd', reason: 'r' })
    ).resolves.toMatchObject({ amountNanoUsd: -1n })
  })

  /*
   * Invariant: the burn order follows the order the entries were written by the store's own clock, not the
   * application's: with an application clock that runs backwards between two grants, a debit still drains the grant
   * written first.
   */
  it("burns the grant written first under 'fifo' although the application clock ran backwards between the writes", async () => {
    let app = START
    const store = new InMemoryWalletStore({
      burnOrder: 'fifo',
      now: (): Date => new Date(START + store.entriesOf(REF).length)
    })
    const service = new WalletService(
      store,
      { ...OPTIONS, burnOrder: 'fifo' },
      undefined,
      () => new Date(app)
    )
    const first = await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'a', reason: 'r' })
    app -= 5_000
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'b', reason: 'r' })
    app = START + 10_000
    const debit = await service.debit(REF, { amountNanoUsd: 3n, idempotencyKey: 'd', reason: 'r' })
    expect(store.allocationsOf(debit.id)).toEqual([
      { debitEntryId: debit.id, grantEntryId: first.id, amountNanoUsd: 3n }
    ])
  })

  /*
   * Invariant: a grant the store credited at append because its own clock is ahead, but that is not effective yet by
   * the application clock, funds no debit; once effective it is burned with an allocation, and at its expiry only
   * what is unspent is swept, so the user is never charged twice for the same value.
   */
  it('refuses a debit a not-yet-effective credited grant would fund, and charges nothing twice at expiry', async () => {
    let app = START
    const store = new InMemoryWalletStore({ now: () => new Date(app + SKEW_MS) })
    const service = new WalletService(store, OPTIONS, undefined, () => new Date(app))
    await service.grant(REF, {
      amountNanoUsd: 100n,
      effectiveAt: new Date(START + 1_000),
      expiresAt: new Date(START + 60_000),
      idempotencyKey: 'g',
      reason: 'r'
    })
    await expect(
      service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'early', reason: 'r' })
    ).rejects.toBeInstanceOf(AiTokensException)
    expect(store.entriesOf(REF).filter((entry) => entry.type === 'debit')).toHaveLength(0)
    app = START + 2_000
    const debit = await service.debit(REF, {
      amountNanoUsd: 10n,
      idempotencyKey: 'ok',
      reason: 'r'
    })
    expect(store.allocationsOf(debit.id)).toHaveLength(1)
    app = START + 61_000
    await expect(
      service.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'late', reason: 'r' })
    ).rejects.toBeInstanceOf(AiTokensException)
    expect((await store.getWallet(REF))?.balanceNanoUsd).toBe(0n)
    expect((await service.reconcile(REF)).nanoUsd).toBe(0n)
  })

  /*
   * Invariant: a grant given no `effectiveAt` counts as it is appended although the store clock has not reached the
   * application's instant, while a later one the host gave is kept as given.
   */
  it('counts a grant with no effectiveAt as it is appended and keeps a later given one', async () => {
    const { service, store } = skewed()
    const omitted = await service.grant(REF, {
      amountNanoUsd: 5n,
      idempotencyKey: 'a',
      reason: 'r'
    })
    const given = await service.grant(REF, {
      amountNanoUsd: 7n,
      effectiveAt: new Date(START + 1_000),
      idempotencyKey: 'b',
      reason: 'r'
    })
    expect(omitted.effectiveAt).toEqual(new Date(START - SKEW_MS))
    expect(given.effectiveAt).toEqual(new Date(START + 1_000))
    expect((await store.getWallet(REF))?.balanceNanoUsd).toBe(5n)
  })

  /*
   * Invariant: only a grant whose instant is omitted or not after now tells the store it was defaulted; the other entries the service stamps keep the
   * application clock, which is the one their grants are judged on.
   */
  it('tells the store about a defaulted instant for a grant with none or not after now and for no other entry', async () => {
    const { service, store } = skewed()
    const append = jest.spyOn(store, 'appendEntry')
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'a', reason: 'r' })
    await service.grant(REF, {
      amountNanoUsd: 5n,
      effectiveAt: new Date(START + 1_000),
      idempotencyKey: 'b',
      reason: 'r'
    })
    await service.adjust(REF, { amountNanoUsd: 1n, idempotencyKey: 'c', reason: 'r' })
    expect(append.mock.calls.map((call) => call[3])).toEqual([
      { effectiveAtDefaulted: true },
      { effectiveAtDefaulted: false },
      { effectiveAtDefaulted: false }
    ])
    // No allocations are named: a store that tests the argument for presence is called as it was.
    expect(append.mock.calls.map((call) => call[2])).toStrictEqual([
      undefined,
      undefined,
      undefined
    ])
  })
})

describe('a grant given an effectiveAt that is not after the application clock', () => {
  /*
   * Invariant: an effectiveAt equal to the application's now (new Date()) counts as it is appended although the store
   * clock is behind it, a past one is kept as given, and a later one stays scheduled; a replay returns the same entry.
   */
  it('counts at once when the instant is now, keeps a past one and leaves a later one scheduled', async () => {
    const { service, store } = skewed()
    const now = await service.grant(REF, {
      amountNanoUsd: 5n,
      effectiveAt: new Date(START),
      idempotencyKey: 'n',
      reason: 'r'
    })
    const past = await service.grant(REF, {
      amountNanoUsd: 7n,
      effectiveAt: new Date(START - 60_000),
      idempotencyKey: 'p',
      reason: 'r'
    })
    const later = await service.grant(REF, {
      amountNanoUsd: 11n,
      effectiveAt: new Date(START + 60_000),
      idempotencyKey: 'l',
      reason: 'r'
    })
    expect(now.effectiveAt).toEqual(new Date(START - SKEW_MS))
    expect(past.effectiveAt).toEqual(new Date(START - 60_000))
    expect(later.effectiveAt).toEqual(new Date(START + 60_000))
    expect((await store.getWallet(REF))?.balanceNanoUsd).toBe(12n)
    const replay = await service.grant(REF, {
      amountNanoUsd: 5n,
      effectiveAt: new Date(START),
      idempotencyKey: 'n',
      reason: 'r'
    })
    expect(replay.id).toBe(now.id)
  })
})

describe('a grant that has lapsed on the application clock', () => {
  /*
   * Invariant: a grant whose expiresAt is past on the application clock but not on the store's is not credited as it is appended, stays out of the
   * stored balance and of every read, is stored at its expiry instant, and later writes neither activate nor expire it; a replay returns the same entry.
   */
  it('is not credited while the store clock is behind its expiry, and nothing is written for it later', async () => {
    const { service, store, advance } = skewed()
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'ok', reason: 'r' })
    const expiresAt = new Date(START - 1_000)
    const lapsed = await service.grant(REF, {
      amountNanoUsd: 100n,
      expiresAt,
      idempotencyKey: 'l',
      reason: 'r'
    })
    expect(lapsed.effectiveAt).toEqual(expiresAt)
    expect(lapsed.balanceAfterNanoUsd).toBe(5n)
    expect((await store.getWallet(REF))?.balanceNanoUsd).toBe(5n)
    expect((await service.getBalance(REF)).nanoUsd).toBe(5n)
    advance(10_000)
    await expect(
      service.debit(REF, { amountNanoUsd: 6n, idempotencyKey: 'd6', reason: 'r' })
    ).rejects.toBeInstanceOf(AiTokensException)
    expect((await service.reconcile(REF)).nanoUsd).toBe(5n)
    expect(store.entriesOf(REF).map((entry) => entry.type)).toEqual(['grant', 'grant'])
    const replay = await service.grant(REF, {
      amountNanoUsd: 100n,
      expiresAt,
      idempotencyKey: 'l',
      reason: 'r'
    })
    expect(replay.id).toBe(lapsed.id)
  })

  /*
   * Invariant: a grant that has lapsed on both clocks is stored as it never was credited and writes no expiry entry; an effectiveAt the host gave that
   * is later than its expiry is kept, an earlier one is raised to the expiry, and a lapse is judged against now inclusively.
   */
  it('keeps a given instant after the expiry, raises an earlier one, and writes no expiry for a grant never credited', async () => {
    const { service, store, advance } = skewed()
    const both = await service.grant(REF, {
      amountNanoUsd: 3n,
      expiresAt: new Date(START - 10_000),
      idempotencyKey: 'b',
      reason: 'r'
    })
    const later = await service.grant(REF, {
      amountNanoUsd: 4n,
      expiresAt: new Date(START - 1_000),
      effectiveAt: new Date(START - 500),
      idempotencyKey: 'a',
      reason: 'r'
    })
    const earlier = await service.grant(REF, {
      amountNanoUsd: 5n,
      expiresAt: new Date(START - 1_000),
      effectiveAt: new Date(START - 60_000),
      idempotencyKey: 'e',
      reason: 'r'
    })
    const edge = await service.grant(REF, {
      amountNanoUsd: 6n,
      expiresAt: new Date(START),
      idempotencyKey: 'x',
      reason: 'r'
    })
    expect([both, later, earlier, edge].map((entry) => entry.effectiveAt)).toEqual([
      new Date(START - 10_000),
      new Date(START - 500),
      new Date(START - 1_000),
      new Date(START)
    ])
    advance(10_000)
    expect((await service.reconcile(REF)).nanoUsd).toBe(0n)
    expect(store.entriesOf(REF).map((entry) => entry.type)).toEqual([
      'grant',
      'grant',
      'grant',
      'grant'
    ])
  })

  /** Invariant: the stored instant of a lapsed grant that was given none is its expiry, whatever the year, one before 1970 included. */
  it('stores the expiry of a lapsed grant given no instant when the expiry is before 1970', async () => {
    const { service } = skewed()
    const expiresAt = new Date('0001-01-01T00:00:00.000Z')
    const entry = await service.grant(REF, {
      amountNanoUsd: 3n,
      expiresAt,
      idempotencyKey: 'old',
      reason: 'r'
    })
    expect(entry.effectiveAt).toEqual(expiresAt)
  })
})
