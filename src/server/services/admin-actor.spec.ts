/**
 * @fileoverview The actor of the budget, reversal, chain-verification and export calls: it reaches the audit hook and nothing else,
 * a bad one is refused before anything is written, and a hook that fails never fails the call.
 * @layer server
 */

import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'
import { UsageReportService } from './usage-report.service'
import { adminAuditThrough, readActor, readActorOption } from '../utils/actor'
import type { AiTokensException } from '../errors'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { NOW, TENANT, budgetInput, expectRejectCode } from '../../../test/fakes/budget-fixtures'
import { appendInput, collect, FILTER } from '../../../test/fakes/usage-report-fixtures'
import { build, grant, seedGpt5 } from '../../../test/fakes/metering-harness'
import { context, normalized } from '../../../test/fakes/metering-data'

interface Heard {
  action: string
  actor?: string
}

/** A budget service whose audit hook records what it was told, and a store to look at. */
function budgets(
  audit?: (
    action: string,
    details: Record<string, unknown>,
    ...rest: [string?]
  ) => void | Promise<void>
): { service: BudgetService; store: InMemoryBudgetStore; heard: Heard[] } {
  const heard: Heard[] = []
  const store = new InMemoryBudgetStore({ now: () => NOW })
  const service = new BudgetService(
    store,
    new LedgerService(new InMemoryLedgerStore()),
    { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
    () => NOW,
    {
      thresholdCrossed: (): void => undefined,
      exceeded: (): void => undefined,
      projectedExceeded: (): void => undefined,
      audit: (action, details, ...rest): void | Promise<void> => {
        const [actor] = rest
        heard.push({ action, ...(actor !== undefined ? { actor } : {}) })
        return audit?.(action, details, ...rest)
      }
    }
  )
  return { service, store, heard }
}

const BAD_ACTORS: [string, unknown][] = [
  ['a number', 7],
  ['an empty string', ''],
  ['a string over 256 characters', 'a'.repeat(257)],
  ['a NUL character', 'a\u0000b'],
  ['a line break', 'a\nb'],
  ['a C1 control character', 'a\u0085b'],
  ['a line separator', 'a\u2028b'],
  ['a paragraph separator', 'a\u2029b'],
  ['a bidirectional embedding', 'a\u202Ab'],
  ['a bidirectional override', 'a\u202Eb'],
  ['a bidirectional isolate', 'a\u2066b'],
  ['the end of a bidirectional isolate', 'a\u2069b'],
  ['a lone surrogate', 'a\ud800b']
]

describe('budget admin calls carry an actor', () => {
  /** Each of the three budget mutations passes the actor to the audit hook. */
  it('hands the actor of an upsert, a removal and a rotation to the audit hook', async () => {
    const { service, heard } = budgets()
    const budget = await service.upsertBudget(budgetInput({ actor: 'ops' }))
    await service.rotateWindow(budget.id, TENANT, undefined, { actor: 'ops' })
    await service.removeBudget(budget.id, TENANT, { actor: 'ops' })
    expect(heard).toEqual([
      { action: 'ai_tokens.budget.upserted', actor: 'ops' },
      { action: 'ai_tokens.budget.rotated', actor: 'ops' },
      { action: 'ai_tokens.budget.removed', actor: 'ops' }
    ])
  })

  /** Without an actor the hook hears no actor argument at all. */
  it('calls the audit hook without an actor when none is given', async () => {
    const { service, heard } = budgets()
    const budget = await service.upsertBudget(budgetInput())
    await service.rotateWindow(budget.id, TENANT)
    await service.removeBudget(budget.id, TENANT, {})
    for (const entry of heard) expect('actor' in entry).toBe(false)
    expect(heard).toHaveLength(3)
  })

  /** The actor never lands in the budget row. */
  it('keeps the actor out of the stored budget', async () => {
    const { service, store } = budgets()
    const budget = await service.upsertBudget(budgetInput({ actor: 'ops-unique' }))
    expect(Object.keys(budget)).not.toContain('actor')
    expect(
      JSON.stringify(
        await store.findBudgetById({ tenantId: TENANT, id: budget.id }),
        (_k, v: unknown) => (typeof v === 'bigint' ? '0' : v)
      )
    ).not.toContain('ops-unique')
  })

  /** A bad actor is refused before the budget is written or removed. */
  it.each(BAD_ACTORS)('refuses an actor that is %s before it writes', async (_label, actor) => {
    const { service, store, heard } = budgets()
    const kept = await service.upsertBudget(budgetInput())
    heard.length = 0
    const bad = actor as string
    await expectRejectCode(
      service.upsertBudget(budgetInput({ limitNanoUsd: 5n, actor: bad })),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(
      service.removeBudget(kept.id, TENANT, { actor: bad }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(
      service.rotateWindow(kept.id, TENANT, undefined, { actor: bad }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(await store.findBudgetById({ tenantId: TENANT, id: kept.id })).toEqual(kept)
    expect(heard).toEqual([])
  })

  /** A hook that throws or rejects never fails the mutation. */
  it.each([
    [
      'throws',
      (): never => {
        throw new Error('down')
      }
    ],
    ['rejects', (): Promise<never> => Promise.reject(new Error('down'))]
  ])('does not fail a mutation when the audit hook %s', async (_label, fail) => {
    const { service, store } = budgets(fail)
    const budget = await service.upsertBudget(budgetInput({ actor: 'ops' }))
    await service.rotateWindow(budget.id, TENANT, undefined, { actor: 'ops' })
    await service.removeBudget(budget.id, TENANT, { actor: 'ops' })
    expect(await store.findBudgetById({ tenantId: TENANT, id: budget.id })).toBeNull()
  })
})

describe('reverse() carries an actor', () => {
  /** The actor of a reversal reaches the audit hook; the compensating record does not hold it. */
  it('hands the actor to the audit hook and keeps it out of the records', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const recorded = await built.service.record({ usage: normalized(), context: context() })
    const compensating = await built.service.reverse(recorded.id, 'oops', { actor: 'ops-unique' })
    expect(built.events.audit).toHaveBeenCalledWith(
      'ai_tokens.usage.reversed',
      expect.any(Object),
      'ops-unique'
    )
    expect(
      JSON.stringify(
        [compensating, await built.ledgerStore.findById(recorded.id)],
        (_k, v: unknown) => (typeof v === 'bigint' ? '0' : v)
      )
    ).not.toContain('ops-unique')
  })

  /** Without options the hook hears two arguments. */
  it('calls the audit hook without an actor when none is given', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const recorded = await built.service.record({ usage: normalized(), context: context() })
    await built.service.reverse(recorded.id, 'oops')
    expect(built.events.audit).toHaveBeenCalledWith('ai_tokens.usage.reversed', expect.any(Object))
  })

  /** A bad actor is refused before the ledger is touched, so the record can still be reversed. */
  it.each(BAD_ACTORS)('refuses an actor that is %s before it reverses', async (_label, actor) => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const recorded = await built.service.record({ usage: normalized(), context: context() })
    await expectRejectCode(
      built.service.reverse(recorded.id, 'oops', { actor: actor as string }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect((await built.ledgerStore.findById(recorded.id))?.reversedByRecordId).toBeUndefined()
    await expect(built.service.reverse(recorded.id, 'oops')).resolves.toBeDefined()
  })

  /** A hook that fails never fails the reversal. */
  it('does not fail a reversal when the audit hook rejects', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    await grant(built, 1n)
    const recorded = await built.service.record({ usage: normalized(), context: context() })
    built.events.audit.mockRejectedValue(new Error('down'))
    await expect(
      built.service.reverse(recorded.id, 'oops', { actor: 'ops' })
    ).resolves.toBeDefined()
  })
})

describe('verifyChain() and export() carry an actor', () => {
  /** The chain check passes its actor to the hook, or none. */
  it('hands the actor of a chain check to the audit hook', async () => {
    const heard: unknown[][] = []
    const ledger = new LedgerService(
      new InMemoryLedgerStore(),
      { ledger: { hashChain: true } },
      (...args) => void heard.push(args)
    )
    await ledger.verifyChain(TENANT, undefined, undefined, { actor: 'ops' })
    await ledger.verifyChain(TENANT)
    expect(heard.map((args) => args.length)).toEqual([3, 2])
    expect(heard[0]?.[2]).toBe('ops')
  })

  /** A bad actor is refused before the chain is read. */
  it.each(BAD_ACTORS)('refuses a chain check by an actor that is %s', async (_label, actor) => {
    const heard: unknown[][] = []
    const ledger = new LedgerService(
      new InMemoryLedgerStore(),
      { ledger: { hashChain: true } },
      (...args) => void heard.push(args)
    )
    await expectRejectCode(
      ledger.verifyChain(TENANT, undefined, undefined, { actor: actor as string }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(heard).toEqual([])
  })

  /** An export passes its actor to the hook and refuses a bad one before it streams. */
  it('hands the actor of an export to the audit hook and refuses a bad one', async () => {
    const heard: unknown[][] = []
    const ledgerStore = new InMemoryLedgerStore()
    const service = new UsageReportService(
      ledgerStore,
      new InMemoryPricingStore(),
      { currency: 'USD', fx: undefined, reporting: { maxExportRows: 10 } },
      (...args) => void heard.push(args)
    )
    await new LedgerService(ledgerStore).append(appendInput(), 'a')
    await collect(await service.export(FILTER, 'csv', { actor: 'ops' }))
    await collect(await service.export(FILTER, 'csv'))
    expect(heard.map((args) => args.length)).toEqual([3, 2])
    expect(heard[0]?.[2]).toBe('ops')
    await expectRejectCode(service.export(FILTER, 'csv', { actor: '' }), 'AI_TOKENS_INVALID_CONFIG')
    expect(heard).toHaveLength(2)
  })

  /** A hook that throws never fails the check or the export. */
  it('does not fail when the audit hook throws', async () => {
    const boom = (): never => {
      throw new Error('down')
    }
    const ledgerStore = new InMemoryLedgerStore()
    const ledger = new LedgerService(ledgerStore, { ledger: { hashChain: true } }, boom)
    await expect(
      ledger.verifyChain(TENANT, undefined, undefined, { actor: 'ops' })
    ).resolves.toBeDefined()
    const service = new UsageReportService(
      ledgerStore,
      new InMemoryPricingStore(),
      { currency: 'USD', fx: undefined, reporting: { maxExportRows: 10 } },
      boom
    )
    await collect(await service.export(FILTER, 'csv', { actor: 'ops' }))
  })
})

describe('readActor and readActorOption', () => {
  /** An absent actor and absent options read as no actor. */
  it('reads nothing from nothing', () => {
    expect(readActor(undefined)).toBeUndefined()
    expect(readActorOption(undefined)).toBeUndefined()
    expect(readActorOption({})).toBeUndefined()
  })

  /** Options that are not an object, or whose actor cannot be read, are refused. */
  it('refuses options that are not an object or whose actor getter throws', () => {
    expect(() => readActorOption('ops')).toThrow()
    expect(() => readActorOption(null)).toThrow()
    const hostile = {
      get actor(): string {
        throw new Error('getter')
      }
    }
    expect(() => readActorOption(hostile)).toThrow()
  })

  /** The reason of a refusal names the argument and the rule, and never repeats the actor. */
  it('names the argument and the rule in the reason of each refusal', () => {
    const reasonOf = (run: () => unknown): unknown => {
      try {
        run()
      } catch (error) {
        const body = (error as AiTokensException).getResponse() as {
          error: { code: string; details?: Record<string, unknown> }
        }
        expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
        return body.error.details?.reason
      }
      return undefined
    }
    expect(reasonOf(() => readActor(7))).toBe('actor must be a string')
    expect(reasonOf(() => readActor(''))).toBe('actor must be from 1 to 256 characters')
    expect(reasonOf(() => readActor('x'.repeat(257)))).toBe(
      'actor must be from 1 to 256 characters'
    )
    expect(reasonOf(() => readActor('a\nb'))).toBe('actor must not contain a control character')
    expect(reasonOf(() => readActor('a\u2028b'))).toBe(
      'actor must not contain a line separator or a text-direction control'
    )
    expect(reasonOf(() => readActorOption('ops'))).toBe('options must be an object')
    expect(
      reasonOf(() =>
        readActorOption({
          get actor(): string {
            throw new Error('getter')
          }
        })
      )
    ).toBe('options.actor could not be read')
  })

  /** The limits are inclusive. */
  it('accepts 1 and 256 characters and a surrogate pair', () => {
    expect(readActor('x')).toBe('x')
    expect(readActor('a'.repeat(256))).toHaveLength(256)
    expect(readActor('\u{1f600}')).toBe('\u{1f600}')
  })
})

describe('the audit hook of the admin subpath', () => {
  /** The actor of the options reaches the dispatcher, and a call without one reaches it with two arguments. */
  it('hands the action, the details and the checked actor to the dispatcher', async () => {
    const heard: unknown[][] = []
    const hook = adminAuditThrough({ audit: (...args) => void heard.push(args) })
    await hook('a.b', { tenantId: 't' }, { actor: 'ops' })
    await hook('a.b', { tenantId: 't' })
    await hook('a.b', { tenantId: 't' }, {})
    expect(heard).toEqual([
      ['a.b', { tenantId: 't' }, 'ops'],
      ['a.b', { tenantId: 't' }],
      ['a.b', { tenantId: 't' }]
    ])
  })

  /** A bad actor, or options that are not an object, refuse the call and record nothing. */
  it('refuses a bad actor and options that are not an object', async () => {
    const heard: unknown[][] = []
    const hook = adminAuditThrough({ audit: (...args) => void heard.push(args) })
    await expectRejectCode(hook('a.b', {}, { actor: '' }), 'AI_TOKENS_INVALID_CONFIG')
    await expectRejectCode(hook('a.b', {}, { actor: 'bad\nactor' }), 'AI_TOKENS_INVALID_CONFIG')
    await expectRejectCode(hook('a.b', {}, 'ops'), 'AI_TOKENS_INVALID_CONFIG')
    expect(heard).toEqual([])
  })

  /** A dispatcher that throws or rejects never fails the call. */
  it('does not fail when the dispatcher throws or rejects', async () => {
    await expect(
      adminAuditThrough({
        audit: () => {
          throw new Error('boom')
        }
      })('a.b', {}, undefined)
    ).resolves.toBeUndefined()
    await expect(
      adminAuditThrough({ audit: () => Promise.reject(new Error('boom')) })('a.b', {}, undefined)
    ).resolves.toBeUndefined()
  })
})

/** The reason of the refusal a call throws. */
function reasonOf(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    const body = (error as AiTokensException).getResponse() as {
      error: { details: { reason: string } }
    }
    return body.error.details.reason
  }
  return undefined
}

describe('an option the call does not take', () => {
  it('refuses a misspelled actor with the code a bad actor has, and names the option', async () => {
    await expectRejectCode(
      Promise.resolve().then(() => readActorOption({ actorId: 'u1' })),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(reasonOf(() => readActorOption({ actorId: 'u1' }))).toBe(
      'options.actorId is not an option of this call'
    )
  })

  it('accepts the names a site lists and refuses the rest', () => {
    expect(readActorOption({ actor: 'op', reason: 'r' }, ['reason'])).toBe('op')
    expect(reasonOf(() => readActorOption({ actor: 'op', reasons: 'r' }, ['reason']))).toBe(
      'options.reasons is not an option of this call'
    )
  })

  it('refuses options whose names cannot be listed', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('secret-detail')
        }
      }
    )
    expect(reasonOf(() => readActorOption(hostile))).toBe('options could not be read')
  })

  it('refuses a name with a control character without repeating it, and cuts a long one', () => {
    expect(reasonOf(() => readActorOption({ 'a\nb': 1 }))).toBe(
      'options holds a name this call does not take'
    )
    expect(reasonOf(() => readActorOption({ ['x'.repeat(200)]: 1 }))).toBe(
      `options.${'x'.repeat(64)} is not an option of this call`
    )
  })

  it('refuses it before a budget removal writes anything', async () => {
    const { service, store, heard } = budgets()
    const budget = await service.upsertBudget(budgetInput())
    heard.length = 0
    await expectRejectCode(
      service.removeBudget(budget.id, TENANT, { actorId: 'u1' } as never),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(await store.findBudgetById({ tenantId: TENANT, id: budget.id })).not.toBeNull()
    expect(heard).toEqual([])
  })

  it('refuses it at the audit hook of the admin subpath', async () => {
    const hook = adminAuditThrough({ audit: () => undefined })
    await expectRejectCode(hook('a', {}, { actorId: 'u1' }), 'AI_TOKENS_INVALID_CONFIG')
  })
})
