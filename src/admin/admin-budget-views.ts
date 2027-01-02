/**
 * @fileoverview The view of a budget and the status of its current window, and the way a budget's keyset position is written into a cursor
 * and read back out of it. The window is the one enforcement would use now, worked out from the budget and the clock; a read never moves it.
 * @layer admin
 */

import { buildStatus, resetsAtFor, windowStartFor } from '@bymax-one/nest-ai-tokens'
import type {
  Budget,
  BudgetListCursor,
  BudgetStatus,
  BudgetWindowKind,
  BudgetWindowSpend
} from '@bymax-one/nest-ai-tokens'
import { invalidCursor } from './admin-cursor'
import { isStorableInstant } from './admin-validation'
import { creditsText, nanoUsdText } from './admin-money'
import type { CreditFormat } from './admin-reads-common'
import type { BudgetView } from './admin-views.types'

/** What a window that has no row yet has spent. */
const NO_SPEND: BudgetWindowSpend = { spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 }

function iso(value: Date | undefined): string | null {
  return value === undefined ? null : value.toISOString()
}

function credits(nanoUsd: bigint, format: CreditFormat | undefined): string | null {
  return format === undefined ? null : creditsText(nanoUsd, format.rate, format.decimals)
}

function windowOf(window: BudgetWindowKind): BudgetWindowKind {
  return typeof window === 'string' ? window : { customSeconds: window.customSeconds }
}

/**
 * The start of the window a budget is in at `at`, which is the row a read of its spend asks for.
 *
 * @param budget The budget.
 * @param at The instant.
 * @returns The start of the window.
 */
export function currentWindowStart(budget: Budget, at: Date): Date {
  return windowStartFor(budget, at)
}

/**
 * The status of a budget's window, as the guard works it out.
 *
 * @param budget The budget.
 * @param windowStart The start of the window, from {@link currentWindowStart}.
 * @param spend What the store holds for the window, or `null` when it has no row yet.
 * @returns The status.
 */
function statusOf(
  budget: Budget,
  windowStart: Date,
  spend: BudgetWindowSpend | null
): BudgetStatus {
  return buildStatus(budget, windowStart, resetsAtFor(budget, windowStart), spend ?? NO_SPEND)
}

/**
 * The view of a budget with the status of the window it is in at `at`.
 *
 * @param budget What the store returned.
 * @param windowStart The start of its current window.
 * @param spend What the store holds for that window, or `null` when it has no row yet; a window with no row has spent nothing.
 * @param format The credit figures, or `undefined` while wallets are off.
 * @returns The view.
 */
export function budgetView(
  budget: Budget,
  windowStart: Date,
  spend: BudgetWindowSpend | null,
  format: CreditFormat | undefined
): BudgetView {
  const status = statusOf(budget, windowStart, spend)
  const { limit } = status
  return {
    id: budget.id,
    scope: { type: budget.scope.type, id: budget.scope.id },
    features: [...(budget.features ?? [])],
    limit: {
      nanoUsd: limit.nanoUsd === undefined ? null : nanoUsdText(limit.nanoUsd),
      credits: limit.nanoUsd === undefined ? null : credits(limit.nanoUsd, format),
      tokens: limit.tokens ?? null,
      count: limit.count ?? null
    },
    window: windowOf(budget.window),
    anchorAt: iso(budget.anchorAt),
    expiresAt: iso(budget.expiresAt),
    softThresholds: [...budget.softThresholds],
    policy: status.policy,
    ...(budget.managedBy === undefined ? {} : { managedBy: budget.managedBy }),
    createdAt: budget.createdAt.toISOString(),
    status: {
      windowStart: status.windowStart.toISOString(),
      resetsAt: iso(status.resetsAt ?? undefined),
      spent: {
        nanoUsd: nanoUsdText(status.spent.nanoUsd),
        credits: credits(status.spent.nanoUsd, format),
        tokens: status.spent.tokens,
        count: status.spent.count
      },
      usedFraction: status.usedFraction,
      crossedThresholds: budget.softThresholds
        .filter((threshold) => threshold <= status.usedFraction)
        .sort((a, b) => a - b)
    }
  }
}

/**
 * The position of a budget in the order `(createdAt, id)`, as the values of a cursor.
 *
 * @param budget The last budget of a page.
 * @returns Two strings.
 */
export function budgetPosition(budget: Budget): string[] {
  return [budget.createdAt.toISOString(), budget.id]
}

/**
 * The position a cursor of a budget listing holds.
 *
 * @param position The values of a decoded cursor.
 * @returns The key to resume after.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `cursor` when it does not hold what {@link budgetPosition} writes.
 */
export function budgetAfter(position: readonly string[]): BudgetListCursor {
  if (position.length !== 2) throw invalidCursor()
  const [createdAt, id] = position as [string, string]
  const at = new Date(createdAt)
  if (!isStorableInstant(at.getTime()) || at.toISOString() !== createdAt) throw invalidCursor()
  return { createdAt: at, id }
}
