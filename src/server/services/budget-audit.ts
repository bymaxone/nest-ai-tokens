/**
 * @fileoverview The part of a budget the audit trail names: the owner of its spend, its limits, its window, what it does at the limit
 * and when it alerts. Amounts and token limits are decimal strings; no feature list, anchor or expiry is named.
 * @layer server
 */

import type { Budget } from '../../shared'

/**
 * What a budget is, as the audit event of a save or a removal names it.
 *
 * @param budget The budget as stored, or as it was before a save replaced it.
 * @returns `scope`, `limit` (`amountNanoUsd` and `tokens` as decimal strings, `count` as a number, each `null` when the budget does
 * not limit it), `window`, `policy` and `softThresholds`.
 */
export function budgetAuditFields(budget: Budget): Record<string, unknown> {
  const { window } = budget
  return {
    scope: { type: budget.scope.type, id: budget.scope.id },
    limit: {
      amountNanoUsd: budget.limitNanoUsd === undefined ? null : budget.limitNanoUsd.toString(),
      tokens: budget.limitTokens === undefined ? null : String(budget.limitTokens),
      count: budget.limitCount ?? null
    },
    window: typeof window === 'string' ? window : { customSeconds: window.customSeconds },
    policy: budget.policy,
    softThresholds: [...budget.softThresholds]
  }
}
