/**
 * @fileoverview The parameter types of the admin actions. The actions take `unknown` and check every member, so these describe what a
 * caller should pass; they are not a guarantee about what arrives.
 * @layer admin
 */

import type {
  AiOperation,
  BudgetPolicy,
  BudgetWindowKind,
  MeteringScope,
  ProviderId,
  ServiceTier
} from '@bymax-one/nest-ai-tokens'
import type { AdminOwner } from '../admin-views.types'
import type { PRICE_RATE_FIELDS } from './admin-actions-price'

/**
 * An amount of money, given as exactly one of two decimal strings: `nanoUsd` (whole nano-USD) or `credits` (converted with the wallet's
 * credit rate). A number is refused, since a float cannot hold a money value.
 */
export type MoneyInput =
  | { readonly nanoUsd: string; readonly credits?: never }
  | { readonly credits: string; readonly nanoUsd?: never }

/** What every wallet action takes. */
interface WalletActionParams {
  /** The tenant the wallet belongs to. */
  readonly tenantId: string
  /** The wallet owner; a `key` owner has no wallet. */
  readonly owner: AdminOwner
  /** Why the wallet changed, 1 to 500 characters once trimmed. The wallet's owner can see it. */
  readonly reason: string
  /** The key that makes a retry return the stored entry instead of writing again. */
  readonly idempotencyKey: string
  /** Who did it: read it from the verified session of the caller, never from a request body. */
  readonly actor: string
}

/** The parameters of `grantCredits`. */
export interface GrantCreditsParams extends WalletActionParams {
  /** A positive amount. */
  readonly amount: MoneyInput
  /** The order the grants of the wallet are spent in; a lower number is spent first. A 32-bit integer. */
  readonly priority?: number
  /** When the grant starts to count. Default: now. */
  readonly effectiveAt?: Date
  /** When the grant stops counting: after now, and after `effectiveAt` when that is given. */
  readonly expiresAt?: Date
}

/** The parameters of `adjustBalance`. */
export interface AdjustBalanceParams extends WalletActionParams {
  /** A signed amount other than zero: a negative one debits. */
  readonly amount: MoneyInput
}

/** The caps of a budget: at least one. Under policy `block`, `0` refuses every call that spends in that dimension; the other policies only signal. */
export interface BudgetLimitParams {
  /**
   * An amount from 0, written in nano-USD or in credits as {@link MoneyInput} says. Credits convert at the rate of the wallets, so a cap in
   * credits is refused while wallets are off.
   */
  readonly amount?: MoneyInput
  /** A whole number of tokens, from 0. */
  readonly tokens?: number
  /** A whole number of operations, from 0 to 2147483647 (the column is a 32-bit integer). */
  readonly count?: number
}

/** The parameters of `upsertBudget`. */
export interface UpsertBudgetParams {
  readonly tenantId: string
  /**
   * The budget to REPLACE; absent creates one. A save with an `id` is a replacement, not a merge: a cap you leave out becomes no cap, `features`
   * becomes every feature, `expiresAt` and `anchorAt` are cleared (including the anchor a rotation set, so the current window can change), and
   * `policy` and `softThresholds` go back to the module's defaults. Read the budget first and send every member you want to keep. Budget ids
   * are one namespace across tenants, so an id another tenant holds is refused, which tells the caller it exists: leave `id` out on create.
   */
  readonly id?: string
  readonly scope: MeteringScope
  /** Empty or absent means every feature. */
  readonly features?: readonly string[]
  readonly limit: BudgetLimitParams
  readonly window: BudgetWindowKind
  readonly anchorAt?: Date
  readonly expiresAt?: Date
  /** Fractions in (0, 1]; absent takes the module's. */
  readonly softThresholds?: readonly number[]
  /** Absent takes the module's default. */
  readonly policy?: BudgetPolicy
  /** Who did it: read it from the verified session of the caller, never from a request body. */
  readonly actor: string
  /**
   * The manager the caller acts as. A save that names one takes a budget with no manager over, and a later save that names none keeps it: 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. Read it from the host's verified
   * server context, never from a request body or a query, as the `actor` is. A budget whose manager is another is refused with
   * `AI_TOKENS_BUDGET_MANAGED` and left as it is. Absent, the call skips the check, so a host that exposes a plane to callers must always
   * pass the manager of that plane.
   */
  readonly managedBy?: string
}

/** The parameters of `removeBudget`. */
export interface RemoveBudgetParams {
  readonly tenantId: string
  readonly budgetId: string
  readonly actor: string
  /**
   * The manager the caller acts as: 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. Read it from the host's verified
   * server context, never from a request body or a query, as the `actor` is. A budget whose manager is another is refused with
   * `AI_TOKENS_BUDGET_MANAGED` and left as it is. Absent, the call skips the check, so a host that exposes a plane to callers must always
   * pass the manager of that plane.
   */
  readonly managedBy?: string
}

/** The parameters of `rotateBudgetWindow`. */
export interface RotateBudgetWindowParams extends RemoveBudgetParams {
  /**
   * The new window start; absent means now. A date later than now is refused. A rotation starts a new cycle from that date, so the spend of the current window
   * normally starts again from zero, a past date too; it is kept only when that window starts at the same instant as one already on record.
   */
  readonly newWindowStart?: Date
}

/** The rates of a price version, each a whole number of nano-USD per million tokens. Derived from the list the action accepts. */
export type PriceRateField = (typeof PRICE_RATE_FIELDS)[number]

/** The parameters of `upsertPrice`. */
export interface UpsertPriceParams {
  /** With `model`, `operation` and `serviceTier`, the tariff key; no parameter edits a stored row. */
  readonly provider: ProviderId
  readonly model: string
  /** Every operation but `responses`, which `chat` prices: a price saved under `responses` would never bill, so it is refused. */
  readonly operation: Exclude<AiOperation, 'responses'>
  /** Default `standard`. */
  readonly serviceTier?: ServiceTier
  /**
   * At least one base (non-tier) rate, each `^[0-9]{1,30}$`; an explicit `'0'` is a rate. A base rate left out is 0, not kept from the version
   * in force, so send every rate to keep; `unitRates` and `tierThresholdTokens` left out are not kept either. The two tier rates are different: left
   * out they are stored as `null` and the view answers `null`, and a call above the threshold then bills the base rate. A tier rate sent without
   * `tierThresholdTokens` is refused, since it could never apply.
   */
  readonly rates: Readonly<Partial<Record<PriceRateField, string>>>
  /** Non-token line items in nano-USD per unit, by the exact key the normalizer emits; each value `^[0-9]{1,30}$`. */
  readonly unitRates?: Readonly<Record<string, string>>
  /** When total input passes this, the tier rates replace the base input and output rates for the whole call. A whole number, 0 to 2147483647. */
  readonly tierThresholdTokens?: number
  /** When the version takes effect. Default now; a date in the past is refused. */
  readonly effectiveFrom?: Date
  /** Why the price changed, 1 to 500 characters once trimmed. It reaches the audit event only. */
  readonly reason: string
  /** Who did it: read it from the verified session of the caller, never from a request body. */
  readonly actor: string
  /** Let a version dated on or before a scheduled one end it. A boolean; default `false`, which refuses such a call. */
  readonly replaceScheduled?: boolean
}
