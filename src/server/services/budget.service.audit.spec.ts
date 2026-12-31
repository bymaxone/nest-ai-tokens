/**
 * @fileoverview What the audit events of a budget save and a budget removal name: the scope, the limits, the window, the policy, the
 * alert thresholds, and whether the save created the budget or replaced one.
 * @layer test
 */

import type { Budget } from '../../shared'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { NOW, TENANT, budgetInput } from '../../../test/fakes/budget-fixtures'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'

interface Recorded {
  action: string
  data: Record<string, unknown>
}

function make(store: InMemoryBudgetStore = new InMemoryBudgetStore({ now: () => NOW })): {
  service: BudgetService
  store: InMemoryBudgetStore
  audits: Recorded[]
} {
  const audits: Recorded[] = []
  const noop = (): void => undefined
  const service = new BudgetService(
    store,
    new LedgerService(new InMemoryLedgerStore()),
    { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
    () => NOW,
    {
      thresholdCrossed: noop,
      exceeded: noop,
      projectedExceeded: noop,
      audit: (action: string, data: unknown): void =>
        void audits.push({ action, data: data as Record<string, unknown> })
    }
  )
  return { service, store, audits }
}

const FIELDS = {
  scope: { type: 'user', id: 'u1' },
  limit: { amountNanoUsd: '100', tokens: null, count: null },
  window: 'month',
  policy: 'block',
  softThresholds: [0.8, 1]
}

/** Every leaf of a payload that is a bigint or a number the audit has no business carrying as such. */
function leaves(value: unknown, path = ''): [string, unknown][] {
  if (value === null || typeof value !== 'object') return [[path, value]]
  return Object.entries(value).flatMap(([key, child]) => leaves(child, `${path}.${key}`))
}

describe('BudgetService — the audit event of a save', () => {
  it('names a created budget with its scope, limits, window, policy and thresholds', async () => {
    const { service, audits } = make()
    const budget = await service.upsertBudget(budgetInput())
    expect(audits).toEqual([
      {
        action: 'ai_tokens.budget.upserted',
        data: { tenantId: TENANT, budgetId: budget.id, created: true, ...FIELDS }
      }
    ])
  })

  it('names the budget it replaced, and says the save replaced one', async () => {
    const { service, audits } = make()
    const first = await service.upsertBudget(budgetInput())
    await service.upsertBudget(
      budgetInput({
        id: first.id,
        limitNanoUsd: 250n,
        limitTokens: 9_000,
        limitCount: 3,
        window: { customSeconds: 3600 },
        policy: 'allow',
        softThresholds: [0.5]
      })
    )
    expect(audits[1]).toEqual({
      action: 'ai_tokens.budget.upserted',
      data: {
        tenantId: TENANT,
        budgetId: first.id,
        created: false,
        scope: { type: 'user', id: 'u1' },
        limit: { amountNanoUsd: '250', tokens: '9000', count: 3 },
        window: { customSeconds: 3600 },
        policy: 'allow',
        softThresholds: [0.5],
        previous: FIELDS
      }
    })
  })

  it('carries no bigint, and no key beyond the ones it names', async () => {
    const { service, audits } = make()
    await service.upsertBudget(budgetInput({ limitTokens: 5, limitCount: 2 }))
    const data = audits[0]?.data ?? {}
    expect(Object.keys(data).sort()).toEqual(
      [
        'budgetId',
        'created',
        'limit',
        'policy',
        'scope',
        'softThresholds',
        'tenantId',
        'window'
      ].sort()
    )
    expect(leaves(data).filter(([, leaf]) => typeof leaf === 'bigint')).toEqual([])
    expect(() => JSON.stringify(data)).not.toThrow()
  })

  it('reads a store that answers the row it replaced as the previous budget', async () => {
    const { service, store, audits } = make()
    const first = await service.upsertBudget(budgetInput())
    const replaced: Budget = { ...first, limitNanoUsd: 7n }
    jest.spyOn(store, 'replace').mockResolvedValue({ budget: first, previous: replaced })
    await service.upsertBudget(budgetInput({ id: first.id }))
    expect(audits[1]?.data).toMatchObject({
      created: false,
      previous: { limit: { amountNanoUsd: '7' } }
    })
  })

  it('refuses a store that answers a previous budget of another tenant', async () => {
    const { service, store, audits } = make()
    const first = await service.upsertBudget(budgetInput())
    jest
      .spyOn(store, 'replace')
      .mockResolvedValue({ budget: first, previous: { ...first, tenantId: 'other-tenant' } })
    await expect(service.upsertBudget(budgetInput({ id: first.id }))).rejects.toMatchObject({})
    expect(audits).toHaveLength(1)
  })

  it('falls back on the row it read before, for a store that has no replace', async () => {
    const store = new InMemoryBudgetStore({ now: () => NOW })
    Object.defineProperty(store, 'replace', { value: undefined })
    const { service, audits } = make(store)
    const first = await service.upsertBudget(budgetInput())
    await service.upsertBudget(budgetInput({ id: first.id, limitNanoUsd: 5n }))
    expect(audits.map((a) => a.data.created)).toEqual([true, false])
    expect(audits[1]?.data).toMatchObject({ previous: FIELDS })
  })
})

describe('BudgetService — the audit event of a removal', () => {
  it('names the limits the budget had', async () => {
    const { service, audits } = make()
    const budget = await service.upsertBudget(budgetInput())
    await service.removeBudget(budget.id, TENANT)
    expect(audits[1]).toEqual({
      action: 'ai_tokens.budget.removed',
      data: { tenantId: TENANT, budgetId: budget.id, ...FIELDS }
    })
  })

  it('writes no event for a removal that removes nothing', async () => {
    const { service, audits } = make()
    expect(await service.removeBudget('nope', TENANT)).toBe(false)
    expect(audits).toEqual([])
  })
})
