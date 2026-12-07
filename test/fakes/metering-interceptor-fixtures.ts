/**
 * @fileoverview The rig the metering-interceptor specs share: a controller carrying `@Meter` variants, a metering service over
 * in-memory stores with wallets and budgets on, a seeded price, and the execution context and call handler the interceptor wraps.
 * @layer test
 */

import type { CallHandler, ExecutionContext } from '@nestjs/common'
import { of } from 'rxjs'
import type { AiTokensErrorResponse, BudgetStatus, NormalizedUsage } from '../../src/shared'
import { InMemoryBudgetStore } from './in-memory-budget-store'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { InMemoryPricingStore } from './in-memory-pricing-store'
import { InMemoryWalletStore } from './in-memory-wallet-store'
import type { ResolvedAiTokensOptions } from '../../src/server/config'
import type { MeteringContext } from '../../src/server/interfaces'
import type { AiTokensException } from '../../src/server/errors'
import {
  BudgetService,
  LedgerService,
  MarkupResolver,
  MeteringService,
  PricingService,
  WalletService
} from '../../src/server/services'
import { providerPresets } from '../../src/server/config/provider-presets'
import { Meter } from '../../src/server/enforcement/decorators'
import { asHttp } from './http-execution-context'

/** Read the typed error code from a thrown `AiTokensException`. */
export function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** A complete normalized usage (1000-in / 500-out gpt-5 chat). */
export function normalized(): NormalizedUsage {
  return {
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    audioInTokens: 0,
    audioOutTokens: 0,
    imageInTokens: 0,
    imageOutTokens: 0
  }
}

export const CONTEXT: MeteringContext = {
  tenantId: 'tenant-1',
  scope: { type: 'user', id: 'u1' },
  feature: 'chat.reply'
}

/** A controller carrying `@Meter` variants. */
export class Fixture {
  @Meter({ feature: 'chat.reply', exposeHeaders: true })
  withHeaders(): unknown {
    return { usage: normalized() }
  }

  @Meter({ feature: 'chat.reply' })
  metered(): unknown {
    return { usage: normalized() }
  }

  @Meter({ feature: 'chat.reply', extract: (r) => (r as { u: unknown }).u })
  customExtract(): unknown {
    return { u: normalized() }
  }

  @Meter({ feature: 'chat.reply' })
  noUsage(): unknown {
    return { nothing: true }
  }

  @Meter({ feature: 'chat.reply', isSystemCost: true, tags: ['audit'] })
  systemCost(): unknown {
    return { usage: normalized() }
  }

  @Meter({ feature: 'chat.reply', preset: providerPresets.openaiChat, extract: (r) => r })
  presetMetered(): unknown {
    return { model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } }
  }

  plain(): unknown {
    return 'raw'
  }
}

export const fixture = new Fixture()

/** Build a MeteringService over in-memory stores (wallets + budgets on). */
export function makeMetering(scopeResolver?: ResolvedAiTokensOptions['scopeResolver']): {
  metering: MeteringService
  wallets: WalletService
  options: ResolvedAiTokensOptions
  pricingStore: InMemoryPricingStore
} {
  const now = (): Date => new Date()
  const options = {
    ratingMode: 'rate-table',
    markup: 1,
    ledger: { hashChain: false },
    pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
    holds: { ttlSeconds: 3_600, reaperIntervalSeconds: 300 },
    wallets: {
      enabled: true,
      creditRateNanoUsd: 1_000_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    },
    budgets: { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
    scopeResolver
  } as unknown as ResolvedAiTokensOptions
  const ledger = new LedgerService(new InMemoryLedgerStore(), options)
  const pricingStore = new InMemoryPricingStore()
  const wallets = new WalletService(new InMemoryWalletStore({ now }), options.wallets as never)
  const budgets = new BudgetService(
    new InMemoryBudgetStore({ now }),
    ledger,
    options.budgets as never,
    now
  )
  const metering = new MeteringService(
    ledger,
    new PricingService(options, pricingStore),
    new MarkupResolver(options),
    options,
    undefined,
    wallets,
    budgets,
    now
  )
  return { metering, wallets, options, pricingStore }
}

/** Seed the gpt-5 price so rating is non-zero. */
export async function seed(store: InMemoryPricingStore): Promise<void> {
  await store.upsertPrice({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
}

/** A mock execution context bound to a handler, request, and response. */
export function executionContext(
  handler: () => unknown,
  request: Record<string, unknown> = {},
  response: unknown = {}
): ExecutionContext {
  return asHttp({
    getHandler: () => handler,
    getClass: () => Fixture,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response })
  })
}

/** A CallHandler resolving to `value`. */
export function handlerOf(value: unknown): CallHandler {
  return { handle: () => of(value) }
}

/** A budget status with the given nano-USD remaining (undefined = a token-only budget). */
export function status(remainingNanoUsd?: bigint): BudgetStatus {
  return {
    budgetId: 'b1',
    window: 'month',
    windowStart: new Date(),
    resetsAt: null,
    policy: 'block',
    limit: { nanoUsd: 100_000_000n },
    spent: { nanoUsd: 0n, tokens: 0, count: 0 },
    remaining: remainingNanoUsd === undefined ? { tokens: 5 } : { nanoUsd: remainingNanoUsd },
    usedFraction: 0
  }
}
