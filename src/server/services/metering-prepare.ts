/**
 * @fileoverview What `MeteringService` decides about a call before it touches a store: everything `record()` settles before
 * its first await, and the pure pre-flight `estimateCost()`.
 * @layer server
 */

import type { MeteringScope, NormalizedUsage, RatingMode } from '../../shared'
import { AiTokensException } from '../errors'
import type { CostEstimate } from '../interfaces'
import { assertEstimateCostInput, newVisit } from '../utils/argument-guards'
import { readDatedArgument } from '../utils/date-guards'
import { defined } from '../utils/defined'
import { fieldOf } from '../utils/field-names'
import { ESTIMATE_COST_SHAPE } from '../utils/input-fields'
import { ratedCost } from '../utils/rated-cost'
import type { ReplayBasis } from '../utils/replay-match'
import { checkUsageCounts } from './hold-support'
import type { MarkupResolver } from './markup.resolver'
import type { EstimateCostInput, MeteringServiceOptions, RecordInput } from './metering-inputs'
import { estimateUsage, resolveNormalizedUsage } from './metering-rating'
import type { PricingService } from './pricing.service'
import { withBaseModel } from './record-columns'
import type { buildAppendInput } from './record-columns'

const ESTIMATE_SCOPE: MeteringScope = { type: 'tenant', id: '' }

/** What `prepareRecord` reads from the service that owns it. */
export interface PrepareDeps {
  /** Whether a wallet or budget feature is enabled, so an enforced call has something to enforce against. */
  enforceable: boolean
  now: () => Date
  options: MeteringServiceOptions
}

/** What `estimateCostOf` reads from the service that owns it. */
export interface EstimateDeps {
  pricing: PricingService
  markup: MarkupResolver
  now: () => Date
}

/**
 * Everything a `record()` call decides before its first await: the config check, the normalized usage, the
 * tier, the instant, the rating mode and the units to rate, in that order.
 */
export function prepareRecord(
  deps: PrepareDeps,
  input: RecordInput
): {
  shape: Omit<Parameters<typeof buildAppendInput>[0], 'rating' | 'markup'>
  usageForRating: NormalizedUsage
  mode: RatingMode
  basis: ReplayBasis
} {
  const { context } = input
  const enforcing = context.enforce === true
  if (enforcing && !deps.enforceable) {
    throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
      reason: 'enforce requires the wallets or budgets feature to be enabled'
    })
  }
  const parsed = resolveNormalizedUsage(input)
  const normalized = withBaseModel(parsed, context.baseModel)
  const serviceTier = context.serviceTier ?? normalized.serviceTier ?? 'standard'
  const occurredAt = input.occurredAt ?? deps.now()
  const defaultMode = fieldOf(deps.options, 'ratingMode')
  const mode = context.ratingMode ?? input.preset?.ratingMode ?? (defaultMode as RatingMode)
  const ratedUnits: Record<string, number> = { ...normalized.serverToolUse, ...context.extraUnits }
  const usageForRating = checkUsageCounts({ ...normalized, serverToolUse: ratedUnits })
  const basis: ReplayBasis = {
    providerReported: mode === 'provider-reported',
    occurredAtSupplied: input.occurredAt !== undefined,
    responseModel: parsed.model
  }
  return {
    shape: { normalized, context, serviceTier, occurredAt, ratedUnits, enforced: enforcing },
    usageForRating,
    mode,
    basis
  }
}

/** The raw and billed nano-USD estimate of a hypothetical call: no ledger or event side effect. */
export async function estimateCostOf(
  deps: EstimateDeps,
  given: EstimateCostInput
): Promise<CostEstimate> {
  const input = readDatedArgument(given, ESTIMATE_COST_SHAPE, ['at'], newVisit())
  assertEstimateCostInput(input)
  const serviceTier = input.serviceTier ?? 'standard'
  const at = input.at ?? deps.now()
  const usage = estimateUsage(input, serviceTier)
  const rate = await deps.pricing.resolveRate({
    provider: input.provider,
    model: input.model,
    operation: input.operation,
    serviceTier,
    at
  })
  const rawCostNanoUsd = rate === null ? 0n : ratedCost(usage, rate).totalNanoUsd
  const markup = await deps.markup.resolve({
    scope: input.scope ?? ESTIMATE_SCOPE,
    provider: input.provider,
    model: input.model,
    operation: input.operation,
    serviceTier,
    ...defined({ feature: input.feature })
  })
  return { rawCostNanoUsd, billedCostNanoUsd: markup.apply(rawCostNanoUsd) }
}
