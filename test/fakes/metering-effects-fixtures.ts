/**
 * @fileoverview The rig the MeteringEffects specs share: a context, an effect delta and a posted usage record for the payer scope, and
 * wallet and budget services over in-memory stores.
 * @layer test
 */

import { InMemoryWalletStore } from './in-memory-wallet-store'
import { InMemoryBudgetStore } from './in-memory-budget-store'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import type { MeteringContext } from '../../src/server/interfaces'
import type { UsageRecord } from '../../src/shared'
import { LedgerService } from '../../src/server/services/ledger.service'
import { BudgetService } from '../../src/server/services/budget.service'
import { WalletService } from '../../src/server/services/wallet.service'
import type { EffectDelta } from '../../src/server/services/metering-effects'
import type { ResolvedAiTokensOptions } from '../../src/server/config'

// Use real time so wallet grants are immediately effective (frozen time would
// cause grants created with new Date() to appear future-dated relative to the store).
export const now = (): Date => new Date()

/** A minimal metering context for the payer scope used in all tests. */
export function ctx(): MeteringContext {
  return { tenantId: 'tenant-1', scope: { type: 'user', id: 'u1' }, feature: 'chat.reply' }
}

/** A minimal effect delta that has a non-zero billable amount. */
export function delta(over: Partial<EffectDelta> = {}): EffectDelta {
  return { billedNanoUsd: 10_000_000n, tokens: 1000, count: 1, ...over }
}

/** A minimal posted usage record whose fields align with ctx(). */
export function record(over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: 'rec-1',
    tenantId: 'tenant-1',
    scope: { type: 'user', id: 'u1' },
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    feature: 'chat.reply',
    tags: [],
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
    totalTokens: 1500,
    priceVersionId: 'price-1',
    rawCostNanoUsd: 10_000_000n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 10_000_000n,
    markupMultiplier: 1,
    currency: 'nano-USD',
    priceMissing: false,
    status: 'posted',
    isSystemCost: false,
    enforced: false,
    idempotencyKey: 'idem-1',
    occurredAt: now(),
    createdAt: now(),
    updatedAt: now(),
    ...over
  }
}

/** Shared resolved-options shape for budget service construction. */
export const BUDGET_OPTIONS = {
  enabled: true as const,
  defaultPolicy: 'block' as const,
  alertThresholds: [0.8, 1] as const,
  failClosed: false
}

/** Shared resolved-options shape for wallet service construction. */
export const WALLET_OPTIONS = {
  enabled: true as const,
  creditRateNanoUsd: 1_000_000_000n,
  overdraftNanoUsd: 0n,
  burnOrder: 'expiry' as const
}

/** Resolved options stub used to build BudgetService (only the budget slice is needed). */
export const OPTIONS_WITH_WALLETS: Pick<
  ResolvedAiTokensOptions,
  'ledger' | 'pricing' | 'holds' | 'ratingMode' | 'markup' | 'wallets' | 'budgets'
> = {
  ratingMode: 'rate-table',
  markup: 1,
  ledger: { hashChain: false },
  pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
  holds: { ttlSeconds: 3_600, reaperIntervalSeconds: 300 },
  wallets: WALLET_OPTIONS,
  budgets: BUDGET_OPTIONS
}

/** Build a WalletService backed by an in-memory store. */
export function buildWalletService(): { service: WalletService; store: InMemoryWalletStore } {
  const store = new InMemoryWalletStore({ now })
  return { service: new WalletService(store, WALLET_OPTIONS), store }
}

/** Build a BudgetService backed by in-memory stores. */
export function buildBudgetService(): { service: BudgetService; store: InMemoryBudgetStore } {
  const budgetStore = new InMemoryBudgetStore({ now })
  const ledgerStore = new InMemoryLedgerStore()
  const ledger = new LedgerService(ledgerStore, OPTIONS_WITH_WALLETS)
  const service = new BudgetService(budgetStore, ledger, BUDGET_OPTIONS, now)
  return { service, store: budgetStore }
}

/** Seed a $25 grant for the default user (so debit calls succeed). */
export async function grantToUser(wallets: WalletService, amount = 25_000_000_000n): Promise<void> {
  await wallets.grant(
    { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
    { amountNanoUsd: amount, idempotencyKey: 'seed-grant', reason: 'test seed' }
  )
}
