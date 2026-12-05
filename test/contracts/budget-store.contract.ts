/**
 * @fileoverview The store-agnostic budget contract suite (spec §10.8, §15.2).
 * `runBudgetStoreContract` proves that ANY {@link IBudgetStore} consumes windows
 * race-safely and atomically across the three dimensions: two concurrent consumes
 * with headroom for one leave exactly one winner, an over-limit consume on ANY
 * single dimension moves nothing, the window row is created on first touch, and
 * `adjustWindow` floors each dimension at zero. It runs against the in-memory fake
 * here and, unchanged, against Testcontainers PostgreSQL in the Prisma e2e.
 * @layer test
 */

import type { BudgetLimits, IBudgetStore } from '@bymax-one/nest-ai-tokens'
import type { BudgetKit } from './budget-store.contract.kit'
import { delta, seedBudget } from './budget-store.contract.kit'
import {
  budgetStoreCases5,
  budgetStoreCases6,
  budgetStoreCases7
} from './budget-store.contract.part2'
import {
  budgetStoreCases8,
  budgetStoreCases9,
  budgetStoreCases10
} from './budget-store.contract.part3'

export { delta }

/**
 * Register the shared budget-store contract against a store factory.
 *
 * @param label A human-readable store name for the describe block.
 * @param make Produces a fresh store per test.
 */
export function runBudgetStoreContract(
  label: string,
  make: () => Promise<IBudgetStore> | IBudgetStore
): void {
  const kit: BudgetKit = { make, windowStart: new Date('2026-06-01T00:00:00.000Z') }

  describe(`IBudgetStore contract — ${label}`, () => {
    budgetStoreCases1(kit)
    budgetStoreCases2(kit)
    budgetStoreCases3(kit)
    budgetStoreCases4(kit)
    budgetStoreCases5(kit)
    budgetStoreCases6(kit)
    budgetStoreCases7(kit)
    budgetStoreCases8(kit)
    budgetStoreCases9(kit)
    budgetStoreCases10(kit)
  })
}

/** Contract cases, registered by the runner above. */
function budgetStoreCases1(kit: BudgetKit): void {
  budgetStoreCases1a(kit)
  budgetStoreCases1b(kit)
}

function budgetStoreCases1a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** Two concurrent consumes against a window with headroom for one: exactly one wins. */
  it('lets exactly one of two concurrent consumes win', async () => {
    const store = await make()
    await seedBudget(store, 'b1')
    const limits: BudgetLimits = { nanoUsd: 100n }
    const [a, b] = await Promise.all([
      store.conditionalConsume('b1', windowStart, delta(80n), limits),
      store.conditionalConsume('b1', windowStart, delta(80n), limits)
    ])
    expect([a, b].filter((ok) => ok)).toHaveLength(1)
    const window = await store.getWindow('b1', windowStart)
    expect(window?.spentNanoUsd).toBe(80n)
  })
}

function budgetStoreCases1b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** The cost dimension blocks at its exact limit; the window is created on first touch. */
  it('enforces the cost dimension boundary and first-touch creation', async () => {
    const store = await make()
    await seedBudget(store, 'cost')
    expect(await store.getWindow('cost', windowStart)).toBeNull()
    expect(
      await store.conditionalConsume('cost', windowStart, delta(100n), { nanoUsd: 100n })
    ).toBe(true)
    expect(await store.conditionalConsume('cost', windowStart, delta(1n), { nanoUsd: 100n })).toBe(
      false
    )
    expect((await store.getWindow('cost', windowStart))?.spentNanoUsd).toBe(100n)
  })

  /** The token dimension blocks independently of cost. */
  it('enforces the token dimension boundary', async () => {
    const store = await make()
    await seedBudget(store, 'tok')
    expect(
      await store.conditionalConsume('tok', windowStart, delta(0n, 100), { tokens: 100 })
    ).toBe(true)
    expect(await store.conditionalConsume('tok', windowStart, delta(0n, 1), { tokens: 100 })).toBe(
      false
    )
  })

  /** The count dimension blocks independently. */
  it('enforces the count dimension boundary', async () => {
    const store = await make()
    await seedBudget(store, 'cnt')
    expect(await store.conditionalConsume('cnt', windowStart, delta(0n, 0, 2), { count: 2 })).toBe(
      true
    )
    expect(await store.conditionalConsume('cnt', windowStart, delta(0n, 0, 1), { count: 2 })).toBe(
      false
    )
  })
}

/** Contract cases, registered by the runner above. */
function budgetStoreCases2(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** A consume that passes cost but exceeds another dimension moves nothing (spend stays zero). */
  it('moves nothing when any single dimension is over', async () => {
    const store = await make()
    await seedBudget(store, 'multi')
    const ok = await store.conditionalConsume('multi', windowStart, delta(10n, 60), {
      nanoUsd: 100n,
      tokens: 50
    })
    expect(ok).toBe(false)
    const window = await store.getWindow('multi', windowStart)
    expect(window?.spentNanoUsd ?? 0n).toBe(0n)
    expect(window?.spentTokens ?? 0).toBe(0)
  })

  /** adjustWindow applies a signed delta and floors each dimension at zero. */
  it('floors adjustWindow at zero', async () => {
    const store = await make()
    await seedBudget(store, 'adj')
    await store.conditionalConsume('adj', windowStart, delta(30n, 5, 1), {})
    await store.adjustWindow('adj', windowStart, delta(-50n, -10, -5))
    const window = await store.getWindow('adj', windowStart)
    expect(window).toEqual({ spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 })
  })
}

/** Contract cases, registered by the runner above. */
function budgetStoreCases3(kit: BudgetKit): void {
  budgetStoreCases3a(kit)
  budgetStoreCases3b(kit)
}

/** Another tenant's key finds nothing, removes nothing and moves no window; its upsert on the id is refused. */
async function expectStrangerLocked(
  store: IBudgetStore,
  stranger: { tenantId: string; id: string },
  windowStart: Date
): Promise<void> {
  expect(await store.findBudgetById(stranger)).toBeNull()
  await store.remove(stranger)
  await store.setWindowStart(stranger, windowStart)
  await expect(
    store.upsert({
      id: 'owned',
      tenantId: 'other-tenant',
      scope: { type: 'tenant', id: 'other-tenant' },
      window: 'day',
      softThresholds: [],
      policy: 'allow'
    })
  ).rejects.toThrow()
}

function budgetStoreCases3a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /**
   * The admin paths are tenant-scoped: another tenant's key finds nothing, removes nothing, moves no window, and an
   * upsert with an id that belongs to another tenant is refused, leaving the owner's row as it was.
   */
  it('keeps the budget of one tenant out of reach of another tenant by id', async () => {
    const store = await make()
    await seedBudget(store, 'owned')
    const owner = { tenantId: 'budget-contract', id: 'owned' }
    const stranger = { tenantId: 'other-tenant', id: 'owned' }
    const before = await store.findBudgetById(owner)
    expect(before).not.toBeNull()

    await expectStrangerLocked(store, stranger, windowStart)

    expect(await store.findBudgetById(owner)).toEqual(before)
    expect(await store.getWindow('owned', windowStart)).toBeNull()
    await store.remove(owner)
    expect(await store.findBudgetById(owner)).toBeNull()
  })
}

function budgetStoreCases3b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: one application moves a window once, whoever takes it. The same key consumed or adjusted twice moves it
   * once; the second answer is 'replayed' and the attempt holds a reference on it.
   */
  it('moves a window once for one application, whether consumed or adjusted', async () => {
    const store = await make()
    await seedBudget(store, 'once')
    const consumed = { key: 'consume-key', budgetId: 'once', attempt: 'a' }
    expect(
      await store.consumeWindowOnce(consumed, windowStart, delta(10n, 4, 1), { nanoUsd: 100n })
    ).toBe('applied')
    expect(
      await store.consumeWindowOnce({ ...consumed, attempt: 'b' }, windowStart, delta(10n, 4, 1), {
        nanoUsd: 100n
      })
    ).toBe('replayed')
    const adjusted = { key: 'adjust-key', budgetId: 'once', attempt: 'row' }
    expect(await store.adjustWindowOnce(adjusted, windowStart, delta(5n, 1, 0))).toBe('applied')
    expect(await store.adjustWindowOnce(adjusted, windowStart, delta(5n, 1, 0))).toBe('replayed')
    expect(await store.getWindow('once', windowStart)).toEqual({
      spentNanoUsd: 15n,
      spentTokens: 5,
      spentCount: 1
    })
  })
}

/** Contract cases, registered by the runner above. */
function budgetStoreCases4(kit: BudgetKit): void {
  budgetStoreCases4a(kit)
  budgetStoreCases4b(kit)
}

/** Eight attempts consume one application at once. */
function raceEightAttempts(store: IBudgetStore, windowStart: Date): Promise<string[]> {
  return Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      store.consumeWindowOnce(
        { key: 'race-key', budgetId: 'race', attempt: `attempt-${i.toString()}` },
        windowStart,
        delta(10n),
        { nanoUsd: 1_000n }
      )
    )
  )
}

function budgetStoreCases4a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: concurrent attempts with one application move the window once, whichever instance wins: exactly one
   * 'applied', the others 'replayed', and the window holds one consumption.
   */
  it('lets exactly one of many concurrent attempts with one application move the window', async () => {
    const store = await make()
    await seedBudget(store, 'race')
    const outcomes = await raceEightAttempts(store, windowStart)
    expect(outcomes.filter((outcome) => outcome === 'applied')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome === 'replayed')).toHaveLength(7)
    expect(await store.getWindow('race', windowStart)).toEqual({
      spentNanoUsd: 10n,
      spentTokens: 0,
      spentCount: 0
    })
  })
}

function budgetStoreCases4b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: a refused consume records no application and takes no reference, so the same key can be tried again once
   * there is headroom, and then moves the window once.
   */
  it('records nothing for a refused consume, so the key can be applied later', async () => {
    const store = await make()
    await seedBudget(store, 'refused')
    await store.adjustWindow('refused', windowStart, delta(95n))
    const reference = { key: 'later', budgetId: 'refused', attempt: 'a' }
    expect(
      await store.consumeWindowOnce(reference, windowStart, delta(10n), { nanoUsd: 100n })
    ).toBe('refused')
    expect(await store.dropReference(reference)).toBe('absent')
    await store.adjustWindow('refused', windowStart, delta(-50n))
    expect(
      await store.consumeWindowOnce(reference, windowStart, delta(10n), { nanoUsd: 100n })
    ).toBe('applied')
    expect(await store.getWindow('refused', windowStart)).toEqual({
      spentNanoUsd: 55n,
      spentTokens: 0,
      spentCount: 0
    })
  })
}
