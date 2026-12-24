/**
 * @fileoverview E2E: the three reads the admin screens use, against a real PostgreSQL. The held amount of an owner equals what its holds
 * debited and stops at the owner and the tenant; a usage record is found only inside its tenant; a page of entries resumes from a position
 * in both directions across rows written before migration 0004 (no sequence), and the pending-hold index of migration 0006 serves the held
 * amount, the (walletId, seq) unique index serves the resumed positions that have a seq and the order index those that have none. (The budget index of 0006 belongs to the budget listing.)
 * @layer test
 */

import type { HoldEstimate, WalletRef } from '@bymax-one/nest-ai-tokens'
import { grantEntry } from '../contracts/wallet-store.contract'
import { usageRecord } from '../fakes/budget-fixtures'
import {
  bootMeteringModule,
  e2eContext,
  e2eUsage,
  grantWallet,
  seedPrice,
  startPostgres,
  type Booted,
  type PostgresFixture
} from './harness'
import { walletEntriesAfterSql, walletHeldSql } from '../../src/prisma/wallet-reads-sql'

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
  /** Invariant: what an owner has held is exactly what its open, enforced holds took from the wallet; a released, a captured, an unenforced and a system hold hold nothing. */
  it('equals the wallet debit of the open holds and counts only the enforced, non-system, pending ones', async () => {
    await expect(pg.store.heldFor(OWNER)).resolves.toEqual({ nanoUsd: 0n, count: 0 })
    // Pending records of the owner's scope that never reserved the wallet: not enforced, and a system cost.
    await pg.store.append(
      usageRecord({
        tenantId: 'e2e',
        scope: { type: 'user', id: 'u1' },
        status: 'pending',
        enforced: false,
        billedCostNanoUsd: 999n,
        idempotencyKey: 'held-unenforced'
      }),
      'hash'
    )
    await pg.store.append(
      usageRecord({
        tenantId: 'e2e',
        scope: { type: 'user', id: 'u1' },
        status: 'pending',
        isSystemCost: true,
        enforced: false,
        billedCostNanoUsd: 777n,
        idempotencyKey: 'held-system'
      }),
      'hash'
    )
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
    await app.metering.capture(
      second,
      e2eContext(),
      e2eUsage({ inputTokens: 400, outputTokens: 100 })
    )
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

describe('the usage of an entry against PostgreSQL', () => {
  const OWNER_P2: WalletRef = { tenantId: 'pager', ownerType: 'user', ownerId: 'p2' }

  /** Invariant: an entry carries the usage of its own tenant's record, and a record of another tenant is never joined. */
  it('joins the usage record of the same tenant and none of another tenant', async () => {
    const own = await pg.store.append(
      usageRecord({
        tenantId: 'pager',
        scope: { type: 'user', id: 'p2' },
        feature: 'f-own',
        totalTokens: 123,
        idempotencyKey: 'u-own'
      }),
      'hash'
    )
    const foreign = await pg.store.append(
      usageRecord({ tenantId: 'pager-other', feature: 'f-foreign', idempotencyKey: 'u-foreign' }),
      'hash'
    )
    await pg.store.appendEntry(OWNER_P2, grantEntry({ idempotencyKey: 'plain', amountNanoUsd: 1n }))
    await pg.store.appendEntry(
      OWNER_P2,
      grantEntry({ idempotencyKey: 'with-own', amountNanoUsd: 1n, usageRecordId: own.id })
    )
    await pg.store.appendEntry(
      OWNER_P2,
      grantEntry({ idempotencyKey: 'with-foreign', amountNanoUsd: 1n, usageRecordId: foreign.id })
    )
    const rows = await pg.store.listEntriesAfter(OWNER_P2, { order: 'asc', limit: 10 })
    const usageOf = (key: string): unknown =>
      rows.find((row) => row.entry.idempotencyKey === key)?.usage
    expect(usageOf('with-own')).toEqual({
      recordId: own.id,
      feature: 'f-own',
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      totalTokens: 123
    })
    expect(usageOf('with-foreign')).toBeNull()
    expect(usageOf('plain')).toBeNull()
    expect(rows.map((row) => row.entry.idempotencyKey)).toEqual([
      'plain',
      'with-own',
      'with-foreign'
    ])
  })
})

describe('the index of each resumed position against PostgreSQL', () => {
  const REF: WalletRef = { tenantId: 'plans', ownerType: 'user', ownerId: 'o' }
  const AT = new Date('2026-01-02T00:00:00.000Z')

  beforeAll(async () => {
    // A wallet large enough for the planner to prefer its indexes: 20 entries written before migration 0004 (no seq) and 20 000 after.
    await pg.prisma.$executeRawUnsafe(
      `INSERT INTO "ai_wallets" ("id","tenantId","ownerType","ownerId","balanceNanoUsd") VALUES ('plans-w','plans','user','o',0)`
    )
    await pg.prisma.$executeRawUnsafe(
      `INSERT INTO "ai_wallet_entries" ("id","walletId","type","amountNanoUsd","idempotencyKey","createdAt","seq")
       SELECT 'pe'||g,'plans-w','grant',1,'pk'||g, now() - (g||' seconds')::interval, CASE WHEN g<=20 THEN NULL ELSE g END
       FROM generate_series(1,20020) g`
    )
    await pg.prisma.$executeRawUnsafe('ANALYZE "ai_wallet_entries"')
  }, 120_000)

  async function planOf(order: 'asc' | 'desc', seq: bigint | null): Promise<string> {
    const statement = walletEntriesAfterSql(REF, {
      order,
      limit: 25,
      after: { seq, createdAt: AT, id: 'e-position' }
    })
    return pg.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off')
      const rows = await tx.$queryRawUnsafe<Record<string, string>[]>(
        `EXPLAIN ${statement.text}`,
        ...statement.values
      )
      return rows.map((row) => Object.values(row).join(' ')).join('\n')
    })
  }

  /** Invariant: a page resumed at a sequenced position is bounded by that position's seq in the (walletId, seq) index and reads no table scan. */
  it.each([
    ['asc', />/],
    ['desc', /</]
  ] as const)(
    'serves a %s page resumed after a sequenced entry by a bounded seq condition',
    async (order, bound) => {
      const plan = await planOf(order, 10_000n)
      expect(plan).not.toContain('Seq Scan on ai_wallet_entries')
      expect(plan).toMatch(/Index Scan( Backward)? using "ai_wallet_entries_walletId_seq_key"/)
      const condition = plan
        .split('\n')
        .find((line) => line.includes('Index Cond') && line.includes('seq'))
      expect(condition).toMatch(new RegExp(`seq ${bound.source} '10000'`))
    }
  )

  /** Invariant: a page resumed at an entry without a seq reads those entries through the order index, bounded by the position's (createdAt, id). */
  it.each([
    ['asc', />/],
    ['desc', /</]
  ] as const)(
    'serves a %s page resumed after an entry without a seq from the order index',
    async (order, bound) => {
      const plan = await planOf(order, null)
      expect(plan).not.toContain('Seq Scan on ai_wallet_entries')
      expect(plan).toContain('Index Scan using ai_wallet_entries_order_idx')
      const condition = plan.split('\n').find((line) => line.includes('ROW("createdAt", id)'))
      expect(condition).toMatch(new RegExp(`ROW\\("createdAt", id\\) ${bound.source} ROW`))
    }
  )
})
