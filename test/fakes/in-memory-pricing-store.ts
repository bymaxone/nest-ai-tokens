/**
 * @fileoverview An in-memory {@link IPricingStore} for tests — a faithful stand-in
 * for the Prisma adapter: effective-dated rows, one open row per
 * (provider, model, operation, serviceTier), and an insert-if-absent `seedPrice`
 * so concurrent seeding runs exactly once.
 * Lives under `test/` so it is not collected for coverage.
 * @layer test
 */

import type {
  AiOperation,
  NewPriceVersion,
  PriceVersion,
  ProviderId,
  ServiceTier
} from '@bymax-one/nest-ai-tokens/shared'
import type { IPricingStore, PriceUpsertDecision, PricedModel } from '@bymax-one/nest-ai-tokens'

/** Whether a stored row belongs to the tuple of `input`. */
function sameTuple(row: PriceVersion, input: NewPriceVersion, serviceTier: ServiceTier): boolean {
  return (
    row.provider === input.provider &&
    row.model === input.model &&
    row.operation === input.operation &&
    row.serviceTier === serviceTier
  )
}

/** The row an upsert inserts. */
function newRow(
  id: string,
  input: NewPriceVersion,
  serviceTier: ServiceTier,
  effectiveFrom: Date
): PriceVersion {
  return {
    id,
    provider: input.provider,
    model: input.model,
    operation: input.operation,
    serviceTier,
    inputNanoUsdPerMillion: input.inputNanoUsdPerMillion ?? 0n,
    outputNanoUsdPerMillion: input.outputNanoUsdPerMillion ?? 0n,
    cacheReadNanoUsdPerMillion: input.cacheReadNanoUsdPerMillion ?? 0n,
    cacheWrite5mNanoUsdPerMillion: input.cacheWrite5mNanoUsdPerMillion ?? 0n,
    cacheWrite1hNanoUsdPerMillion: input.cacheWrite1hNanoUsdPerMillion ?? 0n,
    reasoningNanoUsdPerMillion: input.reasoningNanoUsdPerMillion ?? 0n,
    audioInNanoUsdPerMillion: input.audioInNanoUsdPerMillion ?? 0n,
    audioOutNanoUsdPerMillion: input.audioOutNanoUsdPerMillion ?? 0n,
    imageInNanoUsdPerMillion: input.imageInNanoUsdPerMillion ?? 0n,
    imageOutNanoUsdPerMillion: input.imageOutNanoUsdPerMillion ?? 0n,
    ...(input.tierThresholdTokens !== undefined
      ? { tierThresholdTokens: input.tierThresholdTokens }
      : {}),
    ...(input.tierInputNanoUsdPerMillion !== undefined
      ? { tierInputNanoUsdPerMillion: input.tierInputNanoUsdPerMillion }
      : {}),
    ...(input.tierOutputNanoUsdPerMillion !== undefined
      ? { tierOutputNanoUsdPerMillion: input.tierOutputNanoUsdPerMillion }
      : {}),
    ...(input.unitRates !== undefined ? { unitRates: input.unitRates } : {}),
    currency: 'USD',
    effectiveFrom,
    effectiveTo: null,
    source: input.source ?? 'manual'
  }
}

/** An in-memory pricing store, including the optional `seedPrice` the service feature-detects. */
export class InMemoryPricingStore implements IPricingStore {
  private readonly rows: PriceVersion[] = []
  private idSeq = 0
  /** Insert only when the tuple has no row at all; synchronous, so it is atomic here. */
  seedPrice(input: NewPriceVersion): Promise<boolean> {
    const serviceTier = input.serviceTier ?? 'standard'
    const exists = this.rows.some(
      (row) =>
        row.provider === input.provider &&
        row.model === input.model &&
        row.operation === input.operation &&
        row.serviceTier === serviceTier
    )
    if (exists) return Promise.resolve(false)
    this.write(input, serviceTier, input.effectiveFrom ?? new Date())
    return Promise.resolve(true)
  }

  resolveRate(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    at: Date
  ): Promise<PriceVersion | null> {
    const matches = this.rows
      .filter(
        (row) =>
          row.provider === provider &&
          row.model === model &&
          row.operation === operation &&
          row.serviceTier === serviceTier &&
          row.effectiveFrom <= at &&
          (row.effectiveTo === null || row.effectiveTo > at)
      )
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())
    return Promise.resolve(matches[0] ?? null)
  }

  nextPriceFrom(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    after: Date
  ): Promise<Date | null> {
    const starts = this.rows
      .filter(
        (row) =>
          row.provider === provider &&
          row.model === model &&
          row.operation === operation &&
          row.serviceTier === serviceTier &&
          row.effectiveFrom > after &&
          (row.effectiveTo === null || row.effectiveTo > row.effectiveFrom)
      )
      .map((row) => row.effectiveFrom.getTime())
    return Promise.resolve(starts.length === 0 ? null : new Date(Math.min(...starts)))
  }

  private lock: Promise<void> = Promise.resolve()

  /** Insert `input` at its own date, or now when it has none, with no rule beyond the date. */
  upsertPrice(input: NewPriceVersion): Promise<PriceVersion> {
    return this.upsertPriceVersion(input, () => ({
      effectiveFrom: input.effectiveFrom ?? new Date()
    }))
  }

  upsertPriceVersion(input: NewPriceVersion, decide: PriceUpsertDecision): Promise<PriceVersion> {
    // The lock is a promise chain: a second upsert starts only after the first has written, like the advisory lock.
    const turn = this.lock.then(() => this.upsertLocked(input, decide))
    this.lock = turn.then(
      () => undefined,
      () => undefined
    )
    return turn
  }

  private async upsertLocked(
    input: NewPriceVersion,
    decide: PriceUpsertDecision
  ): Promise<PriceVersion> {
    const serviceTier = input.serviceTier ?? 'standard'
    const history = this.rows
      .filter((row) => sameTuple(row, input, serviceTier))
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())
    // Yield between the history read and the write, so an upsert that was not held back would plan on a stale history.
    await Promise.resolve()
    const { effectiveFrom } = decide(history)
    return this.write(input, serviceTier, effectiveFrom)
  }

  /** Close the rows the new one supersedes and append it; synchronous, so it cannot interleave. */
  private write(
    input: NewPriceVersion,
    serviceTier: ServiceTier,
    effectiveFrom: Date
  ): PriceVersion {
    for (const row of this.rows) {
      if (
        !sameTuple(row, input, serviceTier) ||
        (row.effectiveTo !== null && row.effectiveTo <= effectiveFrom)
      )
        continue
      row.effectiveTo = row.effectiveFrom >= effectiveFrom ? row.effectiveFrom : effectiveFrom
    }
    const row = newRow(`price-${String(++this.idSeq)}`, input, serviceTier, effectiveFrom)
    this.rows.push(row)
    return row
  }

  getPriceHistory(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier?: ServiceTier
  ): Promise<PriceVersion[]> {
    const history = this.rows
      .filter(
        (row) =>
          row.provider === provider &&
          row.model === model &&
          row.operation === operation &&
          (serviceTier === undefined || row.serviceTier === serviceTier)
      )
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())
    return Promise.resolve(history)
  }

  listModels(provider: ProviderId): Promise<PricedModel[]> {
    const seen = new Set<string>()
    const models: PricedModel[] = []
    for (const row of this.rows) {
      if (row.provider !== provider) continue
      const key = `${row.model}|${row.operation}|${row.serviceTier}`
      if (seen.has(key)) continue
      seen.add(key)
      models.push({ model: row.model, operation: row.operation, serviceTier: row.serviceTier })
    }
    return Promise.resolve(models)
  }
}
