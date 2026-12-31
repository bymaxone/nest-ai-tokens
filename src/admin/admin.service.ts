/**
 * @fileoverview The admin read service: the running configuration and what the store can serve. It never writes and holds no state
 * beyond the options it was built with.
 * @layer admin
 */

import { Inject, Injectable } from '@nestjs/common'
import type { Readable } from 'node:stream'
import { BYMAX_AI_TOKENS_ADMIN_AUDIT, BYMAX_AI_TOKENS_OPTIONS } from '@bymax-one/nest-ai-tokens'
import type {
  AdminCallOptions,
  AiTokensAdminAudit,
  ResolvedAiTokensOptions
} from '@bymax-one/nest-ai-tokens'
import type {
  AiTokensAdminBudgetConfig,
  AiTokensAdminCapabilities,
  AiTokensAdminConfig,
  AiTokensAdminMarkup,
  AiTokensAdminWalletConfig
} from './admin-config.types'
import { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from './admin.constants'
import type { ResolvedAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import type {
  AdminPage,
  BudgetView,
  PriceView,
  UsageRecordView,
  UsageSummaryPage,
  WalletEntryView,
  WalletOverviewView,
  WalletSummaryView
} from './admin-views.types'
import { getBudget, listBudgets } from './admin-budget-reads'
import { listPrices } from './admin-price-reads'
import { listWalletEntries, listWallets, listWalletsAcrossTenants } from './admin-wallet-reads'
import { getUsageRecord, summarizeUsage } from './admin-usage-reads'
import { getWalletSummary } from './admin-wallet-summary'
import { exportUsageSummary, exportWalletEntries } from './admin-exports'

/** Whether `store` has a function member called `name`. */
function has(store: object, name: string): boolean {
  return typeof (store as Record<string, unknown>)[name] === 'function'
}

/** The multiplier, or the fact that a policy decides. */
function markupOf(markup: ResolvedAiTokensOptions['markup']): AiTokensAdminMarkup {
  return typeof markup === 'number' ? { kind: 'static', multiplier: markup } : { kind: 'policy' }
}

/** The wallet block, or `null` while wallets are off. */
function walletsOf(wallets: ResolvedAiTokensOptions['wallets']): AiTokensAdminWalletConfig | null {
  return wallets.enabled
    ? {
        creditRateNanoUsd: wallets.creditRateNanoUsd.toString(),
        overdraftNanoUsd: wallets.overdraftNanoUsd.toString(),
        burnOrder: wallets.burnOrder
      }
    : null
}

/** The budget block, or `null` while budgets are off. */
function budgetsOf(budgets: ResolvedAiTokensOptions['budgets']): AiTokensAdminBudgetConfig | null {
  return budgets.enabled
    ? {
        defaultPolicy: budgets.defaultPolicy,
        alertThresholds: [...budgets.alertThresholds],
        isFailClosed: budgets.failClosed,
        hasLiveCounter: budgets.counter !== undefined
      }
    : null
}

/** Reads of the running configuration and the capabilities of the store. */
@Injectable()
export class AiTokensAdminService {
  constructor(
    @Inject(BYMAX_AI_TOKENS_OPTIONS) private readonly options: ResolvedAiTokensOptions,
    @Inject(BYMAX_AI_TOKENS_ADMIN_OPTIONS) private readonly admin: ResolvedAdminOptions,
    @Inject(BYMAX_AI_TOKENS_ADMIN_AUDIT) private readonly audit: AiTokensAdminAudit
  ) {}

  /** Wallets are configured. */
  get isWalletsEnabled(): boolean {
    return this.options.wallets.enabled
  }

  /** Budgets are configured. */
  get isBudgetsEnabled(): boolean {
    return this.options.budgets.enabled
  }

  /** What the store can serve; a wallet or budget capability is off while its feature is. */
  get capabilities(): AiTokensAdminCapabilities {
    const { store } = this.options
    const wallets = this.isWalletsEnabled
    const budgets = this.isBudgetsEnabled
    return {
      walletListing: wallets && has(store, 'listWallets'),
      entryCursor: wallets && has(store, 'listEntriesAfter'),
      budgetListing: budgets && has(store, 'listByTenant'),
      priceListing: has(store, 'listPricesAt'),
      sqlSummaries: has(store, 'summarize'),
      balanceBreakdown: wallets && has(store, 'balanceBreakdown')
    }
  }

  /**
   * The running configuration. Money is a decimal string; a markup policy and a store are never shown. Each call builds a new object, so
   * a caller's edit cannot change a later answer.
   *
   * @returns The JSON-safe configuration.
   */
  describeConfig(): AiTokensAdminConfig {
    const { options } = this
    return {
      isWalletsEnabled: this.isWalletsEnabled,
      isBudgetsEnabled: this.isBudgetsEnabled,
      currency: options.currency,
      ratingMode: options.ratingMode,
      isPricingStrict: options.pricing.strict,
      markup: markupOf(options.markup),
      wallets: walletsOf(options.wallets),
      budgets: budgetsOf(options.budgets),
      holds: {
        ttlSeconds: options.holds.ttlSeconds,
        reaperIntervalSeconds: options.holds.reaperIntervalSeconds
      },
      isHashChainEnabled: options.ledger.hashChain,
      bounds: { ...this.admin },
      capabilities: this.capabilities
    }
  }

  private get reads(): AdminReadContext {
    return {
      store: this.options.store,
      wallets: this.options.wallets,
      budgets: this.options.budgets,
      bounds: this.admin
    }
  }

  /**
   * The balance of one wallet owner and what surrounds it. Reads only; an owner with no wallet is a summary of zeros and no wallet is made.
   *
   * @param params `tenantId`, `owner`, and optionally `period: { from, to }`, `expiringWithinMs` and `signal`.
   * @returns The summary.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without wallets, `AI_TOKENS_INVALID_QUERY` or `AI_TOKENS_LIMIT_EXCEEDED` for a bad
   * argument, `AI_TOKENS_NOT_SUPPORTED` for a period on a store without `summarize`, `AI_TOKENS_STORE_UNAVAILABLE` at the time limit.
   */
  getWalletSummary(params: unknown): Promise<WalletSummaryView> {
    return getWalletSummary(this.reads, params)
  }

  /**
   * One page of the movements of a wallet owner.
   *
   * @param params `tenantId`, `owner`, and optionally `kinds`, `from`, `to`, `order`, `limit`, `cursor` and `signal`.
   * @returns The page; `nextCursor` is `null` on the last one.
   * @throws {AiTokensException} As {@link AiTokensAdminService.getWalletSummary}, with the store method `listEntriesAfter`.
   */
  listWalletEntries(params: unknown): Promise<AdminPage<WalletEntryView>> {
    return listWalletEntries(this.reads, params)
  }

  /**
   * One page of the wallets of one tenant.
   *
   * @param params `tenantId`, and optionally `ownerType`, `limit`, `cursor` and `signal`.
   * @returns The page.
   * @throws {AiTokensException} As {@link AiTokensAdminService.getWalletSummary}, with the store method `listWallets`.
   */
  listWallets(params: unknown): Promise<AdminPage<WalletOverviewView>> {
    return listWallets(this.reads, params)
  }

  /**
   * One page of the wallets of every tenant: the only read without a tenant. Put it behind a platform-operator guard.
   *
   * @param params Optionally `ownerType`, `limit`, `cursor` and `signal`.
   * @returns The page, each wallet with its tenant.
   * @throws {AiTokensException} As {@link AiTokensAdminService.listWallets}.
   */
  listWalletsAcrossTenants(params: unknown): Promise<AdminPage<WalletOverviewView>> {
    return listWalletsAcrossTenants(this.reads, params)
  }

  /**
   * One page of the usage of one tenant in a window, grouped by one or two dimensions and ordered by a measure, largest first.
   *
   * @param params `tenantId`, `from`, `to` and `groupBy`, and optionally `scope`, `filters`, `orderBy`, `limit`, `cursor` and `signal`.
   * @returns The page, and the totals of the whole filter.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` or `AI_TOKENS_LIMIT_EXCEEDED` for a bad argument or more groups than
   * `maxGroups`, `AI_TOKENS_NOT_SUPPORTED` for a store without `summarize`, `AI_TOKENS_STORE_UNAVAILABLE` at the time limit.
   */
  summarizeUsage(params: unknown): Promise<UsageSummaryPage> {
    return summarizeUsage(this.reads, params)
  }

  /**
   * One usage record of one tenant.
   *
   * @param params `tenantId`, `recordId` and optionally `signal`.
   * @returns The record, or `null` when the tenant has none with that id, which includes the id of another tenant's record.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_NOT_SUPPORTED` for a store without `findByIdForTenant`,
   * `AI_TOKENS_STORE_UNAVAILABLE`.
   */
  getUsageRecord(params: unknown): Promise<UsageRecordView | null> {
    return getUsageRecord(this.reads, params)
  }

  /**
   * One page of the budgets of one tenant, each with the status of the window it is in now. A read never rotates a window.
   *
   * @param params `tenantId`, and optionally `scopeType`, `scopeId`, `feature`, `includeExpired`, `limit`, `cursor` and `signal`.
   * @returns The page.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without budgets, `AI_TOKENS_INVALID_QUERY` or `AI_TOKENS_LIMIT_EXCEEDED` for a bad
   * argument, `AI_TOKENS_NOT_SUPPORTED` for a store without `listByTenant`, `AI_TOKENS_STORE_UNAVAILABLE` at the time limit.
   */
  listBudgets(params: unknown): Promise<AdminPage<BudgetView>> {
    return listBudgets(this.reads, params)
  }

  /**
   * One budget of one tenant with the status of its current window.
   *
   * @param params `tenantId`, `budgetId` and optionally `signal`.
   * @returns The budget, or `null` when the tenant has none with that id, which includes the id of another tenant's budget.
   * @throws {AiTokensException} As {@link AiTokensAdminService.listBudgets}, with the store method `findBudgetById`.
   */
  getBudget(params: unknown): Promise<BudgetView | null> {
    return getBudget(this.reads, params)
  }

  /**
   * One page of the price rows in effect at an instant. Price rows belong to no tenant: every tenant is rated at the same rows.
   *
   * @param params Optionally `provider`, `modelPrefix`, `operation`, `serviceTier`, `at`, `includeScheduled`, `limit`, `cursor` and `signal`.
   * @returns The page.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` or `AI_TOKENS_LIMIT_EXCEEDED` for a bad argument, `AI_TOKENS_NOT_SUPPORTED` for a
   * store without `listPricesAt`, `AI_TOKENS_STORE_UNAVAILABLE` at the time limit.
   */
  listPrices(params: unknown): Promise<AdminPage<PriceView>> {
    return listPrices(this.reads, params)
  }

  /**
   * The movements of one wallet owner as CSV or JSON, one row to a chunk. The rows are read first, up to `maxExportRows`; more than that
   * is refused before the first byte. One `ai_tokens.audit` event records the export once that check passes. Each export holds one of
   * `maxConcurrentExports` slots, shared by every tenant of the instance, until its stream closes; read the stream with `pipeline`: one not read within `timeoutMs`, or not read for 60 seconds after a read, is destroyed.
   *
   * @param params As {@link AiTokensAdminService.listWalletEntries}; `limit` and `cursor` are not used.
   * @param format `'csv'` or `'json'`. A text cell that starts as a formula in a spreadsheet starts with an apostrophe in CSV.
   * @param options `{ actor }`, the operator behind the call, from the host's verified auth context.
   * @returns The stream.
   * @throws {AiTokensException} As {@link AiTokensAdminService.listWalletEntries}, `AI_TOKENS_LIMIT_EXCEEDED` above `maxExportRows`,
   * `AI_TOKENS_EXPORT_BUSY` when `maxConcurrentExports` exports are in flight, `AI_TOKENS_INVALID_CONFIG` for a bad `actor` or a name the options do not take.
   */
  exportWalletEntries(
    params: unknown,
    format: unknown,
    options?: AdminCallOptions
  ): Promise<Readable> {
    return exportWalletEntries(this.reads, this.audit, params, format, options)
  }

  /**
   * One usage summary as CSV or JSON, one row for each group, ordered as the summary is.
   *
   * @param params As {@link AiTokensAdminService.summarizeUsage}, with `columns`: the totals to write, in the order given, so a file for a
   * tenant can leave the cost columns out; `limit` and `cursor` are not used.
   * @param format `'csv'` or `'json'`.
   * @param options `{ actor }`, the operator behind the call, from the host's verified auth context.
   * @returns The stream.
   * @throws {AiTokensException} As {@link AiTokensAdminService.summarizeUsage}, `AI_TOKENS_INVALID_QUERY` naming `columns` for an unknown, repeated or empty list, `AI_TOKENS_LIMIT_EXCEEDED` above `maxExportRows`,
   * `AI_TOKENS_EXPORT_BUSY` when `maxConcurrentExports` exports are in flight, `AI_TOKENS_INVALID_CONFIG` for a bad `actor` or a name the options do not take.
   */
  exportUsageSummary(
    params: unknown,
    format: unknown,
    options?: AdminCallOptions
  ): Promise<Readable> {
    return exportUsageSummary(this.reads, this.audit, params, format, options)
  }
}
