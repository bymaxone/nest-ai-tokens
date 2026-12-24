/**
 * @fileoverview The admin module: it needs the main module, resolves its options at boot, reports the running configuration without
 * any secret or callback, and derives each capability from what the store really implements.
 * @layer test
 */

import { Inject, Injectable, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type {
  AiTokensEvent,
  AiTokensException,
  BymaxAiTokensModuleOptions
} from '@bymax-one/nest-ai-tokens'
import { makeStore } from '../../test/fakes/module-fixtures'
import { BymaxAiTokensAdminModule } from './admin.module'
import type { AiTokensAdminModuleOptions } from './admin.module'
import { AiTokensAdminService } from './admin.service'

type Compiled = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

/** Every module a row booted, closed after the row so the hold reaper's timer does not outlive it. */
const booted: Compiled[] = []

afterEach(async () => {
  await Promise.all(booted.splice(0).map((moduleRef) => moduleRef.close()))
})

/** The code a typed refusal carries. */
function codeOf(error: AiTokensException): string {
  return (error.getResponse() as { error: { code: string } }).error.code
}

/** A resolver the budget guard needs to exist; no row here runs a request through it. */
const scopeResolver = (): never => {
  throw new Error('unused')
}

/** Boot both modules over `store`, with the given main and admin options. */
async function boot(
  main: Omit<BymaxAiTokensModuleOptions, 'store'>,
  admin?: AiTokensAdminModuleOptions,
  store = makeStore()
): Promise<Compiled> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({ store, scopeResolver, ...main }),
      BymaxAiTokensAdminModule.forRoot(admin)
    ]
  }).compile()
  booted.push(moduleRef)
  await moduleRef.init()
  return moduleRef
}

describe('BymaxAiTokensAdminModule', () => {
  /** With no feature block the config is the bare defaults and reads as disabled. */
  it('reports the defaults of a bare module', async () => {
    const service = (await boot({})).get(AiTokensAdminService)
    expect(service.isWalletsEnabled).toBe(false)
    expect(service.isBudgetsEnabled).toBe(false)
    expect(service.describeConfig()).toEqual({
      isWalletsEnabled: false,
      isBudgetsEnabled: false,
      currency: 'USD',
      ratingMode: 'rate-table',
      isPricingStrict: true,
      markup: { kind: 'static', multiplier: 1 },
      wallets: null,
      budgets: null,
      holds: { ttlSeconds: 3600, reaperIntervalSeconds: 300 },
      isHashChainEnabled: false,
      bounds: {
        defaultPageSize: 50,
        maxPageSize: 200,
        maxWindowMs: 366 * 86_400_000,
        maxGroups: 1000,
        maxExportRows: 1_000_000,
        timeoutMs: 10_000,
        creditDecimals: 6,
        maxConcurrentExports: 4
      },
      capabilities: {
        walletListing: false,
        entryCursor: false,
        budgetListing: false,
        priceListing: false,
        sqlSummaries: false,
        balanceBreakdown: false
      }
    })
  })

  /** Wallet and budget blocks show their resolved values, money as decimal strings. */
  it('describes the wallet and budget blocks without a bigint', async () => {
    const service = (
      await boot({
        wallets: { creditRateNanoUsd: 2_000_000_000n, overdraftNanoUsd: 5n, burnOrder: 'fifo' },
        budgets: { defaultPolicy: 'throttle', alertThresholds: [0.5], failClosed: false }
      })
    ).get(AiTokensAdminService)
    const config = service.describeConfig()
    expect(config.wallets).toEqual({
      creditRateNanoUsd: '2000000000',
      overdraftNanoUsd: '5',
      burnOrder: 'fifo'
    })
    expect(config.budgets).toEqual({
      defaultPolicy: 'throttle',
      alertThresholds: [0.5],
      isFailClosed: false,
      hasLiveCounter: false
    })
    expect(() => JSON.stringify(config)).not.toThrow()
    expect(service.isWalletsEnabled).toBe(true)
    expect(service.isBudgetsEnabled).toBe(true)
  })

  /** The view survives a JSON round trip unchanged: no bigint, Date, undefined or function in it. */
  it('answers a value that a JSON round trip leaves equal', async () => {
    const service = (
      await boot({
        wallets: { creditRateNanoUsd: 2_000_000_000n },
        budgets: { defaultPolicy: 'throttle' }
      })
    ).get(AiTokensAdminService)
    const config = service.describeConfig()
    expect(JSON.parse(JSON.stringify(config))).toStrictEqual(config)
  })

  /** A markup policy is a kind only: its function is never shown. */
  it('names a markup policy without exposing it', async () => {
    const config = (await boot({ markup: { resolve: () => 2 } }))
      .get(AiTokensAdminService)
      .describeConfig()
    expect(config.markup).toEqual({ kind: 'policy' })
  })

  /** A static multiplier is shown as the resolved number. */
  it('shows a static multiplier', async () => {
    const config = (await boot({ markup: 1.25 })).get(AiTokensAdminService).describeConfig()
    expect(config.markup).toEqual({ kind: 'static', multiplier: 1.25 })
  })

  /** The admin bounds given to the module are the ones reported, and the export bound follows the main module. */
  it('reports the admin options and the module export bound', async () => {
    const config = (
      await boot({ reporting: { maxExportRows: 77 } }, { maxPageSize: 20, defaultPageSize: 5 })
    )
      .get(AiTokensAdminService)
      .describeConfig()
    expect(config.bounds).toMatchObject({ maxPageSize: 20, defaultPageSize: 5, maxExportRows: 77 })
  })

  /** A capability is on only when the store has the method that serves it. */
  it('turns a capability on from the store method that backs it', async () => {
    const noop = (): Promise<never> => Promise.reject(new Error('unused'))
    const store = Object.assign(makeStore(), {
      listWallets: noop,
      listEntriesAfter: noop,
      listByTenant: noop,
      listPricesAt: noop,
      summarize: noop,
      balanceBreakdown: noop
    })
    const capabilities = (await boot({ wallets: {}, budgets: {} }, undefined, store)).get(
      AiTokensAdminService
    ).capabilities
    expect(capabilities).toEqual({
      walletListing: true,
      entryCursor: true,
      budgetListing: true,
      priceListing: true,
      sqlSummaries: true,
      balanceBreakdown: true
    })
  })

  /** Listing wallets or budgets needs the feature itself, not only the method. */
  it('keeps wallet and budget capabilities off while the feature is off', async () => {
    const noop = (): Promise<never> => Promise.reject(new Error('unused'))
    const store = Object.assign(makeStore(), {
      listWallets: noop,
      listEntriesAfter: noop,
      listByTenant: noop,
      balanceBreakdown: noop
    })
    const { capabilities } = (await boot({}, undefined, store)).get(AiTokensAdminService)
    expect(capabilities).toMatchObject({
      walletListing: false,
      entryCursor: false,
      budgetListing: false,
      balanceBreakdown: false
    })
  })

  /** A live counter is reported as a flag, never as the counter. */
  it('reports a live budget counter as a flag', async () => {
    const counter = {
      incrIfBelow: () => Promise.resolve(true),
      decr: () => Promise.resolve(),
      reset: () => Promise.resolve()
    }
    const config = (await boot({ budgets: { counter } })).get(AiTokensAdminService).describeConfig()
    expect(config.budgets?.hasLiveCounter).toBe(true)
  })

  /** A bad admin option stops the boot with the invalid-config code. */
  it('refuses a bad option at boot', async () => {
    await expect(boot({}, { timeoutMs: 0 })).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } }
    })
  })

  /** The shape check applies to the host's own object, not to a copy the module made of it. */
  it.each([
    ['an object with a prototype', Object.create({ maxGroups: 5 }) as AiTokensAdminModuleOptions],
    ['a map', new Map() as AiTokensAdminModuleOptions],
    ['an array', [] as AiTokensAdminModuleOptions]
  ])('refuses %s as the options at boot', async (_name, options) => {
    await expect(boot({}, options)).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } }
    })
  })

  /** The usage reads of the service reach the store's own methods. */
  it('delegates the usage reads to the store', async () => {
    const summarize = jest.fn(() => Promise.resolve([]))
    const findByIdForTenant = jest.fn(() => Promise.resolve(null))
    const store = Object.assign(makeStore(), { summarize, findByIdForTenant })
    const service = (await boot({}, undefined, store)).get(AiTokensAdminService)
    const from = new Date('2026-02-01T00:00:00.000Z')
    const to = new Date('2026-02-02T00:00:00.000Z')
    const page = await service.summarizeUsage({ tenantId: 't1', from, to, groupBy: ['feature'] })
    expect(page).toMatchObject({ items: [], nextCursor: null })
    expect(await service.getUsageRecord({ tenantId: 't1', recordId: 'r1' })).toBeNull()
    expect(findByIdForTenant).toHaveBeenCalledWith('t1', 'r1')
  })

  /** The module-level flag is accepted next to the read options and is not one of them. */
  it('accepts isGlobal next to the read options', async () => {
    const service = (await boot({}, { isGlobal: false, maxGroups: 9 })).get(AiTokensAdminService)
    expect(service.describeConfig().bounds.maxGroups).toBe(9)
  })

  /** The config is a snapshot: changing a returned object does not change the next answer. */
  it('returns a value the caller cannot use to change the next answer', async () => {
    const service = (await boot({})).get(AiTokensAdminService)
    const first = service.describeConfig() as { bounds: { maxPageSize: number } }
    first.bounds.maxPageSize = 1
    expect(service.describeConfig().bounds.maxPageSize).toBe(200)
  })

  /** The async form resolves the same options from an injected factory. */
  it('supports forRootAsync', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore() }),
        BymaxAiTokensAdminModule.forRootAsync({ useFactory: () => ({ maxGroups: 9 }) })
      ]
    }).compile()
    booted.push(moduleRef)
    await moduleRef.init()
    expect(moduleRef.get(AiTokensAdminService).describeConfig().bounds.maxGroups).toBe(9)
  })

  /** A module that imports the admin module can inject the service, so the module exports it. */
  it.each(['forRoot', 'forRootAsync'] as const)('exports the service through %s', async (form) => {
    @Injectable()
    class Consumer {
      constructor(@Inject(AiTokensAdminService) readonly admin: AiTokensAdminService) {}
    }
    @Module({
      imports: [
        form === 'forRoot'
          ? BymaxAiTokensAdminModule.forRoot()
          : BymaxAiTokensAdminModule.forRootAsync({ useFactory: () => ({}) })
      ],
      providers: [Consumer]
    })
    class Host {}
    const moduleRef = await Test.createTestingModule({
      imports: [BymaxAiTokensModule.forRoot({ store: makeStore() }), Host]
    }).compile()
    booted.push(moduleRef)
    await moduleRef.init()
    expect(moduleRef.get(Consumer).admin).toBeInstanceOf(AiTokensAdminService)
  })

  /** The async form reads what its imported modules export. */
  it('lets the async factory inject from an imported module', async () => {
    const SIZE = Symbol('size')
    @Module({ providers: [{ provide: SIZE, useValue: 7 }], exports: [SIZE] })
    class Source {}
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore() }),
        BymaxAiTokensAdminModule.forRootAsync({
          imports: [Source],
          inject: [SIZE],
          useFactory: (size: number) => ({ maxGroups: size })
        })
      ]
    }).compile()
    booted.push(moduleRef)
    await moduleRef.init()
    expect(moduleRef.get(AiTokensAdminService).describeConfig().bounds.maxGroups).toBe(7)
  })

  /** Without isGlobal the service is not injectable from an unrelated module. */
  it('is not global by default and is when asked', () => {
    expect(BymaxAiTokensAdminModule.forRoot().global).toBeUndefined()
    expect(BymaxAiTokensAdminModule.forRoot({ isGlobal: true }).global).toBe(true)
    expect(
      BymaxAiTokensAdminModule.forRootAsync({ isGlobal: true, useFactory: () => ({}) }).global
    ).toBe(true)
    expect(
      BymaxAiTokensAdminModule.forRootAsync({ isGlobal: false, useFactory: () => ({}) }).global
    ).toBeUndefined()
    expect(BymaxAiTokensAdminModule.forRootAsync({ useFactory: () => ({}) }).global).toBeUndefined()
  })

  /** Each wallet read of the service reaches the store with the module's wallet options, and a store without the method is refused as unsupported. */
  it('delegates the wallet reads and refuses a store without their methods', async () => {
    const service = (await boot({ wallets: {} })).get(AiTokensAdminService)
    const owner = { type: 'user', id: 'u1' }
    const codes = await Promise.all(
      [
        service.listWalletEntries({ tenantId: 't1', owner }),
        service.listWallets({ tenantId: 't1' }),
        service.listWalletsAcrossTenants({}),
        service.getWalletSummary({ tenantId: 't1', owner, period: 'bad' })
      ].map((read) =>
        read.then(
          () => 'none',
          (error: unknown) => codeOf(error as AiTokensException)
        )
      )
    )
    expect(codes).toEqual([
      'AI_TOKENS_NOT_SUPPORTED',
      'AI_TOKENS_NOT_SUPPORTED',
      'AI_TOKENS_NOT_SUPPORTED',
      'AI_TOKENS_INVALID_QUERY'
    ])
  })

  /** Each budget and price read of the service reaches the store with the module's options: budgets off, a missing method and a real answer. */
  it('delegates the budget and price reads', async () => {
    const off = (await boot({})).get(AiTokensAdminService)
    const refusals = await Promise.all(
      [off.listBudgets({ tenantId: 't1' }), off.getBudget({ tenantId: 't1', budgetId: 'b1' })].map(
        (read) =>
          read.then(
            () => 'none',
            (error: unknown) => codeOf(error as AiTokensException)
          )
      )
    )
    expect(refusals).toEqual(['AI_TOKENS_FEATURE_DISABLED', 'AI_TOKENS_FEATURE_DISABLED'])
    const bare = (await boot({ budgets: {} })).get(AiTokensAdminService)
    const missing = await bare.listPrices({}).then(
      () => 'none',
      (error: unknown) => codeOf(error as AiTokensException)
    )
    expect(missing).toBe('AI_TOKENS_NOT_SUPPORTED')
    const budget = {
      id: 'b1',
      tenantId: 't1',
      scope: { type: 'user', id: 'u1' },
      limitNanoUsd: 1_000_000_000n,
      window: 'total',
      softThresholds: [],
      policy: 'block',
      createdAt: new Date(0)
    }
    const store = Object.assign(makeStore(), {
      listByTenant: () => Promise.resolve([budget]),
      findBudgetById: () => Promise.resolve(budget),
      getWindow: () => Promise.resolve(null),
      listPricesAt: () => Promise.resolve([])
    })
    const served = (await boot({ budgets: {} }, undefined, store)).get(AiTokensAdminService)
    expect((await served.listBudgets({ tenantId: 't1' })).items).toHaveLength(1)
    expect((await served.getBudget({ tenantId: 't1', budgetId: 'b1' }))?.id).toBe('b1')
    expect((await served.listPrices({})).items).toEqual([])
  })

  /** An export reaches the host's event sink as one `ai_tokens.audit` event that names the actor, and a bad actor reaches nothing. */
  it('records one audit event for an export, with the actor', async () => {
    const { served, audits } = await exporting()
    const params = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }
    for await (const chunk of await served.exportWalletEntries(params, 'csv', { actor: 'op-7' })) {
      expect(typeof chunk).toBe('string')
    }
    expect(audits()).toEqual([
      {
        action: 'ai_tokens.admin.export',
        details: {
          export: 'walletEntries',
          tenantId: 't1',
          format: 'csv',
          rows: 1,
          owner: { type: 'user', id: 'u1' }
        },
        actor: 'op-7'
      }
    ])
    const summary = await served.exportUsageSummary(
      { tenantId: 't1', from: new Date(0), to: new Date(1000), groupBy: ['feature'] },
      'json',
      { actor: 'op-8' }
    )
    let json = ''
    for await (const chunk of summary) json += String(chunk)
    expect(json).toBe('[]')
    expect(audits()).toHaveLength(2)
    await expect(served.exportWalletEntries(params, 'csv', { actor: '' })).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } }
    })
    expect(audits()).toHaveLength(2)
  })
})

/** A booted service over a store with one wallet entry and no usage, and the audit events its event sink has heard. */
async function exporting(): Promise<{
  served: AiTokensAdminService
  audits: () => unknown[]
}> {
  const delivered: AiTokensEvent[] = []
  const entry = {
    entry: {
      id: 'e1',
      walletId: 'w1',
      type: 'grant' as const,
      amountNanoUsd: 5n,
      priority: 0,
      effectiveAt: new Date(0),
      idempotencyKey: 'k',
      createdAt: new Date(0),
      seq: 1n
    },
    usage: null
  }
  const store = Object.assign(makeStore(), {
    listEntriesAfter: () => Promise.resolve([entry]),
    summarize: () => Promise.resolve([])
  })
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      delivered.push(event)
      return Promise.resolve()
    }
  }
  const moduleRef = await boot(
    { wallets: { creditRateNanoUsd: 1_000_000n }, events: { sink } },
    undefined,
    store
  )
  return {
    served: moduleRef.get(AiTokensAdminService),
    audits: () =>
      delivered.filter((event) => event.type === 'ai_tokens.audit').map((event) => event.data)
  }
}
