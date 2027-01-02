/**
 * @fileoverview The manager of a budget: which calls name one, which are refused for it and what they leave behind. A budget another
 * manager holds is refused with `AI_TOKENS_BUDGET_MANAGED` and stays as it was, a call that names none behaves as before and keeps
 * the manager on the row, a save that names one claims a row that has none, a removal or a rotation never does, and the verdict of a
 * spend does not depend on the manager.
 * @layer test
 */

import type { Budget } from '../../shared'
import { callerRefusalArgument } from '../../shared/utils/caller-refusal'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { delta } from '../../../test/contracts/budget-store.contract'
import {
  NOW,
  TENANT,
  budgetInput,
  context,
  expectRejectCode
} from '../../../test/fakes/budget-fixtures'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'

interface Recorded {
  action: string
  data: Record<string, unknown>
}

const MANAGED = 'AI_TOKENS_BUDGET_MANAGED'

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

/** A store that has none of the three optional methods, as a store written before them. */
function plainStore(): InMemoryBudgetStore {
  const store = new InMemoryBudgetStore({ now: () => NOW })
  for (const name of ['replaceManaged', 'removeManaged', 'rotate'])
    Object.defineProperty(store, name, { value: undefined })
  return store
}

async function stored(store: InMemoryBudgetStore, budget: Budget): Promise<Budget | null> {
  return await store.findBudgetById({ tenantId: budget.tenantId, id: budget.id })
}

describe('managedBy on a save', () => {
  it('stores the manager of a new budget and audits it', async () => {
    const { service, audits } = make()
    const saved = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    expect(saved.managedBy).toBe('platform')
    expect(audits[0]?.data.managedBy).toBe('platform')
  })

  it('leaves managedBy off a budget and its audit when no manager was named', async () => {
    const { service, audits } = make()
    const saved = await service.upsertBudget(budgetInput())
    expect('managedBy' in saved).toBe(false)
    expect('managedBy' in (audits[0]?.data ?? {})).toBe(false)
  })

  it.each(['', 'a'.repeat(65), 'has space', 'slash/name', 'é', 7, null, {}])(
    'refuses the manager %p before it writes',
    async (bad) => {
      const { service, store } = make()
      await expectRejectCode(
        service.upsertBudget(budgetInput({ managedBy: bad as string })),
        'AI_TOKENS_INVALID_CONFIG'
      )
      expect(await store.findMatching(TENANT, { type: 'user', id: 'u1' })).toEqual([])
    }
  )

  it.each(['p', 'a'.repeat(64), 'plat.form_1:x-y'])('takes the manager %p', async (name) => {
    const { service } = make()
    expect((await service.upsertBudget(budgetInput({ managedBy: name }))).managedBy).toBe(name)
  })

  it('refuses a save by another manager and leaves the budget, and emits no event', async () => {
    const { service, store, audits } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    audits.length = 0
    await expectRejectCode(
      service.upsertBudget(budgetInput({ id: held.id, limitNanoUsd: 1n, managedBy: 'tenant' })),
      MANAGED
    )
    expect(await stored(store, held)).toEqual(held)
    expect(audits).toEqual([])
  })

  it('lets the manager save again and audits the manager of the save and of the row it replaced', async () => {
    const { service, audits } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    audits.length = 0
    const next = await service.upsertBudget(
      budgetInput({ id: held.id, limitNanoUsd: 5n, managedBy: 'platform' })
    )
    expect(next.limitNanoUsd).toBe(5n)
    const data = audits[0]?.data as { managedBy: string; previous: { managedBy: string } }
    expect(data.managedBy).toBe('platform')
    expect(data.previous.managedBy).toBe('platform')
  })

  it('keeps the manager when a save names none', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    const next = await service.upsertBudget(budgetInput({ id: held.id, limitNanoUsd: 7n }))
    expect(next.limitNanoUsd).toBe(7n)
    expect((await stored(store, held))?.managedBy).toBe('platform')
    expect(next.managedBy).toBe('platform')
  })

  it('claims a budget that has no manager', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput())
    await service.upsertBudget(budgetInput({ id: held.id, managedBy: 'platform' }))
    expect((await stored(store, held))?.managedBy).toBe('platform')
    await expectRejectCode(service.removeBudget(held.id, TENANT, { managedBy: 'tenant' }), MANAGED)
  })

  it("judges another tenant's id as it does without a manager, never naming its manager", async () => {
    const { service } = make()
    const other = await service.upsertBudget(budgetInput({ tenantId: 't2', managedBy: 'platform' }))
    const plain = await service
      .upsertBudget(budgetInput({ id: other.id, limitNanoUsd: 1n }))
      .catch((error: unknown) => error)
    const named = await service
      .upsertBudget(budgetInput({ id: other.id, limitNanoUsd: 1n, managedBy: 'tenant' }))
      .catch((error: unknown) => error)
    expect(JSON.stringify((named as Error & { getResponse(): unknown }).getResponse())).toEqual(
      JSON.stringify((plain as Error & { getResponse(): unknown }).getResponse())
    )
    expect(
      JSON.stringify((named as Error & { getResponse(): unknown }).getResponse())
    ).not.toContain('platform')
  })

  it('refuses a save that names a manager on a store that cannot check one, and writes nothing', async () => {
    const store = plainStore()
    const { service } = make(store)
    await expectRejectCode(
      service.upsertBudget(budgetInput({ managedBy: 'platform' })),
      'AI_TOKENS_NOT_SUPPORTED'
    )
    expect(await store.findMatching(TENANT, { type: 'user', id: 'u1' })).toEqual([])
  })

  it('saves without a manager on a store that cannot check one', async () => {
    const { service } = make(plainStore())
    expect((await service.upsertBudget(budgetInput())).limitNanoUsd).toBe(100n)
  })
})

describe('managedBy on a removal', () => {
  it('refuses another manager, leaves the budget and emits no event', async () => {
    const { service, store, audits } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    audits.length = 0
    await expectRejectCode(service.removeBudget(held.id, TENANT, { managedBy: 'tenant' }), MANAGED)
    expect(await stored(store, held)).toEqual(held)
    expect(audits).toEqual([])
  })

  it('removes for the manager, for a caller that names none, and audits the manager', async () => {
    const { service, audits, store } = make()
    const first = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    expect(await service.removeBudget(first.id, TENANT, { managedBy: 'platform' })).toBe(true)
    expect(audits.at(-1)?.data.managedBy).toBe('platform')
    const second = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    expect(await service.removeBudget(second.id, TENANT)).toBe(true)
    expect(await stored(store, second)).toBeNull()
  })

  it('removes a budget that has no manager for any manager, and never claims it', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput())
    expect(await service.removeBudget(held.id, TENANT, { managedBy: 'tenant' })).toBe(true)
    expect(await stored(store, held)).toBeNull()
  })

  it("answers false for an unknown id and for another tenant's, whatever the manager", async () => {
    const { service } = make()
    const other = await service.upsertBudget(budgetInput({ tenantId: 't2', managedBy: 'platform' }))
    expect(await service.removeBudget(other.id, TENANT, { managedBy: 'tenant' })).toBe(false)
    expect(await service.removeBudget('nope', TENANT, { managedBy: 'tenant' })).toBe(false)
  })

  it('refuses a manager that is not a name', async () => {
    const { service } = make()
    const held = await service.upsertBudget(budgetInput())
    await expectRejectCode(
      service.removeBudget(held.id, TENANT, { managedBy: 'bad name' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  it('refuses a call that names a manager on a store that cannot check one, and removes nothing', async () => {
    const store = plainStore()
    const { service } = make(store)
    const held = await service.upsertBudget(budgetInput())
    await expectRejectCode(
      service.removeBudget(held.id, TENANT, { managedBy: 'platform' }),
      'AI_TOKENS_NOT_SUPPORTED'
    )
    expect(await stored(store, held)).not.toBeNull()
  })

  it('removes without a manager on a store that cannot check one', async () => {
    const { service } = make(plainStore())
    const held = await service.upsertBudget(budgetInput())
    expect(await service.removeBudget(held.id, TENANT)).toBe(true)
  })
})

describe('managedBy on a rotation', () => {
  it('refuses another manager and leaves the row and its window as they were', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    await service.consume(context(), delta(40n))
    const before = await stored(store, held)
    const window = await store.getWindow(held.id, new Date('2026-06-01T00:00:00.000Z'))
    await expectRejectCode(
      service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'tenant' }),
      MANAGED
    )
    expect(await stored(store, held)).toEqual(before)
    expect(await store.getWindow(held.id, new Date('2026-06-01T00:00:00.000Z'))).toEqual(window)
  })

  it('rotates for the manager and for a caller that names none, keeping the manager', async () => {
    const { service, store, audits } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    await service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'platform' })
    expect(audits.at(-1)?.data.managedBy).toBe('platform')
    await service.rotateWindow(held.id, TENANT)
    expect((await stored(store, held))?.managedBy).toBe('platform')
  })

  it('rotates a budget that has no manager for any manager, and never claims it', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput())
    await service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'tenant' })
    expect((await stored(store, held))?.managedBy).toBeUndefined()
  })

  it("answers another tenant's id as an unknown budget, whatever the manager", async () => {
    const { service } = make()
    const other = await service.upsertBudget(budgetInput({ tenantId: 't2', managedBy: 'platform' }))
    const plain = await service.rotateWindow(other.id, TENANT).catch((error: unknown) => error)
    const named = await service
      .rotateWindow(other.id, TENANT, undefined, { managedBy: 'tenant' })
      .catch((error: unknown) => error)
    interface Refusal {
      getResponse(): unknown
    }
    expect(JSON.stringify((named as Refusal).getResponse())).toEqual(
      JSON.stringify((plain as Refusal).getResponse())
    )
  })

  it('keeps the limits of a platform save that races a tenant rotation it refuses', async () => {
    const { service, store } = make()
    const held = await service.upsertBudget(budgetInput({ managedBy: 'platform' }))
    const results = await Promise.allSettled([
      service.upsertBudget(budgetInput({ id: held.id, limitNanoUsd: 9n, managedBy: 'platform' })),
      service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'tenant' })
    ])
    expect(results[1].status).toBe('rejected')
    expect((await stored(store, held))?.limitNanoUsd).toBe(9n)
  })

  it('refuses a call that names a manager on a store that cannot check one', async () => {
    const { service } = make(plainStore())
    const held = await service.upsertBudget(budgetInput())
    await expectRejectCode(
      service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'platform' }),
      'AI_TOKENS_NOT_SUPPORTED'
    )
  })

  it('rotates without a manager on a store that cannot check one, keeping what the save wrote', async () => {
    const store = plainStore()
    const { service } = make(store)
    const held = await service.upsertBudget(budgetInput())
    await service.rotateWindow(held.id, TENANT)
    expect((await stored(store, held))?.limitNanoUsd).toBe(100n)
  })
})

describe('managedBy and enforcement', () => {
  it('gives the same verdict for the same spend with and without a manager', async () => {
    const verdict = async (managedBy: string | undefined): Promise<string> => {
      const { service } = make()
      await service.upsertBudget(
        budgetInput({ limitNanoUsd: 100n, ...(managedBy === undefined ? {} : { managedBy }) })
      )
      await service.consume(context(), delta(60n))
      try {
        await service.consume(context(), delta(60n))
        return 'allowed'
      } catch (error) {
        return (error as { getResponse(): { error: { code: string } } }).getResponse().error.code
      }
    }
    expect(await verdict('platform')).toBe(await verdict(undefined))
    expect(await verdict('platform')).toBe('AI_TOKENS_BUDGET_EXCEEDED')
  })
})

/** The `reason` a refusal carries, or `undefined` for a rejection that is not an exception with one. */
async function reasonOf(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.catch((caught: unknown) => caught)
  const response = (
    error as { getResponse?: () => { error?: { details?: { reason?: unknown } } } }
  ).getResponse?.()
  return response?.error?.details?.reason
}

describe('what a refusal of a managed call says', () => {
  const unsupported = (method: string): string =>
    `the budget store does not implement ${method}, so a call that names a manager cannot be checked`

  it('names the optional method a store lacks, for a save, a removal and a rotation', async () => {
    const { service } = make(plainStore())
    const held = await service.upsertBudget(budgetInput())
    expect(await reasonOf(service.upsertBudget(budgetInput({ managedBy: 'platform' })))).toBe(
      unsupported('replaceManaged')
    )
    expect(await reasonOf(service.removeBudget(held.id, TENANT, { managedBy: 'platform' }))).toBe(
      unsupported('removeManaged')
    )
    expect(
      await reasonOf(service.rotateWindow(held.id, TENANT, undefined, { managedBy: 'platform' }))
    ).toBe(unsupported('rotate'))
  })

  it("answers a rotation of another tenant's id as the caller's unknown budgetId", async () => {
    const { service } = make()
    const other = await service.upsertBudget(budgetInput({ tenantId: 't2', managedBy: 'platform' }))
    const rotation = service.rotateWindow(other.id, TENANT)
    expect(await reasonOf(rotation)).toBe('the budget does not exist')
    const refused = await rotation.catch((error: unknown) => error)
    expect(callerRefusalArgument(refused)).toBe('budgetId')
  })

  it.each([
    ['no row', null],
    ['a row of another tenant', 'foreign']
  ])(
    'answers an unknown budgetId when the store rotates and answers %s',
    async (_label, answer) => {
      const { service, store } = make()
      const held = await service.upsertBudget(budgetInput())
      jest
        .spyOn(store, 'rotate')
        .mockResolvedValue(answer === null ? null : { ...held, tenantId: 't2' })
      const rotation = service.rotateWindow(held.id, TENANT)
      expect(await reasonOf(rotation)).toBe('the budget does not exist')
      expect(callerRefusalArgument(await rotation.catch((error: unknown) => error))).toBe(
        'budgetId'
      )
    }
  )

  it("does not remove on the word of a store that answers a row of another tenant's", async () => {
    const { service, store, audits } = make()
    const held = await service.upsertBudget(budgetInput())
    audits.length = 0
    jest.spyOn(store, 'removeManaged').mockResolvedValue({ ...held, tenantId: 't2' })
    expect(await service.removeBudget(held.id, TENANT)).toBe(false)
    expect(audits).toEqual([])
  })

  it('leaves managedBy off the rotation event of a budget nobody manages', async () => {
    const { service, audits } = make()
    const held = await service.upsertBudget(budgetInput())
    await service.rotateWindow(held.id, TENANT)
    expect(Object.keys(audits.at(-1)?.data ?? {})).not.toContain('managedBy')
  })
})
