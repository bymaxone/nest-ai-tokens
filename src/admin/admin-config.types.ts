/**
 * @fileoverview The JSON-safe view of the running configuration an admin screen reads: no bigint, no function, no store, no secret.
 * @layer admin
 */

import type { BudgetPolicy, RatingMode } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAdminOptions } from './admin-options'

/** What the store behind the module can serve; each flag is read from the methods the store really has. */
export interface AiTokensAdminCapabilities {
  /** The wallets of a tenant can be listed in one query. */
  readonly walletListing: boolean
  /** Wallet entries can be paged by a keyset cursor. */
  readonly entryCursor: boolean
  /** The budgets of a tenant can be listed. */
  readonly budgetListing: boolean
  /** The prices in force at a time can be listed. */
  readonly priceListing: boolean
  /** Usage summaries are grouped by the database. */
  readonly sqlSummaries: boolean
  /** A wallet balance can be split by grant. */
  readonly balanceBreakdown: boolean
}

/** The markup, without the policy function: a fixed multiplier, or only the fact that a policy decides. */
export type AiTokensAdminMarkup =
  { readonly kind: 'static'; readonly multiplier: number } | { readonly kind: 'policy' }

/** The wallet settings; money is a decimal string of nano-USD. */
export interface AiTokensAdminWalletConfig {
  readonly creditRateNanoUsd: string
  readonly overdraftNanoUsd: string
  readonly burnOrder: 'expiry' | 'priority' | 'fifo'
}

/** The budget settings. */
export interface AiTokensAdminBudgetConfig {
  readonly defaultPolicy: BudgetPolicy
  readonly alertThresholds: readonly number[]
  readonly isFailClosed: boolean
  /** A cross-replica live counter is configured. */
  readonly hasLiveCounter: boolean
}

/** The running configuration of the library, as the admin reads see it. */
export interface AiTokensAdminConfig {
  readonly isWalletsEnabled: boolean
  readonly isBudgetsEnabled: boolean
  readonly currency: string
  readonly ratingMode: RatingMode
  readonly isPricingStrict: boolean
  readonly markup: AiTokensAdminMarkup
  readonly wallets: AiTokensAdminWalletConfig | null
  readonly budgets: AiTokensAdminBudgetConfig | null
  readonly holds: { readonly ttlSeconds: number; readonly reaperIntervalSeconds: number }
  readonly isHashChainEnabled: boolean
  readonly bounds: ResolvedAdminOptions
  readonly capabilities: AiTokensAdminCapabilities
}
