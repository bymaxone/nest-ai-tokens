/**
 * @fileoverview The part of a budget the audit trail names: the owner of its spend, the features it counts, its limits, its window, its
 * anchor and expiry, what it does at the limit and when it alerts. Amounts and token limits are decimal strings and instants are ISO
 * strings. A row a custom store leaves optional fields out of (a limit, the feature list, an anchor, an expiry) or a threshold list is named with what it has; a row without a `scope` or a `window` is not tolerated.
 * @layer server
 */

import type { Budget } from '../../shared'

/**
 * An instant as the audit names it.
 *
 * @param value The instant a store gave, or nothing.
 * @returns The ISO string, or `null` for a missing or invalid date.
 */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null
}

/** A limit as a decimal string, or `null` when the budget does not have it. */
function decimalOrNull(value: bigint | number | null | undefined): string | null {
  return value === null || value === undefined ? null : String(value)
}

/**
 * What a budget is, as the audit event of a save or a removal names it.
 *
 * @param budget The budget as stored, or as it was before a save replaced it.
 * @returns `scope`, `features` (`null` for all, which an empty list means too), `limit` (`amountNanoUsd` and `tokens` as decimal strings, `count` as a number, each
 * `null` when the budget does not limit it), `window`, `anchorAt` and `expiresAt` (ISO or `null`), `policy` and `softThresholds`.
 */
export function budgetAuditFields(budget: Budget): Record<string, unknown> {
  const { window } = budget
  return {
    scope: { type: budget.scope.type, id: budget.scope.id },
    features:
      Array.isArray(budget.features) && budget.features.length > 0 ? [...budget.features] : null,
    limit: {
      amountNanoUsd: decimalOrNull(budget.limitNanoUsd),
      tokens: decimalOrNull(budget.limitTokens),
      count: budget.limitCount ?? null
    },
    window: typeof window === 'string' ? window : { customSeconds: window.customSeconds },
    anchorAt: isoOrNull(budget.anchorAt),
    expiresAt: isoOrNull(budget.expiresAt),
    policy: budget.policy,
    softThresholds: Array.isArray(budget.softThresholds) ? [...budget.softThresholds] : [],
    ...(budget.managedBy === undefined ? {} : { managedBy: budget.managedBy })
  }
}
