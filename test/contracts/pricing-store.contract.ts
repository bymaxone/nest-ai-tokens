/**
 * @fileoverview The store-agnostic pricing contract suite. `runPricingStoreContract` records how any
 * {@link IPricingStore} treats an `effectiveFrom` that is not "now": a future date, a second upsert while a
 * scheduled row exists, and the interval each row carries afterwards. It runs against the in-memory fake in the
 * unit suite and, unchanged, against Testcontainers PostgreSQL in the Prisma e2e.
 * @layer test
 */

import type { IPricingStore } from '@bymax-one/nest-ai-tokens'
import type { NewPriceVersion, PriceVersion } from '@bymax-one/nest-ai-tokens/shared'

const BASE = new Date('2026-06-01T00:00:00.000Z')
const DAY_MS = 86_400_000

/** An instant `days` after {@link BASE}. */
const day = (days: number): Date => new Date(BASE.getTime() + days * DAY_MS)

/** A price of one rate for the tuple the suite uses. */
const price = (input: bigint, effectiveFrom: Date): NewPriceVersion => ({
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputNanoUsdPerMillion: input,
  effectiveFrom
})

/** The input rate in force at `at`, or `null` when no row is. */
async function rateAt(store: IPricingStore, at: Date): Promise<bigint | null> {
  const row = await store.resolveRate('openai', 'gpt-5', 'chat', 'standard', at)
  return row === null ? null : row.inputNanoUsdPerMillion
}

/** The history of the tuple keyed by the input rate each row carries. */
async function historyByRate(store: IPricingStore): Promise<Map<bigint, PriceVersion>> {
  const rows = await store.getPriceHistory('openai', 'gpt-5', 'chat', 'standard')
  return new Map(rows.map((row) => [row.inputNanoUsdPerMillion, row]))
}

/** The invariants of a tuple's history: no inverted row, one open row at most, and one row answering any instant. */
async function expectSoundHistory(store: IPricingStore, probes: readonly Date[]): Promise<void> {
  const rows = await store.getPriceHistory('openai', 'gpt-5', 'chat', 'standard')
  for (const row of rows) {
    if (row.effectiveTo !== null)
      expect(row.effectiveTo.getTime()).toBeGreaterThanOrEqual(row.effectiveFrom.getTime())
  }
  expect(rows.filter((row) => row.effectiveTo === null).length).toBeLessThanOrEqual(1)
  for (const at of probes) {
    const answering = rows.filter(
      (row) =>
        row.effectiveFrom.getTime() <= at.getTime() &&
        (row.effectiveTo === null || row.effectiveTo.getTime() > at.getTime())
    )
    expect(answering.length).toBeLessThanOrEqual(1)
  }
}

/** Instants on, just before and just after every day the suite dates a row. */
const PROBES: readonly Date[] = [0, 2, 5, 7, 10, 12, 15, 20, 25, 30].flatMap((n) => [
  new Date(day(n).getTime() - 1),
  day(n),
  new Date(day(n).getTime() + 1)
])

/** A newer row closes the older one at its first instant, and each answers on its own side. */
async function case1(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  expect(await rateAt(store, day(5))).toBe(10n)
  expect(await rateAt(store, day(15))).toBe(20n)
  expect((await historyByRate(store)).get(10n)?.effectiveTo).toEqual(day(10))
}

/** A row dated in the future leaves the current row answering until that instant. */
async function case2(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  expect(await rateAt(store, new Date(day(10).getTime() - 1))).toBe(10n)
  expect(await rateAt(store, day(10))).toBe(20n)
  const history = await historyByRate(store)
  expect(history.get(20n)?.effectiveTo).toBeNull()
}

/** A later date ends the scheduled row at the later date and leaves the current row alone. */
async function case3(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  await store.upsertPrice(price(30n, day(20)))
  expect(await rateAt(store, day(5))).toBe(10n)
  expect(await rateAt(store, day(15))).toBe(20n)
  expect(await rateAt(store, day(25))).toBe(30n)
  const history = await historyByRate(store)
  expect(history.get(10n)?.effectiveTo).toEqual(day(10))
  expect(history.get(20n)?.effectiveTo).toEqual(day(20))
}

/** An earlier date than the scheduled row: the scheduled row never answers and the new row takes over. */
async function case4(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  await store.upsertPrice(price(30n, day(5)))
  expect(await rateAt(store, day(2))).toBe(10n)
  expect(await rateAt(store, day(7))).toBe(30n)
  expect(await rateAt(store, day(12))).toBe(30n)
  expect(await rateAt(store, day(30))).toBe(30n)
}

/** The successor answers at the very instant its predecessor ends; the predecessor does not. */
async function case5(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  const history = await historyByRate(store)
  expect(history.get(10n)?.effectiveTo).toEqual(day(10))
  expect(await rateAt(store, day(10))).toBe(20n)
  expect(await rateAt(store, new Date(day(10).getTime() - 1))).toBe(10n)
}

/** A row replaced at its own start ends where it began, so it never answers and never inverts. */
async function case6(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await store.upsertPrice(price(20n, day(10)))
  await store.upsertPrice(price(30n, day(10)))
  const history = await historyByRate(store)
  expect(history.get(20n)?.effectiveTo).toEqual(day(10))
  expect(await rateAt(store, day(10))).toBe(30n)
  expect(await rateAt(store, day(12))).toBe(30n)
  await expectSoundHistory(store, PROBES)
}

/** After any sequence of upserts every row is well ordered and at most one row answers any instant. */
async function case7(store: IPricingStore): Promise<void> {
  await store.upsertPrice(price(10n, day(0)))
  await expectSoundHistory(store, PROBES)
  await store.upsertPrice(price(20n, day(10)))
  await expectSoundHistory(store, PROBES)
  await store.upsertPrice(price(30n, day(20)))
  await expectSoundHistory(store, PROBES)
  await store.upsertPrice(price(40n, day(5)))
  await expectSoundHistory(store, PROBES)
  await store.upsertPrice(price(50n, day(30)))
  await expectSoundHistory(store, PROBES)
  await store.upsertPrice(price(60n, day(12)))
  await expectSoundHistory(store, PROBES)
  expect(await rateAt(store, day(2))).toBe(10n)
  expect(await rateAt(store, day(7))).toBe(40n)
  expect(await rateAt(store, day(15))).toBe(60n)
  expect(await rateAt(store, day(25))).toBe(60n)
  expect(await rateAt(store, day(40))).toBe(60n)
}

/** Each contract case: its title and the body it runs against a fresh store. */
const CASES: readonly (readonly [string, (store: IPricingStore) => Promise<void>])[] = [
  ['closes the open row at the new row effectiveFrom and answers each side', case1],
  ['keeps the current row in force until a scheduled row takes over', case2],
  ['ends a scheduled row at a later date and leaves the closed row as it was', case3],
  ['lets a row dated before the scheduled row take over from its own date', case4],
  ['answers with the successor exactly at the instant a row ends', case5],
  ['ends a replaced scheduled row where it began, and never answers with it', case6],
  ['keeps every row ordered and at most one answering after any upsert', case7]
]

/**
 * Register the shared pricing-store contract against a store factory.
 *
 * @param label A human-readable store name for the describe block.
 * @param make Produces a fresh store per test.
 */
export function runPricingStoreContract(
  label: string,
  make: () => Promise<IPricingStore> | IPricingStore
): void {
  describe(`IPricingStore contract — ${label}`, () => {
    it.each(CASES)('%s', async (_title, run) => {
      await run(await make())
    })
  })
}
