/**
 * A rotation of a budget's window writes only the anchor and the window start: a save of the same budget that lands
 * before the rotation writes keeps the limits it saved, and a budget removed in that
 * interval is not created again.
 * @layer test
 */
import type { Budget } from '../../shared'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { NOW, TENANT, budgetInput } from '../../../test/fakes/budget-fixtures'
import type { BudgetKey, BudgetRotation, IBudgetCounterStore } from '../interfaces'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'

/** A service over `store` with the fixtures' options and clock. */
function serviceOver(store: InMemoryBudgetStore): BudgetService {
  return new BudgetService(
    store,
    new LedgerService(new InMemoryLedgerStore()),
    { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
    () => NOW
  )
}

/** A store that runs `between` once, right before the rotation it is asked for writes. */
class RacingStore extends InMemoryBudgetStore {
  between: (() => Promise<void>) | undefined
  /** The window start of every rotation the store was asked for, in order. */
  readonly asked: Date[] = []

  override async rotate(key: BudgetKey, change: BudgetRotation): Promise<Budget | null> {
    this.asked.push(change.windowStart)
    const run = this.between
    this.between = undefined
    if (run !== undefined) await run()
    return await super.rotate(key, change)
  }
}

describe('BudgetService.rotateWindow against a write that lands just before it', () => {
  it('keeps the limits of a save that landed between the read and the rotation', async () => {
    const store = new RacingStore()
    const service = serviceOver(store)
    const saved = await service.upsertBudget(budgetInput({ limitNanoUsd: 5_000_000_000n }))
    store.between = async (): Promise<void> => {
      await service.upsertBudget(budgetInput({ id: saved.id, limitNanoUsd: 1_000_000_000n }))
    }

    await service.rotateWindow(saved.id, TENANT)

    const after = await store.findBudgetById({ tenantId: TENANT, id: saved.id })
    expect(after?.limitNanoUsd).toBe(1_000_000_000n)
  })

  it('does not create a budget that was removed after the read', async () => {
    const store = new RacingStore()
    const service = serviceOver(store)
    const saved = await service.upsertBudget(budgetInput())
    store.between = async (): Promise<void> => {
      await service.removeBudget(saved.id, TENANT)
    }

    await expect(service.rotateWindow(saved.id, TENANT)).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } }
    })

    expect(await store.findBudgetById({ tenantId: TENANT, id: saved.id })).toBeNull()
  })
})

describe('BudgetService.rotateWindow against a save that adds a limit', () => {
  it('resets the counter of a dimension the stored row limits, though the first read did not', async () => {
    const resetKeys: string[] = []
    const counter: IBudgetCounterStore = {
      incrIfBelow: () => Promise.resolve(true),
      decr: () => Promise.resolve(),
      reset: (key) => {
        resetKeys.push(key)
        return Promise.resolve()
      }
    }
    const store = new RacingStore()
    const service = new BudgetService(
      store,
      new LedgerService(new InMemoryLedgerStore()),
      {
        enabled: true,
        defaultPolicy: 'block',
        alertThresholds: [0.8, 1],
        failClosed: true,
        counter
      },
      () => NOW
    )
    const saved = await service.upsertBudget(budgetInput({ limitNanoUsd: 100n }))
    store.between = async (): Promise<void> => {
      await service.upsertBudget(
        budgetInput({ id: saved.id, limitNanoUsd: 100n, limitTokens: 1000 })
      )
    }

    await service.rotateWindow(saved.id, TENANT)

    expect(resetKeys.some((key) => key.endsWith(':tokens'))).toBe(true)
    expect(resetKeys.some((key) => key.endsWith(':cost'))).toBe(true)
  })
})
