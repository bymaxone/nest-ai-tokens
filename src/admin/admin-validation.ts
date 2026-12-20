/**
 * @fileoverview The checks every admin read makes on its arguments before it touches a store: identifiers, page size and time window. A
 * bad argument is refused with a typed error and never clamped, so a caller learns of a typo and a bound is never silently moved.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { AdminOwner } from './admin-views.types'
import type { ResolvedAdminOptions } from './admin-options'

/** The longest identifier a read accepts, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 256

/** The owner kinds a wallet can have. */
const OWNER_TYPES: readonly string[] = ['tenant', 'team', 'user']

/** The refusal of a malformed argument, naming only which one. */
function invalid(argument: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_QUERY', undefined, { argument })
}

/** The refusal of an argument above a configured ceiling, naming only which one. */
function exceeded(argument: string): AiTokensException {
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
  if (value.includes('\u0000')) throw invalid(argument)
  return value
}

/**
 * The owner of a wallet, as a fresh object so a later edit of the caller's own cannot change what was checked.
 *
 * @param value What the caller gave.
 * @returns The owner kind and its id.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` when the kind is unknown or the id is not an identifier.
 */
export function owner(value: unknown): AdminOwner {
  const given = value as { readonly type?: unknown; readonly id?: unknown } | null | undefined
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

/** `value` as a valid instant, or a refusal naming `argument`. */
function instant(argument: string, value: unknown): number {
  const time = value instanceof Date ? value.getTime() : Number.NaN
  if (Number.isNaN(time)) throw invalid(argument)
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
