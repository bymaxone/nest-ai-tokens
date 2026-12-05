/**
 * @fileoverview The `budget.exceeded` event of a throttled budget: it is announced with policy `throttle` whether or not the host
 * configured `onThrottle`, and a hook that fails never changes what the consume returns.
 * @layer test
 */

import { Logger } from '@nestjs/common'
import { delta } from '../../../test/contracts/budget-store.contract'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { NOW, TENANT, budgetInput, context, makeService } from '../../../test/fakes/budget-fixtures'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'

describe('BudgetService — a throttled budget announces budget.exceeded', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
  afterEach(() => jest.restoreAllMocks())

  /** No `onThrottle` configured: the event is still the only machine-readable signal the host gets. */
  it('emits policy throttle with the failing dimension when no callback is configured', async () => {
    const { service, exceeded } = makeService()
    const budget = await service.upsertBudget(
      budgetInput({ limitNanoUsd: 10n, policy: 'throttle' })
    )
    await service.consume(context(), delta(50n))
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0]).toMatchObject({
      budgetId: budget.id,
      policy: 'throttle',
      dimension: 'cost'
    })
    expect(Object.keys(exceeded[0] as object).sort()).toEqual([
      'budgetId',
      'dimension',
      'limit',
      'policy',
      'resetsAt',
      'spent'
    ])
  })

  /** With a callback the event is emitted too, and the callback still runs. */
  it('emits the event and still calls onThrottle', async () => {
    const onThrottle = jest.fn()
    const { service, exceeded } = makeService({ options: { onThrottle } })
    await service.upsertBudget(budgetInput({ limitNanoUsd: 10n, policy: 'throttle' }))
    await service.consume(context(), delta(50n))
    expect(onThrottle).toHaveBeenCalledTimes(1)
    expect(exceeded.map((event) => event.policy)).toEqual(['throttle'])
  })

  /** A budget under its limit announces nothing. */
  it('emits nothing while the budget is within its limit', async () => {
    const { service, exceeded } = makeService()
    await service.upsertBudget(budgetInput({ limitNanoUsd: 100n, policy: 'throttle' }))
    await service.consume(context(), delta(5n))
    expect(exceeded).toHaveLength(0)
  })

  /** The policy of a budget decides: an `allow` budget keeps announcing `allow`. */
  it('keeps announcing allow for an allow budget', async () => {
    const { service, exceeded } = makeService()
    await service.upsertBudget(budgetInput({ limitNanoUsd: 10n, policy: 'allow' }))
    await service.consume(context(), delta(50n))
    expect(exceeded.map((event) => event.policy)).toEqual(['allow'])
  })

  /** A failing hook must not turn the over-limit consume into a refusal, nor skip the host callback. */
  it('returns the same result and still calls onThrottle when the exceeded hook rejects', async () => {
    const onThrottle = jest.fn()
    const noop = (): void => undefined
    const service = new BudgetService(
      new InMemoryBudgetStore({ now: () => NOW }),
      new LedgerService(new InMemoryLedgerStore()),
      {
        enabled: true,
        defaultPolicy: 'block',
        alertThresholds: [0.8, 1],
        failClosed: true,
        onThrottle
      },
      () => NOW,
      {
        thresholdCrossed: noop,
        exceeded: () => Promise.reject(new Error('sink down')),
        projectedExceeded: noop,
        audit: noop
      }
    )
    await service.upsertBudget(budgetInput({ limitNanoUsd: 10n, policy: 'throttle' }))
    await expect(service.consume(context(), delta(50n))).resolves.toBeUndefined()
    expect(onThrottle).toHaveBeenCalledTimes(1)
  })
})

describe('BudgetService — the throttle event names the tenant', () => {
  it('is addressed to the tenant of the context', async () => {
    const calls: { tenantId: string; policy: string }[] = []
    const noop = (): void => undefined
    const service = new BudgetService(
      new InMemoryBudgetStore({ now: () => NOW }),
      new LedgerService(new InMemoryLedgerStore()),
      { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
      () => NOW,
      {
        thresholdCrossed: noop,
        exceeded: (tenantId, _scope, data): void =>
          void calls.push({ tenantId, policy: data.policy }),
        projectedExceeded: noop,
        audit: noop
      }
    )
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    await service.upsertBudget(budgetInput({ limitNanoUsd: 10n, policy: 'throttle' }))
    await service.consume(context(), delta(50n))
    expect(calls).toEqual([{ tenantId: TENANT, policy: 'throttle' }])
  })
})
