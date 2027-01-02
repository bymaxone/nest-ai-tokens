/**
 * @fileoverview The shapes every admin read shares: the owner of a wallet, the tenant scope a read runs in, and a page of results, and
 * the views of the wallet reads.
 * @layer admin
 */

import type {
  AiOperation,
  BudgetPolicy,
  BudgetWindowKind,
  MeteringScope,
  ServiceTier,
  UsageStatus,
  WalletEntryType
} from '@bymax-one/nest-ai-tokens'

/** The owner of a wallet. */
export interface AdminOwner {
  readonly type: 'tenant' | 'team' | 'user'
  readonly id: string
}

/**
 * The tenant and owner a read runs in. A host fills it from its verified authentication context and never from a request body or query
 * string: the library trusts it as given, exactly as it trusts `scopeResolver`.
 */
export interface AdminTenantScope {
  readonly tenantId: string
  readonly owner: AdminOwner
}

/** One page of a read, and the cursor of the next one. */
export interface AdminPage<T> {
  readonly items: readonly T[]
  /** Opaque; `null` on the last page. */
  readonly nextCursor: string | null
}

/** What the pending holds of a wallet owner reserve; the amount is already subtracted from the balance. */
export interface AdminWalletHeld {
  readonly nanoUsd: string
  readonly credits: string
  readonly count: number
}

/** The value of the grants of a wallet that lapse inside a window. */
export interface AdminWalletExpiring {
  readonly withinMs: number
  readonly nanoUsd: string
  readonly credits: string
  /** The earliest expiry among grants that still hold value, whatever the window; `null` when none expires. */
  readonly nextExpiresAt: string | null
}

/** What an owner spent in a period: enforced, non-system, posted usage billed to the owner. */
export interface AdminWalletSpent {
  readonly from: string
  readonly to: string
  readonly nanoUsd: string
  readonly credits: string
  readonly calls: number
}

/** The balance of one wallet owner and what surrounds it. */
export interface WalletSummaryView {
  readonly owner: AdminOwner
  /** `false` when no wallet row exists yet; every amount is then `"0"`. */
  readonly isCreated: boolean
  readonly asOf: string
  readonly balanceNanoUsd: string
  readonly balanceCredits: string
  /** `null` when the store cannot tell what the holds reserve; never `"0"` in that case. */
  readonly held: AdminWalletHeld | null
  readonly overdraftRemainingNanoUsd: string
  /** `null` when the store cannot split the balance by grant. */
  readonly expiring: AdminWalletExpiring | null
  /** Present only when a period was asked for. */
  readonly spent?: AdminWalletSpent
  readonly lastMovementAt: string | null
}

/** The usage record a wallet entry was written for. */
export interface WalletEntryUsageView {
  readonly recordId: string
  readonly feature: string
  readonly provider: string
  readonly model: string
  readonly operation: AiOperation
  readonly totalTokens: number
}

/** One movement of a wallet. */
export interface WalletEntryView {
  readonly id: string
  /** The commit order: `createdAt`. */
  readonly at: string
  readonly effectiveAt: string
  readonly kind: WalletEntryType
  /** `true` for a row the store wrote on its own: a grant activation or an expiry. */
  readonly isSystemGenerated: boolean
  readonly amountNanoUsd: string
  readonly amountCredits: string
  readonly balanceAfterNanoUsd: string | null
  readonly balanceAfterCredits: string | null
  readonly description: string | null
  readonly expiresAt: string | null
  readonly refundsEntryId: string | null
  readonly usage: WalletEntryUsageView | null
}

/** One wallet of a listing. */
export interface WalletOverviewView {
  readonly tenantId: string
  readonly owner: AdminOwner
  readonly balanceNanoUsd: string
  readonly balanceCredits: string
  readonly heldNanoUsd: string
  readonly heldCredits: string
  readonly nextExpiresAt: string | null
  readonly lastMovementAt: string | null
  readonly createdAt: string
}

/** What a group of usage records cost and consumed. Money is a decimal string of nano-USD. */
export interface UsageTotalsView {
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly rawCostNanoUsd: string
  readonly surchargeNanoUsd: string
  readonly billedCostNanoUsd: string
  /** The billed cost in credits, cut to the digits of the module; `null` while wallets are off. */
  readonly billedCostCredits: string | null
  readonly cacheSavingsNanoUsd: string
}

/** One group of a usage summary: the value of each dimension asked for, and the totals of the records in it. */
export interface UsageGroupView extends UsageTotalsView {
  readonly group: Readonly<Record<string, string>>
}

/** One page of groups, with the totals of the whole filter and not of the page. */
export interface UsageSummaryPage extends AdminPage<UsageGroupView> {
  readonly totals: UsageTotalsView
}

/** The tokens of one usage record, by category. */
export interface UsageRecordTokensView {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite5m: number
  readonly cacheWrite1h: number
  readonly reasoning: number
  readonly audioIn: number
  readonly audioOut: number
  readonly imageIn: number
  readonly imageOut: number
  readonly total: number
}

/** One usage record. The idempotency key, the request id, the correlation id and the hash chain are not part of it. */
export interface UsageRecordView {
  readonly id: string
  readonly tenantId: string
  readonly occurredAt: string
  readonly createdAt: string
  readonly scope: { readonly type: string; readonly id: string }
  readonly beneficiary: { readonly type: string; readonly id: string } | null
  readonly feature: string
  readonly provider: string
  readonly model: string
  readonly requestedModel: string | null
  readonly operation: AiOperation
  readonly serviceTier: ServiceTier
  readonly tags: readonly string[]
  readonly tokens: UsageRecordTokensView
  readonly extraUnits: Readonly<Record<string, number>> | null
  readonly priceVersionId: string | null
  readonly priceMissing: boolean
  readonly rawCostNanoUsd: string
  readonly surchargeNanoUsd: string
  readonly billedCostNanoUsd: string
  readonly currency: string
  readonly status: UsageStatus
  readonly reversedByRecordId: string | null
  readonly reversesRecordId: string | null
  readonly isSystemCost: boolean
  readonly systemCostCategory: string | null
  readonly enforced: boolean
}

/** The cap of a budget in each dimension; a dimension with no cap is `null`, and under policy `block` a `0` refuses every call that spends in that dimension (the other policies only signal). */
export interface BudgetLimitView {
  readonly nanoUsd: string | null
  /** `null` while wallets are off, since no credit rate defines a credit then. */
  readonly credits: string | null
  readonly tokens: number | null
  readonly count: number | null
}

/** What a budget has spent in its current window. */
export interface BudgetSpentView {
  readonly nanoUsd: string
  /** `null` while wallets are off. */
  readonly credits: string | null
  readonly tokens: number
  readonly count: number
}

/** The state of a budget's current window as enforcement sees it now. A read never rotates a window. */
export interface BudgetWindowStatusView {
  readonly windowStart: string
  /** `null` for a window that never rotates. */
  readonly resetsAt: string | null
  readonly spent: BudgetSpentView
  /** The largest share of a cap that is used, across the capped dimensions; `0` when none is capped. */
  readonly usedFraction: number
  /** The soft thresholds at or below `usedFraction`, in ascending order. */
  readonly crossedThresholds: readonly number[]
}

/** One budget and the status of its current window. */
export interface BudgetView {
  readonly id: string
  readonly scope: MeteringScope
  /** Empty means every feature. */
  readonly features: readonly string[]
  readonly limit: BudgetLimitView
  readonly window: BudgetWindowKind
  readonly anchorAt: string | null
  readonly expiresAt: string | null
  readonly softThresholds: readonly number[]
  readonly policy: BudgetPolicy
  /** The manager that holds the budget; absent when it has none. */
  readonly managedBy?: string
  readonly createdAt: string
  readonly status: BudgetWindowStatusView
}

/**
 * What `upsertBudget` and `rotateBudgetWindow` answer: the stored budget, and the status of its window. The status is `null` when the
 * budget was written but the window could not be read in time; the write stands and a later read shows the status.
 */
export type BudgetActionView = Omit<BudgetView, 'status'> & {
  readonly status: BudgetWindowStatusView | null
}

/** One price row. Price rows belong to no tenant: every tenant is rated at the same rows. */
export interface PriceView {
  readonly id: string
  readonly provider: string
  readonly model: string
  /** The operation of the row. A row the host stored with another value is listed with that value. */
  readonly operation: AiOperation
  /** The service tier of the row. A row the host stored with another value is listed with that value. */
  readonly serviceTier: ServiceTier
  readonly inputNanoUsdPerMillion: string
  readonly outputNanoUsdPerMillion: string
  readonly cacheReadNanoUsdPerMillion: string
  readonly cacheWrite5mNanoUsdPerMillion: string
  readonly cacheWrite1hNanoUsdPerMillion: string
  readonly reasoningNanoUsdPerMillion: string
  readonly audioInNanoUsdPerMillion: string
  readonly audioOutNanoUsdPerMillion: string
  readonly imageInNanoUsdPerMillion: string
  readonly imageOutNanoUsdPerMillion: string
  readonly tierThresholdTokens: number | null
  readonly tierInputNanoUsdPerMillion: string | null
  readonly tierOutputNanoUsdPerMillion: string | null
  readonly unitRates: Readonly<Record<string, string>>
  readonly currency: string
  readonly effectiveFrom: string
  readonly effectiveTo: string | null
  /** `'current'` at the instant asked for, or `'scheduled'` when the row starts after it. */
  readonly state: 'current' | 'scheduled'
  readonly source: string
}
