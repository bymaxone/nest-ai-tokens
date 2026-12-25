/**
 * @fileoverview E2E: the price listing of `PrismaAiTokensStore` on a real PostgreSQL. The row in force per tuple, the scheduled rows, the
 * boundary instants, a model prefix compared literally (`%`, `_` and `\` match themselves) and a walk by cursor that returns every
 * row once, in key order.
 * @layer test
 */

import type { PriceVersion } from '../../src/shared'
import type { PriceListQuery } from '../../src/server'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture

beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)

afterAll(async () => {
  await pg.stop()
})

/** An instant of the fixture, written as a day of 2026 or 2027. */
const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`)

/** One price row: its tuple, its id and the interval it answers in. */
interface Seed {
  id: string
  model: string
  from: string
  to: string | null
  provider?: string
  tier?: string
}

/** Insert the rows; the rates keep their defaults, as the listing reads the tuple and the interval. */
async function seed(rows: Seed[]): Promise<void> {
  await pg.prisma.$executeRawUnsafe('TRUNCATE TABLE "ai_model_prices"')
  for (const row of rows) {
    await pg.prisma.$executeRawUnsafe(
      'INSERT INTO "ai_model_prices" ("id", "provider", "model", "operation", "serviceTier", "effectiveFrom", "effectiveTo") VALUES ($1, $2, $3, $4, $5, $6::timestamp, $7::timestamp)',
      row.id,
      row.provider ?? 'openai',
      row.model,
      'chat',
      row.tier ?? 'standard',
      `${row.from}T00:00:00.000Z`,
      row.to === null ? null : `${row.to}T00:00:00.000Z`
    )
  }
}

/** The page of ids the store answers to a query, with the instant and the limit filled in. */
async function ids(query: Partial<PriceListQuery> = {}): Promise<string[]> {
  const rows = await pg.store.listPricesAt({
    at: day('2026-07-01'),
    includeScheduled: false,
    limit: 100,
    ...query
  })
  return rows.map((row) => row.id)
}

describe('listPricesAt on PostgreSQL', () => {
  beforeEach(async () => {
    await seed([
      { id: 'a1', model: 'gpt-4o', from: '2026-01-01', to: '2026-06-01' },
      { id: 'a2', model: 'gpt-4o', from: '2026-06-01', to: '2027-01-01' },
      { id: 'a3', model: 'gpt-4o', from: '2027-01-01', to: null },
      { id: 'b1', model: 'gpt-4o', from: '2026-01-01', to: null, tier: 'priority' },
      { id: 'c1', model: 'gpt-4o-mini', from: '2026-03-01', to: null },
      { id: 'd1', model: 'gpt-5', from: '2026-09-01', to: null },
      { id: 'e1', model: 'inverted', from: '2026-05-01', to: '2026-05-01' },
      { id: 'f1', model: 'claude-x', from: '2026-01-01', to: null, provider: 'anthropic' }
    ])
  })

  /** Invariant: each tuple answers with the one row in force at the instant, and a tuple with none answers nothing. */
  it('returns the row in force of each tuple, in key order', async () => {
    expect(await ids()).toEqual(['f1', 'b1', 'a2', 'c1'])
    expect(await ids({ at: day('2026-03-15') })).toEqual(['f1', 'b1', 'a1', 'c1'])
  })

  /** Invariant: a row answers from its start up to, not including, its end, so the successor answers at the instant a row ends. */
  it('answers at the instant a row starts and not at the instant it ends', async () => {
    expect(await ids({ at: day('2026-06-01') })).toContain('a2')
    expect(await ids({ at: day('2026-06-01') })).not.toContain('a1')
    expect(await ids({ at: day('2026-05-31') })).toContain('a1')
    expect(await ids({ at: day('2025-12-31') })).toEqual([])
  })

  /** Invariant: a row that ends where it began never answers, in force or scheduled. */
  it('never returns a row that ends where it began', async () => {
    for (const at of ['2026-04-30', '2026-05-01', '2026-05-02']) {
      expect(await ids({ at: day(at), includeScheduled: true })).not.toContain('e1')
    }
  })

  /** Invariant: the scheduled rows come only with the flag, after the row in force of their tuple, and the order stays the key's. */
  it('adds the rows that start after the instant when asked for', async () => {
    expect(await ids({ includeScheduled: true })).toEqual(['f1', 'b1', 'a2', 'a3', 'c1', 'd1'])
    expect(await ids()).not.toContain('a3')
  })

  /** Invariant: each filter keeps only its rows, and together they are an AND. */
  it('filters by provider, operation, tier and model prefix', async () => {
    expect(await ids({ provider: 'anthropic' })).toEqual(['f1'])
    expect(await ids({ serviceTier: 'priority' })).toEqual(['b1'])
    expect(await ids({ operation: 'embeddings' })).toEqual([])
    expect(await ids({ modelPrefix: 'gpt-4' })).toEqual(['b1', 'a2', 'c1'])
    expect(
      await ids({ modelPrefix: 'gpt-4', serviceTier: 'standard', provider: 'openai' })
    ).toEqual(['a2', 'c1'])
    expect(await ids({ modelPrefix: 'gpt-4o-m' })).toEqual(['c1'])
    expect(await ids({ modelPrefix: '' })).toHaveLength(4)
  })

  /** Invariant: a `%`, `_` or `\` in the prefix matches itself and nothing else; a model that only a wildcard would reach stays out. */
  it('compares a prefix literally', async () => {
    await seed([
      { id: 'p1', model: 'a%b', from: '2026-01-01', to: null },
      { id: 'p2', model: 'a_b', from: '2026-01-01', to: null },
      { id: 'p3', model: 'axb', from: '2026-01-01', to: null },
      { id: 'p4', model: 'a\\b', from: '2026-01-01', to: null },
      { id: 'p5', model: 'a', from: '2026-01-01', to: null },
      { id: 'p6', model: 'a%', from: '2026-01-01', to: null }
    ])
    expect(await ids({ modelPrefix: 'a%' })).toEqual(['p6', 'p1'])
    expect(await ids({ modelPrefix: 'a_' })).toEqual(['p2'])
    expect(await ids({ modelPrefix: 'a\\' })).toEqual(['p4'])
    expect(await ids({ modelPrefix: 'a%b' })).toEqual(['p1'])
    expect(await ids({ modelPrefix: '%' })).toEqual([])
    expect(await ids({ modelPrefix: '_' })).toEqual([])
    expect(await ids({ modelPrefix: 'a' })).toHaveLength(6)
  })

  /** Invariant: walking by cursor with any page size returns the rows of the unpaged listing, each once and in the same order. */
  it.each([1, 2, 3])(
    'walks the listing with a limit of %i without a gap or a repeat',
    async (limit) => {
      const whole = await ids({ includeScheduled: true })
      const walked: string[] = []
      let after: PriceListQuery['after']
      for (let guard = 0; guard < 20; guard += 1) {
        const rows: PriceVersion[] = await pg.store.listPricesAt({
          at: day('2026-07-01'),
          includeScheduled: true,
          limit,
          ...(after === undefined ? {} : { after })
        })
        walked.push(...rows.map((row) => row.id))
        const last = rows[rows.length - 1]
        if (rows.length < limit || last === undefined) break
        after = {
          provider: last.provider,
          model: last.model,
          operation: last.operation,
          serviceTier: last.serviceTier,
          effectiveFrom: last.effectiveFrom,
          id: last.id
        }
      }
      expect(walked).toEqual(whole)
    }
  )

  /** Invariant: the listing agrees with the one-tuple read, so the admin sees the price a call would have been charged. */
  it('names the row `resolveRate` names for each tuple it lists', async () => {
    const at = day('2026-07-01')
    const rows = await pg.store.listPricesAt({ at, includeScheduled: false, limit: 100 })
    for (const row of rows) {
      const resolved = await pg.store.resolveRate(
        row.provider,
        row.model,
        row.operation,
        row.serviceTier,
        at
      )
      expect(resolved?.id).toBe(row.id)
    }
  })

  /** Invariant: a cursor past the last row answers an empty page. */
  it('answers an empty page after the last row', async () => {
    expect(
      await ids({
        after: {
          provider: 'openai',
          model: 'zzz',
          operation: 'chat',
          serviceTier: 'standard',
          effectiveFrom: day('2026-01-01'),
          id: 'z'
        }
      })
    ).toEqual([])
  })
})
