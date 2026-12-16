/**
 * @fileoverview The rate cache keeps every answer for the instants it holds for: a row for its own interval, and a miss or a fallback row
 * until the first price a higher-priority candidate has scheduled, found by one `nextPriceFrom` read per candidate that missed.
 * @layer server
 */

import type { NewPriceVersion } from '../../shared'
import type { ResolvedAiTokensOptions } from '../config'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import type { AiTokensException } from '../errors'
import { MODEL_PRICES_SEED } from '@bymax-one/nest-ai-tokens/prices'
import { PricingService } from './pricing.service'

const NOW = Date.parse('2026-06-01T00:00:00.000Z')
const MINUTE = 60_000
const START = NOW + MINUTE

/** A service on a clock the test holds, over the in-memory store, with `aliases` configured. */
function build(aliases: Record<string, string> = {}): {
  service: PricingService
  store: InMemoryPricingStore
} {
  const store = new InMemoryPricingStore()
  const options = {
    pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 600_000, modelAliases: aliases }
  } as ResolvedAiTokensOptions
  return { service: new PricingService(options, store, () => NOW), store }
}

/** A price of `input` for `model`, from `from` (now when absent). */
function price(model: string, input: bigint, from = NOW): NewPriceVersion {
  return {
    provider: 'openai',
    model,
    operation: 'chat',
    inputNanoUsdPerMillion: input,
    effectiveFrom: new Date(from)
  }
}

/** The input rate of `model` (with an optional `baseModel`) at `at`. */
async function rate(
  service: PricingService,
  model: string,
  at: number,
  baseModel?: string
): Promise<bigint | undefined> {
  const row = await service.resolveRate({
    provider: 'openai',
    model,
    operation: 'chat',
    at: new Date(at),
    ...(baseModel === undefined ? {} : { baseModel })
  })
  return row?.inputNanoUsdPerMillion
}

describe('PricingService — a miss is cached until a price starts', () => {
  /** With nothing scheduled the miss holds for every later instant: one chain read, no more. */
  it('serves a miss from the cache at later instants', async () => {
    const { service, store } = build()
    const reads = jest.spyOn(store, 'resolveRate')
    expect(await rate(service, 'unpriced', NOW)).toBeUndefined()
    expect(await rate(service, 'unpriced', NOW + 1000)).toBeUndefined()
    expect(await rate(service, 'unpriced', NOW + 30_000)).toBeUndefined()
    expect(reads).toHaveBeenCalledTimes(1)
  })

  /** A miss holds up to the instant a price starts and is read again from there. */
  it('reads the store again at the instant the scheduled price starts', async () => {
    const { service, store } = build()
    await store.upsertPrice(price('scheduled', 9n, START))
    const reads = jest.spyOn(store, 'resolveRate')
    expect(await rate(service, 'scheduled', NOW)).toBeUndefined()
    expect(await rate(service, 'scheduled', START - 1)).toBeUndefined()
    expect(reads).toHaveBeenCalledTimes(1)
    expect(await rate(service, 'scheduled', START)).toBe(9n)
    expect(reads).toHaveBeenCalledTimes(2)
  })

  /** A fallback row answers until the price of the model it stands in for starts, and that price then answers. */
  it('caches a baseModel row until the exact price starts', async () => {
    const { service, store } = build()
    await store.upsertPrice(price('base-m', 5n))
    await store.upsertPrice(price('exact-m', 10n, START))
    const reads = jest.spyOn(store, 'resolveRate')
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(await rate(service, 'exact-m', START - 1, 'base-m')).toBe(5n)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(await rate(service, 'exact-m', START, 'base-m')).toBe(10n)
  })

  /** A fallback row also ends where its own interval ends. */
  it('caches a fallback row no longer than the row lasts', async () => {
    const { service, store } = build()
    await store.upsertPrice(price('base-m', 5n))
    await store.upsertPrice(price('base-m', 6n, START))
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(await rate(service, 'exact-m', START, 'base-m')).toBe(6n)
  })

  /** The earlier of the fallback row's end and a higher candidate's start ends the interval, whichever comes first. */
  it.each([
    ['the exact price starts first', START, START + 2 * MINUTE],
    ['the fallback row ends first', START + 2 * MINUTE, START]
  ])('cuts a fallback row where %s', async (_title, exactStart, baseEnd) => {
    const { service, store } = build()
    await store.upsertPrice(price('base-m', 5n))
    await store.upsertPrice(price('base-m', 6n, baseEnd))
    await store.upsertPrice(price('exact-m', 10n, exactStart))
    const cut = Math.min(exactStart, baseEnd)
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(await rate(service, 'exact-m', cut - 1, 'base-m')).toBe(5n)
    expect(await rate(service, 'exact-m', cut, 'base-m')).toBe(cut === exactStart ? 10n : 6n)
  })

  /** An alias row is cached the same way, and the scheduled price of the alias target is not skipped. */
  it('caches an alias row until a higher candidate starts', async () => {
    const { service, store } = build({ 'gpt-x': 'alias-m' })
    await store.upsertPrice(price('gpt-x', 10n, START))
    await store.upsertPrice(price('alias-m', 5n))
    expect(await rate(service, 'gpt-x', NOW)).toBe(5n)
    expect(await rate(service, 'gpt-x', NOW + 1000)).toBe(5n)
    expect(await rate(service, 'gpt-x', START)).toBe(10n)
  })
})

describe('PricingService — what a fill reads', () => {
  /** A miss fill reads the chain, then one `nextPriceFrom` per candidate that missed; a hit reads nothing. */
  it('costs the chain plus one nextPriceFrom per missed candidate, and nothing on a hit', async () => {
    const { service, store } = build({ 'gpt-x': 'alias-m' })
    await store.upsertPrice(price('alias-m', 5n))
    const chain = jest.spyOn(store, 'resolveRate')
    const next = jest.spyOn(store, 'nextPriceFrom')
    await rate(service, 'gpt-x', NOW, 'base-m')
    // exact, baseModel and the alias were read; the exact model and the baseModel missed.
    expect(chain).toHaveBeenCalledTimes(3)
    expect(next).toHaveBeenCalledTimes(2)
    expect(next.mock.calls.map((call) => call[1]).sort()).toEqual(['base-m', 'gpt-x'])
    chain.mockClear()
    next.mockClear()
    await rate(service, 'gpt-x', NOW + 1000, 'base-m')
    expect(chain).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  /** The reads of one fill are all started before any of them is answered. */
  it('starts every nextPriceFrom of a fill before the first one answers', async () => {
    const { service, store } = build({ 'gpt-x': 'alias-m' })
    let inFlight = 0
    let peak = 0
    const real = store.nextPriceFrom.bind(store)
    jest.spyOn(store, 'nextPriceFrom').mockImplementation(async (...args) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setImmediate(resolve))
      inFlight -= 1
      return real(...args)
    })
    await rate(service, 'gpt-x', NOW, 'base-m')
    expect(peak).toBe(3)
  })

  /** A fill that was in flight when the registry changed must not install what it read before the change. */
  it.each(['upsertPrice', 'seedFromSnapshot'] as const)(
    'drops a fill that spans %s',
    async (change) => {
      const { service, store } = build()
      const seeded = MODEL_PRICES_SEED[0]
      if (seeded === undefined) throw new Error('the snapshot has no price')
      const model = change === 'upsertPrice' ? 'gpt-x' : seeded.model
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const real = store.nextPriceFrom.bind(store)
      jest.spyOn(store, 'nextPriceFrom').mockImplementation(async (...args) => {
        const answer = await real(...args)
        await gate
        return answer
      })
      const filling = service.resolveRate({
        provider: seeded.provider,
        model,
        operation: seeded.operation,
        at: new Date(NOW)
      })
      await new Promise((resolve) => setImmediate(resolve))
      if (change === 'upsertPrice')
        await service.upsertPrice({
          ...price(model, 7n),
          provider: seeded.provider,
          operation: seeded.operation
        })
      else await service.seedFromSnapshot()
      release()
      expect(await filling).toBeNull()
      jest.restoreAllMocks()
      const later = await service.resolveRate({
        provider: seeded.provider,
        model,
        operation: seeded.operation,
        at: new Date(NOW + 1000)
      })
      expect(later).not.toBeNull()
    }
  )

  /** A seed that fails partway still leaves the rows it wrote to be seen: a miss cached before it does not outlive them. */
  it('shows the rows a failed seed wrote', async () => {
    const { service, store } = build()
    const first = MODEL_PRICES_SEED[0]
    if (first === undefined) throw new Error('the snapshot has no price')
    const model = first.model
    const lookup = (at: number): Promise<bigint | undefined> =>
      service
        .resolveRate({
          provider: first.provider,
          model,
          operation: first.operation,
          at: new Date(at)
        })
        .then((row) => row?.inputNanoUsdPerMillion)
    expect(await lookup(NOW)).toBeUndefined()
    const write = store.seedPrice.bind(store)
    let writes = 0
    jest.spyOn(store, 'seedPrice').mockImplementation(async (input) => {
      writes += 1
      if (writes === 2) throw new Error('the store failed')
      return write(input)
    })
    await expect(service.seedFromSnapshot()).rejects.toThrow('the store failed')
    expect(await lookup(NOW + 1000)).toBe(first.inputNanoUsdPerMillion)
  })

  /** The same holds for the row of the model's own price: a read that began before the change does not install its answer. */
  it('drops an exact-row fill that spans an upsert', async () => {
    const { service, store } = build()
    await store.upsertPrice(price('gpt-x', 5n))
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const real = store.resolveRate.bind(store)
    jest.spyOn(store, 'resolveRate').mockImplementation(async (...args) => {
      const read = await real(...args)
      // The fake hands out its own row; a copy taken now is what a database read of the earlier state is.
      const answer = read === null ? null : { ...read }
      await gate
      return answer
    })
    const filling = rate(service, 'gpt-x', NOW)
    await new Promise((resolve) => setImmediate(resolve))
    await service.upsertPrice(price('gpt-x', 9n, NOW + 2000))
    release()
    expect(await filling).toBe(5n)
    jest.restoreAllMocks()
    expect(await rate(service, 'gpt-x', NOW + 3000)).toBe(9n)
  })

  /** A candidate named twice is read once. */
  it('reads a repeated candidate once', async () => {
    const { service, store } = build({ 'gpt-x': 'gpt-x' })
    const next = jest.spyOn(store, 'nextPriceFrom')
    await rate(service, 'gpt-x', NOW, 'gpt-x')
    expect(next).toHaveBeenCalledTimes(1)
  })

  /** A store that fails the read does not fail the settle: the answer holds for the instant it was resolved for, not for a wider one. */
  it('falls back to the one instant when nextPriceFrom fails', async () => {
    const { service, store } = build()
    await store.upsertPrice(price('base-m', 5n))
    jest.spyOn(store, 'nextPriceFrom').mockRejectedValue(new Error('down'))
    const chain = jest.spyOn(store, 'resolveRate')
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    chain.mockClear()
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(chain).not.toHaveBeenCalled()
    expect(await rate(service, 'exact-m', NOW + 1000, 'base-m')).toBe(5n)
    expect(chain).toHaveBeenCalled()
  })
})

describe('PricingService — a nextPriceFrom answer that is not a date', () => {
  /** A custom store may resolve anything: a value that is not a valid Date is a failed read, so the settle still succeeds and the answer holds for one instant. */
  it.each([
    ['undefined', undefined],
    ['a number', 1_780_272_060_000],
    ['an ISO string', '2026-06-01T00:01:00.000Z'],
    ['an object', {}],
    ['an invalid Date', new Date(Number.NaN)]
  ])('falls back to the one instant when nextPriceFrom resolves %s', async (_name, answer) => {
    const { service, store } = build()
    await store.upsertPrice(price('base-m', 5n))
    jest.spyOn(store, 'nextPriceFrom').mockResolvedValue(answer as unknown as Date)
    const chain = jest.spyOn(store, 'resolveRate')
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    chain.mockClear()
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(chain).not.toHaveBeenCalled()
    expect(await rate(service, 'exact-m', NOW + 1000, 'base-m')).toBe(5n)
    expect(chain).toHaveBeenCalled()
  })
})

describe('PricingService — a store without nextPriceFrom', () => {
  /** The port requires it: a store without it is refused when the service is built. */
  it('is refused at boot', () => {
    const old = new InMemoryPricingStore()
    const partial = {
      upsertPriceVersion: old.upsertPriceVersion.bind(old),
      resolveRate: old.resolveRate.bind(old),
      getPriceHistory: old.getPriceHistory.bind(old),
      listModels: old.listModels.bind(old)
    } as ConstructorParameters<typeof PricingService>[1]
    const options = {
      pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 1000, modelAliases: {} }
    } as ResolvedAiTokensOptions
    let thrown: unknown
    try {
      new PricingService(options, partial)
    } catch (error) {
      thrown = error
    }
    const body = (thrown as AiTokensException).getResponse() as {
      error: { code: string; details?: { reason?: string } }
    }
    expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(body.error.details?.reason).toBe('the pricing store has no nextPriceFrom')
  })
})
