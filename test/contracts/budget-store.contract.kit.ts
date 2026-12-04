/**
 * @fileoverview Shared helpers of the budget-store contract suite: the delta builder, the budget
 * seeding helper and the kit the case groups receive from the runner. Split out of
 * `budget-store.contract.ts` so each file of the suite stays within the length limits.
 * @layer test
 */

import type { BudgetDelta, IBudgetStore } from '@bymax-one/nest-ai-tokens'

/** What the budget-store cases share with the runner that registers them. */
export interface BudgetKit {
  make: () => Promise<IBudgetStore> | IBudgetStore
  windowStart: Date
}

/** The identity of one reference on an application. */
export interface BudgetReference {
  key: string
  budgetId: string
  attempt: string
}

/** Build a budget delta across the three dimensions. */
export function delta(nanoUsd: bigint, tokens = 0, count = 0): BudgetDelta {
  return { nanoUsd, tokens, count }
}

/** Seed a minimal budget row with a fixed id so window inserts satisfy the FK on real Postgres. */
export async function seedBudget(store: IBudgetStore, id: string): Promise<void> {
  await store.upsert({
    id,
    tenantId: 'budget-contract',
    scope: { type: 'tenant', id: 'budget-contract' },
    window: 'total',
    softThresholds: [],
    policy: 'block',
  })
}

/** Seed a minimal budget row that belongs to another tenant of the contract. */
export async function seedTenantBudget(
  store: IBudgetStore,
  id: string,
  tenantId: string,
): Promise<void> {
  await store.upsert({
    id,
    tenantId,
    scope: { type: 'tenant', id: tenantId },
    window: 'total',
    softThresholds: [],
    policy: 'block',
  })
}

/** A moment an hour ahead, later than every reference the case created. */
export function inAnHour(): Date {
  return new Date(Date.now() + 3_600_000)
}
