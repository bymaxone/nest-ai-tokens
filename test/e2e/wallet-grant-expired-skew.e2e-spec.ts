/**
 * @fileoverview E2E: a grant whose `expiresAt` is past on the application clock but not yet on the database clock is never credited. The
 * application clock is ahead of the database's, the instant lies between them, and the grant must stay out of the stored balance, of every
 * balance read and of the spendable amount, with no `activate:` or `expiry:` entry written for it, before and after the database clock passes
 * the instant. A replay of its key returns the entry it wrote.
 * @layer test
 */

import { WalletService } from '@bymax-one/nest-ai-tokens'
import type { WalletEntry, WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture
beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)
afterAll(async () => {
  await pg.stop()
})

const AHEAD_MS = 60_000
const LAPSE_MS = 2_500

let owners = 0

/** A wallet of its own for each row. */
function freshRef(): WalletRef {
  owners += 1
  return { tenantId: 'tenant-expired-skew', ownerType: 'user', ownerId: `owner-${String(owners)}` }
}

/** The service on an application clock one minute ahead of the database's. */
function wallets(): WalletService {
  const options = {
    enabled: true as const,
    creditRateNanoUsd: 1_000_000_000n,
    overdraftNanoUsd: 0n,
    burnOrder: 'expiry' as const
  }
  return new WalletService(pg.store, options, undefined, () => new Date(Date.now() + AHEAD_MS))
}

/** The wallet's entries in the order the store lists them. */
async function entriesOf(ref: WalletRef): Promise<WalletEntry[]> {
  return (await pg.store.listEntries(ref)).entries
}

/** The grant of 100 that lapsed on the application clock and has not on the database's, after a healthy grant of 50. */
async function lapsedGrant(
  service: WalletService,
  ref: WalletRef,
  expiresAt = new Date(Date.now() + LAPSE_MS)
): Promise<WalletEntry> {
  await service.grant(ref, { amountNanoUsd: 50n, idempotencyKey: 'healthy', reason: 'allowance' })
  return service.grant(ref, {
    amountNanoUsd: 100n,
    idempotencyKey: 'lapsed',
    reason: 'promo',
    expiresAt
  })
}

describe('a grant lapsed on the application clock and not on the database clock', () => {
  /** The entry, the stored balance, the plain read and the read at a later instant all leave the grant out. */
  it('is left out of the balance as it is written and of every read', async () => {
    const service = wallets()
    const ref = freshRef()
    const entry = await lapsedGrant(service, ref)
    expect(entry.balanceAfterNanoUsd).toBe(50n)
    expect((await pg.store.getWallet(ref))?.balanceNanoUsd).toBe(50n)
    expect((await service.getBalance(ref)).nanoUsd).toBe(50n)
    expect(
      (await service.getBalance(ref, { asOf: new Date(Date.now() + AHEAD_MS + 10_000) })).nanoUsd
    ).toBe(50n)
    expect((await entriesOf(ref)).map((row) => row.type)).toEqual(['grant', 'grant'])
  })

  /** A debit sees what the read shows, and nothing is written for the grant before or after the database clock passes its instant. */
  it('writes no activation or expiry entry and leaves the balance as it was', async () => {
    const service = wallets()
    const ref = freshRef()
    await lapsedGrant(service, ref)
    await expect(
      service.debit(ref, { amountNanoUsd: 60n, idempotencyKey: 'too-much', reason: 'use' })
    ).rejects.toThrow()
    await service.debit(ref, { amountNanoUsd: 30n, idempotencyKey: 'use', reason: 'use' })
    expect((await service.getBalance(ref)).nanoUsd).toBe(20n)
    await new Promise((resolve) => setTimeout(resolve, LAPSE_MS + 700))
    expect((await service.reconcile(ref)).nanoUsd).toBe(20n)
    expect((await service.getBalance(ref)).nanoUsd).toBe(20n)
    expect((await pg.store.getWallet(ref))?.balanceNanoUsd).toBe(20n)
    expect((await entriesOf(ref)).map((row) => row.type)).toEqual(['grant', 'grant', 'debit'])
  })

  /** The same key and payload return the entry already written, and the balance is not touched. */
  it('replays the same grant for the same key', async () => {
    const service = wallets()
    const ref = freshRef()
    const expiresAt = new Date(Date.now() + LAPSE_MS)
    const first = await lapsedGrant(service, ref, expiresAt)
    const again = await service.grant(ref, {
      amountNanoUsd: 100n,
      idempotencyKey: 'lapsed',
      reason: 'promo',
      expiresAt
    })
    expect(again.id).toBe(first.id)
    expect((await service.getBalance(ref)).nanoUsd).toBe(50n)
    expect((await entriesOf(ref)).filter((row) => row.type === 'grant')).toHaveLength(2)
  })
})
