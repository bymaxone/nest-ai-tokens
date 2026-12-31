/**
 * @fileoverview The parameter types of the admin reads and exports. The reads take `unknown` and check every member, so these describe
 * what a caller should pass; they are not a guarantee about what arrives, and a name outside them is refused with `AI_TOKENS_INVALID_QUERY`.
 * @layer admin
 */

import type {
  AiOperation,
  MeteringScope,
  ProviderId,
  ServiceTier,
  WalletEntryType
} from '@bymax-one/nest-ai-tokens'
import type { UsageDimension, UsageFilters, UsageMeasure } from './admin-usage-query'
import type { UsageExportColumn } from './admin-usage-columns'
import type { ADMIN_MEMBERS } from './admin-members'
import type { AdminOwner } from './admin-views.types'

export type { UsageDimension, UsageExportColumn, UsageFilters, UsageMeasure }

/** What every paged read also takes. */
export interface AdminPageParams {
  /** The rows of one page, within the host's `maxPageSize`; the default page size when absent. */
  readonly limit?: number
  /** The `nextCursor` of the previous page, unchanged; absent for the first page. A cursor is only valid for the same query. */
  readonly cursor?: string
  /** Stops the read before its time limit. */
  readonly signal?: AbortSignal
}

/** The parameters of `getWalletSummary`. */
export interface WalletSummaryParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** The wallet owner. */
  readonly owner: AdminOwner
  /** Adds the movements of a period to the summary. Needs a store with `summarize`. */
  readonly period?: { readonly from: Date; readonly to: Date }
  /** Also reports what expires within this many milliseconds. */
  readonly expiringWithinMs?: number
  /** Stops the read. */
  readonly signal?: AbortSignal
}

/** The parameters of `listWalletEntries`; an export takes them without `limit` and `cursor`. */
export interface WalletEntriesParams extends AdminPageParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** The wallet owner. */
  readonly owner: AdminOwner
  /** Only movements of these kinds; a non-empty list of distinct known kinds. */
  readonly kinds?: readonly WalletEntryType[]
  /** Only movements at or after this instant. */
  readonly from?: Date
  /** Only movements before this instant. */
  readonly to?: Date
  /** `'desc'` (newest first, the default) or `'asc'`. */
  readonly order?: 'asc' | 'desc'
}

/** The parameters of `listWallets`. */
export interface WalletsParams extends AdminPageParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** Only wallets of this kind of owner. */
  readonly ownerType?: AdminOwner['type']
}

/** The parameters of `listWalletsAcrossTenants`: the only read without a tenant. */
export interface WalletsAcrossTenantsParams extends AdminPageParams {
  /** Only wallets of this kind of owner. */
  readonly ownerType?: AdminOwner['type']
}

/** The parameters of `summarizeUsage`; an export takes them without `limit` and `cursor`. */
export interface UsageSummaryParams extends AdminPageParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** The window, from this instant (inclusive). */
  readonly from: Date
  /** The window, to this instant (exclusive). */
  readonly to: Date
  /** One or two dimensions to group by. */
  readonly groupBy: readonly UsageDimension[]
  /** Only usage billed to this scope. */
  readonly scope?: { readonly type: MeteringScope['type']; readonly id: string }
  /** What to narrow the usage by. */
  readonly filters?: UsageFilters
  /** The measure the groups are ordered by, largest first. Default `billedCost`. */
  readonly orderBy?: UsageMeasure
}

/** The parameters of `exportUsageSummary`: those of `summarizeUsage`, of which `limit` and `cursor` are not used, and the totals the file writes. */
export interface UsageSummaryExportParams extends UsageSummaryParams {
  /**
   * The totals each row carries after its dimensions, in this order: one to nine names, each once. Without it the file has `calls`,
   * `totalTokens`, `rawCostNanoUsd`, `surchargeNanoUsd`, `billedCostNanoUsd` and `cacheSavingsNanoUsd`. A list without the cost names
   * leaves them, and their values, out of the file. `billedCostCredits` is empty (CSV) or `null` (JSON) while wallets are off.
   */
  readonly columns?: readonly UsageExportColumn[]
}

/** The parameters of `getUsageRecord`. */
export interface UsageRecordParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** The record's id. */
  readonly recordId: string
  /** Stops the read. */
  readonly signal?: AbortSignal
}

/** The parameters of `listBudgets`. */
export interface BudgetsParams extends AdminPageParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** Only budgets of this scope kind. */
  readonly scopeType?: MeteringScope['type']
  /** Only budgets of this scope id. */
  readonly scopeId?: string
  /** Only budgets limited to this feature. */
  readonly feature?: string
  /** Also list the budgets that have expired. */
  readonly includeExpired?: boolean
}

/** The parameters of `getBudget`. */
export interface BudgetParams {
  /** The tenant, from the host's verified auth context. */
  readonly tenantId: string
  /** The budget's id. */
  readonly budgetId: string
  /** Stops the read. */
  readonly signal?: AbortSignal
}

/** The parameters of `listPrices`. */
export interface PricesParams extends AdminPageParams {
  /** Only rows of this provider. */
  readonly provider?: ProviderId
  /** Only models that start with this text. */
  readonly modelPrefix?: string
  /** Only rows of this operation. */
  readonly operation?: AiOperation
  /** Only rows of this service tier. */
  readonly serviceTier?: ServiceTier
  /** The instant the rows are in effect at; now when absent. */
  readonly at?: Date
  /** Also list the rows that start after `at`, marked `scheduled`. */
  readonly includeScheduled?: boolean
}

/** Whether two types are the same one. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Compiles only for `true`. */
type Assert<T extends true> = T

/** Whether the names of a parameter type are exactly the names its read takes. */
type Names<T, Read extends keyof typeof ADMIN_MEMBERS> = Same<
  keyof T,
  (typeof ADMIN_MEMBERS)[Read][number]
>

/** The compiler refuses a parameter type whose names drift from the list its read is checked against, on either side. */
export type ReadParamsMatchTheirMembers = [
  Assert<Names<WalletSummaryParams, 'walletSummary'>>,
  Assert<Names<WalletEntriesParams, 'walletEntries'>>,
  Assert<Names<WalletsParams, 'wallets'>>,
  Assert<Names<WalletsAcrossTenantsParams, 'walletsAcrossTenants'>>,
  Assert<Names<UsageSummaryParams, 'usageSummary'>>,
  Assert<Names<UsageSummaryExportParams, 'usageExport'>>,
  Assert<Names<UsageRecordParams, 'usageRecord'>>,
  Assert<Names<BudgetsParams, 'budgets'>>,
  Assert<Names<BudgetParams, 'budget'>>,
  Assert<Names<PricesParams, 'prices'>>
]
