/**
 * @fileoverview The checks every admin action makes on its parameters before it calls a service: who acted, why, under which key, how
 * much money. A value the delegated service would refuse on its own is refused here first as `AI_TOKENS_INVALID_QUERY`, so a caller's bad
 * input never comes back as a configuration error and never reaches a store or an audit event.
 * @layer admin
 */

import { creditsToNanoUsd } from '@bymax-one/nest-ai-tokens'
import { invalid, text } from '../admin-validation'
import { isDate } from '../../shared/utils/is-date'
import { isMeteringWalletKey, isReservedWalletKey } from '../../server/utils/wallet-keys'

/** The longest reason, in UTF-16 code units, counted after the text is trimmed. */
export const MAX_REASON_LENGTH = 500

/** The largest and smallest signed 64-bit amount, which no stored amount may pass. */
const MAX_AMOUNT = 9_223_372_036_854_775_807n
const MIN_AMOUNT = -MAX_AMOUNT - 1n

/** The first instant, 0001-01-01T00:00:00.000Z, and the last, 9999-12-31T23:59:59.999Z, that a date may name, in milliseconds. */
const FIRST_INSTANT = -62_135_596_800_000
const LAST_INSTANT = 253_402_300_799_999

/** The largest priority a grant holds, a signed 32-bit integer. */
const MAX_PRIORITY = 2_147_483_647

/** An amount written as nano-USD: an optional leading `-` and 1 to 30 digits. */
const NANO_USD = /^-?[0-9]{1,30}$/

/** A surrogate with no partner, which UTF-8 would write as U+FFFD. */
const LONE_SURROGATE = /\p{Cs}/u

/** The two members an amount may be written with. */
const MONEY_MEMBERS: readonly string[] = ['nanoUsd', 'credits']

/**
 * Who acted: the operator the host read from its verified session.
 *
 * @param value What the caller gave.
 * @returns The actor.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `actor` unless it is an identifier, as {@link text} reads one.
 */
export function actor(value: unknown): string {
  return text('actor', value)
}

/**
 * The key that makes a retried request a replay. Two groups of keys are refused: the store's own (`activate:` and `expiry:`, which the SQL
 * store refuses too) and the ones metering writes in the wallet (`hold:`, `hold-rollback:`, `record:`, `record-rollback:`, `capture:`,
 * `release:` and `reverse:`), where an operator entry would make a later write of metering conflict. A key that holds one of these words
 * later in the text is a caller's key.
 *
 * @param value What the caller gave.
 * @returns The key.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `idempotencyKey` unless it is an identifier, as {@link text} reads one, that starts with none of those prefixes.
 */
export function idempotencyKey(value: unknown): string {
  const key = text('idempotencyKey', value)
  if (isReservedWalletKey(key) || isMeteringWalletKey(key)) throw invalid('idempotencyKey')
  return key
}

/**
 * Why the action was taken.
 *
 * @param value What the caller gave.
 * @returns The reason, trimmed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `reason` unless it is text of 1 to {@link MAX_REASON_LENGTH} characters
 * after trimming, with no NUL and no unpaired surrogate.
 */
export function reason(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\u0000') || LONE_SURROGATE.test(value)) {
    throw invalid('reason')
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_REASON_LENGTH) throw invalid('reason')
  return trimmed
}

/** The amount a text states, in nano-USD; a text outside its grammar, or one that is not a whole nano-USD, is not an amount. */
function amountOf(member: string, written: string, creditRateNanoUsd: bigint): bigint | null {
  if (member === 'nanoUsd') return NANO_USD.test(written) ? BigInt(written) : null
  try {
    return creditsToNanoUsd(written, creditRateNanoUsd)
  } catch {
    return null
  }
}

/**
 * An amount of money, written either as nano-USD or as credits and never as a number.
 *
 * @param argument The parameter name, for the refusal.
 * @param value What the caller gave: an object with exactly one of `nanoUsd` and `credits`, each a string.
 * @param creditRateNanoUsd What one credit is worth, used only for a `credits` amount.
 * @returns The amount in nano-USD. `-0` and `-0.000` are zero.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `argument` for both members, neither, another name, a value that is not a
 * string of the grammar (an exponent, a `+`, white space), a credits amount that does not land on a whole nano-USD, or a result outside
 * -9223372036854775808 to 9223372036854775807.
 */
export function money(argument: string, value: unknown, creditRateNanoUsd: bigint): bigint {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(argument)
  const members = Object.keys(value)
  const member = members[0]
  if (members.length !== 1 || member === undefined || !MONEY_MEMBERS.includes(member)) {
    throw invalid(argument)
  }
  const written = (value as Readonly<Record<string, unknown>>)[member]
  const amount = typeof written === 'string' ? amountOf(member, written, creditRateNanoUsd) : null
  if (amount === null || amount > MAX_AMOUNT || amount < MIN_AMOUNT) throw invalid(argument)
  return amount
}

/**
 * An optional instant.
 *
 * @param argument The parameter name, for the refusal.
 * @param value What the caller gave, or `undefined`.
 * @returns A copy of the date, or `undefined`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `argument` for anything but a valid `Date` from the year 1 to the year 9999.
 */
export function optionalInstant(argument: string, value: unknown): Date | undefined {
  if (value === undefined) return undefined
  const time = isDate(value) ? Date.prototype.getTime.call(value) : Number.NaN
  if (Number.isNaN(time) || time < FIRST_INSTANT || time > LAST_INSTANT) throw invalid(argument)
  return new Date(time)
}

/**
 * An optional grant priority.
 *
 * @param value What the caller gave, or `undefined`.
 * @returns The priority, or `undefined`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `priority` unless it is a whole number of 32 bits.
 */
export function optionalPriority(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value > MAX_PRIORITY ||
    value < -MAX_PRIORITY - 1
  ) {
    throw invalid('priority')
  }
  return value
}
