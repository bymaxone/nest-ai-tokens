/**
 * @fileoverview The options an admin-plane method takes besides its subject. `actor` is TRUSTED INPUT of the same kind as
 * `scopeResolver`: the host reads it from its verified auth context (JWT claims, a validated session), never from a client-supplied
 * body or query.
 * @layer server
 */

/** Who performed an admin-plane call, for the `ai_tokens.audit` event that records it. */
export interface AdminCallOptions {
  /**
   * The operator behind the call: 1 to 256 characters, no control character, no line or paragraph separator, no text-direction control, well-formed UTF-16. It reaches the audit event and
   * nothing else: no ledger row, wallet entry, budget row, price row, log line or metric label holds it, and the idempotency of a
   * write ignores it, so a replay with another actor is still a replay. Absent from the event when not given.
   */
  actor?: string
}

/** The options of a budget removal or rotation. */
export interface BudgetCallOptions extends AdminCallOptions {
  /**
   * The manager the caller acts as: 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. A budget whose manager is another is
   * refused with `AI_TOKENS_BUDGET_MANAGED` and left as it is. Take it from the host's verified auth context, never from a request body or
   * a query. A call that names none skips the check, so a host that exposes a plane to callers must always pass the manager of that plane.
   */
  managedBy?: string
}

/**
 * The function behind `BYMAX_AI_TOKENS_ADMIN_AUDIT`: it records one audit event for an admin read that leaves the process.
 *
 * @param action The admin action performed.
 * @param details The context of the action; never prompt or response text.
 * @param options The `AdminCallOptions` the caller passed, or `undefined`.
 * @returns Once the event was handed over; a failure of the delivery does not reject it, a bad `options.actor` or a name the options do not take does.
 */
export type AiTokensAdminAudit = (
  action: string,
  details: Record<string, unknown>,
  options?: unknown
) => Promise<void>
