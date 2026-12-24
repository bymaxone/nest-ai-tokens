/**
 * @fileoverview The parameter types of the admin actions. The actions take `unknown` and check every member, so these describe what a
 * caller should pass; they are not a guarantee about what arrives.
 * @layer admin
 */

import type { BudgetPolicy, BudgetWindowKind, MeteringScope } from '@bymax-one/nest-ai-tokens'
import type { AdminOwner } from '../admin-views.types'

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

/** The caps of a budget: at least one, and `0` blocks everything. */
export interface BudgetLimitParams {
  /** Whole nano-USD as a decimal string, from 0. */
  readonly nanoUsd?: string
  /** A whole number of tokens, from 0. */
  readonly tokens?: number
  /** A whole number of operations, from 0. */
  readonly count?: number
}

/** The parameters of `upsertBudget`. */
export interface UpsertBudgetParams {
  readonly tenantId: string
  /** The budget to change; absent creates one. */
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
}

/** The parameters of `removeBudget`. */
export interface RemoveBudgetParams {
  readonly tenantId: string
  readonly budgetId: string
  readonly actor: string
}

/** The parameters of `rotateBudgetWindow`. */
export interface RotateBudgetWindowParams extends RemoveBudgetParams {
  /** The new window start; absent means now. */
  readonly newWindowStart?: Date
}
