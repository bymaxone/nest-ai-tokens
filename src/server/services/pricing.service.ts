/**
 * @fileoverview `PricingService` — effective-dated rate resolution with the §6.6
 * model-resolution chain, an in-memory TTL cache, price upserts, and the
 * idempotent snapshot seed (§6.3/§6.4). A call is priced at the rate in effect at
 * its timestamp; batch/flex/priority tiers must find their own row (no silent
 * fallback to standard rates).
 * @layer server
 */

import { Injectable } from '@nestjs/common'
import type { OnModuleInit } from '@nestjs/common'
import type {
  AiOperation,
  NewPriceVersion,
  PriceVersion,
  ProviderId,
  ServiceTier
} from '../../shared'
import { methodOf, withEveryName } from '../utils/field-names'
import { jsonText } from '../utils/json-text'
import { assertCleanRealm } from '../utils/prototype-guard'
import { guardedStore } from '../utils/guarded-store'
import { AiTokensException } from '../errors'
import { suppliedDetails } from '../utils/detail-text'
import type { IPricingStore } from '../interfaces'
import type { ResolvedAiTokensOptions } from '../config'
import {
  assertObject,
  assertOptionalAmount,
  assertOptionalCount,
  assertOptionalText,
  assertRecordText,
  assertText
} from '../utils/argument-guards'
import { readDate, snapshotOf, withStrictDates } from '../utils/date-guards'
import { PRICE_FIELDS, PRICE_SHAPE, RESOLVE_RATE_FIELDS } from '../utils/input-fields'
import { normalizeModelId } from '../utils/model-id'
import { isValidDate } from '../utils/numeric-guards'
import { auditOf } from '../utils/actor'
import type { PricingEventHooks } from './pricing-hooks'
import { NOOP_PRICING_HOOKS } from './pricing-hooks'
import { assertStorable, planUpsert, priceAuditDetails, readUpsertOptions } from './pricing-upsert'
import type { UpsertPlan, UpsertPriceOptions } from './pricing-upsert'

/** Inputs to {@link PricingService.resolveRate}. */
export interface ResolveRateInput {
  provider: ProviderId
  model: string
  operation: AiOperation
  at: Date
  /** Defaults to `'standard'`. */
  serviceTier?: ServiceTier
  /** Price-lookup override for deployment-named models (Azure/Bedrock) — §6.6 step 2. */
  baseModel?: string
}

/** What a cached answer holds for: every instant in `[from, until)` (epoch ms), with `until` null for no end. */
interface CachedRate {
  value: PriceVersion | null
  expiresAt: number
  from: number
  until: number | null
}

/** Whether a cached answer is still the answer at `at`: only inside the interval it was resolved for. */
function holds(entry: CachedRate, at: Date): boolean {
  const instant = at.getTime()
  return entry.from <= instant && (entry.until === null || instant < entry.until)
}

/** All seed rows are effective from the epoch so they form the baseline for any timestamp. */
const SEED_EFFECTIVE_FROM = new Date(0)

/** The rates of a price version, each a bigint of nano-USD per million tokens. */
const RATE_FIELDS = [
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
  'tierInputNanoUsdPerMillion',
  'tierOutputNanoUsdPerMillion'
] as const

/**
 * Effective-dated rate resolution with a model-resolution chain, an
 * in-memory TTL cache, price upserts, and idempotent snapshot seed. Past
 * records are never re-rated (point-in-time pricing). See file overview.
 */
@Injectable()
export class PricingService implements OnModuleInit {
  private readonly cache = new Map<string, CachedRate>()
  /** Names the registry as it stands; a fill installs its answer only if no change has replaced this token since it began. */
  private registry: object = {}

  /**
   * @param options The resolved module options (pricing config lives here).
   * @param store The pricing store port.
   * @param now A clock returning epoch milliseconds; injected for testability.
   */
  private readonly store: IPricingStore

  constructor(
    private readonly options: ResolvedAiTokensOptions,
    store: IPricingStore,
    private readonly now: () => number = () => Date.now(),
    private readonly events: PricingEventHooks = NOOP_PRICING_HOOKS
  ) {
    for (const method of ['upsertPriceVersion', 'nextPriceFrom'] as const)
      if (typeof (store as Partial<IPricingStore>)[method] !== 'function')
        throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
          reason: `the pricing store has no ${method}`
        })
    this.store = guardedStore(store)
  }

  /** Whether a missing price is refused (`true`) or billed at 0 and flagged (`false`). */
  get strict(): boolean {
    return this.options.pricing.strict
  }

  /** Forget every cached answer and keep any fill that began before this from installing one. */
  private invalidate(): void {
    this.registry = {}
    this.cache.clear()
  }

  /** Seed the registry on boot when enabled. */
  async onModuleInit(): Promise<void> {
    if (this.options.pricing.seedFromSnapshot) await this.seedFromSnapshot()
  }

  /**
   * Resolve the price version in effect at `input.at`, applying the §6.6 chain.
   *
   * @param given The provider/model/operation/timestamp (+ optional tier/baseModel).
   * @returns The matching price version, or `null` in non-strict mode on a miss.
   * @throws {AiTokensException} `AI_TOKENS_PRICE_NOT_FOUND` on a miss in strict mode.
   */
  async resolveRate(given: ResolveRateInput): Promise<PriceVersion | null> {
    const { input, at, serviceTier, operation, cacheKey } = this.readRateRequest(given)

    let resolved: PriceVersion | null
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined && this.now() < cached.expiresAt && holds(cached, at)) {
      resolved = cached.value
    } else {
      const registry = this.registry
      const found = await this.resolveUncached(
        input.provider,
        input.model,
        operation,
        serviceTier,
        at,
        input.baseModel
      )
      resolved = found.value
      const interval = await this.intervalOf(found, input.provider, operation, serviceTier, at)
      if (registry === this.registry)
        this.cache.set(cacheKey, {
          value: resolved,
          expiresAt: this.expiryOf(resolved),
          ...interval
        })
    }

    // The awaited read is over: the guard runs again before the caller computes an amount from the price it returns.
    assertCleanRealm()
    if (resolved === null && this.options.pricing.strict) {
      throw new AiTokensException(
        'AI_TOKENS_PRICE_NOT_FOUND',
        undefined,
        suppliedDetails({
          provider: input.provider,
          model: input.model,
          operation: input.operation,
          serviceTier
        })
      )
    }
    return resolved
  }

  /** Validate and snapshot a rate request, and derive the cache key it resolves under. */
  private readRateRequest(given: ResolveRateInput): {
    input: ResolveRateInput
    at: Date
    serviceTier: ServiceTier
    operation: AiOperation
    cacheKey: string
  } {
    // A cached price never reaches the store, which is where every other read of the library is refused beside a polluted realm.
    assertCleanRealm()
    assertObject('input', given)
    const input = snapshotOf(given, RESOLVE_RATE_FIELDS)
    assertText('provider', input.provider)
    assertText('model', input.model)
    assertText('operation', input.operation)
    assertOptionalText('serviceTier', input.serviceTier)
    const at = readDate('at', input.at)
    const serviceTier = input.serviceTier ?? 'standard'
    const operation = input.operation === 'responses' ? 'chat' : input.operation
    const bucket = Math.floor(at.getTime() / this.options.pricing.cacheTtlMs)
    // A JSON array escapes every string field, so no character inside provider, model or baseModel can move the boundary between fields.
    const cacheKey = jsonText([
      input.provider,
      input.model,
      input.baseModel,
      operation,
      serviceTier,
      bucket
    ])
    return { input, at, serviceTier, operation, cacheKey }
  }

  /**
   * When a cached answer stops being served: after the TTL, or when the row it holds ends, whichever is first, so a price scheduled
   * to take over is never answered by the row it replaces past its date.
   */
  private expiryOf(resolved: PriceVersion | null): number {
    const now = this.now()
    const byTtl = now + this.options.pricing.cacheTtlMs
    const end = resolved?.effectiveTo?.getTime()
    return end !== undefined && end > now ? Math.min(byTtl, end) : byTtl
  }

  /**
   * Insert a new price for a tuple; clears the resolution cache. An absent `effectiveFrom`, or one within 5 s of the clock, means
   * now: the row in force ends there. A later `effectiveFrom` schedules the price: the row in force at that date ends at it, and
   * the rate in force until then is unchanged. A second price for a tuple that has a scheduled one is refused unless
   * `replaceScheduled` is `true`, which ends the scheduled row where it began so it never answers. A date more than 5 s in the past
   * is refused. A refusal writes nothing.
   * ADMIN PLANE: this sets prices for every tenant — the host MUST restrict it to platform operators (§14.4). Emits
   * `ai_tokens.price.upserted` with the tuple, the new row, every row it ended or replaced, and `reason`.
   *
   * @param given The new price version (rates default to `0n`, tier to `'standard'`).
   * @param options `actor` (recorded on the audit event only), `reason` (1 to 500 characters) and `replaceScheduled`.
   * @returns The newly-inserted open price row.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for a refused date, a scheduled price that is not replaced, a refused option,
   * the operation `responses` (which `chat` prices) or a rate, a unit rate included, outside 0 to 2^63 - 1.
   */
  async upsertPrice(given: NewPriceVersion, options?: UpsertPriceOptions): Promise<PriceVersion> {
    assertObject('input', given)
    const input = withStrictDates(given, PRICE_SHAPE, ['effectiveFrom'])
    for (const field of ['provider', 'model', 'operation'] as const)
      assertRecordText(field, input[field])
    assertOptionalText('serviceTier', input.serviceTier)
    for (const field of RATE_FIELDS) assertOptionalAmount(field, input[field])
    assertOptionalCount('tierThresholdTokens', input.tierThresholdTokens)
    assertStorable(input)
    const { actor, reason, replaceScheduled } = readUpsertOptions(options)
    // The store calls this inside its per-tuple lock with the history it read there, so two concurrent upserts never plan from the same history.
    const decided: { plan?: UpsertPlan } = {}
    const row = await this.store.upsertPriceVersion(input, (history) => {
      decided.plan = planUpsert(history, input.effectiveFrom, this.now(), replaceScheduled)
      return decided.plan
    })
    this.invalidate()
    if (decided.plan === undefined)
      throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
        reason: 'the pricing store did not apply the upsert rule'
      })
    await auditOf(
      this.events,
      'ai_tokens.price.upserted',
      priceAuditDetails(row, decided.plan, reason),
      actor
    )
    return row
  }

  /** Full effective-dated history for a tuple. */
  getPriceHistory(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier?: ServiceTier
  ): Promise<PriceVersion[]> {
    assertText('provider', provider)
    assertText('model', model)
    assertText('operation', operation)
    assertOptionalText('serviceTier', serviceTier)
    return this.store.getPriceHistory(provider, model, operation, serviceTier)
  }

  /**
   * Seed the registry from the pinned snapshot, adding only the tuples that have no row at
   * all. A tuple that already has history, including one the host re-priced with
   * `upsertPrice`, is left exactly as it is, so running this on every boot is a no-op once
   * the registry is seeded.
   */
  async seedFromSnapshot(): Promise<void> {
    const { MODEL_PRICES_SEED } = await import('@bymax-one/nest-ai-tokens/prices')
    // Rows already written stay in the registry when a later write fails, so the cache forgets either way.
    try {
      for (const row of MODEL_PRICES_SEED) {
        const input = withEveryName({ ...row, effectiveFrom: SEED_EFFECTIVE_FROM }, PRICE_FIELDS)
        const seedMethod = methodOf(this.store, 'seedPrice')
        const seed = seedMethod as IPricingStore['seedPrice']
        if (seed !== undefined) {
          await seed(input)
          continue
        }
        const history = await this.store.getPriceHistory(
          row.provider,
          row.model,
          row.operation,
          row.serviceTier
        )
        if (history.length === 0)
          await this.store.upsertPriceVersion(input, () => ({ effectiveFrom: SEED_EFFECTIVE_FROM }))
      }
    } finally {
      this.invalidate()
    }
  }

  /**
   * The instants an answer holds for. The price of the requested model keeps its own interval. A miss, and a row reached through a
   * fallback, answer until the first price any candidate that missed has scheduled after `at`, and a fallback row also until it ends. A
   * store that cannot say when that is gets the one instant it was resolved for: a wider interval is never guessed.
   */
  private async intervalOf(
    found: { value: PriceVersion | null; missed: string[] },
    provider: ProviderId,
    operation: AiOperation,
    serviceTier: ServiceTier,
    at: Date
  ): Promise<{ from: number; until: number | null }> {
    const { value, missed } = found
    if (value !== null && missed.length === 0)
      return { from: value.effectiveFrom.getTime(), until: value.effectiveTo?.getTime() ?? null }
    const instant = at.getTime()
    // Every probe is in flight before the first is awaited, and none rejects, so a failed one leaves nothing unhandled behind it.
    const probes = missed.map(async (candidate): Promise<Date | null | 'failed'> => {
      try {
        const start: unknown = await this.store.nextPriceFrom(
          provider,
          candidate,
          operation,
          serviceTier,
          at
        )
        return start === null || isValidDate(start) ? start : 'failed'
      } catch {
        return 'failed'
      }
    })
    let until = value?.effectiveTo?.getTime() ?? null
    for (const probe of probes) {
      const start = await probe
      if (start === 'failed') return { from: instant, until: instant + 1 }
      if (start !== null)
        until = until === null ? start.getTime() : Math.min(until, start.getTime())
    }
    return { from: instant, until }
  }

  /** The §6.6 model-resolution chain (exact → baseModel → alias → normalized → prefix), with the candidates that had no row at `at`. */
  private async resolveUncached(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    at: Date,
    baseModel: string | undefined
  ): Promise<{ value: PriceVersion | null; missed: string[] }> {
    const missed = new Set<string>()
    const attempt = async (candidate: string): Promise<PriceVersion | null> => {
      const row = await this.store.resolveRate(provider, candidate, operation, serviceTier, at)
      if (row === null) missed.add(candidate)
      return row
    }
    const answer = (
      value: PriceVersion | null
    ): { value: PriceVersion | null; missed: string[] } => ({
      value,
      missed: [...missed]
    })

    const exact = await attempt(model)
    if (exact !== null) return answer(exact)

    if (baseModel !== undefined) {
      const byBase = await attempt(baseModel)
      if (byBase !== null) return answer(byBase)
    }

    const aliases = this.options.pricing.modelAliases
    const alias = Object.hasOwn(aliases, model) ? aliases[model] : undefined
    if (alias !== undefined) {
      const byAlias = await attempt(alias)
      if (byAlias !== null) return answer(byAlias)
    }

    const normalized = normalizeModelId(model)
    if (normalized !== model) {
      const byNormalized = await attempt(normalized)
      if (byNormalized !== null) return answer(byNormalized)
    }

    const best = await this.longestPrefix(provider, normalized, operation, serviceTier)
    // A candidate that already missed at `at` misses again: it is not read twice.
    return answer(best === undefined || missed.has(best) ? null : await attempt(best))
  }

  /** §6.6 step 5: the priced model whose id is the longest `startsWith` match for provider+operation+tier. */
  private async longestPrefix(
    provider: ProviderId,
    normalizedModel: string,
    operation: AiOperation,
    serviceTier: ServiceTier
  ): Promise<string | undefined> {
    const models = await this.store.listModels(provider)
    let best: string | undefined
    let bestLength = -1
    for (const priced of models) {
      if (priced.operation !== operation || priced.serviceTier !== serviceTier) continue
      const candidate = normalizeModelId(priced.model)
      // An id that normalizes to nothing (`models/`, `us.`) is a prefix of every model: only its exact id may use it.
      if (candidate === '') continue
      if (normalizedModel.startsWith(candidate) && candidate.length > bestLength) {
        best = priced.model
        bestLength = candidate.length
      }
    }
    return best
  }
}
