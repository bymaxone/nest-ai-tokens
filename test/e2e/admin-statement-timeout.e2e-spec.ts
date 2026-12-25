/**
 * @fileoverview E2E: the bound that ends a statement is the database's, not the admin read's. A pool whose `statement_timeout` is
 * short serves an admin read that a table lock holds up; the database ends the statement, the caller gets
 * `AI_TOKENS_STORE_UNAVAILABLE`, and no backend is left running it. The admin `timeoutMs` is far above the `statement_timeout`, so
 * the wait cannot have ended by the admin timer.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { AiTokensErrorResponse } from '@bymax-one/nest-ai-tokens/shared'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminService } from '../../src/admin/admin.service'
import { grantEntry } from '../contracts/wallet-store.contract'
import { startPostgres, type PostgresFixture } from './harness'

const STATEMENT_TIMEOUT_MS = 700
const ADMIN_TIMEOUT_MS = 60_000

let pg: PostgresFixture
let bounded: PrismaClient
let admin: AiTokensAdminService
let close: () => Promise<void>

beforeAll(async () => {
  pg = await startPostgres()
  await pg.store.appendEntry(
    { tenantId: 'stmt', ownerType: 'user', ownerId: 'u1' },
    grantEntry({ idempotencyKey: 'seed' })
  )
  bounded = new PrismaClient({
    adapter: new PrismaPg({ connectionString: pg.url, statement_timeout: STATEMENT_TIMEOUT_MS })
  })
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store: new PrismaAiTokensStore(bounded),
        wallets: { overdraftNanoUsd: 0n },
        scopeResolver: (): never => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot({ timeoutMs: ADMIN_TIMEOUT_MS })
    ]
  }).compile()
  await moduleRef.init()
  admin = moduleRef.get(AiTokensAdminService)
  // The first query of a client loads the engine and connects; do it here, and show the read works on this pool.
  const warm = await admin.listWallets({ tenantId: 'stmt' })
  expect(warm.items).toHaveLength(1)
  close = async () => {
    await moduleRef.close()
    await bounded.$disconnect()
  }
}, 180_000)
afterAll(async () => {
  await close()
  await pg.stop()
})

/** How many backends, other than the one that asks, are running a statement that reads the wallets table. */
async function runningReads(): Promise<{ running: number; waitingOnLock: number }> {
  const rows = await pg.prismaB.$queryRawUnsafe<{ running: number; waiting: number }[]>(
    `SELECT count(*)::int AS running, (count(*) FILTER (WHERE wait_event_type = 'Lock'))::int AS waiting
     FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND query ILIKE '%ai_wallets%'`
  )
  return { running: rows[0]?.running ?? -1, waitingOnLock: rows[0]?.waiting ?? -1 }
}

/** Holds an ACCESS EXCLUSIVE lock on the wallets table from another connection until released. */
function holdWalletsLock(): { taken: Promise<void>; release: () => void; done: Promise<void> } {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let locked: () => void = () => undefined
  const taken = new Promise<void>((resolve) => {
    locked = resolve
  })
  const done = pg.prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "ai_wallets" IN ACCESS EXCLUSIVE MODE')
      locked()
      await held
    },
    { timeout: 120_000, maxWait: 30_000 }
  )
  return { taken, release, done }
}

/** Whether a backend is seen waiting on a lock for a statement that reads the wallets table, before the read settles. */
async function sawReadWaiting(settled: () => boolean): Promise<boolean> {
  while (!settled()) {
    if ((await runningReads()).waitingOnLock > 0) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return false
}

describe('a statement held up by a lock, on a pool with a statement_timeout', () => {
  /** Invariant: the database ends the statement, the caller is told the store is unavailable, and nothing keeps running. */
  it('item 9: answers AI_TOKENS_STORE_UNAVAILABLE when the database ends the statement, and leaves no backend running it', async () => {
    const lock = holdWalletsLock()
    try {
      await lock.taken
      const startedAt = Date.now()
      const read = admin.listWallets({ tenantId: 'stmt' }).then(
        () => undefined,
        (error: unknown) => error as AiTokensException
      )
      let settled = false
      void read.then(() => {
        settled = true
      })
      // The read is waiting on the lock, inside the database, before the statement_timeout has ended it.
      expect(await sawReadWaiting(() => settled)).toBe(true)

      const failure = await read
      const elapsed = Date.now() - startedAt
      expect((failure?.getResponse() as AiTokensErrorResponse | undefined)?.error.code).toBe(
        'AI_TOKENS_STORE_UNAVAILABLE'
      )
      expect(elapsed).toBeGreaterThanOrEqual(STATEMENT_TIMEOUT_MS - 50)
      expect(elapsed).toBeLessThan(ADMIN_TIMEOUT_MS / 4)
      // The database ended it: the admin timer would have said so with a reason.
      expect(
        (failure?.getResponse() as { error: { details?: { reason?: string } } }).error.details
          ?.reason
      ).toBeUndefined()
      expect(await runningReads()).toEqual({ running: 0, waitingOnLock: 0 })
    } finally {
      lock.release()
      await lock.done
    }
  }, 60_000)
})
