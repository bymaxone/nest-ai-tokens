/**
 * @fileoverview The catalog of the operational log events the library writes: the closed `AI_TOKENS_*` code of each, the level it is
 * written at, and the optional stable text tag kept at the start of `message`, so a text search on the tag
 * finds the line. The README "Log events" table lists exactly these codes, and a spec holds the two in step.
 * @layer server
 */

/** One entry of the catalog. */
export interface LogEventDef {
  /** The closed code of the event. */
  readonly event: string
  /** The level the event is written at. */
  readonly level: 'warn' | 'error'
  /** The optional stable text tag, kept at the start of `message` for text search, or `undefined` when the event has none. */
  readonly tag?: string
}

/**
 * Every operational log event, by name. `redisClientError` is written by the `./redis` subpath with the same literals, since an entry
 * point cannot import this catalog; a spec holds the two equal.
 */
export const LOG_EVENTS = {
  redisClientError: {
    event: 'AI_TOKENS_REDIS_COUNTER_CLIENT_ERROR',
    level: 'warn',
    tag: 'ai_tokens.redis_counter.client_error'
  },
  orphanClaimLateAppend: {
    event: 'AI_TOKENS_ORPHAN_CLAIM_LATE_APPEND',
    level: 'warn',
    tag: 'ai_tokens.orphan_claim.late_append'
  },
  telemetrySinkFailed: {
    event: 'AI_TOKENS_TELEMETRY_SINK_FAILED',
    level: 'warn',
    tag: 'ai_tokens.telemetry.sink_failed'
  },
  holdReleaseFailed: {
    event: 'AI_TOKENS_HOLD_RELEASE_FAILED',
    level: 'warn',
    tag: 'ai_tokens.hold.release_failed'
  },
  reaperScanFailed: {
    event: 'AI_TOKENS_REAPER_SCAN_FAILED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.scan_failed'
  },
  reaperSettlementFailed: {
    event: 'AI_TOKENS_REAPER_SETTLEMENT_FAILED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.settlement_sweep_failed'
  },
  reaperOrphanInactive: {
    event: 'AI_TOKENS_REAPER_ORPHAN_INACTIVE',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.orphan_debit_sweep_inactive'
  },
  reaperTickSkipped: {
    event: 'AI_TOKENS_REAPER_TICK_SKIPPED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.tick_skipped'
  },
  reaperTickStalled: {
    event: 'AI_TOKENS_REAPER_TICK_STALLED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.tick_stalled'
  },
  reaperSweepBlocked: {
    event: 'AI_TOKENS_REAPER_SWEEP_BLOCKED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.sweep_blocked'
  },
  reaperSweepFailed: {
    event: 'AI_TOKENS_REAPER_SWEEP_FAILED',
    level: 'warn',
    tag: 'ai_tokens.hold_reaper.sweep_failed'
  },
  reaperHoldFailed: { event: 'AI_TOKENS_REAPER_HOLD_FAILED', level: 'warn' },
  budgetSweepScanFailed: {
    event: 'AI_TOKENS_BUDGET_SWEEP_SCAN_FAILED',
    level: 'warn',
    tag: 'ai_tokens.budget_reference_sweep.scan_failed'
  },
  budgetSweepPruneSkipped: {
    event: 'AI_TOKENS_BUDGET_SWEEP_PRUNE_SKIPPED',
    level: 'warn',
    tag: 'ai_tokens.budget_reference_sweep.prune_skipped'
  },
  budgetSweepSettleFailed: {
    event: 'AI_TOKENS_BUDGET_SWEEP_SETTLE_FAILED',
    level: 'warn',
    tag: 'ai_tokens.budget_reference_sweep.settle_failed'
  },
  orphanSweepScanFailed: {
    event: 'AI_TOKENS_ORPHAN_SWEEP_SCAN_FAILED',
    level: 'warn',
    tag: 'ai_tokens.orphan_debit_sweep.scan_failed'
  },
  orphanSweepSettleFailed: {
    event: 'AI_TOKENS_ORPHAN_SWEEP_SETTLE_FAILED',
    level: 'warn',
    tag: 'ai_tokens.orphan_debit_sweep.settle_failed'
  },
  settleFailed: { event: 'AI_TOKENS_SETTLE_FAILED', level: 'warn', tag: 'ai_tokens.settle.failed' },
  onThrottleFailed: {
    event: 'AI_TOKENS_ON_THROTTLE_FAILED',
    level: 'warn',
    tag: 'ai_tokens.budget.on_throttle_failed'
  },
  emitterListenerFailed: { event: 'AI_TOKENS_EMITTER_LISTENER_FAILED', level: 'error' },
  sinkDeliveryFailed: { event: 'AI_TOKENS_SINK_DELIVERY_FAILED', level: 'error' },
  sinkDeliveryTimedOut: { event: 'AI_TOKENS_SINK_DELIVERY_TIMED_OUT', level: 'warn' },
  rollbackHoldRefundFailed: { event: 'AI_TOKENS_ROLLBACK_HOLD_REFUND_FAILED', level: 'warn' },
  rollbackBudgetReleaseFailed: { event: 'AI_TOKENS_ROLLBACK_BUDGET_RELEASE_FAILED', level: 'warn' },
  reversalRefundFailed: { event: 'AI_TOKENS_REVERSAL_REFUND_FAILED', level: 'warn' },
  reversalBudgetReleaseFailed: { event: 'AI_TOKENS_REVERSAL_BUDGET_RELEASE_FAILED', level: 'warn' },
  withdrawRefundFailed: { event: 'AI_TOKENS_WITHDRAW_REFUND_FAILED', level: 'warn' },
  withdrawBudgetReleaseFailed: { event: 'AI_TOKENS_WITHDRAW_BUDGET_RELEASE_FAILED', level: 'warn' },
  owedClearFailed: { event: 'AI_TOKENS_OWED_CLEAR_FAILED', level: 'warn' },
  reversalLegFailed: { event: 'AI_TOKENS_REVERSAL_LEG_FAILED', level: 'warn' },
  budgetCounterResetFailed: { event: 'AI_TOKENS_BUDGET_COUNTER_RESET_FAILED', level: 'warn' },
  adminBudgetStatusUnavailable: {
    event: 'AI_TOKENS_ADMIN_BUDGET_STATUS_UNAVAILABLE',
    level: 'warn'
  },
  adminPriceStateUnavailable: {
    event: 'AI_TOKENS_ADMIN_PRICE_STATE_UNAVAILABLE',
    level: 'warn'
  },
  budgetStoreUnavailable: { event: 'AI_TOKENS_BUDGET_STORE_UNAVAILABLE', level: 'warn' },
  throttleNoCallback: { event: 'AI_TOKENS_THROTTLE_NO_CALLBACK', level: 'warn' },
  budgetCounterAdjustFailed: { event: 'AI_TOKENS_BUDGET_COUNTER_ADJUST_FAILED', level: 'warn' },
  budgetCounterOverflow: { event: 'AI_TOKENS_BUDGET_COUNTER_OVERFLOW', level: 'warn' },
  budgetCounterFallback: { event: 'AI_TOKENS_BUDGET_COUNTER_FALLBACK', level: 'warn' },
  budgetCounterRollbackFailed: { event: 'AI_TOKENS_BUDGET_COUNTER_ROLLBACK_FAILED', level: 'warn' },
  contentSidecarFailed: { event: 'AI_TOKENS_CONTENT_SIDECAR_FAILED', level: 'error' },
  releaseCapturedHold: { event: 'AI_TOKENS_RELEASE_CAPTURED_HOLD', level: 'warn' }
} as const satisfies Record<string, LogEventDef>

/** The name of an event in the catalog. */
export type LogEventName = keyof typeof LOG_EVENTS
