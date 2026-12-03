/**
 * @fileoverview Shared harness of the MeteringService specs: a service over in-memory stores, its seeds and the doubles the cases assert on.
 * @layer test
 */

import type { Budget } from '../../src/shared'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { InMemoryPricingStore } from './in-memory-pricing-store'
import { InMemoryWalletStore } from './in-memory-wallet-store'
import { InMemoryBudgetStore } from './in-memory-budget-store'
import type { ResolvedAiTokensOptions } from '../../src/server/config'
import type { IContentStore, IMarkupPolicy, ITelemetrySink } from '../../src/server/interfaces'
import { ContentCapture } from '../../src/server/services/content-capture'
import type { OperationTrace } from '../../src/server/services/operation-trace'
import { TelemetryEmitter } from '../../src/server/telemetry/otel-emitter'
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

/** What a case may change about the service `build` assembles. */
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
  tracing?: OperationTrace
}

/** The resolved options a service under test is built from. */
function resolvedOptions(opts: BuildOptions): ResolvedAiTokensOptions {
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

/** The event hooks as jest mocks that resolve. */
function eventMocks(): MockEvents {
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
  const options = resolvedOptions(opts)
  const ledger = new LedgerService(ledgerStore, options)
  const wallets = opts.wallets
    ? new WalletService(walletStore, options.wallets as never)
    : undefined
  const budgets = opts.budgets
    ? new BudgetService(budgetStore, ledger, options.budgets as never, now)
    : undefined
  const events = eventMocks()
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
    content,
    opts.tracing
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
    unitRates: { web_search_requests: 1n },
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

/** Build a MeteringService whose markup is a host policy sensitive to the scope id / feature it receives. */
export function buildPolicyService(policy: IMarkupPolicy): {
  service: MeteringService
  pricingStore: InMemoryPricingStore
} {
  const options = {
    ratingMode: 'rate-table',
    markup: 1,
    ledger: { hashChain: false },
    pricing: { strict: true, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
  } as ResolvedAiTokensOptions
  const ledgerStore = new InMemoryLedgerStore()
  const pricingStore = new InMemoryPricingStore()
  const ledger = new LedgerService(ledgerStore, options)
  const pricing = new PricingService(options, pricingStore)
  const markup = new MarkupResolver({ markup: policy })
  const service = new MeteringService(ledger, pricing, markup, options)
  return { service, pricingStore }
}
