/**
 * @fileoverview The admin read service: the running configuration and what the store can serve. It never writes and holds no state
 * beyond the options it was built with.
 * @layer admin
 */

import { Inject, Injectable } from '@nestjs/common'
import { BYMAX_AI_TOKENS_OPTIONS } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'
import type {
  AiTokensAdminBudgetConfig,
  AiTokensAdminCapabilities,
  AiTokensAdminConfig,
  AiTokensAdminMarkup,
  AiTokensAdminWalletConfig
} from './admin-config.types'
import { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from './admin.constants'
import type { ResolvedAdminOptions } from './admin-options'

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
    @Inject(BYMAX_AI_TOKENS_ADMIN_OPTIONS) private readonly admin: ResolvedAdminOptions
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
}
