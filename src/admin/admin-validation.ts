/**
 * @fileoverview The checks every admin read makes on its arguments before it touches a store: identifiers, page size and time window. A
 * bad argument is refused with a typed error and never clamped, so a caller learns of a typo and a bound is never silently moved.
 * @layer admin
 */

import { AiTokensException, WALLET_ENTRY_TYPES } from '@bymax-one/nest-ai-tokens'
import type { WalletEntryType } from '@bymax-one/nest-ai-tokens'
import { callerRefusalArgument } from '../shared/utils/caller-refusal'
import { isDate } from '../shared/utils/is-date'
import type { AdminOwner } from './admin-views.types'
import type { ResolvedAdminOptions } from './admin-options'

/** The longest identifier a read accepts, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 256

/**
 * What an id may not hold, since ids reach logs, headers and screens: a control character (C0, DEL, C1), a format character such as a
 * bidirectional override or a zero-width space, a line or paragraph separator, or a surrogate with no partner.
 */
const UNSAFE_TEXT = /\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}|\p{Cs}/u

/** The owner kinds a wallet can have. */
const OWNER_TYPES: readonly string[] = ['tenant', 'team', 'user']

/** The refusal of a malformed argument, naming only which one. */
export function invalid(argument: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_QUERY', undefined, { argument })
}

/** Whether a thrown value is an `AI_TOKENS_INVALID_CONFIG` refusal of the library. */
function isInvalidConfig(error: unknown): boolean {
  if (!(error instanceof AiTokensException)) return false
  return (
    (error.getResponse() as { readonly error: { readonly code: string } }).error.code ===
    'AI_TOKENS_INVALID_CONFIG'
  )
}

/**
 * Run a call of a service and answer a refusal that the caller's own value caused, which the service marks, as a bad query naming that
 * argument. Any other error, and every refusal of a module's configuration or of a store, passes as it is.
 *
 * @param run The call of the service.
 * @returns What the call answers.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming the argument for a marked `AI_TOKENS_INVALID_CONFIG`; anything else as thrown.
 */
export async function asQuery<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const argument = callerRefusalArgument(error)
    if (argument !== undefined && isInvalidConfig(error)) throw invalid(argument)
    throw error
  }
}

/** The refusal of an argument above a configured ceiling, naming only which one. */
export function exceeded(argument: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_LIMIT_EXCEEDED', undefined, { argument })
}

/**
 * An identifier: text that is not empty, is at most {@link MAX_TEXT_LENGTH} long and holds no NUL, which a store may read as the end of a string.
 *
 * @param argument The argument name, for the refusal.
 * @param value What the caller gave.
 * @returns `value`, now known to be text.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` for anything else.
 */
export function text(argument: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT_LENGTH) {
    throw invalid(argument)
  }
  if (UNSAFE_TEXT.test(value)) throw invalid(argument)
  return value
}

/** The names an owner or a scope holds. */
const OWNER_MEMBERS: readonly string[] = ['type', 'id']

/**
 * Whether an object holds an own name outside `members`.
 *
 * @param value The object.
 * @param members The names it may hold.
 * @returns `true` when it holds another own name.
 */
export function hasOtherName(value: object, members: readonly string[]): boolean {
  return Object.keys(value).some((key) => !members.includes(key))
}

/**
 * The owner of a wallet, as a fresh object so a later edit of the caller's own cannot change what was checked.
 *
 * @param value What the caller gave.
 * @returns The owner kind and its id.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `owner` when it holds a name other than `type` and `id`, and naming `owner.type`
 * or `owner.id` when the kind is unknown or the id is not an identifier.
 */
export function owner(value: unknown): AdminOwner {
  const given = value as { readonly type?: unknown; readonly id?: unknown } | null | undefined
  if (typeof given === 'object' && given !== null && hasOtherName(given, OWNER_MEMBERS))
    throw invalid('owner')
  const type = given?.type
  if (typeof type !== 'string' || !OWNER_TYPES.includes(type)) throw invalid('owner.type')
  return { type: type as AdminOwner['type'], id: text('owner.id', given?.id) }
}

/**
 * The size of a page.
 *
 * @param limit What the caller gave, or `undefined` for the default.
 * @param bounds The resolved admin options.
 * @returns The page size.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` for a value that is not a positive integer, and `AI_TOKENS_LIMIT_EXCEEDED` for one
 * above `maxPageSize`.
 */
export function pageLimit(limit: unknown, bounds: ResolvedAdminOptions): number {
  if (limit === undefined) return bounds.defaultPageSize
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    throw invalid('limit')
  }
  if (limit > bounds.maxPageSize) throw exceeded('limit')
  return limit
}

/** The first instant, 0001-01-01T00:00:00.000Z, and the last, 9999-12-31T23:59:59.999Z, that a date may name, in milliseconds. */
const FIRST_INSTANT = -62_135_596_800_000
const LAST_INSTANT = 253_402_300_799_999

/**
 * Whether `time` is a valid instant the database can store: from the year 1 to the year 9999. JS dates reach further, and the ISO text of
 * one that does is not accepted by PostgreSQL, so every date a read takes, and every date in a cursor, passes this first.
 *
 * @param time A time in milliseconds, possibly `NaN`.
 * @returns `true` for a finite instant within the stored years.
 */
export function isStorableInstant(time: number): boolean {
  return time >= FIRST_INSTANT && time <= LAST_INSTANT
}

/** `value` as a valid instant, or a refusal naming `argument`. */
export function instant(argument: string, value: unknown): number {
  const time = isDate(value) ? Date.prototype.getTime.call(value) : Number.NaN
  if (!isStorableInstant(time)) throw invalid(argument)
  return time
}

/**
 * A time window: both ends are real instants, the start is before the end and the span is within `maxWindowMs`.
 *
 * @param from The first instant, inclusive.
 * @param to The last instant, exclusive.
 * @param bounds The resolved admin options.
 * @returns A copy of both ends, so the caller's own `Date` objects are never held.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` for an invalid end or `from >= to`, and `AI_TOKENS_LIMIT_EXCEEDED` for a span above
 * `maxWindowMs`.
 */
export function window(
  from: unknown,
  to: unknown,
  bounds: ResolvedAdminOptions
): { readonly from: Date; readonly to: Date } {
  const start = instant('from', from)
  const end = instant('to', to)
  if (start >= end) throw invalid('from')
  if (end - start > bounds.maxWindowMs) throw exceeded('to')
  return { from: new Date(start), to: new Date(end) }
}

/** The longest `expiringWithinMs` accepted: 366 days. */
const MAX_EXPIRING_WITHIN_MS = 366 * 86_400_000

/** What `expiringWithinMs` is when a read does not give it: 30 days. */
export const DEFAULT_EXPIRING_WITHIN_MS = 30 * 86_400_000

/**
 * The parameters of a read: a non-null object.
 *
 * @param value What the caller passed.
 * @returns The object, read only.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `params` for anything else.
 */
export function params(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('params')
  return value as Readonly<Record<string, unknown>>
}

/** The longest member name a refusal repeats, in UTF-16 code units. */
const MAX_MEMBER_NAME = 64

/** A name the caller gave, as a refusal may repeat it: cut short, and `params` when it holds a character an id may not. */
function memberName(name: string): string {
  const cut = name.slice(0, MAX_MEMBER_NAME)
  return UNSAFE_TEXT.test(cut) ? 'params' : cut
}

/**
 * The parameters of a read, whose own members must all be among the names the read takes, so that a typo never reads as a member that was
 * left out and never widens the answer.
 *
 * @param value What the caller passed.
 * @param members The names the read takes.
 * @returns The object, read only.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `params` for a value that is not an object, and naming the first own member
 * outside `members`, cut short (`params` when the name holds a character an id may not), for any other; the value is never repeated.
 */
export function readParams(
  value: unknown,
  members: readonly string[]
): Readonly<Record<string, unknown>> {
  const given = params(value)
  const unknown = Object.keys(given).find((key) => !members.includes(key))
  if (unknown !== undefined) throw invalid(memberName(unknown))
  return given
}

/**
 * The abort signal of a read.
 *
 * @param value What the caller passed.
 * @returns The signal, or `undefined` when none was given.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `signal` for a value that is not an `AbortSignal`.
 */
export function abortSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined
  if (!(value instanceof AbortSignal)) throw invalid('signal')
  return value
}

/**
 * The optional range of a read: neither end, one end, or both. Both ends are held to {@link window}.
 *
 * @param from The start, or `undefined`.
 * @param to The end, or `undefined`.
 * @param bounds The resolved admin options.
 * @returns The ends that were given, as new dates.
 * @throws {AiTokensException} As {@link window}, and `AI_TOKENS_INVALID_QUERY` for an end that is not a valid date.
 */
export function range(
  from: unknown,
  to: unknown,
  bounds: ResolvedAdminOptions
): { readonly from?: Date; readonly to?: Date } {
  if (from !== undefined && to !== undefined) return window(from, to, bounds)
  return {
    ...(from === undefined ? {} : { from: new Date(instant('from', from)) }),
    ...(to === undefined ? {} : { to: new Date(instant('to', to)) })
  }
}

/**
 * The kinds of wallet entry a read is limited to.
 *
 * @param value What the caller passed.
 * @returns `undefined` when none was given, otherwise the kinds in the order of {@link WALLET_ENTRY_TYPES}.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `kinds` for a value that is not a non-empty list of distinct known kinds.
 */
export function kinds(value: unknown): WalletEntryType[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid('kinds')
  const given = value as unknown[]
  const known = WALLET_ENTRY_TYPES.filter((kind) => given.includes(kind))
  if (given.length === 0 || known.length !== given.length) throw invalid('kinds')
  return known
}

/**
 * The order of a listing.
 *
 * @param value What the caller passed; `undefined` means newest first.
 * @returns `'asc'` or `'desc'`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `order` for any other value.
 */
export function order(value: unknown): 'asc' | 'desc' {
  if (value === undefined) return 'desc'
  if (value !== 'asc' && value !== 'desc') throw invalid('order')
  return value
}

/**
 * How far ahead a read looks for grants that lapse.
 *
 * @param value What the caller passed; `undefined` means {@link DEFAULT_EXPIRING_WITHIN_MS}.
 * @returns A positive integer number of milliseconds of at most 366 days.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `expiringWithinMs` for anything else.
 */
export function expiringWithin(value: unknown): number {
  if (value === undefined) return DEFAULT_EXPIRING_WITHIN_MS
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_EXPIRING_WITHIN_MS
  ) {
    throw invalid('expiringWithinMs')
  }
  return value
}

/**
 * The optional owner kind a listing is limited to.
 *
 * @param value What the caller passed.
 * @returns `undefined` when none was given, otherwise `'tenant'`, `'team'` or `'user'`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `ownerType` for any other value, `'key'` included.
 */
export function ownerType(value: unknown): AdminOwner['type'] | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !OWNER_TYPES.includes(value)) throw invalid('ownerType')
  return value as AdminOwner['type']
}

/**
 * The last instant a ledger filter should keep for a period that ends before `end`. A period excludes its end, while a ledger filter keeps a
 * record at its own `to`, so the filter is given the millisecond before it.
 *
 * @param end The end of a period, which the period does not hold.
 * @returns The millisecond before it.
 */
export function beforeEnd(end: Date): Date {
  return new Date(end.getTime() - 1)
}
