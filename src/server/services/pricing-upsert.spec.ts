/**
 * @fileoverview The rules of a price upsert on their own: the text of each refusal, which rows a plan ends or replaces whatever order the
 * store lists them in, and the exact audit details of a change.
 * @layer server
 */

import type { PriceVersion } from '../../shared'
import type { AiTokensException } from '../errors'
import { planUpsert, priceAuditDetails, readUpsertOptions } from './pricing-upsert'

const NOW = Date.parse('2026-06-01T00:00:00.000Z')
const DAY_MS = 86_400_000

/** The text a refusal gives as its reason, or fails the test when the call did not refuse. */
function reasonOf(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    const body = (error as AiTokensException).getResponse() as {
      error: { details?: Record<string, unknown> }
    }
    return body.error.details?.reason
  }
  throw new Error('the call was not refused')
}

/** A row of the suite's tuple, from `from` to `to` (`null` for an open row). */
function row(id: string, from: number, to: number | null): PriceVersion {
  return {
    id,
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 10n,
    outputNanoUsdPerMillion: 20n,
    cacheReadNanoUsdPerMillion: 0n,
    cacheWrite5mNanoUsdPerMillion: 0n,
    cacheWrite1hNanoUsdPerMillion: 0n,
    reasoningNanoUsdPerMillion: 0n,
    audioInNanoUsdPerMillion: 0n,
    audioOutNanoUsdPerMillion: 0n,
    imageInNanoUsdPerMillion: 0n,
    imageOutNanoUsdPerMillion: 0n,
    currency: 'USD',
    effectiveFrom: new Date(from),
    effectiveTo: to === null ? null : new Date(to),
    source: 'manual'
  }
}

describe('readUpsertOptions — what a refusal says', () => {
  /** Each refusal names the option the host got wrong, in full. */
  it.each([
    ['options that are not an object', 5, 'options must be an object'],
    ['a reason that is not text', { reason: 5 }, 'reason must be a string'],
    ['an empty reason', { reason: '' }, 'reason must be from 1 to 500 characters'],
    ['a flag that is not a boolean', { replaceScheduled: 1 }, 'replaceScheduled must be a boolean']
  ])('says why %s is refused', (_name, given, text) => {
    expect(reasonOf(() => readUpsertOptions(given))).toBe(text)
  })

  /** An option that cannot be read is named by its path, so the host finds it. */
  it.each(['reason', 'replaceScheduled'])('names options.%s when it cannot be read', (key) => {
    const given = {
      get [key](): never {
        throw new Error('hostile')
      }
    }
    expect(reasonOf(() => readUpsertOptions(given))).toBe(`options.${key} could not be read`)
  })

  /** No options at all means no actor, no reason and no replacement. */
  it('reads absent options as the defaults', () => {
    expect(readUpsertOptions(undefined)).toEqual({
      actor: undefined,
      reason: undefined,
      replaceScheduled: false
    })
  })
})

describe('planUpsert — which rows a change ends and replaces', () => {
  const from = (
    history: PriceVersion[],
    at?: number,
    replace = false
  ): ReturnType<typeof planUpsert> =>
    planUpsert(history, at === undefined ? undefined : new Date(at), NOW, replace)

  /** A row an earlier replacement ended where it began never answers, so it is neither ended nor replaced. */
  it('ignores a row that ends where it began', () => {
    const plan = from([
      row('old', NOW - DAY_MS, NOW + DAY_MS),
      row('gone', NOW + DAY_MS, NOW + DAY_MS)
    ])
    expect(plan.closed.map((each) => each.id)).toEqual(['old'])
    expect(plan.replaced).toEqual([])
    expect(plan.inForce?.id).toBe('old')
  })

  /** A row that ends later than it began is a live row, not a collapsed one, while its end is still ahead. */
  it('keeps a row that is ended by a scheduled successor', () => {
    const history = [row('a', NOW - DAY_MS, NOW + DAY_MS), row('b', NOW + DAY_MS, null)]
    const plan = from(history, undefined, true)
    expect(plan.inForce?.id).toBe('a')
    expect(plan.closed.map((each) => each.id)).toEqual(['a'])
    expect(plan.replaced.map((each) => each.id)).toEqual(['b'])
  })

  /** The row in force is the one that began by the date, whatever order the store lists the rows in. */
  it('picks the row in force from a history listed newest first', () => {
    const history = [row('b', NOW + DAY_MS, null), row('a', NOW - DAY_MS, NOW + DAY_MS)]
    const plan = from(history, undefined, true)
    expect(plan.inForce?.id).toBe('a')
  })

  /** A row that ended exactly at the date is not in force at it, the interval being half-open. */
  it('does not count a row that ended at the date', () => {
    const at = NOW + DAY_MS
    const plan = from([row('a', NOW - DAY_MS, at), row('b', at, null)], at, true)
    expect(plan.inForce?.id).toBe('b')
    expect(plan.closed).toEqual([])
    expect(plan.replaced.map((each) => each.id)).toEqual(['b'])
  })
})

describe('priceAuditDetails — the exact details of a change', () => {
  const plan = { effectiveFrom: new Date(NOW), inForce: undefined, closed: [], replaced: [] }

  /** Only the rates go in as text: a count, a text or an unset rate is not one. */
  it('lists the rates and nothing else', () => {
    const given = {
      ...row('x', NOW, null),
      legacyCount: 5n,
      tierInputNanoUsdPerMillion: undefined
    } as unknown as PriceVersion
    const rates = priceAuditDetails(given, plan, undefined).rates as Record<string, string>
    expect(Object.keys(rates).sort()).toEqual(
      [
        'audioInNanoUsdPerMillion',
        'audioOutNanoUsdPerMillion',
        'cacheReadNanoUsdPerMillion',
        'cacheWrite1hNanoUsdPerMillion',
        'cacheWrite5mNanoUsdPerMillion',
        'imageInNanoUsdPerMillion',
        'imageOutNanoUsdPerMillion',
        'inputNanoUsdPerMillion',
        'outputNanoUsdPerMillion',
        'reasoningNanoUsdPerMillion'
      ].sort()
    )
    expect(rates.inputNanoUsdPerMillion).toBe('10')
  })

  /** The tariff fields the rates do not hold: the tier threshold, `null` when absent, and every unit rate as decimal text. */
  it('records the tier threshold and the unit rates, as a view of the price shows them', () => {
    const plain = priceAuditDetails(row('x', NOW, null), plan, undefined)
    expect(plain.tierThresholdTokens).toBeNull()
    expect(plain.unitRates).toEqual({})
    const given = {
      ...row('x', NOW, null),
      tierThresholdTokens: 200_000,
      unitRates: { search: 5n }
    }
    const details = priceAuditDetails(given, plan, undefined)
    expect(details.tierThresholdTokens).toBe(200_000)
    expect(details.unitRates).toEqual({ search: '5' })
  })

  /** A unit named `__proto__` is an own key of the rates and stays one in the event: it never becomes a prototype. */
  it('keeps a unit named __proto__ as an own key of the unit rates', () => {
    const unitRates = JSON.parse('{"__proto__": 7, "search": 5}') as unknown as Record<
      string,
      bigint
    >
    Object.defineProperty(unitRates, '__proto__', { value: 7n, enumerable: true })
    const given = { ...row('x', NOW, null), unitRates }
    const recorded = priceAuditDetails(given, plan, undefined).unitRates as Record<string, string>
    expect(Object.keys(recorded).sort()).toEqual(['__proto__', 'search'])
    expect(Object.getPrototypeOf(recorded)).toBe(Object.prototype)
  })

  /** A change without a reason carries no `reason` key at all. */
  it('leaves the reason key out when none was given', () => {
    expect('reason' in priceAuditDetails(row('x', NOW, null), plan, undefined)).toBe(false)
    expect(priceAuditDetails(row('x', NOW, null), plan, 'why').reason).toBe('why')
  })
})
