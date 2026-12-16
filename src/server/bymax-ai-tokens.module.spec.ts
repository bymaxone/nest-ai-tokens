/**
 * @fileoverview Module wiring under forRoot: which providers and ports are registered, exported and gated by the options.
 * @layer server
 */

import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host'
import { Test } from '@nestjs/testing'
import { applyMarkup, computeCostNanoUsd, normalizeOpenAiChatUsage } from '../shared'
import type { AiTokensEvent } from '../shared'
import { makeFullStore } from '../../test/fakes/full-store'
import { InMemoryPricingStore } from '../../test/fakes/in-memory-pricing-store'
import {
  ExportConsumer,
  ExportConsumerModule,
  makeLiveStore,
  makeStore
} from '../../test/fakes/module-fixtures'
import {
  BYMAX_AI_TOKENS_BUDGET_COUNTER,
  BYMAX_AI_TOKENS_BUDGET_STORE,
  BYMAX_AI_TOKENS_CONTENT_STORE,
  BYMAX_AI_TOKENS_OPTIONS,
  BYMAX_AI_TOKENS_PRICING_STORE,
  BYMAX_AI_TOKENS_TELEMETRY,
  BYMAX_AI_TOKENS_WALLET_STORE
} from './bymax-ai-tokens.constants'
import { BymaxAiTokensModule } from './bymax-ai-tokens.module'
import type { ResolvedAiTokensOptions } from './config'
import type { IPricingStore } from './interfaces'
import { providerPresets } from './config/provider-presets'
import { withoutRealmGuard } from './utils/prototype-guard'
import { BudgetGuard, Meter, RequireBudget } from './enforcement'
import { HoldReaper } from './enforcement/hold-reaper'

import {
  BudgetService,
  LedgerService,
  MeteringService,
  PricingService,
  UsageReportService,
  WalletService
} from './services'
import { defined } from '../../test/fakes/defined'
import { initForTest } from '../../test/fakes/booted-modules'
import { putPrice } from '../../test/fakes/put-price'

const ORPHAN_WALLET = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' } as const

type ModuleRef = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

/** Gives the wallet a price to be charged at and a balance to be charged from. */
async function seedPriceAndGrant(
  moduleRef: ModuleRef,
  wallet: typeof ORPHAN_WALLET
): Promise<void> {
  await putPrice(moduleRef.get<IPricingStore>(BYMAX_AI_TOKENS_PRICING_STORE), {
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    inputNanoUsdPerMillion: 1_250_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
  await moduleRef
    .get(WalletService)
    .grant(wallet, { amountNanoUsd: 10_000_000_000n, idempotencyKey: 'g', reason: 'seed' })
}

/** A keyed hold whose ledger append is made to fail by the caller. */
function holdThatLosesItsRow(moduleRef: ModuleRef): Promise<unknown> {
  return moduleRef.get(MeteringService).hold(
    {
      tenantId: 't1',
      scope: { type: 'user', id: 'u1' },
      feature: 'f',
      idempotencyKey: 'orphan'
    },
    {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500
    }
  )
}

describe('BymaxAiTokensModule', () => {
  /** A bare store boots the module with PricingService but no wallet/budget ports. */
  it('boots with only a store and gates wallet/budget ports', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore(), pricing: { seedFromSnapshot: false } })
      ]
    }).compile()
    expect(moduleRef.get(PricingService)).toBeInstanceOf(PricingService)
    expect(() => {
      moduleRef.get(BYMAX_AI_TOKENS_WALLET_STORE)
    }).toThrow()
  })

  /** The ledger and metering services are provided (wiring the Ledger/Markup/Metering factories). */
  it('provides the ledger and metering services', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore(), pricing: { seedFromSnapshot: false } })
      ]
    }).compile()
    expect(moduleRef.get(LedgerService)).toBeInstanceOf(LedgerService)
    expect(moduleRef.get(MeteringService)).toBeInstanceOf(MeteringService)
  })

  /**
   * The hold reaper is provided unconditionally (a stranded hold must be reclaimed
   * even without wallets/budgets). Kills the `useFactory` ArrowFunction→`() => undefined`
   * mutant: with it the HoldReaper token would resolve to `undefined`, not an instance.
   */
  it('provides the hold reaper', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore(), pricing: { seedFromSnapshot: false } })
      ]
    }).compile()
    expect(moduleRef.get(HoldReaper)).toBeInstanceOf(HoldReaper)
  })

  /**
   * The reaper the module builds sweeps orphan debits with the module's own metering and the wall clock: a keyed hold whose
   * append failed keeps its debit, and once the grace has passed the tick gives it back.
   */
  it('wires the orphan-debit sweep into the hold reaper with the wall clock and the metering refund', async () => {
    const store = makeFullStore(true)
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store,
          wallets: {},
          pricing: { seedFromSnapshot: false },
          holds: { ttlSeconds: 60, reaperIntervalSeconds: 3_600 }
        })
      ]
    }).compile()
    await seedPriceAndGrant(moduleRef, ORPHAN_WALLET)
    jest.spyOn(store, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await expect(holdThatLosesItsRow(moduleRef)).rejects.toThrow('connection reset')
    expect(
      (await moduleRef.get(WalletService).getBalance(ORPHAN_WALLET)).nanoUsd < 10_000_000_000n
    ).toBe(true)
    jest.useFakeTimers({
      now: Date.now() + 400_000,
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']
    })
    try {
      // A fake-timer library replaces the global Date, which the guard counts, so the guard is off while the fake clock runs.
      await withoutRealmGuard(() => moduleRef.get(HoldReaper).sweep())
    } finally {
      jest.useRealTimers()
    }
    expect((await moduleRef.get(WalletService).getBalance(ORPHAN_WALLET)).nanoUsd).toBe(
      10_000_000_000n
    )
  })

  /**
   * Cross-module proof of the `exports` array (sync path). A sibling module resolves the
   * core `MeteringService` plus the wallet/budget feature providers ONLY because they are
   * exported globally. Kills the `exports` ArrayDeclaration→`[]` mutant and the
   * `wallets.enabled`/`budgets.enabled` export-gate ConditionalExpression→false mutants:
   * any of them drops an export and the consumer module fails to compile.
   */
  it('exports the core + feature providers for cross-module injection (sync)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store: makeStore(),
          wallets: {},
          budgets: {},
          scopeResolver: () => ({ tenantId: 't', scope: { type: 'user', id: 'u' }, feature: 'f' }),
          pricing: { seedFromSnapshot: false }
        }),
        ExportConsumerModule
      ]
    }).compile()
    const consumer = moduleRef.get(ExportConsumer)
    expect(consumer.metering).toBeInstanceOf(MeteringService)
    expect(consumer.wallet).toBeInstanceOf(WalletService)
    expect(consumer.budgetGuard).toBeInstanceOf(BudgetGuard)
  })

  /**
   * Phase definition of done: record() writes a correct, marked-up ledger entry
   * and emits ai_tokens.usage.recorded (bigints as decimal strings) through the sink.
   */
  it('records a metered call end-to-end and emits usage.recorded', async () => {
    const delivered: AiTokensEvent[] = []
    const sink = {
      deliver: (event: AiTokensEvent): Promise<void> => {
        delivered.push(event)
        return Promise.resolve()
      }
    }
    const store = makeLiveStore()
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store,
          markup: 4,
          pricing: { seedFromSnapshot: false },
          events: { emitter: false, sink }
        })
      ]
    }).compile()
    await initForTest(moduleRef)

    await putPrice(moduleRef.get<IPricingStore>(BYMAX_AI_TOKENS_PRICING_STORE), {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputNanoUsdPerMillion: 1_250_000_000n,
      outputNanoUsdPerMillion: 10_000_000_000n,
      effectiveFrom: new Date(0)
    })

    const record = await moduleRef.get(MeteringService).record({
      usage: { model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      preset: providerPresets.openaiChat,
      context: {
        tenantId: 't1',
        scope: { type: 'user', id: 'u1' },
        feature: 'chat.reply',
        idempotencyKey: 'k1'
      }
    })

    expect(record.billedCostNanoUsd).toBe(25_000_000n)
    const event = delivered.find((e) => e.type === 'ai_tokens.usage.recorded')
    expect(event).toMatchObject({
      tenantId: 't1',
      data: { usageRecordId: record.id, billedCostNanoUsd: '25000000', enforced: false }
    })
  })

  /** Enabling wallets and budgets registers their fanned-out store tokens, services, and the guard. */
  it('registers wallet/budget ports when enabled', async () => {
    const store = makeStore()
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store,
          wallets: {},
          budgets: {},
          scopeResolver: () => ({ tenantId: 't', scope: { type: 'user', id: 'u' }, feature: 'f' }),
          pricing: { seedFromSnapshot: false }
        })
      ]
    }).compile()
    expect(moduleRef.get(BYMAX_AI_TOKENS_WALLET_STORE)).toBe(store)
    expect(moduleRef.get(BYMAX_AI_TOKENS_BUDGET_STORE)).toBe(store)
    expect(moduleRef.get(BYMAX_AI_TOKENS_BUDGET_COUNTER)).toBeNull()
    expect(moduleRef.get(WalletService)).toBeInstanceOf(WalletService)
    expect(moduleRef.get(BudgetService)).toBeInstanceOf(BudgetService)
    expect(moduleRef.get(BudgetGuard)).toBeInstanceOf(BudgetGuard)
  })

  /** The guard the module builds carries the pricing service, so its settle preflight runs on a host that takes the guard from the module. */
  it('builds a guard that refuses a model-less estimate under strict pricing before any hold', async () => {
    class Handler {
      run(): void {
        /* Never called: only the function itself is read. */
      }
    }
    const descriptor = defined(Object.getOwnPropertyDescriptor(Handler.prototype, 'run'))
    RequireBudget({ estimate: { tokens: 3000 } })(Handler.prototype, 'run', descriptor)
    Meter({ feature: 'f', preset: providerPresets.anthropic })(Handler.prototype, 'run', descriptor)
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store: makeFullStore(),
          wallets: {},
          budgets: {},
          scopeResolver: () => ({ tenantId: 't', scope: { type: 'user', id: 'u' }, feature: 'f' }),
          pricing: { seedFromSnapshot: true }
        })
      ]
    }).compile()
    const executionContext = new ExecutionContextHost(
      [{}],
      Handler,
      Reflect.get(Handler.prototype, 'run')
    )
    await expect(moduleRef.get(BudgetGuard).canActivate(executionContext)).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } }
    })
  })

  /** Telemetry sink and content store bind to their tokens when configured. */
  it('binds the telemetry sink and content store when enabled', async () => {
    const sink = { recordUsage: (): void => undefined }
    const contentStore = { put: () => Promise.resolve(), purge: () => Promise.resolve(0) }
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store: makeStore(),
          pricing: { seedFromSnapshot: false },
          telemetry: { sink },
          content: { store: contentStore }
        })
      ]
    }).compile()
    expect(moduleRef.get(BYMAX_AI_TOKENS_TELEMETRY)).toBe(sink)
    expect(moduleRef.get(BYMAX_AI_TOKENS_CONTENT_STORE)).toBe(contentStore)
  })

  /** A host binding for the pricing-store token overrides the bundle's pricing half. */
  it('lets a host override the pricing store token', async () => {
    const override = new InMemoryPricingStore()
    await override.upsertPrice({
      provider: 'openai',
      model: 'override-model',
      operation: 'chat',
      inputNanoUsdPerMillion: 7n,
      effectiveFrom: new Date(0)
    })
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store: makeStore(), pricing: { seedFromSnapshot: false } })
      ]
    })
      .overrideProvider(BYMAX_AI_TOKENS_PRICING_STORE)
      .useValue(override)
      .compile()
    const pricing = moduleRef.get(PricingService)
    const rate = await pricing.resolveRate({
      provider: 'openai',
      model: 'override-model',
      operation: 'chat',
      at: new Date()
    })
    expect(rate?.inputNanoUsdPerMillion).toBe(7n)
  })

  /** The report service is wired with an audit hook that fires on export. */
  it('wires the report service audit hook', async () => {
    const delivered: AiTokensEvent[] = []
    const sink = {
      deliver: (event: AiTokensEvent): Promise<void> => (delivered.push(event), Promise.resolve())
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({
          store: makeLiveStore(),
          pricing: { seedFromSnapshot: false },
          events: { emitter: false, sink }
        })
      ]
    }).compile()
    await moduleRef
      .get(UsageReportService)
      .export({ tenantId: 't1', from: new Date(0), to: new Date() }, 'json')
    expect(delivered.some((e) => e.type === 'ai_tokens.audit')).toBe(true)
  })

  /** onModuleInit seeds the price registry from the snapshot. */
  it('seeds the price registry on module init', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [BymaxAiTokensModule.forRoot({ store: makeStore() })]
    }).compile()
    await initForTest(moduleRef)
    const pricing = moduleRef.get(PricingService)
    const history = await pricing.getPriceHistory('openai', 'gpt-5', 'chat', 'standard')
    expect(history).toHaveLength(1)
  })

  /** Every preset carries the right provider/normalizer/ratingMode; the factory works. */
  it('exposes the provider presets', () => {
    expect(providerPresets.openaiChat).toEqual({
      provider: 'openai',
      normalizer: normalizeOpenAiChatUsage,
      ratingMode: 'rate-table'
    })
    expect(providerPresets.azureOpenai.provider).toBe('openai')
    expect(providerPresets.vertex.provider).toBe('gemini')
    expect(providerPresets.openrouter.ratingMode).toBe('provider-reported')
    expect(providerPresets.vercelAiSdk.provider).toBe('openai')
    const compatible = providerPresets.openaiCompatible('deepseek')
    expect(compatible.provider).toBe('deepseek')
    expect(compatible.ratingMode).toBe('rate-table')
    expect(
      compatible.normalizer({ model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 } })
        .provider
    ).toBe('deepseek')
  })

  /**
   * Definition of Done: a raw OpenAI usage payload is normalized, rated against a
   * seeded price, and costed to an exact, hand-verifiable nano-USD amount.
   *
   * Normalized: input 800, output 400, cacheRead 200, reasoning 100.
   * Rate: input $1.25/M, output $10/M, cacheRead $0.125/M, reasoning $10/M.
   * raw = 1_000_000 + 4_000_000 + 25_000 + 1_000_000 = 6_025_000n; billed (×4) = 24_100_000n.
   */
  it('rates a raw OpenAI usage payload end-to-end', async () => {
    const store = makeStore()
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store, markup: 4.0, pricing: { seedFromSnapshot: false } })
      ]
    }).compile()
    const pricing = moduleRef.get(PricingService)
    await putPrice(moduleRef.get<IPricingStore>(BYMAX_AI_TOKENS_PRICING_STORE), {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: 1_250_000_000n,
      outputNanoUsdPerMillion: 10_000_000_000n,
      cacheReadNanoUsdPerMillion: 125_000_000n,
      reasoningNanoUsdPerMillion: 10_000_000_000n,
      effectiveFrom: new Date(0)
    })

    const usage = normalizeOpenAiChatUsage({
      model: 'gpt-5',
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 200 },
        completion_tokens_details: { reasoning_tokens: 100 }
      }
    })
    const rate = await pricing.resolveRate({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      at: new Date()
    })
    if (rate === null) throw new Error('expected a resolved rate for gpt-5')
    const rawCostNanoUsd = computeCostNanoUsd(usage, rate).totalNanoUsd
    const options = moduleRef.get<ResolvedAiTokensOptions>(BYMAX_AI_TOKENS_OPTIONS)
    const billedCostNanoUsd = applyMarkup(rawCostNanoUsd, options.markup as number)

    expect(rawCostNanoUsd).toBe(6_025_000n)
    expect(billedCostNanoUsd).toBe(24_100_000n)
  })
})
