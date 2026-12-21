/**
 * @fileoverview The opaque cursor of a paged admin read. It carries a keyset position and a fingerprint of the query it belongs to, and
 * nothing else; it is not signed. That is safe because of three conditions this file keeps: the position is only values compared in a
 * keyset predicate, never a statement or an identifier; every read adds the caller's tenant to its own query, so a forged cursor can only
 * move inside the caller's own scope; and a cursor that does not match the query it is sent with, or that is not exactly what
 * {@link encodeCursor} makes, is refused.
 * @layer admin
 */

import { createHash } from 'node:crypto'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { MAX_SCOPE_KEY_LENGTH } from './admin-usage-query'

/** The longest cursor text accepted, so a read never parses a large input. */
export const MAX_CURSOR_LENGTH = 4096

/** The most values a position holds. */
const MAX_POSITION_VALUES = 8

/** The longest single value of a position: the key of a scope group, `type:id`, is the widest value a read builds, so the bound is derived from the same parts. */
const MAX_POSITION_VALUE_LENGTH = MAX_SCOPE_KEY_LENGTH

/** The version of the cursor layout; a cursor of another version is refused. */
const CURSOR_VERSION = 1

/** The refusal of any cursor that is not the one this query would hand out. */
export function invalidCursor(): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_QUERY', undefined, { argument: 'cursor' })
}

/** Orders the keys of every object, and writes a `bigint` as a tagged object, so equal queries give equal text and `5n` is not `'5'`. */
function stable(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const members = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(members)
      .sort()
      .map((key) => [key, members[key]])
  )
}

/**
 * The text that identifies a query: what it asks for, without how much of it one page returns or where that page starts.
 *
 * @param query The members of the query that decide which rows it matches and in which order. Members that are `undefined` are left out.
 * @returns Equal text for equal queries, whatever the order the members were written in.
 */
export function fingerprint(query: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(query, stable)
}

/**
 * The fingerprint of a query as a fixed-length digest, the form a cursor carries. Its length does not depend on the query, so a cursor
 * handed out for any valid query is never refused for the size of the query that made it.
 *
 * @param query As for {@link fingerprint}.
 * @returns The SHA-256 digest of the fingerprint, as 43 URL-safe characters.
 */
export function queryId(query: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(fingerprint(query), 'utf8').digest('base64url')
}

/**
 * A position that is only strings of bounded length: the form a keyset value takes once a `bigint` or an instant is written as text.
 *
 * @param position The values of the last row of a page, in the sort order.
 * @returns `position`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` when it is empty, too long, or holds a value that is not short text.
 */
function checked(position: unknown): readonly string[] {
  if (
    !Array.isArray(position) ||
    position.length === 0 ||
    position.length > MAX_POSITION_VALUES ||
    !position.every(
      (value: unknown) =>
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_POSITION_VALUE_LENGTH &&
        !value.includes('\u0000')
    )
  ) {
    throw invalidCursor()
  }
  return position as string[]
}

/**
 * The cursor of the page that follows a row.
 *
 * @param query The fingerprint of the query, from {@link fingerprint}.
 * @param position The sort-order values of the last row of the page, as text.
 * @returns An opaque URL-safe string.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` when the position is empty or has an over-long value, or the result would be longer
 * than {@link MAX_CURSOR_LENGTH}.
 */
export function encodeCursor(query: string, position: readonly string[]): string {
  const body = JSON.stringify({ v: CURSOR_VERSION, q: query, k: checked(position) })
  const cursor = Buffer.from(body, 'utf8').toString('base64url')
  if (cursor.length > MAX_CURSOR_LENGTH) throw invalidCursor()
  return cursor
}

/**
 * The position inside a cursor.
 *
 * @param cursor The text a caller sent back.
 * @param query The fingerprint of the query it was sent with.
 * @returns The position the previous page ended at.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` for anything that is not exactly a cursor of this query: not text, too long, not
 * the canonical encoding, not the expected members, another version, another query, or a position that is not short text.
 */
export function decodeCursor(cursor: unknown, query: string): readonly string[] {
  if (typeof cursor !== 'string' || cursor.length > MAX_CURSOR_LENGTH) {
    throw invalidCursor()
  }
  try {
    const position = checked(
      (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { k?: unknown } | null)?.k
    )
    // Every other refusal is this comparison: the version, the query, the members, their order and spacing, and the encoding itself.
    if (cursor !== encodeCursor(query, position)) throw invalidCursor()
    return position
  } catch {
    throw invalidCursor()
  }
}
