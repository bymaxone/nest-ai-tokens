/**
 * @fileoverview E2E for the expiry a refund writes back to an expired grant and for the order a debit’s grants are read in (one key at a time), against real PostgreSQL. The statements live in `wallet-writes.ts`, which the unit and Stryker gates do not run.
 * @layer test
 */

import type { WalletRef } from '@bymax-one/nest-ai-tokens/shared'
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
  rawEntry
} from './wallet-refund-source-boundaries.kit'

useBoundaryFixture()

describe('refund to source: an expired grant takes its part back out', () => {
  /** The refund is judged at the clock it is handed: a grant that expires exactly then is expired. */
  it('writes the expiry of a grant that expires exactly at the refund’s clock', async () => {
    const ref = freshRef()
    const expiresAt = new Date(Date.now() + 3_600_000)
    const grant = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g', amountNanoUsd: 100n, expiresAt })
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
      now: expiresAt
    })
    const expiries = (await pg.store.listEntries(ref, { limit: 100 })).entries.filter(
      (entry) => entry.type === 'expiry'
    )
    expect(expiries.map((entry) => entry.amountNanoUsd)).toEqual([-100n])
    expect(defined(expiries[0]).effectiveAt).toEqual(expiresAt)
    expect(await allocationsOf(defined(expiries[0]).id)).toEqual({ [grant.id]: 100n })
  })

  /** The entry that takes the part back out carries the grant's priority, so a priority-ordered read of the wallet puts it with the grant. */
  it('gives the compensating expiry the priority of its grant', async () => {
    const ref = freshRef()
    const grant = await pg.store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'g',
        amountNanoUsd: 100n,
        priority: 7,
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
    const expiry = (await pg.store.listEntries(ref, { limit: 100 })).entries.find(
      (entry) => entry.type === 'expiry' && entry.reason === 'refund restored an expired grant'
    )
    expect(expiry?.priority).toBe(7)
    expect(await allocationsOf(defined(expiry).id)).toEqual({ [grant.id]: 100n })
  })

  /**
   * The key of the compensating entry is a reserved one: when another entry holds it, the refund is refused whole. In production the key carries
   * the id the refund is given inside its own transaction, so no row can hold it beforehand: the collision is FORCED here by an AFTER INSERT
   * trigger that writes the key as the refund lands.
   */
  it('refuses the refund whole when a trigger forces another entry onto the compensating key', async () => {
    const ref = freshRef()
    const grant = await pg.store.appendEntry(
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
    await pg.prisma.$executeRawUnsafe(`
      CREATE FUNCTION hold_compensating_key() RETURNS trigger AS $$
      BEGIN
        INSERT INTO "ai_wallet_entries" ("id","walletId","type","amountNanoUsd","priority","effectiveAt","idempotencyKey","createdAt")
        VALUES ('squatter', NEW."walletId", 'adjustment', 0, 0, NEW."effectiveAt", 'expiry:refund:' || NEW."id" || ':${grant.id}', NEW."createdAt");
        RETURN NULL;
      END $$ LANGUAGE plpgsql`)
    await pg.prisma.$executeRawUnsafe(
      `CREATE TRIGGER hold_compensating_key AFTER INSERT ON "ai_wallet_entries" FOR EACH ROW WHEN (NEW."type" = 'refund') EXECUTE FUNCTION hold_compensating_key()`
    )
    try {
      const body = await bodyOf(
        pg.store.refundToSource(ref, {
          entry: refundOf(100n, 'r1', 'u-1'),
          debitEntryId: debit.id,
          now: new Date(Date.now() + 7_200_000)
        })
      )
      expect(body).toContain(REFUSED)
      const kinds = (await pg.store.listEntries(ref, { limit: 100 })).entries.map(
        (entry) => entry.type
      )
      expect(kinds).not.toContain('refund')
    } finally {
      await pg.prisma.$executeRawUnsafe(`DROP TRIGGER hold_compensating_key ON "ai_wallet_entries"`)
    }
  })
})

describe('refund to source: the order a debit’s grants are read in, one key at a time', () => {
  /**
   * The order is `seq`, then `createdAt`, then `id`. The last two decide only among grants without a sequence: `seq` is nullable, and the unique
   * index on (walletId, seq) is partial (`WHERE seq IS NOT NULL`, migration 0005), so any number of legacy grants of a wallet may hold a NULL
   * `seq`, and for those `createdAt` and then `id` are the only keys left.
   *
   * A debit of 100 burned 50 from each of two grants. A refund of 1 splits into two equal remainders, and the unit goes to the first grant read, so the
   * grant that holds the refund's allocation is the one the order puts first.
   */
  const firstReadOf = async (
    ref: WalletRef,
    walletId: string,
    first: string,
    second: string
  ): Promise<string[]> => {
    const debit = await pg.store.appendEntry(
      ref,
      debitEntry(100n, { idempotencyKey: 'd', usageRecordId: 'u-1' }),
      [
        { grantEntryId: second, amountNanoUsd: 50n },
        { grantEntryId: first, amountNanoUsd: 50n }
      ]
    )
    const refund = await pg.store.refundToSource(ref, {
      entry: refundOf(1n, 'r1', 'u-1'),
      debitEntryId: debit.id,
      now: new Date()
    })
    expect(refund.walletId).toBe(walletId)
    return Object.keys(await allocationsOf(refund.id))
  }

  /** The sequence is the first key: the grant committed first is read first. */
  it('reads the grant committed first before the one committed after it', async () => {
    const ref = freshRef()
    const g1 = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 50n, expiresAt: FUTURE })
    )
    const g2 = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g2', amountNanoUsd: 50n, expiresAt: FUTURE })
    )
    expect(await firstReadOf(ref, g1.walletId, g1.id, g2.id)).toEqual([g1.id])
  })

  /** A grant written before the sequence existed has none, and is read before one that has it. */
  it('reads a grant without a sequence before one that has it', async () => {
    const ref = freshRef()
    const sequenced = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 50n, expiresAt: FUTURE })
    )
    await rawEntry(sequenced.walletId, {
      id: 'zz-legacy',
      type: 'grant',
      amount: 50n,
      key: 'legacy',
      createdAt: '2099-02-01T00:00:00.000Z'
    })
    expect(await firstReadOf(ref, sequenced.walletId, 'zz-legacy', sequenced.id)).toEqual([
      'zz-legacy'
    ])
  })

  /** Two grants without a sequence are read oldest first, whatever their ids. */
  it('reads the older of two grants without a sequence first', async () => {
    const ref = freshRef()
    const seed = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'seed', amountNanoUsd: 1n, expiresAt: FUTURE })
    )
    await rawEntry(seed.walletId, {
      id: 'b-older',
      type: 'grant',
      amount: 50n,
      key: 'older',
      createdAt: '2020-01-01T00:00:00.000Z'
    })
    await rawEntry(seed.walletId, {
      id: 'a-newer',
      type: 'grant',
      amount: 50n,
      key: 'newer',
      createdAt: '2020-06-01T00:00:00.000Z'
    })
    expect(await firstReadOf(ref, seed.walletId, 'b-older', 'a-newer')).toEqual(['b-older'])
  })

  /** Two grants without a sequence and written at the same instant are read by id. */
  it('reads the lower id first when two grants without a sequence share a time', async () => {
    const ref = freshRef()
    const seed = await pg.store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'seed', amountNanoUsd: 1n, expiresAt: FUTURE })
    )
    await rawEntry(seed.walletId, {
      id: 'a-low',
      type: 'grant',
      amount: 50n,
      key: 'low',
      createdAt: '2020-01-01T00:00:00.000Z'
    })
    await rawEntry(seed.walletId, {
      id: 'b-high',
      type: 'grant',
      amount: 50n,
      key: 'high',
      createdAt: '2020-01-01T00:00:00.000Z'
    })
    expect(await firstReadOf(ref, seed.walletId, 'a-low', 'b-high')).toEqual(['a-low'])
  })
})
