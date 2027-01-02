/**
 * @fileoverview E2E: the manager of a budget on real PostgreSQL with real concurrent connections. Two planes that save one new id
 * at once leave the winner's row and refuse the other; a budget of one plane refuses twenty parallel calls of another and stays
 * byte for byte as it was; a save of the owner that races a removal of another plane lands; a claim of a budget with no manager
 * always lands and leaves the row under its manager, whichever of it and a racing removal runs first; a save that names none keeps the manager a racing claim wrote; a removal that races a consume of an
 * existing or a new window does not deadlock; and migration 0007 adds its column without rewriting the table.
 * @layer test
 */

import type { Budget } from '@bymax-one/nest-ai-tokens/shared'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { startPostgres, type PostgresFixture } from './harness'
import { migrationSqlStartingWith } from './migration-files'

let pg: PostgresFixture

beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)
afterAll(async () => {
  await pg.stop()
})
beforeEach(async () => {
  await pg.prisma.$executeRawUnsafe('TRUNCATE TABLE "ai_budget_windows", "ai_budgets" CASCADE')
})

const TENANT = 'e2e'
const KEY = (id: string): { tenantId: string; id: string } => ({ tenantId: TENANT, id })
const CREATED = new Date('2026-06-01T00:00:00.000Z')
const WINDOW = new Date('2026-06-01T00:00:00.000Z')

function input(
  over: Partial<Omit<Budget, 'id' | 'managedBy'>> & { id?: string } = {}
): Parameters<PrismaAiTokensStore['replace']>[0] {
  return {
    tenantId: TENANT,
    scope: { type: 'user', id: 'u1' },
    limitNanoUsd: 1n,
    window: 'day',
    softThresholds: [0.8],
    policy: 'block',
    createdAt: CREATED,
    ...over
  }
}

/** The code of a refusal, or `'ok'` when the call went through. */
async function outcome(call: Promise<unknown>): Promise<string> {
  try {
    await call
    return 'ok'
  } catch (error) {
    if (!(error instanceof AiTokensException)) return 'other'
    return (error.getResponse() as { error: { code: string } }).error.code
  }
}

async function row(id: string): Promise<Record<string, unknown> | undefined> {
  const rows = await pg.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    'SELECT * FROM "ai_budgets" WHERE "id" = $1',
    id
  )
  return rows[0]
}

async function windows(id: string): Promise<number> {
  const rows = await pg.prisma.$queryRawUnsafe<{ n: bigint }[]>(
    'SELECT count(*) AS n FROM "ai_budget_windows" WHERE "budgetId" = $1',
    id
  )
  return Number(rows[0]?.n)
}

/** A budget of `platform` with one window that holds spend. */
async function platformBudget(id: string, managedBy: string | null = 'platform'): Promise<void> {
  await pg.store.upsert(input({ id }))
  if (managedBy !== null) await pg.store.replaceManaged(input({ id }), managedBy)
  await pg.store.conditionalConsume(id, WINDOW, { nanoUsd: 1n, tokens: 0, count: 0 }, {})
}

describe('the manager of a budget under concurrent writers', () => {
  it('lets one of two planes create a fresh id and refuses the other, whichever comes first', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = `fresh-${String(round)}`
      const results = await Promise.all([
        outcome(pg.store.replaceManaged(input({ id, limitNanoUsd: 10n }), 'platform')),
        outcome(pg.storeB.replaceManaged(input({ id, limitNanoUsd: 20n }), 'tenant'))
      ])
      expect([...results].sort()).toEqual(['AI_TOKENS_BUDGET_MANAGED', 'ok'])
      const stored = await row(id)
      const winner = results[0] === 'ok' ? 'platform' : 'tenant'
      expect(stored?.managedBy).toBe(winner)
      expect(stored?.limitNanoUsd).toBe(winner === 'platform' ? 10n : 20n)
    }
  })

  it('refuses twenty parallel calls of another plane and leaves the budget and its windows as they were', async () => {
    await platformBudget('held')
    const before = await row('held')
    const calls: Promise<string>[] = []
    for (let i = 0; i < 20; i += 1) {
      const store = i % 2 === 0 ? pg.store : pg.storeB
      const kind = i % 3
      if (kind === 0)
        calls.push(
          outcome(store.replaceManaged(input({ id: 'held', limitNanoUsd: 99n }), 'tenant'))
        )
      else if (kind === 1) calls.push(outcome(store.removeManaged(KEY('held'), 'tenant')))
      else
        calls.push(
          outcome(
            store.rotate(KEY('held'), {
              anchorAt: new Date('2026-07-01T00:00:00.000Z'),
              windowStart: new Date('2026-07-01T00:00:00.000Z'),
              managedBy: 'tenant'
            })
          )
        )
    }
    expect(new Set(await Promise.all(calls))).toEqual(new Set(['AI_TOKENS_BUDGET_MANAGED']))
    expect(await row('held')).toEqual(before)
    expect(await windows('held')).toBe(1)
  })

  it('lands a save of the owner that races a removal of another plane, and refuses the removal', async () => {
    await platformBudget('held')
    const [save, removal] = await Promise.all([
      outcome(pg.store.replaceManaged(input({ id: 'held', limitNanoUsd: 7n }), 'platform')),
      outcome(pg.storeB.removeManaged(KEY('held'), 'tenant'))
    ])
    expect([save, removal]).toEqual(['ok', 'AI_TOKENS_BUDGET_MANAGED'])
    expect((await row('held'))?.limitNanoUsd).toBe(7n)
    expect(await windows('held')).toBe(1)
  })

  it('lands a claim of a budget with no manager, whichever of it and a racing removal runs first', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = `open-${String(round)}`
      await pg.store.upsert(input({ id }))
      const [claim, removal] = await Promise.all([
        outcome(pg.store.replaceManaged(input({ id, limitNanoUsd: 5n }), 'platform')),
        outcome(pg.storeB.removeManaged(KEY(id), 'tenant'))
      ])
      // The claim always lands and the row ends under its manager. Either order is valid: the removal
      // ran first and the claim created the row again (both answer ok), or the claim ran first and
      // refused the removal.
      expect(claim).toBe('ok')
      expect((await row(id))?.managedBy).toBe('platform')
      expect(['ok', 'AI_TOKENS_BUDGET_MANAGED']).toContain(removal)
    }
  })

  it('keeps the manager a racing claim wrote when a save names none', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = `plain-${String(round)}`
      await pg.store.upsert(input({ id }))
      await Promise.all([
        pg.store.replaceManaged(input({ id, limitNanoUsd: 3n }), 'platform'),
        pg.storeB.replace(input({ id, limitNanoUsd: 4n }))
      ])
      expect((await row(id))?.managedBy).toBe('platform')
    }
  })

  it.each([
    ['an existing window', WINDOW],
    ['a new window', new Date('2026-08-01T00:00:00.000Z')]
  ])(
    'removes a budget while it is consumed on %s without a deadlock',
    async (_label, start) => {
      for (let round = 0; round < 10; round += 1) {
        const id = `busy-${String(round)}`
        await platformBudget(id)
        const results = await Promise.all([
          pg.storeB.removeManaged(KEY(id), 'platform'),
          ...Array.from({ length: 5 }, () =>
            pg.store
              .conditionalConsume(id, start, { nanoUsd: 1n, tokens: 0, count: 0 }, {})
              .catch(() => false)
          )
        ])
        expect(results[0]).not.toBeNull()
        expect(await row(id)).toBeUndefined()
        expect(await windows(id)).toBe(0)
      }
    },
    120_000
  )
})

describe('migration 0007', () => {
  it('adds the column without rewriting the table and rolls back', async () => {
    const sql = migrationSqlStartingWith('0007')
    await pg.prisma.$executeRawUnsafe('ALTER TABLE "ai_budgets" DROP COLUMN IF EXISTS "managedBy"')
    await pg.prisma.$executeRawUnsafe(
      `INSERT INTO "ai_budgets" ("id", "tenantId", "scopeType", "scopeId", "limitNanoUsd", "window", "softThresholds", "policy", "createdAt", "updatedAt")
       VALUES ('old', 'e2e', 'user', 'u1', 1, 'day', '{}', 'block', now(), now())`
    )
    const file = async (): Promise<bigint> => {
      const rows = await pg.prisma.$queryRawUnsafe<{ f: bigint }[]>(
        `SELECT relfilenode::bigint AS f FROM pg_class WHERE relname = 'ai_budgets'`
      )
      return rows[0]?.f ?? 0n
    }
    const before = await file()
    await pg.prisma.$executeRawUnsafe(sql)
    expect(await file()).toBe(before)
    expect((await row('old'))?.managedBy).toBeNull()
    await pg.prisma.$executeRawUnsafe('ALTER TABLE "ai_budgets" DROP COLUMN "managedBy"')
    await pg.prisma.$executeRawUnsafe(sql)
    expect((await row('old'))?.managedBy).toBeNull()
  })
})
