/**
 * @fileoverview Testcontainers proof of the Prisma wallet + budget halves (spec
 * §9.4, §10.8, §15.2). The store-agnostic wallet and budget CONTRACT suites run
 * here against real PostgreSQL UNCHANGED — the same assertions that pass on the
 * in-memory fakes prove the raw-SQL conditional debit/consume are atomic on the
 * database. Extra scenarios exercise two independent `PrismaClient` connections
 * racing a debit and a consume, the grant burn-down allocation trail, and the
 * §15.2 error-mapping rows.
 * @layer test
 */

import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import type { WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { grantEntry, debitEntry, runWalletStoreContract } from '../contracts/wallet-store.contract'
import { delta, runBudgetStoreContract } from '../contracts/budget-store.contract'
import { POSTGRES_IMAGE } from './images'
import { shippedMigrationSql } from './migration-files'

/**
 * Build a client for a Testcontainers database.
 *
 * Prisma 7 removed `datasourceUrl` from the constructor: a client is now opened
 * through a driver adapter, so the connection string reaches the database through
 * `@prisma/adapter-pg` rather than through Prisma's own engine. The library never
 * does this — the host application constructs the client and hands it over — so
 * this lives in the test harness, which is the only place here that owns one.
 */
function clientFor(url: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
}

/** Split the shipped migration into individual statements. */
function migrationStatements(): string[] {
  return shippedMigrationSql()
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
}

let container: StartedPostgreSqlContainer
let prisma: PrismaClient
let prismaB: PrismaClient
let store: PrismaAiTokensStore
let storeB: PrismaAiTokensStore

/** Wipe the wallet tables between contract tests so each gets a fresh wallet. */
async function truncateWallets(): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "ai_wallet_debit_allocations", "ai_wallet_entries", "ai_wallets" CASCADE'
  )
}

/** Wipe the budget tables between contract tests. */
async function truncateBudgets(): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "ai_budget_windows", "ai_budgets" CASCADE')
}

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).start()
  const url = container.getConnectionUri()
  prisma = clientFor(url)
  prismaB = clientFor(url)
  for (const statement of migrationStatements()) await prisma.$executeRawUnsafe(statement)
  store = new PrismaAiTokensStore(prisma)
  storeB = new PrismaAiTokensStore(prismaB)
}, 180_000)

afterAll(async () => {
  await prisma.$disconnect()
  await prismaB.$disconnect()
  await container.stop()
})

runWalletStoreContract('Prisma / PostgreSQL', async () => {
  await truncateWallets()
  return {
    store,
    skew: async (ref: WalletRef, value: bigint): Promise<void> => {
      await prisma.$executeRaw`UPDATE "ai_wallets" SET "balanceNanoUsd" = ${value} WHERE "tenantId" = ${ref.tenantId} AND "ownerType" = ${ref.ownerType} AND "ownerId" = ${ref.ownerId}`
    },
    now: async (): Promise<Date> => {
      const rows = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`
      return rows[0]?.now ?? new Date()
    },
    advance: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  }
})

runBudgetStoreContract('Prisma / PostgreSQL', async () => {
  await truncateBudgets()
  return store
})

describe('PrismaAiTokensStore wallet + budget halves (real connections)', () => {
  const ref: WalletRef = { tenantId: 'e2e', ownerType: 'user', ownerId: 'u1' }

  /** Two independent connections racing a debit against a balance for one: exactly one wins. */
  it('lets exactly one of two connections win a debit race', async () => {
    await truncateWallets()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'g1', amountNanoUsd: 100n }))
    const [a, b] = await Promise.all([
      store.conditionalDebit(ref, debitEntry(80n, { idempotencyKey: 'race-a' }), 0n),
      storeB.conditionalDebit(ref, debitEntry(80n, { idempotencyKey: 'race-b' }), 0n)
    ])
    expect([a, b].filter((entry) => entry === null)).toHaveLength(1)
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(20n)
  })

  /** Two connections racing a consume with headroom for one: exactly one wins. */
  it('lets exactly one of two connections win a consume race', async () => {
    await truncateBudgets()
    await store.upsert({
      id: 'race',
      tenantId: 'e2e',
      scope: { type: 'tenant', id: 'e2e' },
      window: 'total',
      softThresholds: [],
      policy: 'block'
    })
    const windowStart = new Date('2026-06-01T00:00:00.000Z')
    const [a, b] = await Promise.all([
      store.conditionalConsume('race', windowStart, delta(80n), { nanoUsd: 100n }),
      storeB.conditionalConsume('race', windowStart, delta(80n), { nanoUsd: 100n })
    ])
    expect([a, b].filter((ok) => ok)).toHaveLength(1)
    expect((await store.getWindow('race', windowStart))?.spentNanoUsd).toBe(80n)
  })

  /** A debit spanning two grants burns the soonest-expiring first and records the allocation trail. */
  it('records the grant burn-down allocation trail', async () => {
    await truncateWallets()
    await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'soon',
        amountNanoUsd: 30n,
        expiresAt: new Date('2027-01-01T00:00:00.000Z')
      })
    )
    await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'late',
        amountNanoUsd: 30n,
        expiresAt: new Date('2030-01-01T00:00:00.000Z')
      })
    )
    const debit = await store.conditionalDebit(ref, debitEntry(40n, { idempotencyKey: 'span' }), 0n)
    const allocations = await prisma.$queryRaw<{ sum: bigint; rows: bigint }[]>`
      SELECT COALESCE(SUM("amountNanoUsd"), 0)::bigint AS "sum", COUNT(*)::bigint AS "rows"
      FROM "ai_wallet_debit_allocations" WHERE "debitEntryId" = ${debit?.id ?? ''}
    `
    expect(allocations[0]?.sum).toBe(40n)
    expect(allocations[0]?.rows).toBe(2n)
    const open = await store.openGrants(ref, 'expiry')
    expect(open.reduce((total, grant) => total + grant.remainingNanoUsd, 0n)).toBe(20n) // 60 granted − 40 debited
  })

  /** A wallet-entry replay returns the stored entry; a key reuse with a different payload conflicts (§15.2). */
  it('maps wallet-entry idempotency replay and conflict', async () => {
    await truncateWallets()
    const first = await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'idem', amountNanoUsd: 50n })
    )
    const replay = await store.appendEntry(
      ref,
      grantEntry({ idempotencyKey: 'idem', amountNanoUsd: 50n })
    )
    expect(replay.id).toBe(first.id)
    await expect(
      store.appendEntry(ref, grantEntry({ idempotencyKey: 'idem', amountNanoUsd: 99n }))
    ).rejects.toMatchObject({
      isAiTokensLedgerConflict: true
    })
  })

  /**
   * An entry that holds an expired grant's expiry key (written outside the store) refuses the debit instead of
   * keeping the expired credit spendable. The operator learns which wallet, key and grant from the error's cause,
   * which a server-side log reads; the response body carries neither.
   */
  it('refuses a debit when the expiry key of an expired grant is taken by another entry', async () => {
    await truncateWallets()
    const grant = await store.appendEntry(
      ref,
      grantEntry({
        idempotencyKey: 'exp',
        amountNanoUsd: 100n,
        expiresAt: new Date(Date.now() + 1_000)
      })
    )
    const wallet = await store.getWallet(ref)
    await prisma.$executeRaw`INSERT INTO "ai_wallet_entries" ("id", "walletId", "type", "amountNanoUsd", "idempotencyKey") VALUES ('foreign', ${wallet?.id}, 'refund', 1, ${`expiry:${grant.id}`})`
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    const error = (await store
      .conditionalDebit(ref, debitEntry(50n, { idempotencyKey: 'after' }), 0n)
      .catch((e: unknown) => e)) as AiTokensException
    expect(error).toBeInstanceOf(AiTokensException)
    expect(error.getResponse()).toMatchObject({
      error: {
        code: 'AI_TOKENS_INVALID_CONFIG',
        message: expect.stringContaining('reserved wallet entry is held') as unknown
      }
    })
    expect(error.message).toContain('reserved wallet entry is held')
    const body = JSON.stringify(error.getResponse())
    for (const id of [wallet?.id, grant.id, `expiry:${grant.id}`]) expect(body).not.toContain(id)
    const cause = (error.cause as Error).message
    for (const id of [wallet?.id, grant.id, `expiry:${grant.id}`]) expect(cause).toContain(id)
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(100n)
  })

  /**
   * A connection-level failure becomes a store error whose body names no host or password, and whose cause chain
   * (what a server-side log prints) carries no password either, whether the server refuses the password or is
   * not listening.
   */
  it.each([
    ['rejected password', (uri: URL) => uri, 'AI_TOKENS_STORE_ERROR'],
    [
      'closed port',
      (uri: URL) => {
        uri.port = '1'
        return uri
      },
      'AI_TOKENS_STORE_UNAVAILABLE'
    ]
  ])('keeps the database password out of the cause chain on a %s', async (_name, break_, code) => {
    const password = 'S3cretPw-9f2c'
    const uri = new URL(container.getConnectionUri())
    uri.password = password
    const bad = clientFor(break_(uri).toString())
    try {
      const error = (await new PrismaAiTokensStore(bad)
        .appendEntry(ref, grantEntry({ idempotencyKey: 'pw', amountNanoUsd: 1n }))
        .catch((e: unknown) => e)) as AiTokensException
      expect(error).toBeInstanceOf(AiTokensException)
      expect(error.getResponse()).toMatchObject({ error: { code } })
      expect(JSON.stringify(error.getResponse())).not.toContain(password)
      let walked = ''
      let link: unknown = error.cause
      for (let depth = 0; typeof link === 'object' && link !== null && depth < 8; depth++) {
        const node = link as {
          message?: unknown
          stack?: unknown
          cause?: unknown
          errors?: unknown[]
        }
        for (const member of node.errors ?? [])
          walked += `${String((member as { message?: unknown }).message)}\n${String((member as { stack?: unknown }).stack)}\n`
        walked += `${String(node.message)}\n${String(node.stack)}\n${JSON.stringify(link, Object.getOwnPropertyNames(link))}\n`
        link = node.cause
      }
      expect(walked.length).toBeGreaterThan(0)
      expect(walked).not.toContain(password)
    } finally {
      await bad.$disconnect()
    }
  })

  /**
   * The store recognises its activation entry by its shape (type, reason and the grant's amount), not by the key alone.
   * A row that holds the key with another shape, written outside the store, refuses the debit and the reconcile with
   * the wallet, key and grant on the cause, instead of making the grant look credited and never crediting it.
   */
  it.each([
    ['a host marker of amount zero', 'adjustment', 'host marker', 0n],
    ['the store reason with another amount', 'adjustment', 'grant activated', 1n],
    ['the store reason and amount with another type', 'refund', 'grant activated', 100n]
  ])(
    "refuses a debit and a reconcile when a due grant's activation key holds %s",
    async (_name, type, reason, amount) => {
      await truncateWallets()
      const scheduled = await store.appendEntry(
        ref,
        grantEntry({
          idempotencyKey: 'sched',
          amountNanoUsd: 100n,
          effectiveAt: new Date(Date.now() + 1_500)
        })
      )
      const wallet = await store.getWallet(ref)
      await prisma.$executeRaw`INSERT INTO "ai_wallet_entries" ("id", "walletId", "type", "amountNanoUsd", "idempotencyKey", "reason") VALUES ('foreign-marker', ${wallet?.id}, ${type}, ${amount}, ${`activate:${scheduled.id}`}, ${reason})`
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      for (const call of [
        () => store.conditionalDebit(ref, debitEntry(10n, { idempotencyKey: 'after' }), 0n),
        () => store.reconcile(ref)
      ]) {
        const error = (await call().catch((e: unknown) => e)) as AiTokensException
        expect(error).toBeInstanceOf(AiTokensException)
        expect(error.getResponse()).toMatchObject({
          error: {
            code: 'AI_TOKENS_INVALID_CONFIG',
            message: expect.stringContaining('reserved wallet entry is held') as unknown
          }
        })
        expect(error.message).toContain('reserved wallet entry is held')
        for (const id of [wallet?.id, scheduled.id, `activate:${scheduled.id}`]) {
          expect(JSON.stringify(error.getResponse())).not.toContain(id)
          expect((error.cause as Error).message).toContain(id)
        }
      }
    }
  )

  /** A debit with no headroom affects no row and returns null (never a store error, §15.2). */
  it('returns null on an insufficient conditional debit', async () => {
    await truncateWallets()
    await store.appendEntry(ref, grantEntry({ idempotencyKey: 'small', amountNanoUsd: 10n }))
    expect(
      await store.conditionalDebit(ref, debitEntry(50n, { idempotencyKey: 'over' }), 0n)
    ).toBeNull()
    expect((await store.getWallet(ref))?.balanceNanoUsd).toBe(10n) // unchanged
  })

  /** A debit against a nonexistent wallet returns null (mapped to insufficient credits by the service). */
  it('returns null when debiting a nonexistent wallet', async () => {
    await truncateWallets()
    const missing: WalletRef = { tenantId: 'e2e', ownerType: 'user', ownerId: 'ghost' }
    expect(
      await store.conditionalDebit(missing, debitEntry(10n, { idempotencyKey: 'x' }), 0n)
    ).toBeNull()
  })

  /** A budget window row is deleted with its budget (remove clears windows first). */
  it('removes a budget and its windows', async () => {
    await truncateBudgets()
    const budget = await store.upsert({
      tenantId: 'e2e',
      scope: { type: 'user', id: 'u1' },
      limitNanoUsd: 100n,
      window: 'month',
      softThresholds: [],
      policy: 'block'
    })
    const windowStart = new Date('2026-06-01T00:00:00.000Z')
    await store.conditionalConsume(budget.id, windowStart, delta(10n), { nanoUsd: 100n })
    await store.remove({ tenantId: 'e2e', id: budget.id })
    expect(await store.findBudgetById({ tenantId: 'e2e', id: budget.id })).toBeNull()
    expect(await store.getWindow(budget.id, windowStart)).toBeNull()
  })

  /** findMatching returns the exact scope and tenant-wide budgets, excluding expired ones. */
  it('matches scope and tenant-wide budgets, excluding expired', async () => {
    await truncateBudgets()
    await store.upsert({
      tenantId: 'e2e',
      scope: { type: 'user', id: 'u1' },
      limitNanoUsd: 100n,
      window: 'month',
      softThresholds: [],
      policy: 'block'
    })
    await store.upsert({
      tenantId: 'e2e',
      scope: { type: 'tenant', id: 'e2e' },
      limitTokens: 1_000,
      window: 'month',
      softThresholds: [],
      policy: 'block'
    })
    await store.upsert({
      tenantId: 'e2e',
      scope: { type: 'user', id: 'u1' },
      limitCount: 5,
      window: 'month',
      softThresholds: [],
      policy: 'block',
      expiresAt: new Date('2020-01-01T00:00:00.000Z')
    })
    const matched = await store.findMatching('e2e', { type: 'user', id: 'u1' })
    expect(matched).toHaveLength(2) // user + tenant-wide; expired excluded
    const tenantWide = matched.find((budget) => budget.scope.type === 'tenant')
    expect(tenantWide?.limitTokens).toBe(1_000) // BigInt ↔ number round-trip
  })

  /** A custom-seconds window round-trips through its stored text encoding. */
  it('round-trips a custom-seconds window', async () => {
    await truncateBudgets()
    const budget = await store.upsert({
      tenantId: 'e2e',
      scope: { type: 'user', id: 'u1' },
      limitNanoUsd: 100n,
      window: { customSeconds: 86_400 },
      softThresholds: [0.9],
      policy: 'allow'
    })
    const reloaded = await store.findBudgetById({ tenantId: 'e2e', id: budget.id })
    expect(reloaded?.window).toEqual({ customSeconds: 86_400 })
    expect(reloaded?.softThresholds).toEqual([0.9])
    expect(reloaded?.policy).toBe('allow')
  })
})
