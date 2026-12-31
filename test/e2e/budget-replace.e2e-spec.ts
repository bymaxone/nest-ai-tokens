/**
 * @fileoverview E2E: `PrismaAiTokensStore.replace` on real PostgreSQL with real concurrent connections. Two saves of one new id
 * create it once; two replaces of one id each report the row their own update changed; a row removed between the insert and the
 * lock is created by the retry; another tenant's id is refused and its row is left as it was; and `upsert` and `replace` store the
 * same columns. A group of cases under REPEATABLE READ and SERIALIZABLE pins the code a host sees when a save loses a race.
 * @layer test
 */

import type { Budget } from '@bymax-one/nest-ai-tokens/shared'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { startPostgres, type PostgresFixture } from './harness'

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

interface Gate {
  promise: Promise<void>
  open: () => void
}

function gate(): Gate {
  let open: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Settles with `'blocked'` when `work` has not finished within `ms`, so a lock wait shows as a result and not as a hang. */
async function within<T>(work: Promise<T>, ms = 4000): Promise<T | 'blocked'> {
  return Promise.race([work, pause(ms).then((): 'blocked' => 'blocked')])
}

interface Hooks {
  /** Runs after the insert answered no row, which means the id already exists. */
  afterConflict?: () => Promise<void>
  /** Runs after the row of the id is locked. */
  afterLock?: () => Promise<void>
  /** Runs before the update; may throw. */
  beforeUpdate?: () => Promise<void>
  isolation?: 'RepeatableRead' | 'Serializable'
}

/** A store over the container whose transaction runs `hooks` between its statements, on the real connection. */
function hookedStore(hooks: Hooks): PrismaAiTokensStore {
  const client = {
    $queryRawUnsafe: pg.prisma.$queryRawUnsafe.bind(pg.prisma),
    $executeRawUnsafe: pg.prisma.$executeRawUnsafe.bind(pg.prisma),
    $transaction: <R>(fn: (tx: never) => Promise<R>): Promise<R> =>
      pg.prisma.$transaction(
        (tx) =>
          fn({
            $executeRawUnsafe: tx.$executeRawUnsafe.bind(tx),
            $queryRawUnsafe: async (text: string, ...values: unknown[]): Promise<unknown> => {
              if (text.includes('UPDATE "ai_budgets"')) await hooks.beforeUpdate?.()
              const rows = await tx.$queryRawUnsafe<unknown[]>(text, ...values)
              if (text.includes('INSERT INTO "ai_budgets"') && rows.length === 0)
                await hooks.afterConflict?.()
              if (/ FOR (NO KEY )?UPDATE\b/.test(text)) await hooks.afterLock?.()
              return rows
            }
          } as never),
        hooks.isolation === undefined ? undefined : { isolationLevel: hooks.isolation }
      )
  }
  return new PrismaAiTokensStore(client)
}

const INSERT_BUDGET = `INSERT INTO "ai_budgets" ("id", "tenantId", "scopeType", "scopeId", "limitNanoUsd", "window", "softThresholds", "policy", "createdAt", "updatedAt")
  VALUES ($1, 'e2e', 'user', 'u1', 1, 'day', '{}', 'block', now(), now())`
const INSERT_WINDOW = `INSERT INTO "ai_budget_windows" ("id", "budgetId", "windowStart", "spentNanoUsd", "spentTokens", "spentCount", "updatedAt")
  VALUES (gen_random_uuid()::text, $1, now(), 0, 0, 0, now())`

/** A transaction on the second connection that runs `statement`, stays open until `release()`, and then commits or rolls back. */
function holdOpen(
  statement: string,
  id: string,
  outcome: 'commit' | 'rollback'
): { ready: Promise<void>; release: () => Promise<void> } {
  const ready = gate()
  const release = gate()
  const done = pg.prismaB
    .$transaction(async (tx) => {
      await tx.$executeRawUnsafe(statement, id)
      ready.open()
      await release.promise
      if (outcome === 'rollback') throw new Error('rollback')
    })
    .catch(() => undefined)
  return {
    ready: ready.promise,
    release: async () => {
      release.open()
      await done
    }
  }
}

/** Whether the row of `id` can be locked at once, which is not so while a transaction holds a conflicting lock on it. */
async function lockable(id: string): Promise<boolean> {
  try {
    await pg.prismaB.$transaction((tx) =>
      tx.$queryRawUnsafe('SELECT 1 FROM "ai_budgets" WHERE "id" = $1 FOR UPDATE NOWAIT', id)
    )
    return true
  } catch {
    return false
  }
}

async function codeOf(work: Promise<unknown>): Promise<{ code: string; cause: string }> {
  try {
    await work
  } catch (error) {
    return {
      code: ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code,
      cause: String((error as { cause?: unknown }).cause)
    }
  }
  return { code: 'none', cause: '' }
}

const CREATED = new Date('2026-06-01T00:00:00.000Z')

function input(
  over: Partial<Omit<Budget, 'id'>> & { id?: string } = {}
): Parameters<PrismaAiTokensStore['replace']>[0] {
  return {
    tenantId: 'e2e',
    scope: { type: 'user', id: 'u1' },
    limitNanoUsd: 1n,
    window: 'day',
    softThresholds: [0.8],
    policy: 'block',
    createdAt: CREATED,
    ...over
  }
}

async function row(id: string): Promise<Record<string, unknown> | undefined> {
  const rows = await pg.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    'SELECT * FROM "ai_budgets" WHERE "id" = $1',
    id
  )
  return rows[0]
}

async function count(id: string): Promise<number> {
  const rows = await pg.prisma.$queryRawUnsafe<{ n: bigint }[]>(
    'SELECT count(*) AS n FROM "ai_budgets" WHERE "id" = $1',
    id
  )
  return Number(rows[0]?.n)
}

describe('PrismaAiTokensStore.replace on PostgreSQL', () => {
  it('creates a new id once when two connections save it at the same time', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = `race-${String(round)}`
      const [a, b] = await Promise.all([
        pg.store.replace(input({ id, limitNanoUsd: 10n })),
        pg.storeB.replace(input({ id, limitNanoUsd: 20n }))
      ])
      const results = [a, b]
      const created = results.filter((r) => r.previous === null)
      const replaced = results.filter((r) => r.previous !== null)
      expect(created).toHaveLength(1)
      expect(replaced).toHaveLength(1)
      // The one that replaced saw exactly the row the other one wrote.
      expect(replaced[0]?.previous?.limitNanoUsd).toBe(created[0]?.budget.limitNanoUsd)
      expect(await count(id)).toBe(1)
    }
  })

  it('reports for each of two concurrent replaces the row its own update changed', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = `replace-${String(round)}`
      await pg.store.replace(input({ id, limitNanoUsd: 1n }))
      const [a, b] = await Promise.all([
        pg.store.replace(input({ id, limitNanoUsd: 10n })),
        pg.storeB.replace(input({ id, limitNanoUsd: 20n }))
      ])
      const first = a.previous?.limitNanoUsd === 1n ? a : b
      const second = first === a ? b : a
      expect(first.previous?.limitNanoUsd).toBe(1n)
      expect(second.previous?.limitNanoUsd).toBe(first.budget.limitNanoUsd)
      expect((await row(id))?.limitNanoUsd).toBe(second.budget.limitNanoUsd)
    }
  })

  it('creates the row when it is removed between the insert and the lock', async () => {
    await pg.store.replace(input({ id: 'gone', limitNanoUsd: 1n }))
    let removed = false
    const store = hookedStore({
      afterConflict: async () => {
        if (removed) return
        removed = true
        await pg.prismaB.$executeRawUnsafe('DELETE FROM "ai_budgets" WHERE "id" = $1', 'gone')
      }
    })
    const result = await store.replace(input({ id: 'gone', limitNanoUsd: 5n }))
    expect(removed).toBe(true)
    expect(result.previous).toBeNull()
    expect(result.budget.limitNanoUsd).toBe(5n)
    expect(await count('gone')).toBe(1)
  })

  it('creates the row when the first inserter rolls back while the second waits', async () => {
    const first = holdOpen(INSERT_BUDGET, 'rolled', 'rollback')
    await first.ready
    const second = pg.store.replace(input({ id: 'rolled', limitNanoUsd: 8n }))
    expect(await within(second, 600)).toBe('blocked')
    await first.release()
    const result = await second
    expect(result.previous).toBeNull()
    expect(result.budget.limitNanoUsd).toBe(8n)
    expect(await count('rolled')).toBe(1)
  })

  it('refuses the id of another tenant, leaves its row as it was and holds no lock', async () => {
    await pg.store.replace(input({ id: 'theirs', tenantId: 'tenant-b', limitNanoUsd: 3n }))
    const text = (value: unknown): string =>
      JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))
    const before = text(await row('theirs'))
    let thrown: unknown
    try {
      await pg.store.replace(input({ id: 'theirs', tenantId: 'e2e', limitNanoUsd: 9n }))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(AiTokensException)
    expect(
      ((thrown as AiTokensException).getResponse() as { error: { code: string; details: unknown } })
        .error
    ).toMatchObject({
      code: 'AI_TOKENS_INVALID_CONFIG',
      details: { reason: 'budget id is not available' }
    })
    expect(text(await row('theirs'))).toBe(before)
    expect(await lockable('theirs')).toBe(true)
  })

  it('leaves the old row intact and unlocked when the update fails after the lock', async () => {
    await pg.store.replace(input({ id: 'broken', limitNanoUsd: 4n }))
    const before = await row('broken')
    const store = hookedStore({
      beforeUpdate: () => Promise.reject(new Error('the update failed'))
    })
    await expect(store.replace(input({ id: 'broken', limitNanoUsd: 99n }))).rejects.toThrow()
    expect(await row('broken')).toEqual(before)
    expect(await lockable('broken')).toBe(true)
  })

  it('lets a window insert for the budget proceed while a save holds the row', async () => {
    await pg.store.replace(input({ id: 'busy', limitNanoUsd: 1n }))
    const locked = gate()
    const proceed = gate()
    const store = hookedStore({
      afterLock: async () => {
        locked.open()
        await proceed.promise
      }
    })
    const save = store.replace(input({ id: 'busy', limitNanoUsd: 2n }))
    await locked.promise
    const insert = await within(pg.prismaB.$executeRawUnsafe(INSERT_WINDOW, 'busy'))
    proceed.open()
    await save
    expect(insert).not.toBe('blocked')
  })

  it('lets a save proceed while a window insert for the budget is open', async () => {
    await pg.store.replace(input({ id: 'open', limitNanoUsd: 1n }))
    const insert = holdOpen(INSERT_WINDOW, 'open', 'commit')
    await insert.ready
    const save = await within(pg.store.replace(input({ id: 'open', limitNanoUsd: 2n })))
    await insert.release()
    expect(save).not.toBe('blocked')
  })

  it('stores the same columns through upsert and through replace, on create and on update', async () => {
    const columns = async (id: string): Promise<Record<string, unknown>> => {
      const found = await row(id)
      if (found === undefined) throw new Error(`no row ${id}`)
      const { id: _id, updatedAt: _updatedAt, ...rest } = found
      return rest
    }
    const full: Partial<Omit<Budget, 'id'>> = {
      features: ['chat', 'search'],
      limitTokens: 500,
      limitCount: 4,
      anchorAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      window: { customSeconds: 3600 }
    }
    const later = new Date('2026-09-09T00:00:00.000Z')
    const steps: Partial<Omit<Budget, 'id'>>[] = [
      full,
      { ...full, limitNanoUsd: 77n, policy: 'allow', softThresholds: [0.5, 1], createdAt: later },
      // Every optional value cleared, as a save that leaves them out does.
      {
        window: 'month',
        createdAt: later,
        features: undefined,
        limitTokens: undefined,
        limitCount: undefined,
        anchorAt: undefined,
        expiresAt: undefined
      } as unknown as Partial<Omit<Budget, 'id'>>
    ]
    for (const step of steps) {
      await pg.store.upsert(input({ id: 'via-upsert', ...step }))
      await pg.store.replace(input({ id: 'via-replace', ...step }))
      expect(await columns('via-replace')).toEqual(await columns('via-upsert'))
    }
    const last = await columns('via-replace')
    expect(last.createdAt).toEqual(CREATED)
    expect(last.features).toEqual([])
    expect(last.expiresAt).toBeNull()
  })

  describe.each(['RepeatableRead', 'Serializable'] as const)('under %s', (isolation) => {
    it('ends the loser of two saves of one new id with a serialization failure', async () => {
      const id = `new-${isolation}`
      const first = holdOpen(INSERT_BUDGET, id, 'commit')
      await first.ready
      const store = hookedStore({ isolation })
      const second = codeOf(store.replace(input({ id, limitNanoUsd: 2n })))
      await pause(600)
      await first.release()
      const failure = await second
      expect(failure.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
      expect(failure.cause).toContain('40001')
      expect(await count(id)).toBe(1)
    })

    it('ends a save of a row updated after the snapshot with a serialization failure', async () => {
      await pg.store.replace(input({ id: `upd-${isolation}`, limitNanoUsd: 1n }))
      const store = hookedStore({
        isolation,
        afterConflict: async () => {
          await pg.prismaB.$executeRawUnsafe(
            'UPDATE "ai_budgets" SET "limitNanoUsd" = 50 WHERE "id" = $1',
            `upd-${isolation}`
          )
        }
      })
      const failure = await codeOf(
        store.replace(input({ id: `upd-${isolation}`, limitNanoUsd: 2n }))
      )
      expect(failure.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
      expect(failure.cause).toContain('40001')
      expect((await row(`upd-${isolation}`))?.limitNanoUsd).toBe(50n)
    })

    it('ends a save of a row removed after the snapshot with a serialization failure', async () => {
      await pg.store.replace(input({ id: `del-${isolation}`, limitNanoUsd: 1n }))
      const store = hookedStore({
        isolation,
        afterConflict: async () => {
          await pg.prismaB.$executeRawUnsafe(
            'DELETE FROM "ai_budgets" WHERE "id" = $1',
            `del-${isolation}`
          )
        }
      })
      const failure = await codeOf(
        store.replace(input({ id: `del-${isolation}`, limitNanoUsd: 2n }))
      )
      expect(failure.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
      expect(failure.cause).toContain('40001')
      expect(await count(`del-${isolation}`)).toBe(0)
    })
  })
})
