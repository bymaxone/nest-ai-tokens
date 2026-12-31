/**
 * @fileoverview The price action of the admin plane: save a price version. It parses its parameters in full before it calls the pricing
 * service once; the service plans the date, ends and replaces rows, writes and emits the one `ai_tokens.audit` event, so this layer holds
 * no pricing logic. Markup is global and no action sets it.
 * @layer admin
 */

import { AI_OPERATIONS, SERVICE_TIERS } from '@bymax-one/nest-ai-tokens'
import type { AiOperation, NewPriceVersion, PricingService } from '@bymax-one/nest-ai-tokens'
import { priceView } from '../admin-price-views'
import { readNow, type AdminReadContext } from '../admin-reads-common'
import { oneOf } from '../admin-usage-query'
import { asQuery, hasOtherName, invalid, readParams, text } from '../admin-validation'
import type { PriceView } from '../admin-views.types'
import { actor, optionalInstant, reason } from './admin-action-input'

/** What the price action needs of the module. */
export interface PriceActionContext {
  /** The pricing service. */
  readonly pricing: PricingService
  /** The context the view is judged in: its clock says whether the stored row is `current` or `scheduled`. */
  readonly read: AdminReadContext
}

/** The rates of a price version a caller may name: the ones the row holds as nano-USD per million tokens. */
export const PRICE_RATE_FIELDS = [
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

/** Whether two types are the same one. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Compiles only for `true`. */
type Assert<T extends true> = T

/** The compiler refuses a rate of the stored row that this list lacks, and a name here that the row does not hold. */
export type RateFieldsMatchTheRow = Assert<
  Same<
    (typeof PRICE_RATE_FIELDS)[number],
    Extract<keyof NewPriceVersion, `${string}NanoUsdPerMillion`>
  >
>

/**
 * The operations a price is saved under: every one but `responses`, which resolution prices as `chat`, so a row stored under it would never
 * bill.
 */
const PRICE_OPERATIONS: readonly Exclude<AiOperation, 'responses'>[] = AI_OPERATIONS.filter(
  (operation): operation is Exclude<AiOperation, 'responses'> => operation !== 'responses'
)

/** A rate written as whole nano-USD: 1 to 30 digits and no sign, exponent or white space. */
const RATE = /^[0-9]{1,30}$/

/** The largest rate a row holds: 2^63 - 1. */
const MAX_RATE = 9_223_372_036_854_775_807n

/** The largest `tierThresholdTokens` the `Int` column of a price holds. */
const MAX_THRESHOLD = 2_147_483_647

/** A rate: a decimal string of whole nano-USD, never a number. */
function rateOf(argument: string, value: unknown): bigint {
  if (typeof value !== 'string' || !RATE.test(value)) throw invalid(argument)
  const rate = BigInt(value)
  if (rate > MAX_RATE) throw invalid(argument)
  return rate
}

/** A non-null object with no own name outside `members`, or a refusal naming `argument`. */
function shaped(
  argument: string,
  value: unknown,
  members: readonly string[] | null
): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(argument)
  if (members !== null && hasOtherName(value, members)) throw invalid(argument)
  return value as Readonly<Record<string, unknown>>
}

/** Whether a rate name is one of the two tier rates, which bill only above `tierThresholdTokens`. */
function isTierRate(name: string): boolean {
  return name.startsWith('tier')
}

/**
 * The rates a caller named, as bigints. At least one must be a base rate, since a price of tier rates alone would store every base rate as
 * free, and a tier rate needs `tierThresholdTokens`, since without it the rate can never apply. An explicit `'0'` is a rate.
 */
function ratesOf(
  value: unknown,
  hasThreshold: boolean
): Partial<Record<(typeof PRICE_RATE_FIELDS)[number], bigint>> {
  const given = shaped('rates', value, PRICE_RATE_FIELDS)
  const names = Object.keys(given)
  if (!names.some((name) => !isTierRate(name))) throw invalid('rates')
  if (!hasThreshold && names.some(isTierRate)) throw invalid('rates')
  return Object.fromEntries(names.map((name) => [name, rateOf(`rates.${name}`, given[name])]))
}

/** The rate of each non-token line item, by the exact key the normalizer emits. */
function unitRatesOf(value: unknown): Record<string, bigint> | undefined {
  if (value === undefined) return undefined
  const given = shaped('unitRates', value, null)
  return Object.fromEntries(
    Object.keys(given).map((unit) => [text('unitRates', unit), rateOf('unitRates', given[unit])])
  )
}

/** The token count above which the tier rates apply: a whole number the column holds. */
function thresholdOf(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_THRESHOLD
  )
    throw invalid('tierThresholdTokens')
  return value
}

/** An optional flag that is `true` or `false` and nothing else. */
function flag(argument: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw invalid(argument)
  return value
}

/**
 * Save a price version for a tariff key. The provider, model, operation and service tier are the key; no parameter edits a stored row, so a
 * change is a new version that takes effect at `effectiveFrom` and ends the one in force there.
 *
 * @param context What the action runs in.
 * @param value An `UpsertPriceParams`.
 * @returns The stored version, `scheduled` when it starts after now.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` for a parameter of the wrong form, the operation `responses` (which `chat` prices),
 * rates with no base rate, or a tier rate without `tierThresholdTokens`; also for a rate or unit rate above 2^63 - 1, a model id that
 * normalizes to nothing, a date in the past (naming `effectiveFrom`) and a scheduled price that is not replaced (naming `replaceScheduled`).
 * `AI_TOKENS_INVALID_CONFIG` stays for a pricing store that did not apply the rule.
 */
export async function upsertPrice(context: PriceActionContext, value: unknown): Promise<PriceView> {
  const given = readParams(value, [
    'provider',
    'model',
    'operation',
    'serviceTier',
    'rates',
    'unitRates',
    'tierThresholdTokens',
    'effectiveFrom',
    'reason',
    'actor',
    'replaceScheduled'
  ])
  const unitRates = unitRatesOf(given.unitRates)
  const tierThresholdTokens = thresholdOf(given.tierThresholdTokens)
  const effectiveFrom = optionalInstant('effectiveFrom', given.effectiveFrom)
  const replaceScheduled = flag('replaceScheduled', given.replaceScheduled)
  const input: NewPriceVersion = {
    provider: text('provider', given.provider),
    model: text('model', given.model),
    operation: oneOf('operation', given.operation, PRICE_OPERATIONS),
    ...ratesOf(given.rates, tierThresholdTokens !== undefined),
    source: 'manual',
    ...(given.serviceTier === undefined
      ? {}
      : { serviceTier: oneOf('serviceTier', given.serviceTier, SERVICE_TIERS) }),
    ...(unitRates === undefined ? {} : { unitRates }),
    ...(tierThresholdTokens === undefined ? {} : { tierThresholdTokens }),
    ...(effectiveFrom === undefined ? {} : { effectiveFrom })
  }
  const options = {
    actor: actor(given.actor),
    reason: reason(given.reason),
    ...(replaceScheduled === undefined ? {} : { replaceScheduled })
  }
  const row = await asQuery(() => context.pricing.upsertPrice(input, options))
  return priceView(row, readNow(context.read))
}
