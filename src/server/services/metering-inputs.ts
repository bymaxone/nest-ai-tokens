/**
 * @fileoverview The input and option shapes of the metering facade, kept apart from the service so the
 * service file holds behaviour only. `MeteringService` re-exports them, so the package surface is unchanged.
 * @layer server
 */

import type {
  AiOperation,
  MeteringScope,
  ProviderId,
  ProviderPreset,
  ServiceTier,
  UsageNormalizer
} from '../../shared'
import type { ResolvedAiTokensOptions } from '../config'
import type { MeteringContext } from '../interfaces'

/** Input to {@link MeteringService.record}. */
export interface RecordInput {
  /** Raw provider usage OR an already-normalized {@link NormalizedUsage}. */
  usage: unknown
  /** Preset carrying the normalizer + rating mode (alternative to `normalizer`). */
  preset?: ProviderPreset
  /** A bare normalizer (alternative to `preset`). */
  normalizer?: UsageNormalizer
  /** The per-call metering context (trusted input from the host's auth layer). */
  context: MeteringContext
  /**
   * When the call happened; defaults to now. Backfills deliberately pass the original time so a
   * usage record imported late still lands in the price version and budget window in effect when
   * it actually occurred. Because that timestamp selects both, it is honoured as given — it is
   * trusted host input, like the rest of {@link MeteringContext}. A host that forwards a value an
   * untrusted end user controls must validate it first, since a back-dated `occurredAt` would pick
   * a historical price and an earlier budget window.
   */
  occurredAt?: Date
  /**
   * The ONLY path prompt/completion text enters the library (spec §14.2): masked +
   * TTL'd into the opt-in content sidecar, dropped entirely when the feature is off.
   * Never persisted to the ledger, events, telemetry, or logs.
   */
  content?: { prompt?: string; completion?: string }
}

/** Input to {@link MeteringService.estimateCost}. */
export interface EstimateCostInput {
  provider: ProviderId
  model: string
  operation: AiOperation
  serviceTier?: ServiceTier
  inputTokens: number
  maxOutputTokens: number
  at?: Date
  /** Lets a markup policy resolve; defaults to a neutral estimate scope. */
  scope?: MeteringScope
  feature?: string
}

/** The resolved-options subset the metering facade consumes. */
export type MeteringServiceOptions = Pick<ResolvedAiTokensOptions, 'ratingMode'> & {
  /** Absent in record-only setups that never place a hold. */
  holds?: ResolvedAiTokensOptions['holds']
  /** Absent when the wallet feature is disabled. */
  wallets?: ResolvedAiTokensOptions['wallets']
}
