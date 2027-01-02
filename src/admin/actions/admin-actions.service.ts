/**
 * @fileoverview The admin actions service: thin, validated wrappers over the mutating services of the library. It adds no money logic;
 * every action parses its parameters, calls one existing method with the `actor` it was given, and returns a JSON-safe view. It has no
 * controller and no guard: the host mounts it behind its own authorization.
 * @layer admin
 */

import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import {
  BYMAX_AI_TOKENS_OPTIONS,
  BudgetService,
  PricingService,
  WalletService
} from '@bymax-one/nest-ai-tokens'
import type { ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAdminOptions } from '../admin-options'
import { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from '../admin.constants'
import type { BudgetActionView, PriceView, WalletEntryView } from '../admin-views.types'
import { adjustBalance, grantCredits } from './admin-actions-wallet'
import type { WalletActionContext } from './admin-actions-wallet'
import { removeBudget, rotateBudgetWindow, upsertBudget } from './admin-actions-budget'
import type { BudgetActionContext } from './admin-actions-budget'
import { upsertPrice } from './admin-actions-price'
import type { PriceActionContext } from './admin-actions-price'

/** Validated writes of the admin plane. The `actor` of every action is trusted input: read it from the verified session, never from a request body. */
@Injectable()
export class AiTokensAdminActionsService {
  private readonly wallet: WalletActionContext
  private readonly budget: BudgetActionContext
  private readonly price: PriceActionContext

  constructor(
    @Inject(BYMAX_AI_TOKENS_OPTIONS) options: ResolvedAiTokensOptions,
    @Inject(BYMAX_AI_TOKENS_ADMIN_OPTIONS) admin: ResolvedAdminOptions,
    @Optional() @Inject(WalletService) wallets: WalletService | null,
    @Optional() @Inject(BudgetService) budgets: BudgetService | null,
    @Inject(PricingService) pricing: PricingService
  ) {
    this.wallet = {
      wallets: wallets ?? null,
      options: options.wallets,
      creditDecimals: admin.creditDecimals
    }
    this.budget = {
      budgets: budgets ?? null,
      read: {
        store: options.store,
        wallets: options.wallets,
        budgets: options.budgets,
        bounds: admin
      },
      logger: new Logger(AiTokensAdminActionsService.name)
    }
    this.price = { pricing, read: this.budget.read }
  }

  /**
   * Grant credits to a wallet, creating it on the first grant. A replay (the same key for the same wallet, with the same amount, priority,
   * expiry and reason; the actor and the effective date are not compared) returns the stored entry and records no second audit event. The same key under a grant and an adjustment is
   * `AI_TOKENS_IDEMPOTENCY_CONFLICT`. A key that starts with `activate:`, `expiry:`, `hold:`, `hold-rollback:`, `record:`, `record-rollback:`,
   * `capture:`, `release:` or `reverse:` is refused. A retry of a grant whose `expiresAt` has since passed is refused with
   * `AI_TOKENS_INVALID_QUERY` naming `expiresAt`: it writes nothing, and the first grant stands.
   *
   * @param params A `GrantCreditsParams`, checked in full.
   * @returns The grant entry.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` or the service's code for a refusal that depends on stored state.
   */
  grantCredits(params: unknown): Promise<WalletEntryView> {
    return grantCredits(this.wallet, params)
  }

  /**
   * Correct a balance by a signed amount. A debit is not limited by the balance or the overdraft and can leave the balance negative; one on a wallet that does not exist is refused with `AI_TOKENS_INSUFFICIENT_CREDITS`.
   *
   * @param params An `AdjustBalanceParams`, checked in full.
   * @returns The adjustment entry.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` or the service's code for a refusal that depends on stored state.
   */
  adjustBalance(params: unknown): Promise<WalletEntryView> {
    return adjustBalance(this.wallet, params)
  }

  /**
   * Create a budget, or REPLACE the one with the given `id`: what the call leaves out is cleared, not kept (a cap becomes no cap, `features`
   * every feature, `expiresAt` and `anchorAt` are cleared, `policy` and `softThresholds` return to the module's defaults), so read the budget
   * first and send every member to keep. Budget ids are one namespace across tenants: an id another tenant holds is refused, which tells the
   * caller it exists, so leave `id` out on create. The answer is the stored budget with the status of its current window; the status is `null`
   * when the window could not be read in time, which does not undo the write.
   *
   * @param params An `UpsertBudgetParams`, checked in form; the service judges the ranges. Its `managedBy` comes from the host's verified server context, never from a request body; a call that names none skips the manager check.
   * @returns The stored budget.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` (also for a value out of range, with no limit, or an id another tenant holds, naming the argument; a host store whose own `upsert` throws the refusal of a foreign id cannot mark it and still answers `AI_TOKENS_INVALID_CONFIG`; one that answers the other tenant's row is refused by the service as `AI_TOKENS_INVALID_QUERY`).
   */
  upsertBudget(params: unknown): Promise<BudgetActionView> {
    return upsertBudget(this.budget, params)
  }

  /**
   * Remove a budget. An id the tenant does not have, another tenant's included, removes nothing and records no audit event.
   *
   * @param params A `RemoveBudgetParams`. Its `managedBy` comes from the host's verified server context, never from a request body; a call that names none skips the manager check.
   * @returns The id and whether a budget was removed.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_BUDGET_MANAGED` (403, a budget another manager holds) or `AI_TOKENS_NOT_SUPPORTED` (a `managedBy` on a store without `removeManaged`).
   */
  removeBudget(params: unknown): Promise<{ readonly budgetId: string; readonly removed: boolean }> {
    return removeBudget(this.budget, params)
  }

  /**
   * Force a fresh window now or at `newWindowStart` (not later than now) and re-anchor the budget. The new cycle starts at that date and the
   * answer's `status` is the window containing now, whose spend normally starts again from zero (a past date too); it is kept only when that
   * window starts at the same instant as one already on record. A store with `rotate` makes it one write that changes only the anchor, so a
   * save or a removal that overlaps it is never undone. A store without it makes two (the budget with its new anchor, then the zeroing of the window that starts at `newWindowStart`); a call that failed between them has put the new cycle in force and recorded no audit event: repeat it with the same `newWindowStart`, or read `anchorAt` back when none was given, which also zeroes what was
   * spent in that window since, and there the write is of the row the call read, so one that overlaps a removal or a save can bring back the removed
   * budget or the old limits.
   *
   * @param params A `RotateBudgetWindowParams`. Its `managedBy` comes from the host's verified server context, never from a request body; a call that names none skips the manager check.
   * @returns The re-anchored budget with the status of its new window.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` (a `newWindowStart` later than now, or an unknown budget, which names `budgetId`).
   */
  rotateBudgetWindow(params: unknown): Promise<BudgetActionView> {
    return rotateBudgetWindow(this.budget, params)
  }

  /**
   * Save a price version. The provider, model, operation and service tier are the tariff key; no parameter edits a stored row, so every call
   * is a new version that takes effect at `effectiveFrom` (now when absent; a past date is refused) and ends the version in force there. A
   * version dated on or before one that is still scheduled is refused unless `replaceScheduled` is `true`, which ends the scheduled ones where they
   * began. A base rate you leave out is 0, not kept from the version in force, so send every rate to keep; `unitRates` and `tierThresholdTokens` left out are not kept either; the two tier rates left out are stored as `null` and bill the base rate, and a tier rate without `tierThresholdTokens` is refused. The change reaches every tenant, and
   * markup is global: no action sets it.
   *
   * @param params An `UpsertPriceParams`, checked in form; the service judges the ranges and the date.
   * @returns The stored version, `scheduled` when it starts after now.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` (also for a rate out of range, a model id that normalizes to nothing, a date in the past, or a scheduled price that is not replaced, naming the argument).
   */
  upsertPrice(params: unknown): Promise<PriceView> {
    return upsertPrice(this.price, params)
  }
}
