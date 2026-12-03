/**
 * @fileoverview The event envelope, the event-type union, and one payload type
 * per event in the catalog (see spec §12). Delivery is at-least-once, so `id` is
 * the consumer's dedupe key. `bigint` payload fields cross a JSON boundary as
 * decimal strings (§15.5) — in-process delivery keeps them as `bigint`.
 * @layer shared
 */

import type { AiOperation } from '../constants/operations.constants'
import type { ServiceTier } from '../constants/service-tiers.constants'
import type { MeteringScope, ProviderId } from './catalogs'
import type { BudgetPolicy } from './budget'

/** Every event `type` the library emits. */
export type AiTokensEventType =
  | 'ai_tokens.usage.recorded'
  | 'ai_tokens.usage.reversed'
  | 'ai_tokens.hold.released'
  | 'ai_tokens.hold.release_failed'
  | 'ai_tokens.settle.failed'
  | 'ai_tokens.budget.threshold_crossed'
  | 'ai_tokens.budget.exceeded'
  | 'ai_tokens.budget.projected_exceeded'
  | 'ai_tokens.wallet.low_balance'
  | 'ai_tokens.wallet.depleted'
  | 'ai_tokens.wallet.insufficient'
  | 'ai_tokens.wallet.granted'
  | 'ai_tokens.price.missing'
  | 'ai_tokens.audit'

/** The at-least-once event envelope. */
export interface AiTokensEvent<T = unknown> {
  /** UUID — the consumer's dedupe key. */
  id: string
  type: AiTokensEventType
  occurredAt: Date
  tenantId: string
  scope?: MeteringScope
  data: T
}

/** A per-window spend snapshot shared by budget event payloads. */
export interface BudgetDimensionSnapshot {
  nanoUsd?: bigint
  tokens?: number
  count?: number
}

/** `ai_tokens.usage.recorded` payload. */
export interface UsageRecordedEventData {
  usageRecordId: string
  feature: string
  provider: ProviderId
  model: string
  serviceTier: ServiceTier
  totalTokens: number
  rawCostNanoUsd: bigint
  billedCostNanoUsd: bigint
  enforced: boolean
  isSystemCost: boolean
}

/** `ai_tokens.usage.reversed` payload. */
export interface UsageReversedEventData {
  usageRecordId: string
  reversalRecordId: string
  reason: string
}

/** `ai_tokens.hold.released` payload. */
export interface HoldReleasedEventData {
  holdId: string
  reason: string
  expired: boolean
}

/**
 * Payload of `ai_tokens.hold.release_failed`: a hold that could not be released after its handler threw. It stays pending and the
 * reaper reclaims it. A closed set: no id and no text of the error.
 */
export interface HoldReleaseFailedEventData {
  /** The code of the failure, when it has one. */
  errorCode?: string
}

/**
 * Payload of `ai_tokens.settle.failed`: served usage the library could not confirm as posted. When the ledger could not be read
 * after the failure the row may exist, so check the ledger before billing it again.
 */
export interface SettleFailedEventData {
  /** The hold that was not settled; absent when the call had no hold. */
  holdId?: string
  /** The call's `correlationId`, when its context carries one. */
  correlationId?: string
  errorCode?: string
  /** The caller that could not settle. */
  where: 'interceptor' | 'meter'
}

/** `ai_tokens.budget.threshold_crossed` payload. */
export interface BudgetThresholdCrossedEventData {
  budgetId: string
  threshold: number
  usedFraction: number
  limit: BudgetDimensionSnapshot
  spent: BudgetDimensionSnapshot
  remaining: BudgetDimensionSnapshot
  resetsAt: Date | null
}

/** `ai_tokens.budget.exceeded` payload. */
export interface BudgetExceededEventData {
  budgetId: string
  policy: BudgetPolicy
  dimension: 'cost' | 'tokens' | 'count'
  limit: BudgetDimensionSnapshot
  spent: BudgetDimensionSnapshot
  resetsAt: Date | null
}

/** `ai_tokens.budget.projected_exceeded` payload. */
export interface BudgetProjectedExceededEventData {
  budgetId: string
  projectedAt: Date
  usedFraction: number
  resetsAt: Date | null
}

/** `ai_tokens.wallet.low_balance` payload. */
export interface WalletLowBalanceEventData {
  walletId: string
  balanceNanoUsd: bigint
  thresholdFraction: number
}

/** `ai_tokens.wallet.depleted` payload. */
export interface WalletDepletedEventData {
  walletId: string
  balanceNanoUsd: bigint
}

/**
 * Payload of `ai_tokens.wallet.insufficient`: a debit refused for lack of credit, the same refusal that throws
 * `AI_TOKENS_INSUFFICIENT_CREDITS`. A closed set: the wallet is named by the event's tenant and scope.
 */
export interface WalletInsufficientEventData {
  /** The balance when the debit was refused; zero when the wallet does not exist. */
  balanceNanoUsd: bigint
  /** The amount the debit asked for. */
  requestedNanoUsd: bigint
}

/** `ai_tokens.wallet.granted` payload. */
export interface WalletGrantedEventData {
  walletId: string
  entryId: string
  amountNanoUsd: bigint
  expiresAt?: Date
}

/** `ai_tokens.price.missing` payload. */
export interface PriceMissingEventData {
  provider: ProviderId
  model: string
  operation: AiOperation
  serviceTier: ServiceTier
  usageRecordId: string
}

/** `ai_tokens.audit` payload — an admin-plane mutation (§14.4). */
export interface AuditEventData {
  action: string
  actor?: string
  details: Record<string, unknown>
}
