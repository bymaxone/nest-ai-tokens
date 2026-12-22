/**
 * @fileoverview Normalizing, rating and markup resolution for one metered call, as functions of explicit
 * dependencies so `MeteringService` keeps only the orchestration. The order of normalization, tier,
 * rating mode and units is part of the contract, and no step awaits a value it does not need.
 * @layer server
 */

import type {
  NormalizedUsage,
  ProviderPreset,
  RatingMode,
  ServiceTier,
  UsageNormalizer,
  UsageRecord
} from '../../shared'
import { AiTokensException } from '../errors'
import type { EstimateCostInput, RecordInput } from './metering-inputs'
import type { MeteringContext } from '../interfaces'
import { StreamUsageCollector } from '../streaming/stream-usage-collector'
import { ratedCost } from '../utils/rated-cost'
import {
  checkUsageCounts,
  isNormalizedUsage,
  normalizeCaptureUsage,
  unpricedUnits
} from './hold-support'
import type { MarkupResolver, ResolvedMarkup } from './markup.resolver'
import { assertRecordText } from '../utils/argument-guards'
import type { PricingService } from './pricing.service'
import type { RatingResult } from './record-replay'
import { requireReportedCost } from './record-replay'

/** Run a normalizer, wrapping a plain failure as a malformed-usage error. */
function normalizeWith(normalizer: UsageNormalizer, usage: unknown): NormalizedUsage {
  try {
    return normalizer(usage)
  } catch (error) {
    if (error instanceof AiTokensException) throw error
    throw new AiTokensException('AI_TOKENS_USAGE_MALFORMED', undefined, {
      reason: 'the normalizer could not read the usage token fields'
    })
  }
}

/** The usage once its counts can be billed and its provider, model and operation are texts a record may be written under. */
function checkedUsage(usage: NormalizedUsage): NormalizedUsage {
  const counted = checkUsageCounts(usage)
  assertRecordText('usage.provider', counted.provider)
  assertRecordText('usage.model', counted.model)
  assertRecordText('usage.operation', counted.operation)
  return counted
}

/** Resolve the normalizer chain and produce the normalized usage. */
export function resolveNormalizedUsage(input: RecordInput): NormalizedUsage {
  const normalizer = input.normalizer ?? input.preset?.normalizer
  if (normalizer !== undefined) return checkedUsage(normalizeWith(normalizer, input.usage))
  if (isNormalizedUsage(input.usage)) return checkedUsage(input.usage)
  throw new AiTokensException('AI_TOKENS_UNKNOWN_PROVIDER', undefined, {
    reason: 'raw usage requires a preset or normalizer, or an already-normalized usage'
  })
}

/** Resolve markup for a settled/pending call from the normalized identity. */
export function resolveCallMarkup(
  markup: MarkupResolver,
  context: MeteringContext,
  normalized: NormalizedUsage,
  serviceTier: ServiceTier
): Promise<ResolvedMarkup> {
  return markup.resolve({
    scope: context.scope,
    provider: normalized.provider,
    model: normalized.model,
    operation: normalized.operation,
    serviceTier,
    feature: context.feature
  })
}

/** Resolve markup for a stored record from the identity it was held under. */
export function resolveRecordMarkup(
  markup: MarkupResolver,
  record: UsageRecord
): Promise<ResolvedMarkup> {
  return markup.resolve({
    scope: record.scope,
    provider: record.provider,
    model: record.model,
    operation: record.operation,
    serviceTier: record.serviceTier,
    feature: record.feature
  })
}

/** Rate a call in the resolved mode; a non-strict rate miss yields zero cost + `priceMissing`. */
export async function rateCall(
  pricing: PricingService,
  usage: NormalizedUsage,
  serviceTier: ServiceTier,
  occurredAt: Date,
  mode: RatingMode,
  baseModel?: string
): Promise<RatingResult> {
  if (mode === 'provider-reported') {
    const cost = requireReportedCost(usage)
    return { rawCostNanoUsd: cost, surchargeNanoUsd: 0n, priceVersionId: null, priceMissing: false }
  }
  const rate = await pricing.resolveRate({
    provider: usage.provider,
    model: usage.model,
    operation: usage.operation,
    serviceTier,
    at: occurredAt,
    ...(baseModel !== undefined ? { baseModel } : {})
  })
  if (rate === null)
    return { rawCostNanoUsd: 0n, surchargeNanoUsd: 0n, priceVersionId: null, priceMissing: true }
  // A tool unit the price lists no rate for is a missing price, as an unpriced model is: refused in strict mode, billed at 0 and flagged otherwise.
  const unpriced = unpricedUnits(usage, rate)
  if (unpriced.length > 0 && pricing.strict)
    throw new AiTokensException('AI_TOKENS_PRICE_NOT_FOUND', undefined, {
      reason: `the price lists no rate for the tool unit ${unpriced.join(', ')}`
    })
  const breakdown = ratedCost(usage, rate)
  return {
    rawCostNanoUsd: breakdown.totalNanoUsd,
    surchargeNanoUsd: breakdown.surchargeNanoUsd,
    priceVersionId: rate.id,
    priceMissing: unpriced.length > 0
  }
}

/** Rate a capture under the tier, instant and requested model its hold was placed with. */
export function rateCapture(
  pricing: PricingService,
  usage: NormalizedUsage,
  record: UsageRecord,
  mode: RatingMode
): Promise<RatingResult> {
  return rateCall(
    pricing,
    usage,
    record.serviceTier,
    record.occurredAt,
    mode,
    record.requestedModel
  )
}

/**
 * Normalize the usage handed to `capture()`. A {@link StreamUsageCollector} is
 * finalized here; when it fell back to a tokenizer count with no prompt tokens
 * (input `0`), the stored hold's token total supplies the aborted-stream input
 * fallback (spec §5.6 order: collector prompt count → hold estimate → 0).
 */
export async function finalizeCaptureUsage(
  usage: unknown,
  storedTokens: number,
  preset?: ProviderPreset
): Promise<NormalizedUsage> {
  if (usage instanceof StreamUsageCollector) {
    const finalized = await usage.finalize()
    // Clamp the collector's own final just as the non-stream path is clamped: a provider-final
    // stream can carry negative counts or cost, and returning it raw let those reach the signed
    // settlement. It is already normalized, so `normalizeCaptureUsage` only floors the negatives.
    if (usage.usedFallback && finalized.inputTokens === 0) {
      return normalizeCaptureUsage({ ...finalized, inputTokens: storedTokens })
    }
    return normalizeCaptureUsage(finalized)
  }
  return normalizeCaptureUsage(usage, preset?.normalizer)
}

/** The usage a pre-flight estimate prices: the maximum output and no cache, reasoning or media tokens. */
export function estimateUsage(input: EstimateCostInput, serviceTier: ServiceTier): NormalizedUsage {
  return {
    provider: input.provider,
    model: input.model,
    operation: input.operation,
    serviceTier,
    inputTokens: input.inputTokens,
    outputTokens: input.maxOutputTokens,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    audioInTokens: 0,
    audioOutTokens: 0,
    imageInTokens: 0,
    imageOutTokens: 0
  }
}
