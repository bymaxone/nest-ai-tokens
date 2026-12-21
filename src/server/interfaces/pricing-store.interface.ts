/**
 * @fileoverview The pricing persistence port (spec §15.1). Effective-dated rate
 * resolution, append-only price upserts, and the model list that powers §6.6
 * prefix matching.
 * @layer server
 */

import type {
  AiOperation,
  NewPriceVersion,
  PriceVersion,
  ProviderId,
  ServiceTier
} from '../../shared'

/** A distinct priced model tuple, returned by {@link IPricingStore.listModels}. */
export interface PricedModel {
  model: string
  operation: AiOperation
  serviceTier: ServiceTier
}

/**
 * The rule of one upsert, which the store runs inside its own per-tuple exclusion. It is given every row of the tuple (collapsed rows
 * included) and answers the date the new row takes effect; it throws to refuse the upsert.
 */
export type PriceUpsertDecision = (history: readonly PriceVersion[]) => { effectiveFrom: Date }

/** Where a page of {@link IPricingStore.listPricesAt} stops: the last row it returned. */
export interface PriceListCursor {
  provider: ProviderId
  model: string
  operation: AiOperation
  serviceTier: ServiceTier
  effectiveFrom: Date
  id: string
}

/** A page of price rows, for the `./admin` reads. Price rows belong to no tenant. */
export interface PriceListQuery {
  /** The instant a row is judged in effect at. */
  at: Date
  provider?: ProviderId
  /** Only models that start with this text, compared literally: a `%`, `_` or `\` in it matches itself. */
  modelPrefix?: string
  operation?: AiOperation
  serviceTier?: ServiceTier
  /** `true`: also rows whose `effectiveFrom` is after `at`. */
  includeScheduled: boolean
  /** The most rows to return. */
  limit: number
  /** Continue after this row of the ordering `(provider, model, operation, serviceTier, effectiveFrom, id)` ascending. */
  after?: PriceListCursor
}

/** The effective-dated price registry port. */
export interface IPricingStore {
  /**
   * The price row in effect at `at` for the tuple, or `null` when none matches. A row answers from `effectiveFrom` up to, but not
   * including, `effectiveTo`: at the instant a row ends its successor answers, and a row that ends where it began never answers.
   */
  resolveRate(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    at: Date
  ): Promise<PriceVersion | null>
  /**
   * The earliest `effectiveFrom` strictly after `after` among the rows of the tuple that can answer an instant, or `null` when none
   * does. A row that ends where it began never answers, so it is not counted. {@link PricingService} reads it for a candidate that
   * has no row at an instant, to cache that miss until the candidate's price starts instead of for one instant.
   */
  nextPriceFrom(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    after: Date
  ): Promise<Date | null>
  /**
   * Insert `input` as the new open row at the date `decide` answers. The store, holding whatever excludes every other writer of the
   * tuple (a row lock, an advisory lock, one critical section), reads the whole history of the tuple there, calls `decide` with it, and
   * writes the row at the date `decide` answers, ignoring `input.effectiveFrom`. The row in force at that date ends there; a row dated
   * at or after it ends where it began, so it never answers. After the call no row of the tuple is open but the new one, and every row
   * has `effectiveFrom <= effectiveTo` or an open end. A `decide` that throws makes the call reject with that error (an
   * `AiTokensException` unchanged) and write nothing. The read and the write must be one unit, or two upserts may decide from the
   * same history.
   *
   * The method has its own name so that a store written for an earlier version, which has only `upsertPrice`, is refused when
   * {@link PricingService} is built and never receives a write it cannot decide.
   */
  upsertPriceVersion(input: NewPriceVersion, decide: PriceUpsertDecision): Promise<PriceVersion>
  /**
   * Insert `input` only when no row, open or closed, exists for its
   * (provider, model, operation, serviceTier) tuple; resolves `true` when it inserted.
   * Atomic per tuple, so concurrent boots cannot both insert, and it never closes or
   * alters an existing row. The snapshot seed uses it so a restart cannot revert a rate
   * the host set with {@link IPricingStore.upsertPriceVersion}. A store without it is seeded
   * from {@link IPricingStore.getPriceHistory} and `upsertPriceVersion`, which is not atomic.
   */
  seedPrice?(input: NewPriceVersion): Promise<boolean>
  /** Full effective-dated history for a tuple (newest first). */
  getPriceHistory(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier?: ServiceTier
  ): Promise<PriceVersion[]>
  /**
   * Optional. The row in effect at `query.at` for each tuple, and with `includeScheduled` the rows that start after it, in the order
   * of {@link PriceListCursor}, for the `./admin` reads. A row that ends where it began never answers. A store that omits it makes
   * `listPrices` answer `AI_TOKENS_NOT_SUPPORTED`.
   */
  listPricesAt?(query: PriceListQuery): Promise<PriceVersion[]>
  /** All distinct (model, operation, serviceTier) for a provider — powers §6.6 prefix matching. */
  listModels(provider: ProviderId): Promise<PricedModel[]>
}
