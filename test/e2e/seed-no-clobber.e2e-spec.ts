/**
 * @fileoverview E2E (spec §6.4): a later boot never touches price history. A sequential
 * second boot adds no rows, a rate the host set with `upsertPrice` stays the open
 * row, and a scheduled row and the rows it superseded are left exactly as they were.
 * Against real PostgreSQL.
 * @layer test
 */

import { MODEL_PRICES_SEED } from '@bymax-one/nest-ai-tokens/prices'
import { bootMeteringModule, startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture

beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)

afterAll(async () => {
  await pg.stop()
})

/** Row counts of the price table: all rows, closed rows, and open rows. */
async function priceCounts(): Promise<{ total: bigint; closed: bigint; open: bigint }> {
  const rows = await pg.prisma.$queryRaw<{ total: bigint; closed: bigint; open: bigint }[]>`
    SELECT COUNT(*)::bigint AS total,
           COUNT(*) FILTER (WHERE "effectiveTo" IS NOT NULL)::bigint AS closed,
           COUNT(*) FILTER (WHERE "effectiveTo" IS NULL)::bigint AS open
    FROM "ai_model_prices"`
  return rows[0] ?? { total: -1n, closed: -1n, open: -1n }
}

/** A price row as `to_jsonb` prints it: every column, the bounds as ISO text or null. */
interface PriceRow {
  effectiveFrom: string
  effectiveTo: string | null
  [column: string]: unknown
}

/** Every column of every row of one provider/model key, in a stable order: a boot must change none of them. */
async function keyRows(provider: string, model: string): Promise<PriceRow[]> {
  const rows = await pg.prisma.$queryRaw<{ row: PriceRow }[]>`
    SELECT to_jsonb(t) AS "row"
    FROM "ai_model_prices" t
    WHERE "provider" = ${provider} AND "model" = ${model} AND "serviceTier" = 'standard'
    ORDER BY "effectiveFrom", "id"`
  return rows.map((entry) => entry.row)
}

describe('E2E — a later boot leaves price history alone (§6.4)', () => {
  /** Boot twice in sequence: the second boot finds every key seeded and writes nothing. */
  it('adds no rows on a sequential second boot', async () => {
    const first = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    await first.close()
    const afterFirst = await priceCounts()
    const second = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    await second.close()
    const afterSecond = await priceCounts()
    console.log('seed counts', { afterFirst, afterSecond })
    expect(afterFirst.total).toBe(BigInt(MODEL_PRICES_SEED.length))
    expect(afterSecond).toEqual(afterFirst)
    expect(afterSecond.closed).toBe(0n)
  })

  /** A rate the host set is the open row before a restart and still is after it. */
  it('keeps a host price override as the open row across a boot', async () => {
    const seeded = MODEL_PRICES_SEED.find(
      (row) => row.model === 'gpt-5' && row.serviceTier === 'standard'
    )
    if (seeded === undefined) throw new Error('seed row for gpt-5 not found')
    const host = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    const overrideFrom = new Date('2026-09-01T00:00:00.000Z')
    // The service refuses a past date, so the host's earlier override is written through the store.
    await pg.store.upsertPrice({
      ...seeded,
      inputNanoUsdPerMillion: 999n,
      effectiveFrom: overrideFrom,
      source: 'host'
    })
    await host.close()
    const before = await priceCounts()

    const restarted = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    const rate = await restarted.pricing.resolveRate({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      at: new Date()
    })
    const history = await restarted.pricing.getPriceHistory('openai', 'gpt-5', 'chat', 'standard')
    await restarted.close()
    const after = await priceCounts()
    console.log('override counts', {
      before,
      after,
      open: history
        .filter((h) => h.effectiveTo === null)
        .map((h) => [h.source, h.inputNanoUsdPerMillion, h.effectiveFrom])
    })
    expect(rate?.inputNanoUsdPerMillion).toBe(999n)
    expect(history.filter((h) => h.effectiveTo === null)).toHaveLength(1)
    expect(after).toEqual(before)
  })

  /** A scheduled row and the row it closed survive a boot untouched: every column. */
  it('leaves a scheduled row and the superseded rows of its key as they were', async () => {
    const seeded = MODEL_PRICES_SEED.find(
      (row) => row.model !== 'gpt-5' && row.serviceTier === 'standard'
    )
    if (seeded === undefined) throw new Error('seed row for a second model not found')
    const host = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    const past = new Date('2026-09-01T00:00:00.000Z')
    const scheduled = new Date(Date.now() + 30 * 86_400_000)
    // Written through the store: the service refuses a past date. The past row closes the seed row;
    // the scheduled row closes the past one at a future instant.
    await pg.store.upsertPrice({ ...seeded, inputNanoUsdPerMillion: 111n, effectiveFrom: past })
    await pg.store.upsertPrice({
      ...seeded,
      inputNanoUsdPerMillion: 222n,
      effectiveFrom: scheduled
    })
    await host.close()
    const before = await keyRows(seeded.provider, seeded.model)

    const restarted = await bootMeteringModule({ store: pg.store, seedFromSnapshot: true })
    await restarted.close()
    const after = await keyRows(seeded.provider, seeded.model)

    expect(before).toHaveLength(3)
    expect(before.filter((row) => row.effectiveTo !== null)).toHaveLength(2)
    expect(before.filter((row) => Date.parse(row.effectiveFrom) > Date.now())).toHaveLength(1)
    expect(after).toEqual(before)
  })
})
