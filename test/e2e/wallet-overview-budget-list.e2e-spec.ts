/**
 * @fileoverview E2E: the wallet listing and the budget listing the admin screens use, against a real PostgreSQL. A listing walked page by
 * page returns every row once, in key order, at every page size; each wallet carries what its holds reserve, the next expiry of its
 * grants at the instant asked and its last movement; no row of another tenant enters a page; and the budget listing is served by the
 * `(tenantId, createdAt, id)` index of migration 0006 without a sort.
 * @layer test
 */

import type { Budget, HoldEstimate, WalletRef } from '@bymax-one/nest-ai-tokens'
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
import { budgetsByTenantSql } from '../../src/prisma/budget-list-sql'

const ESTIMATE: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}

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

const GRANTED: WalletRef = { tenantId: 'ov-a', ownerType: 'user', ownerId: 'u2' }
const TEAM: WalletRef = { tenantId: 'ov-a', ownerType: 'team', ownerId: 't1' }
const OWNERS: WalletRef[] = [
  GRANTED,
  { tenantId: 'ov-a', ownerType: 'user', ownerId: 'u1' },
  TEAM,
  { tenantId: 'ov-b', ownerType: 'user', ownerId: 'u1' },
  { tenantId: 'ov-b', ownerType: 'tenant', ownerId: 'ov-b' }
]
const KEY_ORDER = [...OWNERS].sort(
  (x, y) =>
    Number(x.tenantId > y.tenantId) - Number(x.tenantId < y.tenantId) ||
    Number(x.ownerType > y.ownerType) - Number(x.ownerType < y.ownerType) ||
    Number(x.ownerId > y.ownerId) - Number(x.ownerId < y.ownerId)
)
const keyOf = (ref: WalletRef): string => `${ref.tenantId}/${ref.ownerType}/${ref.ownerId}`

describe('listWallets against PostgreSQL', () => {
  const FAR = new Date('2099-01-01T00:00:00.000Z')
  const NEAR = new Date('2098-01-01T00:00:00.000Z')

  beforeAll(async () => {
    for (const [index, ref] of OWNERS.entries())
      await pg.store.appendEntry(ref, grantEntry({ idempotencyKey: `ov-${String(index)}` }))
    await pg.store.appendEntry(
      GRANTED,
      grantEntry({ idempotencyKey: 'far', amountNanoUsd: 5n, expiresAt: FAR })
    )
    await pg.store.appendEntry(
      GRANTED,
      grantEntry({ idempotencyKey: 'near', amountNanoUsd: 7n, expiresAt: NEAR })
    )
    // Not in effect when appended, so the balance does not hold it yet; it is the next expiry once it is in effect, as the breakdown reads it.
    await pg.store.appendEntry(
      GRANTED,
      grantEntry({
        idempotencyKey: 'future',
        amountNanoUsd: 9n,
        effectiveAt: new Date('2097-01-01T00:00:00.000Z'),
        expiresAt: new Date('2097-06-01T00:00:00.000Z')
      })
    )
  })

  /** Invariant: walked at every page size, the listing returns each wallet once, in key order, and tenant filters keep only that tenant. */
  it.each([1, 2, 3, 5, 9])('walks the wallets in key order at page size %i', async (size) => {
    const seen: string[] = []
    let after: { tenantId: string; ownerType: string; ownerId: string } | undefined
    for (let guard = 0; guard < 20; guard += 1) {
      const rows = await pg.store.listWallets({
        tenantId: undefined,
        limit: size,
        ...(after === undefined ? {} : { after })
      } as never)
      const mine = rows.filter((row) => row.tenantId.startsWith('ov-'))
      seen.push(...mine.map((row) => keyOf(row)))
      const last = rows[rows.length - 1]
      if (rows.length < size || last === undefined) break
      after = { tenantId: last.tenantId, ownerType: last.ownerType, ownerId: last.ownerId }
    }
    expect(seen).toEqual(KEY_ORDER.map(keyOf))
  })

  it('keeps one tenant and one owner type, and never leaks another tenant', async () => {
    const tenant = await pg.store.listWallets({ tenantId: 'ov-a', limit: 50 })
    expect(tenant.map(keyOf)).toEqual(KEY_ORDER.filter((r) => r.tenantId === 'ov-a').map(keyOf))
    const users = await pg.store.listWallets({ tenantId: 'ov-b', ownerType: 'user', limit: 50 })
    expect(users.map(keyOf)).toEqual(['ov-b/user/u1'])
    await expect(pg.store.listWallets({ tenantId: 'ov-none', limit: 5 })).resolves.toEqual([])
  })

  /** Invariant: the next expiry is the earliest end among the grants in effect and not run out at `now`, credited to the balance or not, and none when there is none. */
  it('gives the next expiry at the instant asked', async () => {
    const at = async (now?: Date): Promise<Date | null> => {
      const rows = await pg.store.listWallets({
        tenantId: 'ov-a',
        ownerType: 'user',
        limit: 50,
        ...(now === undefined ? {} : { now })
      })
      return rows.find((row) => row.ownerId === 'u2')?.nextExpiresAt ?? null
    }
    expect(await at(new Date('2026-12-24T00:00:00.000Z'))).toEqual(NEAR)
    expect(await at(new Date('2098-06-01T00:00:00.000Z'))).toEqual(FAR)
    expect(await at(new Date('2099-06-01T00:00:00.000Z'))).toBeNull()
    // A grant in effect that no entry has credited to the balance yet is still the next expiry.
    expect(await at(new Date('2097-03-01T00:00:00.000Z'))).toEqual(
      new Date('2097-06-01T00:00:00.000Z')
    )
    const other = await pg.store.listWallets({ tenantId: 'ov-a', ownerType: 'team', limit: 5 })
    expect(other[0]?.nextExpiresAt).toBeNull()
  })

  /** Invariant: at any instant the listing names the same earliest expiry as the balance breakdown of the wallet. */
  it.each(['2026-12-24', '2097-03-01', '2097-07-01', '2098-06-01', '2099-06-01'])(
    'names the earliest expiry the balance breakdown names at %s',
    async (day) => {
      const now = new Date(`${day}T00:00:00.000Z`)
      const wallet = (
        await pg.store.listWallets({ tenantId: 'ov-a', ownerType: 'user', limit: 50, now })
      ).find((r) => r.ownerId === 'u2')
      const breakdown = await pg.store.balanceBreakdown(GRANTED, now)
      const ends = breakdown.buckets
        .flatMap((bucket) => (bucket.expiresAt === undefined ? [] : [bucket.expiresAt.getTime()]))
        .sort((a, b) => a - b)
      expect(wallet?.nextExpiresAt?.getTime() ?? null).toBe(ends[0] ?? null)
    }
  )

  /** Invariant: the last movement is the newest entry of the wallet, and held equals what the owner's open holds reserve. */
  it('gives the last movement and what the holds reserve', async () => {
    const [row] = await pg.store.listWallets({ tenantId: 'ov-a', ownerType: 'team', limit: 5 })
    const entries = await pg.store.listEntries(TEAM)
    expect(row?.lastMovementAt).toEqual(entries.entries[0]?.createdAt)
    expect(row?.heldNanoUsd).toBe(0n)

    const hold = await app.metering.hold(e2eContext({ idempotencyKey: 'ov-hold' }), ESTIMATE)
    const rows = await pg.store.listWallets({ tenantId: 'e2e', limit: 50 })
    const owner = rows.find((r) => r.ownerId === 'u1')
    expect(owner?.heldNanoUsd).toBe((await pg.store.heldFor({ ...e2eWallet() })).nanoUsd)
    expect(owner?.heldNanoUsd).toBeGreaterThan(0n)
    await app.metering.release(hold, e2eContext(), 'released by the test')
    const after = await pg.store.listWallets({ tenantId: 'e2e', limit: 50 })
    expect(after.find((r) => r.ownerId === 'u1')?.heldNanoUsd).toBe(0n)
  })
})

function e2eWallet(): WalletRef {
  return { tenantId: 'e2e', ownerType: 'user', ownerId: 'u1' }
}

describe('listByTenant against PostgreSQL', () => {
  const NOW = new Date('2026-12-24T12:00:00.000Z')
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const make = async (
      name: string,
      tenantId: string,
      over: Record<string, unknown> = {}
    ): Promise<void> => {
      const budget = await app.budgets.upsertBudget({
        tenantId,
        scope: { type: 'user', id: name },
        window: 'month',
        limitNanoUsd: 10n,
        ...over
      } as never)
      ids[name] = budget.id
    }
    await make('b1', 'bl-a')
    await make('b2', 'bl-a', { features: ['chat'] })
    await make('b3', 'bl-a', { features: ['other'] })
    await make('b4', 'bl-a', { expiresAt: new Date('2026-01-01T00:00:00.000Z') })
    await make('b5', 'bl-a', { scope: { type: 'team', id: 'b5' } })
    await make('c1', 'bl-b')
  })

  const list = async (over: Record<string, unknown> = {}): Promise<Budget[]> =>
    pg.store.listByTenant({
      tenantId: 'bl-a',
      includeExpired: true,
      now: NOW,
      limit: 50,
      ...over
    })

  /** Invariant: the order is (createdAt, id), and walking at every page size returns each budget of the tenant once. */
  it.each([1, 2, 3, 5])('walks the budgets of one tenant at page size %i', async (size) => {
    const all = await list()
    expect(all.map((b) => b.tenantId)).toEqual(all.map(() => 'bl-a'))
    expect(all).toHaveLength(5)
    const order = [...all].sort(
      (x, y) =>
        x.createdAt.getTime() - y.createdAt.getTime() || Number(x.id > y.id) - Number(x.id < y.id)
    )
    expect(all.map((b) => b.id)).toEqual(order.map((b) => b.id))
    const walked: string[] = []
    let after: { createdAt: Date; id: string } | undefined
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await list({ limit: size, ...(after === undefined ? {} : { after }) })
      walked.push(...page.map((b) => b.id))
      const last = page[page.length - 1]
      if (page.length < size || last === undefined) break
      after = { createdAt: last.createdAt, id: last.id }
    }
    expect(walked).toEqual(all.map((b) => b.id))
  })

  it('filters by scope, by feature and by expiry, and stays inside the tenant', async () => {
    const names = async (over: Record<string, unknown>): Promise<(string | undefined)[]> =>
      (await list(over)).map((b) => Object.keys(ids).find((k) => ids[k] === b.id))
    expect(await names({ scopeType: 'team' })).toEqual(['b5'])
    expect(await names({ scopeType: 'user', scopeId: 'b1' })).toEqual(['b1'])
    expect((await names({ feature: 'chat' })).sort()).toEqual(['b1', 'b2', 'b4', 'b5'])
    expect(await names({ includeExpired: false })).not.toContain('b4')
    expect(await names({ includeExpired: true })).toContain('b4')
    expect((await list({ tenantId: 'bl-b' })).map((b) => b.id)).toEqual([ids.c1])
    await expect(list({ tenantId: 'bl-none' })).resolves.toEqual([])
  })

  /** Invariant: the page is read through the `(tenantId, createdAt, id)` index, in its order, with no sort of the tenant's budgets. */
  it('serves the listing from the (tenantId, createdAt, id) index with no sort', async () => {
    await pg.prisma.$executeRawUnsafe(
      `INSERT INTO "ai_budgets" ("id","tenantId","scopeType","scopeId","window","softThresholds","createdAt","updatedAt")
       SELECT 'bulk-' || g, 'bl-big', 'user', 'u' || g, 'month', '[]'::jsonb, now() - (g || ' seconds')::interval, now()
       FROM generate_series(1, 20000) g`
    )
    await pg.prisma.$executeRawUnsafe('ANALYZE "ai_budgets"')
    const statement = budgetsByTenantSql({
      tenantId: 'bl-big',
      includeExpired: false,
      now: NOW,
      limit: 26,
      after: { createdAt: new Date('2026-12-23T00:00:00.000Z'), id: 'bulk-1' }
    })
    const plan = await pg.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Record<string, string>[]>(
        `EXPLAIN ${statement.text}`,
        ...statement.values
      )
      return rows.map((row) => Object.values(row).join(' ')).join('\n')
    })
    expect(plan).toContain('ai_budgets_tenantId_createdAt_id_idx')
    expect(plan).not.toMatch(/Sort/)
  })
})
