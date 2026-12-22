/**
 * @fileoverview The hold-side helpers of `MeteringService`: the pending row a hold appends, the {@link Hold}
 * view of a row, the owner check that loads a hold's record, and the answer for a hold that is no longer
 * pending. Each takes the collaborators it reads, so the service keeps only the orchestration.
 * @layer server
 */

import type { NormalizedUsage, UsageRecord } from '../../shared'
import { AiTokensException } from '../errors'
import type { Hold, MeteringContext } from '../interfaces'
import { defined } from '../utils/defined'
import { suppliedDetails } from '../utils/detail-text'
import {
  assertObject,
  assertPayer,
  assertRecordContextTexts,
  assertRecordPreset,
  assertScopeType
} from '../utils/argument-guards'
import { checkUsageCounts } from './hold-support'
import type { resolveHoldEstimate } from './hold-support'
import type { LedgerAppendInput } from './ledger.service'
import type { MeteringServiceOptions, RecordInput } from './metering-inputs'
import { baseColumns } from './record-columns'

/** A resolved holds block used when the caller omits one (record-only setups never hold). */
const DEFAULT_HOLDS = { ttlSeconds: 3_600, reaperIntervalSeconds: 300 }

/** The hold lifetime in seconds under the configured holds block. */
function holdTtlSeconds(holds: MeteringServiceOptions['holds']): number {
  return (holds ?? DEFAULT_HOLDS).ttlSeconds
}

/** The `pending` ledger row a hold reserves. */
export function pendingHoldInput(
  context: MeteringContext,
  resolved: Awaited<ReturnType<typeof resolveHoldEstimate>>,
  billedEstimate: bigint,
  markupMultiplier: number,
  occurredAt: Date,
  isSystemCost: boolean
): LedgerAppendInput {
  return {
    ...baseColumns(resolved, context, resolved.serviceTier),
    ...resolved.tokenCounts,
    ...(context.extraUnits !== undefined && Object.keys(context.extraUnits).length > 0
      ? { extraUnits: context.extraUnits }
      : {}),
    priceVersionId: null,
    rawCostNanoUsd: resolved.rawEstimateNanoUsd,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: billedEstimate,
    markupMultiplier,
    currency: 'USD',
    priceMissing: false,
    status: 'pending',
    isSystemCost,
    ...defined({ systemCostCategory: context.systemCostCategory }),
    enforced: !isSystemCost,
    occurredAt
  }
}

/** Build the {@link Hold} view of a pending (or replayed) ledger record. */
export function holdView(record: UsageRecord, holds: MeteringServiceOptions['holds']): Hold {
  const ttlSeconds = holdTtlSeconds(holds)
  return {
    id: record.id,
    tenantId: record.tenantId,
    scope: record.scope,
    estimatedTokens: record.totalTokens,
    estimatedCostNanoUsd: record.billedCostNanoUsd,
    expiresAt: new Date(record.createdAt.getTime() + ttlSeconds * 1_000)
  }
}

/** Dispatch a non-pending hold record: posted → idempotent return; released → expired/settled. */
export function settledOrConflict(
  record: UsageRecord,
  holds: MeteringServiceOptions['holds'],
  now: () => Date
): UsageRecord {
  if (record.status === 'posted') return record
  if (record.status === 'released') {
    const ttlSeconds = holdTtlSeconds(holds)
    const expiredAt = record.createdAt.getTime() + ttlSeconds * 1_000
    if (now().getTime() >= expiredAt) {
      throw new AiTokensException(
        'AI_TOKENS_HOLD_EXPIRED',
        undefined,
        suppliedDetails({ holdId: record.id })
      )
    }
  }
  throw new AiTokensException(
    'AI_TOKENS_HOLD_ALREADY_SETTLED',
    undefined,
    suppliedDetails({ holdId: record.id })
  )
}

/** The usage a capture rates: the actuals under the identity the hold was placed with, and the units it bills. */
export function captureRating(
  normalized: NormalizedUsage,
  record: UsageRecord
): { ratedUnits: Record<string, number>; usageForRating: NormalizedUsage } {
  const ratedUnits: Record<string, number> = { ...normalized.serverToolUse, ...record.extraUnits }
  const usageForRating = checkUsageCounts({
    ...normalized,
    provider: record.provider,
    model: record.model,
    operation: record.operation,
    serviceTier: record.serviceTier,
    serverToolUse: ratedUnits
  })
  return { ratedUnits, usageForRating }
}

/** The context a post-hoc `meter()` call is checked against, before the metered function runs. */
export function assertMeterContext(context: MeteringContext): void {
  assertObject('context', context)
  assertPayer(context)
  assertRecordContextTexts(context)
  if (context.preset !== undefined) assertRecordPreset('context.preset', context.preset)
  assertScopeType('context.scope', context.scope.type)
}

/** The enforcing `record()` input a `meter()` call without an estimate settles with. */
export function postHocInput(context: MeteringContext, usage: unknown): RecordInput {
  return { usage, ...defined({ preset: context.preset }), context: { ...context, enforce: true } }
}
