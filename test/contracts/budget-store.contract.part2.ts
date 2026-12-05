/**
 * @fileoverview Budget-store contract cases 5 to 7: application mismatches, give-backs, re-applying
 * a given-back key, committing references and listing the stale ones. Registered by
 * `runBudgetStoreContract` in `budget-store.contract.ts`, in order.
 * @layer test
 */

import type { IBudgetStore } from '@bymax-one/nest-ai-tokens'
import { defined, implementing } from '../fakes/defined'
import type { BudgetKit, BudgetReference } from './budget-store.contract.kit'
import { delta, seedBudget } from './budget-store.contract.kit'

/** Contract cases, registered by the runner. */
export function budgetStoreCases5(kit: BudgetKit): void {
  budgetStoreCases5a(kit)
  budgetStoreCases5b(kit)
}

/** An application met again with another delta or window answers a mismatch, and nothing moves. */
async function expectMismatches(
  store: IBudgetStore,
  reference: BudgetReference,
  windowStart: Date,
  other: Date
): Promise<void> {
  const second = { ...reference, attempt: 'b' }
  expect(await store.consumeWindowOnce(second, windowStart, delta(80n, 1, 1), {})).toBe('mismatch')
  expect(await store.consumeWindowOnce(second, windowStart, delta(30n, 2, 1), {})).toBe('mismatch')
  expect(await store.consumeWindowOnce(second, windowStart, delta(30n, 1, 2), {})).toBe('mismatch')
  expect(await store.consumeWindowOnce(second, other, delta(30n, 1, 1), {})).toBe('mismatch')
  expect(await store.adjustWindowOnce(second, windowStart, delta(80n, 1, 1))).toBe('mismatch')
  expect(await store.adjustWindowOnce(second, other, delta(30n, 1, 1))).toBe('mismatch')
}

function budgetStoreCases5a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: an application met again in another window or with another delta is a mismatch, not a replay: the key names
   * another call, and nothing moves and no reference is taken.
   */
  it('answers a mismatch for an active application met with another delta or window, and moves nothing', async () => {
    const store = await make()
    await seedBudget(store, 'mismatch')
    const other = new Date('2026-07-01T00:00:00.000Z')
    const reference = { key: 'mismatch-key', budgetId: 'mismatch', attempt: 'a' }
    expect(await store.consumeWindowOnce(reference, windowStart, delta(30n, 1, 1), {})).toBe(
      'applied'
    )
    await expectMismatches(store, reference, windowStart, other)
    expect(await store.dropReference({ ...reference, attempt: 'b' })).toBe('missing')
    expect(await store.getWindow('mismatch', windowStart)).toEqual({
      spentNanoUsd: 30n,
      spentTokens: 1,
      spentCount: 1
    })
    expect(await store.getWindow('mismatch', other)).toBeNull()
  })
}

function budgetStoreCases5b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: the movement goes back, from the window it moved, when the last reference on it is dropped, and not before:
   * a drop with other references left keeps it. Dropping a reference the attempt does not hold is 'missing', and an
   * application never recorded is 'absent'.
   */
  it('gives a movement back when its last reference is dropped, from the window it moved', async () => {
    const store = await make()
    await seedBudget(store, 'back')
    const reference = { key: 'back-key', budgetId: 'back', attempt: 'a' }
    expect(await store.consumeWindowOnce(reference, windowStart, delta(30n, 2, 1), {})).toBe(
      'applied'
    )
    expect(
      await store.consumeWindowOnce(
        { ...reference, attempt: 'b' },
        windowStart,
        delta(30n, 2, 1),
        {}
      )
    ).toBe('replayed')
    expect(await store.dropReference({ key: 'nobody', budgetId: 'back', attempt: 'a' })).toBe(
      'absent'
    )
    expect(await store.dropReference({ ...reference, attempt: 'c' })).toBe('missing')
    expect(await store.dropReference(reference)).toBe('kept')
    expect(await store.getWindow('back', windowStart)).toEqual({
      spentNanoUsd: 30n,
      spentTokens: 2,
      spentCount: 1
    })
    expect(await store.dropReference({ ...reference, attempt: 'b' })).toBe('unapplied')
    expect(await store.dropReference({ ...reference, attempt: 'b' })).toBe('missing')
    expect(await store.getWindow('back', windowStart)).toEqual({
      spentNanoUsd: 0n,
      spentTokens: 0,
      spentCount: 0
    })
  })
}

/** Contract cases, registered by the runner. */
export function budgetStoreCases6(kit: BudgetKit): void {
  budgetStoreCases6a(kit)
  budgetStoreCases6b(kit)
}

function budgetStoreCases6a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** A key given back is applied again, in any window: the new application takes the place of the old. */
  it('lets a given-back key be applied again, in another window', async () => {
    const store = await make()
    await seedBudget(store, 'again')
    const other = new Date('2026-07-01T00:00:00.000Z')
    const reference = { key: 'again-key', budgetId: 'again', attempt: 'a' }
    expect(await store.consumeWindowOnce(reference, windowStart, delta(30n), {})).toBe('applied')
    expect(await store.dropReference(reference)).toBe('unapplied')
    expect(await store.adjustWindowOnce({ ...reference, attempt: 'b' }, other, delta(7n))).toBe(
      'applied'
    )
    expect(await store.getWindow('again', other)).toEqual({
      spentNanoUsd: 7n,
      spentTokens: 0,
      spentCount: 0
    })
    expect(await store.dropReference({ ...reference, attempt: 'b' })).toBe('unapplied')
    expect(await store.getWindow('again', other)).toEqual({
      spentNanoUsd: 0n,
      spentTokens: 0,
      spentCount: 0
    })
    expect(await store.getWindow('again', windowStart)).toEqual({
      spentNanoUsd: 0n,
      spentTokens: 0,
      spentCount: 0
    })
  })
}

function budgetStoreCases6b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: committing names the reference of the call whose row stands. Whichever of two attempts commits first holds
   * `row`, and the other, committing second, drops its own: in either order exactly one `row` remains, and the movement
   * goes back only when `row` itself is dropped.
   */
  it.each([
    { name: 'the winner first', order: ['a', 'b'] },
    { name: 'the other attempt first', order: ['b', 'a'] }
  ])(
    'ends with exactly one committed reference when both attempts commit, $name',
    async ({ order }) => {
      const store = await make()
      await seedBudget(store, 'commit-' + order.join(''))
      const base = { key: 'commit-key', budgetId: 'commit-' + order.join('') }
      expect(
        await store.consumeWindowOnce({ ...base, attempt: 'a' }, windowStart, delta(30n), {})
      ).toBe('applied')
      expect(
        await store.consumeWindowOnce({ ...base, attempt: 'b' }, windowStart, delta(30n), {})
      ).toBe('replayed')
      expect(await store.commitReference({ ...base, attempt: defined(order[0]) })).toBe('committed')
      expect(await store.commitReference({ ...base, attempt: defined(order[1]) })).toBe('already')
      expect(await store.dropReference({ ...base, attempt: 'a' })).toBe('missing')
      expect(await store.dropReference({ ...base, attempt: 'b' })).toBe('missing')
      expect(await store.getWindow(base.budgetId, windowStart)).toEqual({
        spentNanoUsd: 30n,
        spentTokens: 0,
        spentCount: 0
      })
      expect(await store.dropReference({ ...base, attempt: 'row' })).toBe('unapplied')
    }
  )
}

/** Contract cases, registered by the runner. */
export function budgetStoreCases7(kit: BudgetKit): void {
  budgetStoreCases7a(kit)
  budgetStoreCases7b(kit)
}

function budgetStoreCases7a(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /** A reclaimed reference is 'gone' to the attempt that commits late; committing the committed reference, or an unknown application, is harmless. */
  it("answers 'gone' for a reclaimed reference and 'absent' for no application when committing", async () => {
    const store = await make()
    await seedBudget(store, 'late')
    const reference = { key: 'late-key', budgetId: 'late', attempt: 'a' }
    expect(await store.commitReference(reference)).toBe('absent')
    expect(
      await store.consumeWindowOnce({ ...reference, attempt: 'b' }, windowStart, delta(30n), {})
    ).toBe('applied')
    expect(await store.commitReference(reference)).toBe('gone')
    expect(await store.commitReference({ ...reference, attempt: 'b' })).toBe('committed')
    expect(await store.commitReference({ ...reference, attempt: 'row' })).toBe('already')
  })
}

/** Leave the four references of the stale-listing case behind: orphaned, held, kept and dropped. */
async function leaveStaleReferences(store: IBudgetStore, windowStart: Date): Promise<void> {
  const reference = (key: string, attempt: string): BudgetReference => ({
    key,
    budgetId: 'stale',
    attempt
  })
  await store.consumeWindowOnce(reference('record:orphan', 'a1'), windowStart, delta(30n, 5, 1), {})
  await store.consumeWindowOnce(reference('reserve:held', 'a2'), windowStart, delta(40n, 7, 1), {})
  await store.commitReference(reference('reserve:held', 'a2'))
  await store.consumeWindowOnce(reference('record:kept', 'a3'), windowStart, delta(1n), {})
  await store.commitReference(reference('record:kept', 'a3'))
  await store.consumeWindowOnce(reference('record:dropped', 'a4'), windowStart, delta(2n), {})
  await store.dropReference(reference('record:dropped', 'a4'))
}

/** The stale-reference listings of the references `leaveStaleReferences` left behind. */
async function expectStaleListings(
  store: IBudgetStore,
  windowStart: Date,
  future: Date
): Promise<void> {
  const attempt = await implementing(store, 'findStaleReferences').findStaleReferences({
    selection: 'attempt',
    olderThan: future,
    limit: 50
  })
  expect(
    attempt.map(({ key, tenantId, attempt: name, windowStart: at, delta: moved }) => ({
      key,
      tenantId,
      name,
      at,
      moved
    }))
  ).toEqual([
    {
      key: 'record:orphan',
      tenantId: 'budget-contract',
      name: 'a1',
      at: windowStart,
      moved: delta(30n, 5, 1)
    }
  ])
  const held = await implementing(store, 'findStaleReferences').findStaleReferences({
    selection: 'held',
    olderThan: future,
    limit: 50
  })
  expect(held.map(({ key, attempt: name, delta: moved }) => ({ key, name, moved }))).toEqual([
    { key: 'reserve:held', name: 'row', moved: delta(40n, 7, 1) }
  ])
  expect(
    await implementing(store, 'findStaleReferences').findStaleReferences({
      selection: 'attempt',
      olderThan: new Date(0),
      limit: 50
    })
  ).toEqual([])
  expect(
    await implementing(store, 'findStaleReferences').findStaleReferences({
      selection: 'held',
      olderThan: new Date(0),
      limit: 50
    })
  ).toEqual([])
}

function budgetStoreCases7b(kit: BudgetKit): void {
  const { make, windowStart } = kit
  /*
   * Invariant: the stale-reference listing names what an attempt left behind and nothing else. `attempt` lists the
   * references that were not committed, `held` lists the committed `row` references of holds (`reserve:` keys), each with
   * the window and delta its application moved; a reference that was dropped is not listed, and `olderThan` bounds the
   * listing from above, strictly.
   */
  it('lists the references an attempt left behind and the committed references of holds, each with its application', async () => {
    const store = await make()
    await seedBudget(store, 'stale')
    const future = new Date(Date.now() + 3_600_000)
    await leaveStaleReferences(store, windowStart)
    await expectStaleListings(store, windowStart, future)
  })
}
