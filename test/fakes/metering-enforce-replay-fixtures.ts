/**
 * @fileoverview The rig the enforced-record replay specs share: a metering service over in-memory stores with wallets and budgets on
 * demand, the price and wallet seeds, and the outcome of a call as the code of its refusal.
 * @layer test
 */

import type { AiTokensErrorResponse, Budget, NormalizedUsage } from '../../src/shared'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { InMemoryPricingStore } from './in-memory-pricing-store'
import { InMemoryWalletStore } from './in-memory-wallet-store'
import { InMemoryBudgetStore } from './in-memory-budget-store'
import type { ResolvedAiTokensOptions } from '../../src/server/config'
import type {
  HoldEstimate,
  IContentStore,
  ITelemetrySink,
  MeteringContext
} from '../../src/server/interfaces'
import { ContentCapture } from '../../src/server/services/content-capture'
import { TelemetryEmitter } from '../../src/server/telemetry/otel-emitter'
import type { AiTokensException } from '../../src/server/errors'
import { BudgetService } from '../../src/server/services/budget.service'
import { LedgerService } from '../../src/server/services/ledger.service'
import { MarkupResolver } from '../../src/server/services/markup.resolver'
import {
  MeteringService,
  type MeteringEventHooks
} from '../../src/server/services/metering.service'
import { PricingService } from '../../src/server/services/pricing.service'
import { WalletService } from '../../src/server/services/wallet.service'
import { defined } from './defined'

/** Read the typed error code from a thrown `AiTokensException`. */
export function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** A representative metering context; `over` replaces any field. */
export function context(over: Partial<MeteringContext> = {}): MeteringContext {
  return { tenantId: 'tenant-1', scope: { type: 'user', id: 'u1' }, feature: 'chat.reply', ...over }
}

/** Build a complete `NormalizedUsage` for already-normalized inputs. */
export function normalized(over: Partial<NormalizedUsage> = {}): NormalizedUsage {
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
    imageOutTokens: 0,
    ...over
  }
}

/** The event hooks as jest mocks. */
export type MockEvents = { [K in keyof MeteringEventHooks]: jest.Mock }

/** The service-under-test plus its collaborators for assertions. */
export interface Built {
  service: MeteringService
  ledgerStore: InMemoryLedgerStore
  pricingStore: InMemoryPricingStore
  walletStore: InMemoryWalletStore
  budgetStore: InMemoryBudgetStore
  wallets: WalletService | undefined
  budgets: BudgetService | undefined
  events: MockEvents
  now: () => Date
}

/** What `build` enables: markup, strictness, rating mode, wallets, budgets, holds, a clock, telemetry and content capture. */
export interface BuildOptions {
  markup?: number
  strict?: boolean
  ratingMode?: 'rate-table' | 'provider-reported'
  wallets?: boolean
  budgets?: boolean
  overdraft?: bigint
  ttlSeconds?: number
  clock?: () => Date
  telemetry?: ITelemetrySink
  content?: IContentStore
}

/** The resolved options a `build` call asks for. */
export function optionsOf(opts: BuildOptions): ResolvedAiTokensOptions {
  return {
    ratingMode: opts.ratingMode ?? 'rate-table',
    markup: opts.markup ?? 1,
    ledger: { hashChain: false },
    pricing: {
      strict: opts.strict ?? true,
      seedFromSnapshot: false,
      cacheTtlMs: 300_000,
      modelAliases: {}
    },
    holds: { ttlSeconds: opts.ttlSeconds ?? 3_600, reaperIntervalSeconds: 300 },
    wallets: opts.wallets
      ? {
          enabled: true,
          creditRateNanoUsd: 1_000_000_000n,
          overdraftNanoUsd: opts.overdraft ?? 0n,
          burnOrder: 'expiry'
        }
      : { enabled: false },
    budgets: opts.budgets
      ? { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true }
      : { enabled: false }
  } as ResolvedAiTokensOptions
}

/** The event hooks, each a jest mock that resolves. */
export function mockEvents(): MockEvents {
  return {
    usageRecorded: jest.fn(() => Promise.resolve()),
    priceMissing: jest.fn(() => Promise.resolve()),
    holdReleased: jest.fn(() => Promise.resolve()),
    usageReversed: jest.fn(() => Promise.resolve()),
    settleFailed: jest.fn(() => Promise.resolve()),
    audit: jest.fn(() => Promise.resolve())
  }
}

/** Build a MeteringService over in-memory stores; enable wallets/budgets on demand. */
export function build(opts: BuildOptions = {}): Built {
  const now = opts.clock ?? ((): Date => new Date())
  const ledgerStore = new InMemoryLedgerStore()
  const pricingStore = new InMemoryPricingStore()
  const walletStore = new InMemoryWalletStore({ now })
  const budgetStore = new InMemoryBudgetStore({ now })
  const options = optionsOf(opts)
  const ledger = new LedgerService(ledgerStore, options)
  const wallets = opts.wallets
    ? new WalletService(walletStore, options.wallets as never)
    : undefined
  const budgets = opts.budgets
    ? new BudgetService(budgetStore, ledger, options.budgets as never, now)
    : undefined
  const events = mockEvents()
  const telemetry = new TelemetryEmitter(opts.telemetry ?? null)
  const content = new ContentCapture(
    opts.content !== undefined
      ? { enabled: true, store: opts.content, ttlSeconds: 3_600 }
      : { enabled: false }
  )
  const service = new MeteringService(
    ledger,
    new PricingService(options, pricingStore),
    new MarkupResolver(options),
    options,
    events,
    wallets,
    budgets,
    now,
    telemetry,
    content
  )
  return {
    service,
    ledgerStore,
    pricingStore,
    walletStore,
    budgetStore,
    wallets,
    budgets,
    events,
    now
  }
}

/** Seed a gpt-5 chat price ($1.25/M input, $10/M output). */
export async function seedGpt5(store: InMemoryPricingStore, model = 'gpt-5'): Promise<void> {
  await store.upsertPrice({
    provider: 'openai',
    model,
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
}

/** Grant a wallet for the default user scope. */
export async function grant(built: Built, amountNanoUsd: bigint, ownerId = 'u1'): Promise<void> {
  await built.wallets?.grant(
    { tenantId: 'tenant-1', ownerType: 'user', ownerId },
    {
      amountNanoUsd,
      idempotencyKey: `grant-${ownerId}-${amountNanoUsd.toString()}`,
      reason: 'seed'
    }
  )
}

/** Upsert a tenant-wide budget with the given limits. */
export function upsertBudget(built: Built, over: Partial<Budget> = {}): Promise<Budget> {
  return defined(built.budgets).upsertBudget({
    tenantId: 'tenant-1',
    scope: { type: 'tenant', id: 'tenant-1' },
    window: 'month',
    limitNanoUsd: 1_000_000_000n,
    ...over
  })
}

/** The variant-A estimate for a 1000-in / 500-out gpt-5 chat call. */
export const ESTIMATE_A: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}

export const WALLET = { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' } as const

/** The wallet balance in nano-USD. */
export async function balance(built: Built): Promise<bigint> {
  return (await defined(built.wallets).getBalance(WALLET)).nanoUsd
}

/** The error code a rejected promise carries, or `'ok'` when it resolved. */
export async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'ok'
  } catch (error) {
    return codeOf(error)
  }
}
