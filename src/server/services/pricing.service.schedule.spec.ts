/**
 * @fileoverview Scheduling and auditing a price: the date rules of `upsertPrice` (now, the 5 s tolerance, the future, the past), the
 * refusal of a second scheduled price and its replacement, the audit event and its actor, and the rate cache that must not outlive
 * the row it holds.
 * @layer server
 */

import type { NewPriceVersion, PriceVersion } from '../../shared'
import type { AiTokensException } from '../errors'
import type { IPricingStore } from '../interfaces/pricing-store.interface'
import type { ResolvedAiTokensOptions } from '../config'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { PricingService } from './pricing.service'

const NOW = Date.parse('2026-06-01T00:00:00.000Z')
const TOLERANCE_MS = 5000
const DAY_MS = 86_400_000

interface Heard {
  action: string
  details: Record<string, unknown>
  actor?: string
}

/** A service on a clock the test moves, an audit hook that records, and the store behind it. */
function build(
  cacheTtlMs = 300_000,
  modelAliases: Record<string, string> = {}
): {
  service: PricingService
  store: InMemoryPricingStore
  heard: Heard[]
  clock: { now: number }
} {
  const clock = { now: NOW }
  const heard: Heard[] = []
  const store = new InMemoryPricingStore()
  const resolved = {
    pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs, modelAliases }
  } as ResolvedAiTokensOptions
  const service = new PricingService(resolved, store, () => clock.now, {
    audit: (action, details, ...rest): void => {
      const [actor] = rest
      heard.push({ action, details, ...(actor !== undefined ? { actor } : {}) })
    }
  })
  return { service, store, heard, clock }
}

/** A price of one input rate for the tuple the suite uses. */
function price(input: bigint, effectiveFrom?: Date): NewPriceVersion {
  return {
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    inputNanoUsdPerMillion: input,
    ...(effectiveFrom === undefined ? {} : { effectiveFrom })
  }
}

/** The input rate in force at `at`. */
async function rateAt(service: PricingService, at: number): Promise<bigint | undefined> {
  const row = await service.resolveRate({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    at: new Date(at)
  })
  return row?.inputNanoUsdPerMillion
}

/** The reason of a refused call, or fails the test when it resolved. */
async function refusal(call: Promise<unknown>): Promise<{ code: string; reason: unknown }> {
  try {
    await call
  } catch (error) {
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details?: Record<string, unknown> }
    }
    return { code: body.error.code, reason: body.error.details?.reason }
  }
  throw new Error('the call was not refused')
}

/** Every row of the suite's tuple. */
function rows(store: InMemoryPricingStore): Promise<PriceVersion[]> {
  return store.getPriceHistory('openai', 'gpt-5', 'chat', 'standard')
}

describe('PricingService.upsertPrice — the date of a price', () => {
  /** An absent date means now. */
  it('takes effect now without an effectiveFrom', async () => {
    const { service } = build()
    const row = await service.upsertPrice(price(10n))
    expect(row.effectiveFrom.getTime()).toBe(NOW)
  })

  /** A date inside the tolerance, either side, is the clock's now, not the date given. */
  it.each([-TOLERANCE_MS, -1, 0, 1, TOLERANCE_MS])(
    'treats a date %i ms from the clock as now',
    async (offset) => {
      const { service } = build()
      const row = await service.upsertPrice(price(10n, new Date(NOW + offset)))
      expect(row.effectiveFrom.getTime()).toBe(NOW)
    }
  )

  /** One millisecond past the tolerance in the past is refused and writes nothing. */
  it('refuses a date one millisecond older than the tolerance, and writes nothing', async () => {
    const { service, store, heard } = build()
    const refused = await refusal(service.upsertPrice(price(10n, new Date(NOW - TOLERANCE_MS - 1))))
    expect(refused).toEqual({
      code: 'AI_TOKENS_INVALID_CONFIG',
      reason: 'effectiveFrom must not be in the past'
    })
    expect(await rows(store)).toEqual([])
    expect(heard).toEqual([])
  })

  /** One millisecond past the tolerance in the future is a scheduled price, kept as given. */
  it('keeps a date one millisecond later than the tolerance as given', async () => {
    const { service } = build()
    const at = NOW + TOLERANCE_MS + 1
    const row = await service.upsertPrice(price(10n, new Date(at)))
    expect(row.effectiveFrom.getTime()).toBe(at)
  })

  /** The rate in force until the date is the old row's, and from the date it is the new row's. */
  it('answers the old rate before a scheduled date and the new one from it', async () => {
    const { service } = build()
    await service.upsertPrice(price(10n))
    const at = NOW + 10 * DAY_MS
    await service.upsertPrice(price(20n, new Date(at)))
    expect(await rateAt(service, at - 1)).toBe(10n)
    expect(await rateAt(service, at)).toBe(20n)
  })
})

describe('PricingService.upsertPrice — a scheduled price', () => {
  /** A second price dated before or at the scheduled one is refused. */
  it.each([-1, 0])('refuses a price dated %i ms from the scheduled row', async (offset) => {
    const { service, store } = build()
    await service.upsertPrice(price(10n))
    const at = NOW + 10 * DAY_MS
    await service.upsertPrice(price(20n, new Date(at)))
    const before = await rows(store)
    const refused = await refusal(service.upsertPrice(price(30n, new Date(at + offset))))
    expect(refused).toEqual({
      code: 'AI_TOKENS_INVALID_CONFIG',
      reason: 'a scheduled price exists'
    })
    expect(await rows(store)).toEqual(before)
  })

  /** A price now, while one is scheduled, is refused too: it would take over before the scheduled date. */
  it('refuses a price now while one is scheduled', async () => {
    const { service } = build()
    await service.upsertPrice(price(10n))
    await service.upsertPrice(price(20n, new Date(NOW + DAY_MS)))
    expect((await refusal(service.upsertPrice(price(30n)))).reason).toBe('a scheduled price exists')
  })

  /** A price later than the scheduled one needs no flag: the scheduled row runs until then. */
  it('accepts a price later than the scheduled one and ends the scheduled row there', async () => {
    const { service, store } = build()
    await service.upsertPrice(price(10n))
    const first = NOW + 10 * DAY_MS
    const second = NOW + 20 * DAY_MS
    await service.upsertPrice(price(20n, new Date(first)))
    await service.upsertPrice(price(30n, new Date(second)))
    expect(await rateAt(service, first + 1)).toBe(20n)
    expect(await rateAt(service, second)).toBe(30n)
    const scheduled = (await rows(store)).find((row) => row.inputNanoUsdPerMillion === 20n)
    expect(scheduled?.effectiveTo?.getTime()).toBe(second)
  })

  /** `replaceScheduled` supersedes the scheduled row at the new date without deleting it. */
  it('replaces a scheduled row when asked, and keeps it in the history', async () => {
    const { service, store } = build()
    await service.upsertPrice(price(10n))
    const at = NOW + 10 * DAY_MS
    await service.upsertPrice(price(20n, new Date(at)))
    await service.upsertPrice(price(30n, new Date(at)), { replaceScheduled: true })
    expect(await rateAt(service, at - 1)).toBe(10n)
    expect(await rateAt(service, at)).toBe(30n)
    const history = await rows(store)
    expect(history).toHaveLength(3)
    const replaced = history.find((row) => row.inputNanoUsdPerMillion === 20n)
    expect(replaced?.effectiveTo?.getTime()).toBe(at)
  })

  /** A flag that is not `true` leaves a scheduled row protected. */
  it('does not replace a scheduled row for replaceScheduled: false', async () => {
    const { service } = build()
    await service.upsertPrice(price(10n))
    await service.upsertPrice(price(20n, new Date(NOW + DAY_MS)))
    const refused = await refusal(
      service.upsertPrice(price(30n, new Date(NOW + DAY_MS)), { replaceScheduled: false })
    )
    expect(refused.reason).toBe('a scheduled price exists')
  })

  /** A scheduled row dated before a new one in the future stays and ends where the new one starts. */
  it('does not call a row that already started a scheduled one', async () => {
    const { service } = build()
    await service.upsertPrice(price(10n))
    const row = await service.upsertPrice(price(20n, new Date(NOW + 100)))
    expect(row.effectiveFrom.getTime()).toBe(NOW)
    expect(await rateAt(service, NOW)).toBe(20n)
  })
})

describe('PricingService.upsertPrice — options', () => {
  /** The options are validated before the store is read or written. */
  it.each([
    ['an actor that is not text', { actor: 7 }, 'actor must be text'],
    ['an empty reason', { reason: '' }, 'reason must be from 1 to 500 characters'],
    [
      'a reason of 501 characters',
      { reason: 'x'.repeat(501) },
      'reason must be from 1 to 500 characters'
    ],
    [
      'a flag that is not a boolean',
      { replaceScheduled: 'yes' },
      'replaceScheduled must be a boolean'
    ]
  ])('refuses %s before any write', async (_name, given, reason) => {
    const { service, store } = build()
    const refused = await refusal(service.upsertPrice(price(10n), given as never))
    expect(refused.code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(String(refused.reason)).toContain(reason.split(' ')[0] ?? '')
    expect(await rows(store)).toEqual([])
  })

  /** A reason of 1 and of 500 characters is kept. */
  it.each([1, 500])('keeps a reason of %i characters', async (length) => {
    const { service, heard } = build()
    await service.upsertPrice(price(10n), { reason: 'r'.repeat(length) })
    expect(heard[0]?.details.reason).toBe('r'.repeat(length))
  })
})

describe('PricingService.upsertPrice — the audit event', () => {
  /** The event names the tuple, the new row, the row it ended, the rates as text, and the platform-wide tenant. */
  it('emits ai_tokens.price.upserted with the details of the change', async () => {
    const { service, heard } = build()
    const first = await service.upsertPrice(price(10n))
    const at = new Date(NOW + 10 * DAY_MS)
    const row = await service.upsertPrice(
      { ...price(2_000_000_000_000n, at), outputNanoUsdPerMillion: 4n },
      { actor: 'ops-1', reason: 'vendor increase' }
    )
    expect(heard).toHaveLength(2)
    expect(heard[1]).toEqual({
      action: 'ai_tokens.price.upserted',
      actor: 'ops-1',
      details: {
        tenantId: '',
        provider: 'openai',
        model: 'gpt-5',
        operation: 'chat',
        serviceTier: 'standard',
        priceVersionId: row.id,
        effectiveFrom: at.toISOString(),
        supersededPriceVersionId: first.id,
        closedPriceVersionIds: [first.id],
        replacedScheduledPriceVersionIds: [],
        rates: heard[1]?.details.rates,
        tierThresholdTokens: null,
        unitRates: {},
        reason: 'vendor increase'
      }
    })
    expect(heard[1]?.details.rates).toMatchObject({
      inputNanoUsdPerMillion: '2000000000000',
      outputNanoUsdPerMillion: '4'
    })
    expect(heard[0]?.details.supersededPriceVersionId).toBeNull()
  })

  /** A price with a tier threshold and unit rates says so in the event: the audit trail holds the whole tariff. */
  it('puts the tier threshold and the unit rates of the new price in the event', async () => {
    const { service, heard } = build()
    await service.upsertPrice({
      ...price(10n),
      tierThresholdTokens: 200_000,
      unitRates: { web_search: 1_000n }
    })
    expect(heard[0]?.details).toMatchObject({
      tierThresholdTokens: 200_000,
      unitRates: { web_search: '1000' }
    })
  })

  /** Every row the change ended or replaced is named, not just one. */
  it('names every row it closed and every scheduled row it replaced', async () => {
    const { service, heard } = build()
    const current = await service.upsertPrice(price(10n))
    const at = NOW + 10 * DAY_MS
    const scheduled = await service.upsertPrice(price(20n, new Date(at)))
    await service.upsertPrice(price(30n, new Date(at)), { replaceScheduled: true })
    const details = heard[2]?.details
    expect(details?.closedPriceVersionIds).toEqual([])
    expect(details?.replacedScheduledPriceVersionIds).toEqual([scheduled.id])
    expect(details?.supersededPriceVersionId).toBe(scheduled.id)
    expect(heard[1]?.details.closedPriceVersionIds).toEqual([current.id])
  })

  /** The actor is on the event only: never in the row, and an event without one carries none. */
  it('keeps the actor out of the price row', async () => {
    const { service, heard, store } = build()
    await service.upsertPrice(price(10n), { actor: 'ops-1' })
    await service.upsertPrice(price(20n, new Date(NOW + DAY_MS)))
    expect(heard[0]?.actor).toBe('ops-1')
    expect('actor' in (heard[1] ?? {})).toBe(false)
    expect(
      JSON.stringify(await rows(store), (_k, v: unknown) =>
        typeof v === 'bigint' ? v.toString() : v
      )
    ).not.toContain('ops-1')
  })

  /** A hook that throws never fails a price that is already stored. */
  it('stores the price when the audit hook throws', async () => {
    const store = new InMemoryPricingStore()
    const service = new PricingService(
      {
        pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 1, modelAliases: {} }
      } as ResolvedAiTokensOptions,
      store,
      () => NOW,
      {
        audit: (): never => {
          throw new Error('sink down')
        }
      }
    )
    await expect(service.upsertPrice(price(10n))).resolves.toMatchObject({
      inputNanoUsdPerMillion: 10n
    })
    expect(await rows(store)).toHaveLength(1)
  })
})

describe('PricingService — the rate cache and a scheduled price', () => {
  /** A cached answer stops at the date its row ends, even inside the TTL. */
  it('does not serve the old row past the new row effectiveFrom', async () => {
    const { service, clock } = build(DAY_MS * 30)
    await service.upsertPrice(price(10n))
    const at = NOW + 60_000
    await service.upsertPrice(price(20n, new Date(at)))
    expect(await rateAt(service, NOW)).toBe(10n)
    clock.now = at
    expect(await rateAt(service, NOW)).toBe(10n)
    expect(await rateAt(service, at)).toBe(20n)
    clock.now = at - 1
    expect(await rateAt(service, at - 1)).toBe(10n)
  })

  /** A cached answer is not served at an instant before its row began, even in the same cache bucket. */
  it('does not serve a later row at an earlier instant of the same bucket', async () => {
    const { service } = build(DAY_MS * 30)
    await service.upsertPrice(price(10n))
    const at = NOW + 60_000
    await service.upsertPrice(price(20n, new Date(at)))
    expect(await rateAt(service, at + 1)).toBe(20n)
    expect(await rateAt(service, at - 1)).toBe(10n)
  })

  /** A cached answer is not served at an instant after its row ended, even when the clock has not moved. */
  it('does not serve an ended row at a later instant of the same bucket', async () => {
    const { service } = build(DAY_MS * 30)
    await service.upsertPrice(price(10n))
    const at = NOW + 60_000
    await service.upsertPrice(price(20n, new Date(at)))
    expect(await rateAt(service, at - 1)).toBe(10n)
    expect(await rateAt(service, at + 1)).toBe(20n)
  })

  /** A cached miss answers the instant it was resolved for, so a price written behind the service stays unseen at that instant until the entry expires. */
  it('serves a cached miss until a price is written', async () => {
    const { service, store } = build(DAY_MS)
    expect(await rateAt(service, NOW)).toBeUndefined()
    await store.upsertPrice(price(10n, new Date(NOW - 1)))
    expect(await rateAt(service, NOW)).toBeUndefined()
  })

  /** The TTL still bounds an answer whose row never ends. */
  it('keeps the TTL for a row that never ends', async () => {
    const { service, store, clock } = build(1000)
    await service.upsertPrice(price(10n))
    expect(await rateAt(service, NOW)).toBe(10n)
    await store.upsertPrice(price(20n, new Date(NOW + 1)))
    expect(await rateAt(service, NOW + 1)).toBe(10n)
    clock.now = NOW + 1000
    expect(await rateAt(service, NOW + 1)).toBe(20n)
  })
})

describe('PricingService — what a cached answer is bound to', () => {
  /** The instant a row began is inside its interval, so a cached answer is served at exactly that instant. */
  it('serves a cached row at the instant it began', async () => {
    const { service, store } = build(DAY_MS)
    await service.upsertPrice(price(10n))
    expect(await rateAt(service, NOW)).toBe(10n)
    await store.upsertPrice(price(20n, new Date(NOW)))
    expect(await rateAt(service, NOW)).toBe(10n)
  })

  /** A row that ended exactly now still answers an earlier instant, and that answer is cached for the TTL. */
  it('caches the answer of a row that ended exactly now', async () => {
    const { service, store, clock } = build(DAY_MS)
    await service.upsertPrice(price(10n))
    clock.now = NOW + 3_600_000
    await service.upsertPrice(price(20n))
    expect(await rateAt(service, NOW + 10)).toBe(10n)
    await store.upsertPrice(price(30n, new Date(NOW + 5)))
    expect(await rateAt(service, NOW + 10)).toBe(10n)
  })

  /** A row that ended long ago answers an earlier instant, and that answer is cached for the TTL too. */
  it('caches the answer of a row that ended before now', async () => {
    const { service, store, clock } = build(DAY_MS)
    await service.upsertPrice(price(10n))
    clock.now = NOW + 3_600_000
    await service.upsertPrice(price(20n))
    clock.now = NOW + 7_200_000
    expect(await rateAt(service, NOW + 10)).toBe(10n)
    await store.upsertPrice(price(30n, new Date(NOW + 5)))
    expect(await rateAt(service, NOW + 10)).toBe(10n)
  })

  /** A row that ends beyond the TTL is still bounded by the TTL. */
  it('drops the answer of a row that ends far ahead once the TTL has passed', async () => {
    const { service, store, clock } = build(1000)
    await service.upsertPrice(price(10n))
    await service.upsertPrice(price(20n, new Date(NOW + DAY_MS)))
    expect(await rateAt(service, NOW)).toBe(10n)
    await store.upsertPrice(price(30n, new Date(NOW)))
    clock.now = NOW + 1000
    expect(await rateAt(service, NOW)).toBe(30n)
  })

  /** A price with a service tier is checked against the history of that tier, not the standard one. */
  it('refuses a price now while one is scheduled in the same service tier', async () => {
    const { service } = build()
    const tier = (input: bigint, at?: Date): NewPriceVersion => ({
      ...price(input, at),
      serviceTier: 'priority'
    })
    await service.upsertPrice(tier(10n))
    await service.upsertPrice(tier(20n, new Date(NOW + DAY_MS)))
    const refused = await refusal(service.upsertPrice(tier(30n)))
    expect(refused.reason).toBe('a scheduled price exists')
  })
})

describe('PricingService — a price scheduled after a miss', () => {
  /** A miss holds only until the price scheduled after it starts, so that price answers from its own instant. */
  it('answers with the scheduled price at its start, though a miss was cached just before', async () => {
    const { service } = build()
    await service.upsertPrice(price(10n, new Date(NOW + 60_000)))
    expect(await rateAt(service, NOW)).toBeUndefined()
    expect(await rateAt(service, NOW + 60_000)).toBe(10n)
  })
})

describe('PricingService.upsertPrice — the rule runs where the history is read', () => {
  /** Two calls for one date both read the history before either writes; the store makes the second read see the first row. */
  it('refuses the second of two concurrent prices for one date', async () => {
    const { service, store, heard } = build()
    const date = new Date(NOW + DAY_MS)
    const settled = await Promise.allSettled([
      service.upsertPrice(price(1n, date)),
      service.upsertPrice(price(2n, date))
    ])
    expect(settled.map((each) => each.status)).toEqual(['fulfilled', 'rejected'])
    expect(await rateAt(service, NOW + DAY_MS)).toBe(1n)
    expect((await rows(store)).filter((row) => row.effectiveTo === null)).toHaveLength(1)
    expect(heard).toHaveLength(1)
  })

  /** With `replaceScheduled` both succeed, and whichever wrote second names the row the other one wrote. */
  it('audits the row a concurrent replacement ended', async () => {
    const { service, store, heard } = build()
    const date = new Date(NOW + DAY_MS)
    const [one, other] = await Promise.all([
      service.upsertPrice(price(1n, date), { replaceScheduled: true }),
      service.upsertPrice(price(2n, date), { replaceScheduled: true })
    ])
    const open = (await rows(store)).filter((row) => row.effectiveTo === null)
    expect(open).toHaveLength(1)
    const survivor = open[0]?.id === one.id ? one : other
    const ended = survivor === one ? other : one
    expect(heard).toHaveLength(2)
    expect(heard.flatMap((event) => event.details.replacedScheduledPriceVersionIds)).toEqual([
      ended.id
    ])
    expect(await rateAt(service, NOW + DAY_MS)).toBe(survivor === one ? 1n : 2n)
  })

  /** The date written is the one the rule answered, whatever the store was handed. */
  it('writes the row at the date the rule decided', async () => {
    const { service } = build()
    const row = await service.upsertPrice(price(1n, new Date(NOW + 1000)))
    expect(row.effectiveFrom.getTime()).toBe(NOW)
  })

  /** A store that never runs the rule wrote the row unchecked: the call fails loudly and the cache is not kept. */
  it('fails when the store did not run the rule', async () => {
    const { service, store } = build()
    const ignoring: IPricingStore = {
      upsertPriceVersion: (input: NewPriceVersion): Promise<PriceVersion> =>
        store.upsertPrice(input),
      resolveRate: store.resolveRate.bind(store),
      nextPriceFrom: store.nextPriceFrom.bind(store),
      getPriceHistory: store.getPriceHistory.bind(store),
      listModels: store.listModels.bind(store)
    }
    const legacy = new PricingService(
      {
        pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 300_000, modelAliases: {} }
      } as ResolvedAiTokensOptions,
      ignoring,
      () => NOW
    )
    const refused = await refusal(legacy.upsertPrice(price(1n)))
    expect(refused).toEqual({
      code: 'AI_TOKENS_INVALID_CONFIG',
      reason: 'the pricing store did not apply the upsert rule'
    })
    expect(service).toBeDefined()
  })

  /** A store written for an earlier version has `upsertPrice` and no `upsertPriceVersion`: it is refused before any write. */
  it('refuses a store without upsertPriceVersion when it is built', () => {
    const earlier = new InMemoryPricingStore()
    const write = jest.spyOn(earlier, 'upsertPrice')
    const old = {
      upsertPrice: earlier.upsertPrice.bind(earlier),
      resolveRate: earlier.resolveRate.bind(earlier),
      getPriceHistory: earlier.getPriceHistory.bind(earlier),
      listModels: earlier.listModels.bind(earlier)
    } as unknown as IPricingStore
    const options = {
      pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 300_000, modelAliases: {} }
    } as ResolvedAiTokensOptions
    let thrown: unknown
    try {
      new PricingService(options, old, () => NOW)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({
      response: {
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'the pricing store has no upsertPriceVersion' }
        }
      }
    })
    expect(write).not.toHaveBeenCalled()
  })
})

describe('PricingService.seedFromSnapshot — a scheduled price', () => {
  /** A later boot adds nothing to a tuple that has a scheduled or a replaced row. */
  it('leaves scheduled and replaced rows as they are', async () => {
    const { service, store } = build()
    await service.seedFromSnapshot()
    const seeded = (await rows(store))[0]
    if (seeded === undefined) throw new Error('seed row missing')
    const at = NOW + DAY_MS
    // A stored row carries the `id` and the `effectiveTo` the store gave it, which an upsert does not take.
    const { id: _id, effectiveTo: _effectiveTo, ...given } = seeded
    await service.upsertPrice({
      ...given,
      inputNanoUsdPerMillion: 5n,
      effectiveFrom: new Date(at)
    })
    await service.upsertPrice(
      { ...given, inputNanoUsdPerMillion: 6n, effectiveFrom: new Date(at) },
      { replaceScheduled: true }
    )
    const before = await rows(store)
    await service.seedFromSnapshot()
    expect(await rows(store)).toEqual(before)
  })
})

describe('PricingService — a fallback row cached before a higher-priority price starts', () => {
  const START = NOW + 60_000

  /** The input rate for `model` (with an optional `baseModel`) at `at`. */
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

  /** A baseModel row is a fallback below the exact model, so the exact price answers from its own start. */
  it('answers with the exact price at its start though the baseModel row was cached before', async () => {
    const { service } = build()
    await service.upsertPrice({ ...price(5n), model: 'base-m' })
    await service.upsertPrice({ ...price(10n, new Date(START)), model: 'exact-m' })
    expect(await rate(service, 'exact-m', NOW, 'base-m')).toBe(5n)
    expect(await rate(service, 'exact-m', START, 'base-m')).toBe(10n)
  })

  /** An alias row is a fallback below the baseModel and the exact model, and above the prefix match. */
  it('answers with the alias price at its start though a prefix row was cached before', async () => {
    const { service } = build(300_000, { 'gpt-5-turbo': 'alias-m' })
    await service.upsertPrice(price(5n))
    await service.upsertPrice({ ...price(10n, new Date(START)), model: 'alias-m' })
    expect(await rate(service, 'gpt-5-turbo', NOW)).toBe(5n)
    expect(await rate(service, 'gpt-5-turbo', START)).toBe(10n)
  })

  /** The exact model's own row keeps its interval, and a fallback row is cached for its interval too. */
  it('keeps an exact row and a fallback row cached across instants', async () => {
    const { service, store } = build()
    await service.upsertPrice(price(5n))
    await service.upsertPrice({ ...price(7n), model: 'base-m' })
    const reads = jest.spyOn(store, 'resolveRate')
    await rate(service, 'gpt-5', NOW)
    await rate(service, 'gpt-5', NOW + 1000)
    expect(reads).toHaveBeenCalledTimes(1)
    reads.mockClear()
    await rate(service, 'unlisted', NOW, 'base-m')
    await rate(service, 'unlisted', NOW + 1000, 'base-m')
    expect(reads).toHaveBeenCalledTimes(2)
  })
})
