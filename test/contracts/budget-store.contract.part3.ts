/**
 * @fileoverview Budget-store contract cases 8 to 10: paging the stale references, listing the
 * retained ones and pruning applications. Registered by `runBudgetStoreContract` in
 * `budget-store.contract.ts`, in order.
 * @layer test
 */

import type { IBudgetStore } from '@bymax-one/nest-ai-tokens'
import { defined, implementing } from '../fakes/defined'
import type { BudgetKit, BudgetReference } from './budget-store.contract.kit'
import { delta, seedBudget, seedTenantBudget } from './budget-store.contract.kit'

/** Contract cases, registered by the runner. */
export function budgetStoreCases8(kit: BudgetKit): void {
  budgetStoreCases8a(kit)
  budgetStoreCases8b(kit)
}

function budgetStoreCases8a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** The pages follow the order `(createdAt, key, budgetId, attempt)`: every reference appears once, whatever the page size. */
  it.each([1, 2, 5])(
    'pages the stale references in order, every one once, with a page of %i',
    async (limit) => {
      const store = await make()
      await seedBudget(store, 'page')
      const future = new Date(Date.now() + 3_600_000)
      for (const key of ['record:c', 'record:a', 'record:b', 'record:d', 'record:e']) {
        await store.consumeWindowOnce(
          { key, budgetId: 'page', attempt: 'x' },
          windowStart,
          delta(1n),
          {}
        )
      }
      const seen: string[] = []
      let after
      for (let round = 0; round < 10; round++) {
        const page = await implementing(store, 'findStaleReferences').findStaleReferences({
          selection: 'attempt',
          olderThan: future,
          limit,
          ...(after === undefined ? {} : { after })
        })
        if (page.length === 0) break
        expect(page.length).toBeLessThanOrEqual(limit)
        seen.push(...page.map((found) => found.key))
        const last = defined(page[page.length - 1])
        after = {
          createdAt: last.createdAt,
          key: last.key,
          budgetId: last.budgetId,
          attempt: last.attempt
        }
      }
      expect([...seen].sort()).toEqual(['record:a', 'record:b', 'record:c', 'record:d', 'record:e'])
      expect(new Set(seen).size).toBe(5)
    }
  )
}

function budgetStoreCases8b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** The `retained` selection lists the committed references of every key, and only those older than the bound. */
  it('lists every committed reference older than the bound under the retained selection', async () => {
    const store = await make()
    await seedBudget(store, 'ret')
    const future = new Date(Date.now() + 3_600_000)
    const reference = (key: string, attempt: string): BudgetReference => ({
      key,
      budgetId: 'ret',
      attempt
    })
    for (const key of ['reserve:a', 'record:b', 'capture:c']) {
      await store.consumeWindowOnce(reference(key, 'x'), windowStart, delta(1n), {})
      await store.commitReference(reference(key, 'x'))
    }
    await store.consumeWindowOnce(reference('record:open', 'x'), windowStart, delta(1n), {})
    const listed = await implementing(store, 'findStaleReferences').findStaleReferences({
      selection: 'retained',
      olderThan: future,
      limit: 50
    })
    expect(listed.map((found) => `${found.key}/${found.attempt}`).sort()).toEqual([
      'capture:c/row',
      'record:b/row',
      'reserve:a/row'
    ])
    expect(
      await implementing(store, 'findStaleReferences').findStaleReferences({
        selection: 'retained',
        olderThan: new Date(0),
        limit: 50
      })
    ).toEqual([])
  })
}

/** Contract cases, registered by the runner. */
export function budgetStoreCases9(kit: BudgetKit): void {
  budgetStoreCases9a(kit)
  budgetStoreCases9b(kit)
}

function budgetStoreCases9a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: pruning deletes the record that made a movement replayable and moves nothing. It refuses an application an
   * attempt still holds, one that is younger than the bound, and one that does not exist; after it the key is a fresh one.
   */
  it('prunes an application whose references are all committed, and only then', async () => {
    const store = await make()
    await seedBudget(store, 'prune')
    const future = new Date(Date.now() + 3_600_000)
    const application = { key: 'record:p', budgetId: 'prune' }
    await store.consumeWindowOnce({ ...application, attempt: 'a' }, windowStart, delta(30n), {})
    await store.consumeWindowOnce({ ...application, attempt: 'b' }, windowStart, delta(30n), {})
    await store.commitReference({ ...application, attempt: 'a' })
    expect(
      await implementing(store, 'pruneApplication').pruneApplication(application, future)
    ).toBe(false)
    await store.dropReference({ ...application, attempt: 'b' })
    expect(
      await implementing(store, 'pruneApplication').pruneApplication(application, new Date(0))
    ).toBe(false)
    expect(
      await implementing(store, 'pruneApplication').pruneApplication(application, future)
    ).toBe(true)
    expect(
      await implementing(store, 'pruneApplication').pruneApplication(application, future)
    ).toBe(false)
    expect(
      await implementing(store, 'findStaleReferences').findStaleReferences({
        selection: 'retained',
        olderThan: future,
        limit: 50
      })
    ).toEqual([])
    expect(await store.getWindow('prune', windowStart)).toEqual({
      spentNanoUsd: 30n,
      spentTokens: 0,
      spentCount: 0
    })
    expect(
      await store.consumeWindowOnce({ ...application, attempt: 'c' }, windowStart, delta(30n), {})
    ).toBe('applied')
  })
}

function budgetStoreCases9b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** Given-back applications older than the bound go, newer ones stay, and the window is as the drop left it. */
  it('prunes the applications given back before the bound, up to the limit', async () => {
    const store = await make()
    await seedBudget(store, 'back2')
    const future = new Date(Date.now() + 3_600_000)
    for (const key of ['record:g1', 'record:g2', 'record:g3']) {
      await store.consumeWindowOnce(
        { key, budgetId: 'back2', attempt: 'a' },
        windowStart,
        delta(5n),
        {}
      )
      await store.dropReference({ key, budgetId: 'back2', attempt: 'a' })
    }
    await store.consumeWindowOnce(
      { key: 'record:live', budgetId: 'back2', attempt: 'a' },
      windowStart,
      delta(5n),
      {}
    )
    expect(await implementing(store, 'pruneGivenBack').pruneGivenBack(new Date(0), 10)).toBe(0)
    expect(await implementing(store, 'pruneGivenBack').pruneGivenBack(future, 2)).toBe(2)
    expect(await implementing(store, 'pruneGivenBack').pruneGivenBack(future, 10)).toBe(1)
    expect(await implementing(store, 'pruneGivenBack').pruneGivenBack(future, 10)).toBe(0)
    expect(await store.getWindow('back2', windowStart)).toEqual({
      spentNanoUsd: 5n,
      spentTokens: 0,
      spentCount: 0
    })
    expect(await store.dropReference({ key: 'record:live', budgetId: 'back2', attempt: 'a' })).toBe(
      'unapplied'
    )
  })
}

/** Contract cases, registered by the runner. */
export function budgetStoreCases10(kit: BudgetKit): void {
  budgetStoreCases10a(kit)
  budgetStoreCases10b(kit)
}

/** Give back one application of a budget: consume it, then drop its only reference. */
async function giveBack(
  store: IBudgetStore,
  windowStart: Date,
  budgetId: string,
  key: string
): Promise<void> {
  await store.consumeWindowOnce({ key, budgetId, attempt: 'a' }, windowStart, delta(5n), {})
  await store.dropReference({ key, budgetId, attempt: 'a' })
}

function budgetStoreCases10a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /**
   * Invariant: the pruning that spares tenants deletes the given-back applications of every other tenant and keeps the
   * spared ones, however many tenants it names; an empty set spares nobody, so it prunes exactly what `pruneGivenBack` does;
   * the budget's tenant is a NOT NULL column (ai_budgets."tenantId"), so no application has an unknown tenant that the
   * comparison `tenantId <> ALL(...)` could leave out as NULL.
   */
  it('prunes the given-back applications of the tenants it does not spare', async () => {
    const store = await make()
    await seedBudget(store, 'ex-a')
    await seedTenantBudget(store, 'ex-b', 'budget-contract-b')
    await seedTenantBudget(store, 'ex-c', 'budget-contract-c')
    const future = new Date(Date.now() + 3_600_000)
    for (const budgetId of ['ex-a', 'ex-b', 'ex-c'])
      await giveBack(store, windowStart, budgetId, `record:${budgetId}`)
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(new Date(0), 10, [
        'budget-contract'
      ])
    ).toBe(0)
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(future, 10, [
        'budget-contract',
        'budget-contract-c'
      ])
    ).toBe(1)
    expect(await store.dropReference({ key: 'record:ex-a', budgetId: 'ex-a', attempt: 'a' })).toBe(
      'missing'
    )
    expect(await store.dropReference({ key: 'record:ex-b', budgetId: 'ex-b', attempt: 'a' })).toBe(
      'absent'
    )
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(future, 10, [
        'budget-contract',
        'budget-contract-c'
      ])
    ).toBe(0)
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(future, 10, [])
    ).toBe(2)
    expect(await implementing(store, 'pruneGivenBack').pruneGivenBack(future, 10)).toBe(0)
  })
}

function budgetStoreCases10b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** The limit counts across the tenants that are pruned. */
  it('prunes the given-back applications of the other tenants up to the limit', async () => {
    const store = await make()
    await seedBudget(store, 'lim-a')
    await seedTenantBudget(store, 'lim-b', 'budget-contract-b')
    const future = new Date(Date.now() + 3_600_000)
    for (const key of ['record:l1', 'record:l2', 'record:l3']) {
      await giveBack(store, windowStart, 'lim-b', key)
    }
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(future, 2, [
        'budget-contract'
      ])
    ).toBe(2)
    expect(
      await implementing(store, 'pruneGivenBackExcept').pruneGivenBackExcept(future, 2, [
        'budget-contract'
      ])
    ).toBe(1)
  })
}
