/**
 * @fileoverview E2E: the three reads the admin screens use, against a real PostgreSQL. The held amount of an owner equals what its holds
 * debited and stops at the owner and the tenant; a usage record is found only inside its tenant; a page of entries resumes from a position
 * in both directions across rows written before migration 0004 (no sequence), and the two new indexes serve the statements they were made for.
 * @layer test
 */

import type { HoldEstimate, WalletRef } from '@bymax-one/nest-ai-tokens'
import { grantEntry } from '../contracts/wallet-store.contract'
import {
  bootMeteringModule,
  e2eContext,
  grantWallet,
  seedPrice,
  startPostgres,
  type Booted,
  type PostgresFixture
} from './harness'
import { walletHeldSql } from '../../src/prisma/wallet-reads-sql'

const ESTIMATE: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}
const OWNER: WalletRef = { tenantId: 'e2e', ownerType: 'user', ownerId: 'u1' }

let pg: PostgresFixture
let app: Booted
beforeAll(async () => {
  pg = await startPostgres()
  app = await bootMeteringModule({ store: pg.store })
  await seedPrice(app.pricing)
  await grantWallet(app.wallets, 100_000_000_000n)
}, 180_000)
afterAll(async () => {
  await app.close()
  await pg.stop()
})

async function balanceOf(ref: WalletRef): Promise<bigint> {
  return (await pg.store.getWallet(ref))?.balanceNanoUsd ?? 0n
}

describe('heldFor and findByIdForTenant against PostgreSQL', () => {
  /** Invariant: what an owner has held is exactly what its open holds took from the wallet, and a settled or released hold holds nothing. */
  it('equals the wallet debit of the open holds and drops a hold once it is released or captured', async () => {
    await expect(pg.store.heldFor(OWNER)).resolves.toEqual({ nanoUsd: 0n, count: 0 })
    const before = await balanceOf(OWNER)
    const first = await app.metering.hold(e2eContext({ idempotencyKey: 'held-1' }), ESTIMATE)
    const second = await app.metering.hold(e2eContext({ idempotencyKey: 'held-2' }), ESTIMATE)
    const held = await pg.store.heldFor(OWNER)
    expect(held.count).toBe(2)
    expect(held.nanoUsd).toBe(before - (await balanceOf(OWNER)))
    expect(held.nanoUsd).toBe(first.estimatedCostNanoUsd + second.estimatedCostNanoUsd)

    await app.metering.release(first, e2eContext(), 'released by the test')
    await expect(pg.store.heldFor(OWNER)).resolves.toEqual({
      nanoUsd: second.estimatedCostNanoUsd,
      count: 1
    })
    await app.metering.release(second, e2eContext(), 'released by the test')
    await expect(pg.store.heldFor(OWNER)).resolves.toEqual({ nanoUsd: 0n, count: 0 })
  })

  /** Invariant: another owner and another tenant hold nothing of this owner's. */
  it('does not count the holds of another owner or another tenant', async () => {
    const hold = await app.metering.hold(e2eContext({ idempotencyKey: 'held-iso' }), ESTIMATE)
    await expect(pg.store.heldFor({ ...OWNER, ownerId: 'someone-else' })).resolves.toEqual({
      nanoUsd: 0n,
      count: 0
    })
    await expect(pg.store.heldFor({ ...OWNER, tenantId: 'other-tenant' })).resolves.toEqual({
      nanoUsd: 0n,
      count: 0
    })
    await expect(pg.store.heldFor(OWNER)).resolves.toMatchObject({ count: 1 })
    await app.metering.release(hold, e2eContext(), 'released by the test')
  })

  /** Invariant: a record is read inside its tenant only; another tenant gets null for the same id. */
  it('finds a usage record inside its tenant and not in another', async () => {
    const hold = await app.metering.hold(e2eContext({ idempotencyKey: 'by-id' }), ESTIMATE)
    await expect(pg.store.findByIdForTenant('e2e', hold.id)).resolves.toMatchObject({
      id: hold.id,
      tenantId: 'e2e'
    })
    await expect(pg.store.findByIdForTenant('other-tenant', hold.id)).resolves.toBeNull()
    await expect(pg.store.findByIdForTenant('e2e', 'no-such-id')).resolves.toBeNull()
    await app.metering.release(hold, e2eContext(), 'released by the test')
  })
})

describe('listEntriesAfter against PostgreSQL', () => {
  const PAGER: WalletRef = { tenantId: 'pager', ownerType: 'user', ownerId: 'p1' }

  beforeAll(async () => {
    // The wallet exists after the first entry; rows with no sequence are what a ledger written before 0004 holds.
    await pg.store.appendEntry(PAGER, grantEntry({ idempotencyKey: 'seq-1', amountNanoUsd: 1n }))
    const wallet = await pg.store.getWallet(PAGER)
    for (const [index, at] of ['2026-01-01', '2026-01-02', '2026-01-03'].entries()) {
      await pg.prisma.$executeRawUnsafe(
        `INSERT INTO "ai_wallet_entries" ("id","walletId","type","amountNanoUsd","idempotencyKey","createdAt")
         VALUES ('legacy-${String(index)}', '${wallet?.id ?? ''}', 'grant', 1, 'legacy-${String(index)}', '${at}T00:00:00Z')`
      )
    }
    await pg.store.appendEntry(PAGER, grantEntry({ idempotencyKey: 'seq-2', amountNanoUsd: 1n }))
    await pg.store.appendEntry(PAGER, grantEntry({ idempotencyKey: 'seq-3', amountNanoUsd: 1n }))
    // Another tenant's wallet with the same owner id must never be reached.
    await pg.store.appendEntry(
      { ...PAGER, tenantId: 'pager-other' },
      grantEntry({ idempotencyKey: 'foreign', amountNanoUsd: 1n })
    )
  })

  /** Every page of `size` rows, resumed from the last row of the one before. */
  async function walk(order: 'asc' | 'desc', size: number): Promise<string[]> {
    const keys: string[] = []
    let after: { seq: bigint | null; createdAt: Date; id: string } | undefined
    for (;;) {
      const page = await pg.store.listEntriesAfter(PAGER, {
        order,
        limit: size,
        ...(after !== undefined ? { after } : {})
      })
      keys.push(...page.map((row) => row.entry.idempotencyKey))
      const last = page.at(-1)
      if (last === undefined || page.length < size) return keys
      after = { seq: last.entry.seq ?? null, createdAt: last.entry.createdAt, id: last.entry.id }
    }
  }

  /** Invariant: paging in either direction, at any size, returns the wallet's entries once each in the order listEntries gives. */
  it.each([1, 2, 4, 50])('pages the whole wallet both ways at page size %i', async (size) => {
    const asc = (await pg.store.listEntries(PAGER, { order: 'asc' })).entries.map(
      (entry) => entry.idempotencyKey
    )
    const desc = (await pg.store.listEntries(PAGER, { order: 'desc' })).entries.map(
      (entry) => entry.idempotencyKey
    )
    expect(asc).toEqual(['legacy-0', 'legacy-1', 'legacy-2', 'seq-1', 'seq-2', 'seq-3'])
    expect(asc).not.toContain('foreign')
    await expect(walk('asc', size)).resolves.toEqual(asc)
    await expect(walk('desc', size)).resolves.toEqual(desc)
    expect(desc).toEqual([...asc].reverse())
  })

  /** Invariant: `from` is inclusive, `to` is exclusive, and a kind filter keeps only that kind. */
  it('bounds a page by from inclusive and to exclusive', async () => {
    const keys = async (query: object): Promise<string[]> =>
      (await pg.store.listEntriesAfter(PAGER, { order: 'asc', limit: 50, ...query })).map(
        (row) => row.entry.idempotencyKey
      )
    const at = new Date('2026-01-02T00:00:00Z')
    const legacy = await keys({ from: at, to: new Date('2026-01-03T00:00:00Z') })
    expect(legacy).toEqual(['legacy-1'])
    await expect(keys({ kinds: ['debit'] })).resolves.toEqual([])
  })

  /** Invariant: the held-amount statement is served by the partial pending-hold index, not by the owner's whole history. */
  it('serves the held amount from the partial index', async () => {
    const statement = walletHeldSql(OWNER)
    const plan = await pg.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off')
      const rows = await tx.$queryRawUnsafe<Record<string, string>[]>(
        `EXPLAIN ${statement.text}`,
        ...statement.values
      )
      return rows.map((row) => Object.values(row).join(' ')).join('\n')
    })
    expect(plan).toContain('ai_usage_records_pending_scope_idx')
  })
})
