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
    /** A newer row closes the older one at its first instant, and each answers on its own side. */
    it('closes the open row at the new row effectiveFrom and answers each side', async () => {
      const store = await make()
      await store.upsertPrice(price(10n, day(0)))
      await store.upsertPrice(price(20n, day(10)))
      expect(await rateAt(store, day(5))).toBe(10n)
      expect(await rateAt(store, day(15))).toBe(20n)
      expect((await historyByRate(store)).get(10n)?.effectiveTo).toEqual(day(10))
    })

    /** A row dated in the future leaves the current row answering until that instant. */
    it('keeps the current row in force until a scheduled row takes over', async () => {
      const store = await make()
      await store.upsertPrice(price(10n, day(0)))
      await store.upsertPrice(price(20n, day(10)))
      expect(await rateAt(store, new Date(day(10).getTime() - 1))).toBe(10n)
      expect(await rateAt(store, day(10))).toBe(20n)
      const history = await historyByRate(store)
      expect(history.get(20n)?.effectiveTo).toBeNull()
    })

    /** A later date ends the scheduled row at the later date and leaves the current row alone. */
    it('ends a scheduled row at a later date and leaves the closed row as it was', async () => {
      const store = await make()
      await store.upsertPrice(price(10n, day(0)))
      await store.upsertPrice(price(20n, day(10)))
      await store.upsertPrice(price(30n, day(20)))
      expect(await rateAt(store, day(5))).toBe(10n)
      expect(await rateAt(store, day(15))).toBe(20n)
      expect(await rateAt(store, day(25))).toBe(30n)
      const history = await historyByRate(store)
      expect(history.get(10n)?.effectiveTo).toEqual(day(10))
      expect(history.get(20n)?.effectiveTo).toEqual(day(20))
    })

    /** An earlier date than the scheduled row: the scheduled row never answers and the new row takes over. */
    it('lets a row dated before the scheduled row take over from its own date', async () => {
      const store = await make()
      await store.upsertPrice(price(10n, day(0)))
      await store.upsertPrice(price(20n, day(10)))
      await store.upsertPrice(price(30n, day(5)))
      expect(await rateAt(store, day(2))).toBe(10n)
      expect(await rateAt(store, day(7))).toBe(30n)
      expect(await rateAt(store, day(12))).toBe(30n)
      expect(await rateAt(store, day(30))).toBe(30n)
    })
  })
}
