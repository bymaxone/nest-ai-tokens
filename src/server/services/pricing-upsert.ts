/**
 * @fileoverview The rules of a price upsert, kept apart from the service so each can be read and tested on its own: the options of the call,
 * the date a new price takes effect, which rows it ends and which scheduled rows it replaces, and the audit details that name them.
 * @layer server
 */

import type { NewPriceVersion, PriceVersion } from '../../shared'
import { markCallerRefusal } from '../../shared/utils/caller-refusal'
import { AiTokensException } from '../errors'
import type { AdminCallOptions } from '../interfaces/admin-options.interface'
import { readActorOption } from '../utils/actor'
import { assertObject, assertText, labelOf, readField } from '../utils/argument-guards'
import { normalizeModelId } from '../utils/model-id'
import { isNonNegativeBigint } from '../utils/numeric-guards'

/** What a host may pass besides the price: who made the change, why, and whether it may replace a scheduled price. */
export interface UpsertPriceOptions extends AdminCallOptions {
  /** Why the price changed, 1 to 500 characters. It reaches the audit event only. */
  reason?: string
  /** Let a price dated on or before a scheduled one replace it. Default `false`: such a call is refused. */
  replaceScheduled?: boolean
}

/** The options of an upsert once read and checked. */
export interface ReadUpsertOptions {
  actor: string | undefined
  reason: string | undefined
  replaceScheduled: boolean
}

/** How far a given `effectiveFrom` may sit from the clock and still mean "now"; the tolerance `getBalance` applies to `asOf`. */
export const PRICE_CLOCK_TOLERANCE_MS = 5000

/** The longest `reason`, in UTF-16 code units. */
export const MAX_PRICE_REASON_LENGTH = 500

/** The typed refusal of an upsert; the reason names the rule and never repeats a value. */
function refused(reason: string, argument?: string): AiTokensException {
  const error = new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
  return argument === undefined ? error : markCallerRefusal(error, argument)
}

/**
 * Refuse a price that could never bill as saved or that its column cannot hold, before the store is read or written: the operation
 * `responses` (resolution prices it as `chat`, so a row under `responses` is never found), a model id that normalizes to nothing
 * (`models/`, `us.`: the prefix match would let it answer every model) and a unit rate that is not a bigint from 0
 * to 2^63 - 1, the range of every other rate.
 *
 * @param input The price the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the rule.
 */
export function assertStorable(input: NewPriceVersion): void {
  if (input.operation === 'responses')
    throw refused("operation 'responses' is priced by 'chat': save the price under 'chat'")
  if (normalizeModelId(input.model) === '')
    throw refused(
      'model must name a model: an id that is only a prefix or blank matches every model',
      'model'
    )
  const units: unknown = input.unitRates
  if (units === undefined) return
  if (typeof units !== 'object' || units === null || Array.isArray(units))
    throw refused('unitRates must be an object of bigint rates')
  for (const [unit, rate] of Object.entries(units)) {
    if (!isNonNegativeBigint(rate))
      throw refused(`unitRates.${labelOf(unit)} must be a bigint from 0 to 9223372036854775807`)
  }
}

/**
 * The options of an upsert, checked before anything is read from the store or written to it.
 *
 * @param options The options the caller passed, or `undefined`.
 * @returns The actor, the reason and the replace flag.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when an option is not of its type or the actor or reason is refused.
 */
export function readUpsertOptions(options: unknown): ReadUpsertOptions {
  if (options === undefined) return { actor: undefined, reason: undefined, replaceScheduled: false }
  assertObject('options', options)
  const actor = readActorOption(options, ['reason', 'replaceScheduled'])
  const reason = readField(options, 'reason', 'options.reason')
  if (reason !== undefined) {
    assertText('reason', reason)
    if (reason.length === 0 || reason.length > MAX_PRICE_REASON_LENGTH)
      throw refused(`reason must be from 1 to ${String(MAX_PRICE_REASON_LENGTH)} characters`)
  }
  const replace = readField(options, 'replaceScheduled', 'options.replaceScheduled')
  if (replace !== undefined && typeof replace !== 'boolean')
    throw refused('replaceScheduled must be a boolean')
  return { actor, reason, replaceScheduled: replace === true }
}

/** A row an earlier replacement already ended where it began: it never answers. */
function isCollapsed(row: PriceVersion): boolean {
  return row.effectiveTo !== null && row.effectiveTo.getTime() <= row.effectiveFrom.getTime()
}

/** What an upsert does to the history of one tuple. */
export interface UpsertPlan {
  /** The instant the new row takes effect. */
  effectiveFrom: Date
  /** The row that answered at that instant before the change, if any. */
  inForce: PriceVersion | undefined
  /** Rows that began before that instant and now end there. */
  closed: PriceVersion[]
  /** Scheduled rows dated at or after that instant, which now end where they began and never answer. */
  replaced: PriceVersion[]
}

/**
 * Decide the date of an upsert and what it ends, from the history of its tuple.
 *
 * @param history Every row of the tuple.
 * @param requested The `effectiveFrom` the caller passed, if any.
 * @param nowMs The clock, in epoch milliseconds.
 * @param replaceScheduled Whether a scheduled row may be replaced.
 * @returns The plan the store's statement carries out.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for a date in the past or a scheduled price that is not replaced.
 */
export function planUpsert(
  history: readonly PriceVersion[],
  requested: Date | undefined,
  nowMs: number,
  replaceScheduled: boolean
): UpsertPlan {
  const requestedMs = requested?.getTime() ?? nowMs
  if (requestedMs < nowMs - PRICE_CLOCK_TOLERANCE_MS)
    throw refused('effectiveFrom must not be in the past', 'effectiveFrom')
  const future = requestedMs > nowMs + PRICE_CLOCK_TOLERANCE_MS
  const effectiveFrom = future && requested !== undefined ? requested : new Date(nowMs)
  const at = effectiveFrom.getTime()
  const live = history.filter(
    (row) => !isCollapsed(row) && (row.effectiveTo === null || row.effectiveTo.getTime() > at)
  )
  const replaced = live.filter((row) => row.effectiveFrom.getTime() >= at)
  if (replaced.some((row) => row.effectiveFrom.getTime() > nowMs) && !replaceScheduled)
    throw refused('a scheduled price exists', 'replaceScheduled')
  const inForce = live.find((row) => row.effectiveFrom.getTime() <= at)
  return {
    effectiveFrom,
    inForce,
    closed: live.filter((row) => row.effectiveFrom.getTime() < at),
    replaced
  }
}

/** The rates of a price, as decimal strings: a `bigint` never goes through `Number`. */
function ratesOf(row: PriceVersion): Record<string, string> {
  const rates: Record<string, string> = {}
  for (const [key, value] of Object.entries(row)) {
    if (key.endsWith('NanoUsdPerMillion') && typeof value === 'bigint')
      rates[key] = value.toString()
  }
  return rates
}

/** The unit rates of a price, as decimal strings by own key: a unit named `__proto__` stays a key and never sets a prototype. */
function unitRatesOf(row: PriceVersion): Record<string, string> {
  return Object.fromEntries(
    Object.entries(row.unitRates ?? {}).map(([unit, rate]) => [unit, rate.toString()])
  )
}

/**
 * The audit details of an upsert: the new row, every row it ended or replaced, and the reason. Prices are platform-wide, so the tenant is
 * the empty string.
 *
 * @param row The row the store inserted.
 * @param plan What the upsert did to the tuple's history.
 * @param reason Why the price changed, when the caller said.
 * @returns The details of the `ai_tokens.price.upserted` event.
 */
export function priceAuditDetails(
  row: PriceVersion,
  plan: UpsertPlan,
  reason: string | undefined
): Record<string, unknown> {
  return {
    tenantId: '',
    provider: row.provider,
    model: row.model,
    operation: row.operation,
    serviceTier: row.serviceTier,
    priceVersionId: row.id,
    effectiveFrom: row.effectiveFrom.toISOString(),
    supersededPriceVersionId: plan.inForce === undefined ? null : plan.inForce.id,
    closedPriceVersionIds: plan.closed.map((each) => each.id),
    replacedScheduledPriceVersionIds: plan.replaced.map((each) => each.id),
    rates: ratesOf(row),
    tierThresholdTokens: row.tierThresholdTokens ?? null,
    unitRates: unitRatesOf(row),
    ...(reason === undefined ? {} : { reason })
  }
}
