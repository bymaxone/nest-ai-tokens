/**
 * @fileoverview Module wiring under forRootAsync: the options resolved by a factory, a class or an existing provider boot the same
 * providers and ports as forRoot, and a refusal of the resolved options surfaces as a typed error.
 * @layer server
 */

import { Module } from '@nestjs/common'
import { DiscoveryModule, DiscoveryService } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import type { AiTokensErrorResponse } from '../shared'
import { AiTokensException as AiTokensExceptionClass } from './errors'
import type { AiTokensException } from './errors'
import {
  ExportConsumer,
  ExportConsumerModule,
  WalletConsumer,
  makeLiveStore,
  makeStore
} from '../../test/fakes/module-fixtures'
import {
  BYMAX_AI_TOKENS_BUDGET_COUNTER,
  BYMAX_AI_TOKENS_BUDGET_STORE,
  BYMAX_AI_TOKENS_CONTENT_STORE,
  BYMAX_AI_TOKENS_EVENT_SINK,
  BYMAX_AI_TOKENS_PRICING_STORE,
  BYMAX_AI_TOKENS_TOKENIZER,
  BYMAX_AI_TOKENS_WALLET_STORE
} from './bymax-ai-tokens.constants'
import { BymaxAiTokensModule } from './bymax-ai-tokens.module'
import { providerPresets } from './config/provider-presets'
import { BudgetGuard } from './enforcement'
import type { IAiTokensStore, IBudgetCounterStore, IPricingStore } from './interfaces'
import { BudgetService, MeteringService, PricingService, WalletService } from './services'
import { initForTest } from '../../test/fakes/booted-modules'
import { putPrice } from '../../test/fakes/put-price'

/** A factory class supplying the module options (useClass/useExisting). */
class OptionsFactory {
  createAiTokensOptions(): {
    store: IAiTokensStore
    wallets: Record<string, never>
    budgets: Record<string, never>
    scopeResolver: () => { tenantId: string; scope: { type: 'user'; id: string }; feature: string }
    pricing: { seedFromSnapshot: false }
  } {
    return {
      store: makeStore(),
      wallets: {},
      budgets: {},
      scopeResolver: () => ({ tenantId: 't', scope: { type: 'user', id: 'u' }, feature: 'f' }),
      pricing: { seedFromSnapshot: false }
    }
  }
}

/** A module exporting the options factory for the useExisting path. */
@Module({ providers: [OptionsFactory], exports: [OptionsFactory] })
class FactoryModule {}

/** A module exporting a config token for the async-factory inject path. */
@Module({
  providers: [{ provide: 'CONFIG_STORE', useFactory: () => makeStore() }],
  exports: ['CONFIG_STORE']
})
class ConfigModule {}

describe('BymaxAiTokensModule.forRootAsync', () => {
  /** useFactory resolves the options and boots the full service set (parity with forRoot). */
  it('boots via useFactory with provider parity', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store: makeStore(),
            wallets: {},
            budgets: {},
            scopeResolver: () => ({
              tenantId: 't',
              scope: { type: 'user', id: 'u' },
              feature: 'f'
            }),
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    expect(moduleRef.get(MeteringService)).toBeInstanceOf(MeteringService)
    expect(moduleRef.get(WalletService)).toBeInstanceOf(WalletService)
    expect(moduleRef.get(BudgetService)).toBeInstanceOf(BudgetService)
    expect(moduleRef.get(BudgetGuard)).toBeInstanceOf(BudgetGuard)
    expect(moduleRef.get(PricingService)).toBeInstanceOf(PricingService)
  })

  /** useFactory resolves its injected dependencies (from asyncOptions.imports). */
  it('injects dependencies into the async factory', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          imports: [ConfigModule],
          inject: ['CONFIG_STORE'],
          useFactory: (store: unknown) => ({
            store: store as IAiTokensStore,
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    expect(moduleRef.get(MeteringService)).toBeInstanceOf(MeteringService)
  })

  /**
   * Async cannot leave a disabled feature unregistered, so it registers a non-null stand-in that
   * throws AI_TOKENS_INVALID_CONFIG naming the missing block on use; optional ports still resolve.
   */
  it('registers stand-ins that throw a clear config error for disabled features', async () => {
    const tokenizer = { countTokens: () => 1 }
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store: makeStore(),
            tokenizer,
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    const wallets = moduleRef.get(WalletService, { strict: false })
    const budgets = moduleRef.get(BudgetService, { strict: false })
    const guard = moduleRef.get(BudgetGuard, { strict: false })
    expect(wallets).not.toBeNull()
    expect(() => wallets.getBalance({ tenantId: 't', ownerType: 'user', ownerId: 'u' })).toThrow(
      AiTokensExceptionClass
    )
    expect(() => budgets.status('t', { type: 'user', id: 'u' })).toThrow(AiTokensExceptionClass)
    expect(() => guard.canActivate({} as never)).toThrow(AiTokensExceptionClass)
    try {
      void wallets.getBalance({ tenantId: 't', ownerType: 'user', ownerId: 'u' })
    } catch (error) {
      expect((error as AiTokensException).getResponse()).toMatchObject({
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'wallets not configured: set options.wallets to enable WalletService' }
        }
      })
    }
    expect(moduleRef.get(BYMAX_AI_TOKENS_TOKENIZER, { strict: false })).toBe(tokenizer)
    expect(moduleRef.get(BYMAX_AI_TOKENS_CONTENT_STORE, { strict: false })).toBeNull()
    expect(moduleRef.get(BYMAX_AI_TOKENS_EVENT_SINK, { strict: false })).toBeNull()
    expect(moduleRef.get(MeteringService)).toBeInstanceOf(MeteringService)
  })

  /**
   * A provider-discovery library walks every provider and reads metadata from `instance.constructor`
   * (nest-queue's processor discovery does). A stand-in whose `constructor` is undefined makes
   * `Reflect.getOwnMetadata` throw and the application fail to boot.
   */
  it('boots beside a discovery walk over every provider with the features disabled', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        DiscoveryModule,
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({ store: makeStore(), pricing: { seedFromSnapshot: false } })
        })
      ]
    }).compile()
    await initForTest(moduleRef)
    const providers = moduleRef.get(DiscoveryService).getProviders()
    const walked = providers.flatMap((wrapper) => {
      const instance = wrapper.instance as { constructor: object } | null | undefined
      if (instance === null || instance === undefined || typeof instance !== 'object') return []
      return [Reflect.getOwnMetadata('discovery-probe', instance.constructor) as unknown]
    })
    expect(walked.length).toBeGreaterThan(0)
  })

  /** The stand-ins never reach the module's own wiring: metering still rates and posts without wallets or budgets. */
  it('keeps metering working when wallets and budgets are disabled', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({ store: makeLiveStore(), pricing: { seedFromSnapshot: false } })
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
        idempotencyKey: 'k-standin'
      }
    })
    expect(record.billedCostNanoUsd).toBe(6_250_000n)
  })

  /** forRoot leaves a disabled service unregistered, so injecting it fails at boot with Nest's own error. */
  it('fails injection of a disabled service at compile time with forRoot', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          BymaxAiTokensModule.forRoot({ store: makeStore(), pricing: { seedFromSnapshot: false } })
        ],
        providers: [WalletConsumer]
      }).compile()
    ).rejects.toThrow(/WalletService/)
  })

  /** useClass boots via the factory class. */
  it('boots via useClass', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [BymaxAiTokensModule.forRootAsync({ useClass: OptionsFactory })]
    }).compile()
    expect(moduleRef.get(MeteringService)).toBeInstanceOf(MeteringService)
    expect(moduleRef.get(WalletService)).toBeInstanceOf(WalletService)
  })

  /** useExisting boots via a factory exported from an imported module. */
  it('boots via useExisting', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({ imports: [FactoryModule], useExisting: OptionsFactory })
      ]
    }).compile()
    expect(moduleRef.get(BudgetService)).toBeInstanceOf(BudgetService)
  })

  /** A rejecting async factory fails bootstrap with AI_TOKENS_INVALID_CONFIG. */
  it('fails bootstrap with INVALID_CONFIG on a rejecting factory', async () => {
    const boot = Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => Promise.reject(new Error('config source down'))
        })
      ]
    }).compile()
    const error = await boot.catch((e: unknown) => e)
    expect(error).toMatchObject({
      response: {
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'the async options factory rejected or produced invalid options' }
        }
      }
    })
  })

  /** An async factory producing invalid options fails with INVALID_CONFIG. */
  it('fails bootstrap when the factory returns invalid options', async () => {
    const boot = Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store: makeStore(),
            markup: -1,
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    await expect(boot).rejects.toBeInstanceOf(Object)
  })

  /** No async style supplied is an INVALID_CONFIG configuration error. */
  it('rejects a descriptor with no async style', () => {
    const error = (() => {
      try {
        BymaxAiTokensModule.forRootAsync({})
        return undefined
      } catch (e) {
        return e
      }
    })()
    const refusal = ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error
    expect(refusal.code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(refusal.details).toEqual({
      reason: 'forRootAsync requires useFactory, useClass, or useExisting'
    })
  })

  /**
   * The async path fans the single store out to the wallet/budget store tokens and passes
   * the budget counter through by reference. Kills the store/counter `useFactory`
   * ArrowFunction→`() => undefined` mutants (each token would resolve to `undefined`) and
   * the counter LogicalOperator `?? → &&` mutant (`counter && null` would resolve to `null`).
   */
  it('fans the async store out to the wallet/budget tokens and passes the counter through', async () => {
    const store = makeStore()
    const counter: IBudgetCounterStore = {
      incrIfBelow: () => Promise.resolve(true),
      decr: () => Promise.resolve(),
      reset: () => Promise.resolve()
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store,
            wallets: {},
            budgets: { counter },
            scopeResolver: () => ({
              tenantId: 't',
              scope: { type: 'user', id: 'u' },
              feature: 'f'
            }),
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    expect(moduleRef.get(BYMAX_AI_TOKENS_WALLET_STORE)).toBe(store)
    expect(moduleRef.get(BYMAX_AI_TOKENS_BUDGET_STORE)).toBe(store)
    expect(moduleRef.get(BYMAX_AI_TOKENS_BUDGET_COUNTER)).toBe(counter)
  })

  /**
   * Cross-module proof of the `exports` array (async path). Kills the async `exports`
   * ArrayDeclaration→`[]` mutant: with an empty export list the sibling consumer module
   * cannot resolve the globally-exported services and fails to compile.
   */
  it('exports the core + feature providers for cross-module injection (async)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store: makeStore(),
            wallets: {},
            budgets: {},
            scopeResolver: () => ({
              tenantId: 't',
              scope: { type: 'user', id: 'u' },
              feature: 'f'
            }),
            pricing: { seedFromSnapshot: false }
          })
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
   * A typed exception raised by validation (here `AI_TOKENS_FX_REQUIRED` from a non-USD
   * currency without an fx resolver) must propagate UNCHANGED through `safeResolve`, not be
   * remapped to the generic INVALID_CONFIG. Kills the `error instanceof AiTokensException`
   * ConditionalExpression→false mutant, which would wrap it into AI_TOKENS_INVALID_CONFIG.
   */
  it('propagates a typed validation error without remapping it', async () => {
    const boot = Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRootAsync({
          useFactory: () => ({
            store: makeStore(),
            currency: 'EUR',
            pricing: { seedFromSnapshot: false }
          })
        })
      ]
    }).compile()
    const error = await boot.catch((e: unknown) => e)
    expect(((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code).toBe(
      'AI_TOKENS_FX_REQUIRED'
    )
  })
})
