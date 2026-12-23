/**
 * @fileoverview A name a server call does not take is refused, as the admin plane refuses it: a misspelled `limit`, `tenantId`, `scope`,
 * `reason` or `restore` never reads as the field it was meant to be, so a read does not widen to the whole ledger and a write does not
 * lose the field that makes it safe. Each call refuses before it reaches its store, with `AI_TOKENS_INVALID_CONFIG` and the name, which is
 * never repeated when it holds a character that could forge a log line.
 * @layer server
 */

import { applyDefaults } from '../config'
import { at, callOf, reasonOf } from '../../../test/fakes/argument-values-fixtures'
import { AiTokensException } from '../errors'
import type { IBudgetStore, ILedgerStore, IPricingStore, IWalletStore } from '../interfaces'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'
import { PricingService } from './pricing.service'
import { UsageReportService } from './usage-report.service'
import { WalletService } from './wallet.service'
import { NOW, TENANT, USER_SCOPE, budgetInput } from '../../../test/fakes/budget-fixtures'
import { makeFullStore } from '../../../test/fakes/full-store'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import { FROM, TO } from '../../../test/fakes/usage-report-fixtures'
import { OPTIONS, REF } from '../../../test/fakes/wallet-service-fixtures'

/** A store whose method calls are counted: what a refused call must leave at none. */
function watched<T extends object>(store: T, calls: string[]): T {
  return new Proxy(store, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key)
      return typeof value === 'function'
        ? (...args: unknown[]): unknown => {
            calls.push(String(key))
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        : value
    }
  })
}

/** The refusal a call throws, or `undefined`; anything else it throws is rethrown. */
async function refusalOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    const body = error.getResponse() as {
      error: { code: string; details: { reason: string } }
    }
    expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
    return body.error.details.reason
  }
  return undefined
}

/** A call under test: it runs with the extra names put where a misspelling would be, and counts what reached its store. */
interface Rig {
  /** What the call's text says before the name: `'grant '`, `'scope.'` or nothing. */
  readonly prefix: string
  readonly run: (extra: Record<string, unknown>) => Promise<unknown>
  readonly calls: string[]
}

function ledgerRig(
  call: (ledger: LedgerService, extra: Record<string, unknown>) => Promise<unknown>
) {
  return (prefix = ''): Rig => {
    const calls: string[] = []
    const ledger = new LedgerService(watched(new InMemoryLedgerStore() as ILedgerStore, calls))
    return { prefix, calls, run: (extra) => call(ledger, extra) }
  }
}

function walletRig(
  call: (wallets: WalletService, extra: Record<string, unknown>) => Promise<unknown>,
  funded = false
) {
  return (prefix = ''): Rig => {
    const calls: string[] = []
    const wallets = new WalletService(
      watched(new InMemoryWalletStore() as IWalletStore, calls),
      OPTIONS
    )
    return {
      prefix,
      calls,
      run: async (extra) => {
        if (funded)
          await wallets.grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'fund', reason: 'fund' })
        calls.length = 0
        return call(wallets, extra)
      }
    }
  }
}

function budgetRig(
  call: (budgets: BudgetService, extra: Record<string, unknown>) => Promise<unknown>
) {
  return (prefix = ''): Rig => {
    const calls: string[] = []
    const budgets = new BudgetService(
      watched(new InMemoryBudgetStore({ now: () => NOW }) as IBudgetStore, calls),
      new LedgerService(new InMemoryLedgerStore()),
      { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
      () => NOW
    )
    return { prefix, calls, run: (extra) => call(budgets, extra) }
  }
}

function reportRig(
  call: (report: UsageReportService, extra: Record<string, unknown>) => Promise<unknown>
) {
  return (prefix = ''): Rig => {
    const calls: string[] = []
    const report = new UsageReportService(
      watched(new InMemoryLedgerStore() as ILedgerStore, calls),
      new InMemoryPricingStore(),
      { currency: 'USD', reporting: { maxExportRows: 100 } }
    )
    return { prefix, calls, run: (extra) => call(report, extra) }
  }
}

function pricingRig(
  call: (pricing: PricingService, extra: Record<string, unknown>) => Promise<unknown>
) {
  return (prefix = ''): Rig => {
    const calls: string[] = []
    const options = applyDefaults({
      store: makeFullStore(),
      markup: 1,
      pricing: { seedFromSnapshot: false, strict: true }
    })
    const pricing = new PricingService(
      options,
      watched(new InMemoryPricingStore() as IPricingStore, calls)
    )
    return { prefix, calls, run: (extra) => call(pricing, extra) }
  }
}

const WINDOW = { tenantId: TENANT, from: FROM, to: TO }
const PRICE = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat' as const,
  inputNanoUsdPerMillion: 1n,
  outputNanoUsdPerMillion: 1n,
  // An upsert takes effect from now on: a price may not start in the past.
  effectiveFrom: new Date(Date.now() + 3_600_000)
}

/** Every call that refuses a name it does not take, with the input it runs on and the extra names merged in where they would be misspelled. */
const CALLS: readonly [string, () => Rig][] = [
  ['LedgerService.query', () => ledgerRig((l, extra) => l.query({ ...WINDOW, ...extra }))()],
  ['LedgerService.sumCost', () => ledgerRig((l, extra) => l.sumCost({ ...WINDOW, ...extra }))()],
  [
    'WalletService.getEntries',
    () => walletRig((w, extra) => w.getEntries(REF, { limit: 5, ...extra }))()
  ],
  [
    'WalletService.getBalance',
    () => walletRig((w, extra) => w.getBalance(REF, { asOf: new Date(), ...extra }))('options ')
  ],
  [
    'WalletService.getBalanceBreakdown',
    () =>
      walletRig((w, extra) => w.getBalanceBreakdown(REF, { asOf: new Date(), ...extra }))(
        'options '
      )
  ],
  [
    'WalletService.grant',
    () =>
      walletRig((w, extra) =>
        w.grant(REF, {
          amountNanoUsd: 5_000_000_000n,
          idempotencyKey: 'g1',
          reason: 'promo',
          ...extra
        })
      )('grant ')
  ],
  [
    'WalletService.adjust',
    () =>
      walletRig((w, extra) =>
        w.adjust(REF, { amountNanoUsd: 1n, idempotencyKey: 'a1', reason: 'fix', ...extra })
      )()
  ],
  [
    'WalletService.debit',
    () =>
      walletRig(
        (w, extra) =>
          w.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'd1', reason: 'use', ...extra }),
        true
      )()
  ],
  [
    'WalletService.refund',
    () =>
      walletRig(
        (w, extra) =>
          w.refund(REF, { amountNanoUsd: 1n, idempotencyKey: 'r1', reason: 'back', ...extra }),
        true
      )()
  ],
  [
    'BudgetService.upsertBudget',
    () => budgetRig((b, extra) => b.upsertBudget({ ...budgetInput(), ...extra }))()
  ],
  [
    'PricingService.upsertPrice',
    () => pricingRig((p, extra) => p.upsertPrice({ ...PRICE, ...extra }))()
  ],
  [
    'UsageReportService.summarize',
    () => reportRig((r, extra) => r.summarize({ ...WINDOW, groupBy: ['feature'], ...extra }))()
  ],
  [
    'UsageReportService.export',
    () => reportRig((r, extra) => r.export({ ...WINDOW, ...extra }, 'csv'))()
  ]
]

/** The rig of the call named `name`. */
function rowOf(name: string): Rig {
  const row = CALLS.find(([called]) => called === name)
  if (row === undefined) throw new Error(`no row for ${name}`)
  return row[1]()
}

describe('a server call refuses a name it does not take', () => {
  it.each(CALLS)('%s still runs with the names it takes', async (_name, rig) => {
    await expect(rig().run({})).resolves.toBeDefined()
  })

  it.each(CALLS)(
    '%s refuses a misspelled name before its store is reached',
    async (_name, make) => {
      const rig = make()
      // The clean call above proves the input is valid; only the name differs here.
      const reason = await refusalOf(() => rig.run({ limitt: 1 }))
      expect(reason).toBe(`${rig.prefix}limitt is not a field of this input`)
      expect(rig.calls).toEqual([])
    }
  )

  it.each(CALLS)('%s refuses a second misspelled name beside a valid one', async (_name, make) => {
    const rig = make()
    expect(await refusalOf(() => rig.run({ reasonn: 'x' }))).toBe(
      `${rig.prefix}reasonn is not a field of this input`
    )
    expect(rig.calls).toEqual([])
  })
})

describe('a usage export whose filter is not an object', () => {
  it.each([
    ['a string', 'x'.repeat(1000)],
    ['an array', []],
    ['null', null],
    ['a missing filter', undefined]
  ])('refuses %s before it reads a name or reaches the store', async (_label, given) => {
    const rig = reportRig((r) => r.export(given as never, 'csv'))()
    expect(await refusalOf(() => rig.run({}))).toBe('filter must be an object')
    expect(rig.calls).toEqual([])
  })
})

describe('a budget upsert whose input is not an object', () => {
  it.each([
    ['a string', 'x'],
    ['an array', []],
    ['null', null]
  ])('refuses %s and names the input', async (_label, given) => {
    const rig = budgetRig((b) => b.upsertBudget(given as never))()
    expect(await refusalOf(() => rig.run({}))).toBe('input must be an object')
    expect(rig.calls).toEqual([])
  })
})

describe('a third name in a scope a server call reads', () => {
  const SCOPED: readonly [string, (extra: Record<string, unknown>) => Promise<unknown>, string][] =
    [
      [
        'a ledger filter scope',
        (extra) =>
          new LedgerService(new InMemoryLedgerStore()).query({
            tenantId: TENANT,
            scope: { ...USER_SCOPE, ...extra }
          }),
        'scope.'
      ],
      [
        'a ledger filter beneficiary',
        (extra) =>
          new LedgerService(new InMemoryLedgerStore()).query({
            tenantId: TENANT,
            beneficiary: { ...USER_SCOPE, ...extra }
          }),
        'beneficiary.'
      ],
      [
        'a report filter scope',
        (extra) =>
          new UsageReportService(new InMemoryLedgerStore(), new InMemoryPricingStore(), {
            currency: 'USD',
            reporting: { maxExportRows: 100 }
          }).summarize({ ...WINDOW, groupBy: ['feature'], scope: { ...USER_SCOPE, ...extra } }),
        'scope.'
      ],
      [
        'a report summary beneficiary',
        (extra) =>
          new UsageReportService(new InMemoryLedgerStore(), new InMemoryPricingStore(), {
            currency: 'USD',
            reporting: { maxExportRows: 100 }
          }).summarize({
            ...WINDOW,
            groupBy: ['feature'],
            beneficiary: { ...USER_SCOPE, ...extra }
          }),
        'beneficiary.'
      ],
      [
        'a report export scope',
        (extra) =>
          new UsageReportService(new InMemoryLedgerStore(), new InMemoryPricingStore(), {
            currency: 'USD',
            reporting: { maxExportRows: 100 }
          }).export({ ...WINDOW, scope: { ...USER_SCOPE, ...extra } }, 'csv'),
        'scope.'
      ],
      [
        'a report export beneficiary',
        (extra) =>
          new UsageReportService(new InMemoryLedgerStore(), new InMemoryPricingStore(), {
            currency: 'USD',
            reporting: { maxExportRows: 100 }
          }).export({ ...WINDOW, beneficiary: { ...USER_SCOPE, ...extra } }, 'csv'),
        'beneficiary.'
      ],
      [
        'a budget scope',
        (extra) =>
          budgetRig((b) =>
            b.upsertBudget(budgetInput({ scope: { ...USER_SCOPE, ...extra } }))
          )().run({}),
        'scope.'
      ]
    ]

  it.each(SCOPED)('refuses it in %s', async (_name, run, prefix) => {
    await expect(run({})).resolves.toBeDefined()
    expect(await refusalOf(() => run({ idd: 'u2' }))).toBe(
      `${prefix}idd is not a field of this input`
    )
  })
})

describe('a name that cannot be repeated', () => {
  // One name for each class the refusal does not echo: a control character, a format character, a line and a paragraph separator, and a
  // lone surrogate.
  const UNREPEATABLE: readonly [string, string][] = [
    ['a control character', 'a\nb'],
    ['a format character', 'a​b'],
    ['a line separator', 'a b'],
    ['a paragraph separator', 'a b'],
    ['a lone surrogate', 'a\ud800b']
  ]

  it.each(UNREPEATABLE)('is not repeated when it holds %s', async (_name, key) => {
    const rig = rowOf('WalletService.grant')
    const reason = await refusalOf(() => rig.run({ [key]: 1 }))
    expect(reason).toBe('grant holds a name this input does not take')
    expect(rig.calls).toEqual([])
  })

  it('is repeated cut to 64 characters when it is long and plain', async () => {
    const rig = rowOf('LedgerService.query')
    expect(await refusalOf(() => rig.run({ ['x'.repeat(200)]: 1 }))).toBe(
      `${'x'.repeat(64)} is not a field of this input`
    )
  })

  it('names the input, not a field, when the names of the input cannot be listed', async () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('secret-detail')
        }
      }
    )
    const ledger = new LedgerService(new InMemoryLedgerStore())
    expect(await refusalOf(() => ledger.query(hostile as never))).toMatch(/could not be read$/u)
  })
})

describe('the names a server call keeps', () => {
  it('still reads a budget the service returned, which carries createdAt', async () => {
    const { service } = (() => {
      const budgets = new BudgetService(
        new InMemoryBudgetStore({ now: () => NOW }),
        new LedgerService(new InMemoryLedgerStore()),
        { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
        () => NOW
      )
      return { service: budgets }
    })()
    const stored = await service.upsertBudget(budgetInput())
    expect(stored.createdAt).toBeInstanceOf(Date)
    await expect(service.upsertBudget(stored)).resolves.toMatchObject({ id: stored.id })
  })

  it('refuses the id and the effectiveTo of a price a read returned', async () => {
    const rig = pricingRig((p, extra) => p.upsertPrice({ ...PRICE, ...extra }))()
    expect(await refusalOf(() => rig.run({ id: 'p1' }))).toBe('id is not a field of this input')
    expect(await refusalOf(() => rig.run({ effectiveTo: new Date() }))).toBe(
      'effectiveTo is not a field of this input'
    )
    expect(rig.calls).toEqual([])
  })

  it('still seeds the registry from the snapshot', async () => {
    const store = new InMemoryPricingStore()
    const options = applyDefaults({
      store: makeFullStore(),
      markup: 1,
      pricing: { seedFromSnapshot: false, strict: true }
    })
    const pricing = new PricingService(options, store)
    await expect(pricing.seedFromSnapshot()).resolves.toBeUndefined()
    expect(
      (await store.getPriceHistory('openai', 'gpt-5', 'chat', undefined)).length
    ).toBeGreaterThan(0)
  })

  it('still reconciles a budget window, whose filter is read by the same names', async () => {
    const budgets = new BudgetService(
      new InMemoryBudgetStore({ now: () => NOW }),
      new LedgerService(new InMemoryLedgerStore()),
      { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
      () => NOW
    )
    const stored = await budgets.upsertBudget(budgetInput({ limitNanoUsd: 100n }))
    await expect(budgets.reconcileWindow(stored.id, TENANT, NOW)).resolves.toBeUndefined()
  })

  /** The calls that meter a request read what they list and drop the rest: a name they do not list is not refused. */
  it.each([
    ['metering.record', [0]],
    ['metering.record', [0, 'context']],
    ['metering.hold', [0]],
    ['metering.hold', [0, 'scope']],
    ['pricing.resolveRate', [0]]
  ] as const)('still lets %s at %j carry a name it does not list', async (name, path) => {
    const { run, args } = await callOf(name)
    at(args, [...path] as (string | number)[]).extraName = 'kept out'
    expect(await reasonOf(() => run(args))).toBeUndefined()
  })
})
