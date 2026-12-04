/**
 * @fileoverview Whole-value pins for the `as const` tables that shipped code reads. Stryker does not mutate anything
 * under an `as` expression, so a changed, removed or reordered entry of these tables is invisible to the mutation score;
 * each case compares the whole table with its literal, so any edit to an entry fails here.
 * @layer server
 */

import { USAGE_COLUMNS } from './prisma/adapter-sql-usage-values'
import { PRICE_COLUMNS } from './prisma/adapter-sql'
import { BUDGET_COLUMNS } from './prisma/budget-rows'
import { DEFAULT_AI_TOKENS_OPTIONS } from './server/config/default-options.constants'
import { COUNTER_DIMENSIONS } from './server/services/budget.keys'
import { LOG_EVENTS } from './server/utils/log-events'
import { ROLE_FIELDS } from './server/utils/payload-fields'
import { AI_TOKENS_ERROR_CODES } from './shared/constants/error-codes.constants'

describe('as-const tables read by shipped code', () => {
  /** The column order of a usage insert; the value fragments line up with it by position. */
  it('pins every entry of USAGE_COLUMNS', () => {
    expect(USAGE_COLUMNS).toStrictEqual([
      'id',
      'tenantId',
      'scopeType',
      'scopeId',
      'beneficiaryType',
      'beneficiaryId',
      'requestedBy',
      'provider',
      'model',
      'requestedModel',
      'operation',
      'serviceTier',
      'feature',
      'tags',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWrite5mTokens',
      'cacheWrite1hTokens',
      'reasoningTokens',
      'audioInTokens',
      'audioOutTokens',
      'imageInTokens',
      'imageOutTokens',
      'totalTokens',
      'extraUnits',
      'priceVersionId',
      'rawCostNanoUsd',
      'surchargeNanoUsd',
      'billedCostNanoUsd',
      'markupMultiplier',
      'currency',
      'priceMissing',
      'status',
      'reversedByRecordId',
      'reversesRecordId',
      'idempotencyKey',
      'payloadHash',
      'correlationId',
      'requestId',
      'isSystemCost',
      'systemCostCategory',
      'enforced',
      'prevHash',
      'hash',
      'occurredAt',
      'createdAt',
      'updatedAt'
    ])
  })

  /** The column order of a price insert; the value fragments line up with it by position. */
  it('pins every entry of PRICE_COLUMNS', () => {
    expect(PRICE_COLUMNS).toStrictEqual([
      'id',
      'provider',
      'model',
      'operation',
      'serviceTier',
      'inputNanoUsdPerMillion',
      'outputNanoUsdPerMillion',
      'cacheReadNanoUsdPerMillion',
      'cacheWrite5mNanoUsdPerMillion',
      'cacheWrite1hNanoUsdPerMillion',
      'reasoningNanoUsdPerMillion',
      'audioInNanoUsdPerMillion',
      'audioOutNanoUsdPerMillion',
      'imageInNanoUsdPerMillion',
      'imageOutNanoUsdPerMillion',
      'tierThresholdTokens',
      'tierInputNanoUsdPerMillion',
      'tierOutputNanoUsdPerMillion',
      'unitRates',
      'currency',
      'effectiveFrom',
      'effectiveTo',
      'source'
    ])
  })

  /** The column order of a budget insert; the value fragments line up with it by position. */
  it('pins every entry of BUDGET_COLUMNS', () => {
    expect(BUDGET_COLUMNS).toStrictEqual([
      'id',
      'tenantId',
      'scopeType',
      'scopeId',
      'features',
      'limitNanoUsd',
      'limitTokens',
      'limitCount',
      'window',
      'anchorAt',
      'expiresAt',
      'softThresholds',
      'policy',
      'createdAt',
      'updatedAt'
    ])
  })

  /** Every default the module resolves an omitted option to. */
  it('pins every entry of DEFAULT_AI_TOKENS_OPTIONS', () => {
    expect(DEFAULT_AI_TOKENS_OPTIONS).toStrictEqual({
      ratingMode: 'rate-table',
      currency: 'USD',
      markup: 1,
      pricing: {
        seedFromSnapshot: true,
        strict: true,
        cacheTtlMs: 300_000
      },
      wallets: {
        creditRateNanoUsd: 1_000_000_000n,
        overdraftNanoUsd: 0n,
        burnOrder: 'expiry'
      },
      budgets: {
        defaultPolicy: 'block',
        alertThresholds: [0.8, 1],
        failClosed: true
      },
      holds: {
        ttlSeconds: 3600,
        reaperIntervalSeconds: 300
      },
      settlement: {
        enabled: true,
        graceSeconds: 300,
        retentionSeconds: 604_800
      },
      ledger: {
        hashChain: false
      },
      events: {
        emitter: true
      },
      telemetry: {
        metrics: true
      },
      reporting: {
        maxExportRows: 1_000_000
      },
      content: {
        ttlSeconds: 604_800
      }
    })
  })

  /** The counter dimensions the budget keys are built for, in order. */
  it('pins every entry of COUNTER_DIMENSIONS', () => {
    expect(COUNTER_DIMENSIONS).toStrictEqual(['cost', 'tokens', 'count'])
  })

  /** The log events: the event name, the level and the tag each carries. */
  it('pins every entry of LOG_EVENTS', () => {
    expect(LOG_EVENTS).toStrictEqual({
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
      reaperHoldFailed: {
        event: 'AI_TOKENS_REAPER_HOLD_FAILED',
        level: 'warn'
      },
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
      settleFailed: {
        event: 'AI_TOKENS_SETTLE_FAILED',
        level: 'warn',
        tag: 'ai_tokens.settle.failed'
      },
      onThrottleFailed: {
        event: 'AI_TOKENS_ON_THROTTLE_FAILED',
        level: 'warn',
        tag: 'ai_tokens.budget.on_throttle_failed'
      },
      emitterListenerFailed: {
        event: 'AI_TOKENS_EMITTER_LISTENER_FAILED',
        level: 'error'
      },
      sinkDeliveryFailed: {
        event: 'AI_TOKENS_SINK_DELIVERY_FAILED',
        level: 'error'
      },
      sinkDeliveryTimedOut: {
        event: 'AI_TOKENS_SINK_DELIVERY_TIMED_OUT',
        level: 'warn'
      },
      rollbackHoldRefundFailed: {
        event: 'AI_TOKENS_ROLLBACK_HOLD_REFUND_FAILED',
        level: 'warn'
      },
      rollbackBudgetReleaseFailed: {
        event: 'AI_TOKENS_ROLLBACK_BUDGET_RELEASE_FAILED',
        level: 'warn'
      },
      reversalRefundFailed: {
        event: 'AI_TOKENS_REVERSAL_REFUND_FAILED',
        level: 'warn'
      },
      reversalBudgetReleaseFailed: {
        event: 'AI_TOKENS_REVERSAL_BUDGET_RELEASE_FAILED',
        level: 'warn'
      },
      withdrawRefundFailed: {
        event: 'AI_TOKENS_WITHDRAW_REFUND_FAILED',
        level: 'warn'
      },
      withdrawBudgetReleaseFailed: {
        event: 'AI_TOKENS_WITHDRAW_BUDGET_RELEASE_FAILED',
        level: 'warn'
      },
      owedClearFailed: {
        event: 'AI_TOKENS_OWED_CLEAR_FAILED',
        level: 'warn'
      },
      reversalLegFailed: {
        event: 'AI_TOKENS_REVERSAL_LEG_FAILED',
        level: 'warn'
      },
      budgetCounterResetFailed: {
        event: 'AI_TOKENS_BUDGET_COUNTER_RESET_FAILED',
        level: 'warn'
      },
      budgetStoreUnavailable: {
        event: 'AI_TOKENS_BUDGET_STORE_UNAVAILABLE',
        level: 'warn'
      },
      throttleNoCallback: {
        event: 'AI_TOKENS_THROTTLE_NO_CALLBACK',
        level: 'warn'
      },
      budgetCounterAdjustFailed: {
        event: 'AI_TOKENS_BUDGET_COUNTER_ADJUST_FAILED',
        level: 'warn'
      },
      budgetCounterOverflow: {
        event: 'AI_TOKENS_BUDGET_COUNTER_OVERFLOW',
        level: 'warn'
      },
      budgetCounterFallback: {
        event: 'AI_TOKENS_BUDGET_COUNTER_FALLBACK',
        level: 'warn'
      },
      budgetCounterRollbackFailed: {
        event: 'AI_TOKENS_BUDGET_COUNTER_ROLLBACK_FAILED',
        level: 'warn'
      },
      contentSidecarFailed: {
        event: 'AI_TOKENS_CONTENT_SIDECAR_FAILED',
        level: 'error'
      },
      releaseCapturedHold: {
        event: 'AI_TOKENS_RELEASE_CAPTURED_HOLD',
        level: 'warn'
      }
    })
  })

  /** The payload fields each role may carry. */
  it('pins every entry of ROLE_FIELDS', () => {
    expect(ROLE_FIELDS).toStrictEqual({
      identity: ['tenantId', 'idempotencyKey'],
      request: [
        'scope',
        'beneficiary',
        'requestedBy',
        'provider',
        'model',
        'requestedModel',
        'operation',
        'serviceTier',
        'feature',
        'tags',
        'inputTokens',
        'outputTokens',
        'cacheReadTokens',
        'cacheWrite5mTokens',
        'cacheWrite1hTokens',
        'reasoningTokens',
        'audioInTokens',
        'audioOutTokens',
        'imageInTokens',
        'imageOutTokens',
        'totalTokens',
        'extraUnits',
        'correlationId',
        'requestId',
        'isSystemCost',
        'systemCostCategory',
        'enforced',
        'reversesRecordId'
      ],
      derived: [
        'priceVersionId',
        'surchargeNanoUsd',
        'billedCostNanoUsd',
        'markupMultiplier',
        'currency',
        'priceMissing'
      ],
      'rated-cost': ['rawCostNanoUsd'],
      'occurred-at': ['occurredAt'],
      lifecycle: ['status', 'reversedByRecordId']
    })
  })

  /** The error code catalog; each key equals its value. */
  it('pins every entry of AI_TOKENS_ERROR_CODES', () => {
    expect(AI_TOKENS_ERROR_CODES).toStrictEqual({
      AI_TOKENS_NOT_CONFIGURED: 'AI_TOKENS_NOT_CONFIGURED',
      AI_TOKENS_INVALID_CONFIG: 'AI_TOKENS_INVALID_CONFIG',
      AI_TOKENS_UNKNOWN_PROVIDER: 'AI_TOKENS_UNKNOWN_PROVIDER',
      AI_TOKENS_USAGE_MALFORMED: 'AI_TOKENS_USAGE_MALFORMED',
      AI_TOKENS_PRICE_NOT_FOUND: 'AI_TOKENS_PRICE_NOT_FOUND',
      AI_TOKENS_FX_REQUIRED: 'AI_TOKENS_FX_REQUIRED',
      AI_TOKENS_BUDGET_EXCEEDED: 'AI_TOKENS_BUDGET_EXCEEDED',
      AI_TOKENS_QUOTA_EXCEEDED: 'AI_TOKENS_QUOTA_EXCEEDED',
      AI_TOKENS_INSUFFICIENT_CREDITS: 'AI_TOKENS_INSUFFICIENT_CREDITS',
      AI_TOKENS_HOLD_NOT_FOUND: 'AI_TOKENS_HOLD_NOT_FOUND',
      AI_TOKENS_HOLD_EXPIRED: 'AI_TOKENS_HOLD_EXPIRED',
      AI_TOKENS_HOLD_ALREADY_SETTLED: 'AI_TOKENS_HOLD_ALREADY_SETTLED',
      AI_TOKENS_IDEMPOTENCY_CONFLICT: 'AI_TOKENS_IDEMPOTENCY_CONFLICT',
      AI_TOKENS_STREAM_USAGE_MISSING: 'AI_TOKENS_STREAM_USAGE_MISSING',
      AI_TOKENS_STORE_ERROR: 'AI_TOKENS_STORE_ERROR',
      AI_TOKENS_STORE_UNAVAILABLE: 'AI_TOKENS_STORE_UNAVAILABLE'
    })
  })
})
