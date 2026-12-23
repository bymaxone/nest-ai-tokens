/**
 * @fileoverview The own names of an input that a call does not take. The services read an input by the names of its type, so a name it
 * does not list (a misspelled `limit`, `tenantId` or `actor`) would be dropped without a word and the call would run as if it had
 * been left out: a read widens, a write loses the field that made it safe. Each call that opts in refuses such a name instead, with the
 * typed invalid-configuration error, before it reaches a store.
 * @layer server
 */

import { AiTokensException } from '../errors'

/** The longest name a refusal repeats, in UTF-16 code units. */
const MAX_NAME_ECHO = 64

/** A name that may be repeated in a refusal: no control or format character, no line or paragraph separator, and well-formed UTF-16. */
const REPEATABLE_NAME = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+$/u

/** The typed refusal of an input, which never repeats a value. */
function refused(reason: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
}

/**
 * The first own enumerable name of an object that its call does not take.
 *
 * @param input The object the caller passed.
 * @param accepts Whether the call takes a name.
 * @param unreadable The reason of the refusal when the names of the object cannot be listed.
 * @returns The name, or `undefined` when the call takes every own name.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when listing the names throws, as a Proxy trap may.
 */
export function otherNameOf(
  input: object,
  accepts: (name: string) => boolean,
  unreadable: string
): string | undefined {
  try {
    return Object.keys(input).find((key) => !accepts(key))
  } catch {
    throw refused(unreadable)
  }
}

/**
 * A name as a refusal may repeat it: cut to 64 characters, and only when it holds no control or format character and no line or paragraph separator and is
 * well-formed UTF-16, which a log line that prints the refusal could otherwise be forged by.
 *
 * @param name The name the caller used.
 * @returns The name to repeat, or `undefined` when it must not be repeated.
 */
export function echoableName(name: string): string | undefined {
  const cut = name.slice(0, MAX_NAME_ECHO)
  return REPEATABLE_NAME.test(cut) ? cut : undefined
}

/**
 * Refuse an input that holds an own name outside the fields of its type.
 *
 * @param input The object the caller passed.
 * @param fields The fields of its type, by name.
 * @param ignored The names the call drops without a refusal, or `undefined` when it drops none.
 * @param prefix Empty, or text put before a name in a refusal that ends in one separator, as `'grant '` or `'scope.'`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the name (cut to 64 characters, and only when it may be repeated) or
 * the input when its names cannot be listed.
 */
export function refuseOtherName(
  input: object,
  fields: object,
  ignored: readonly string[] | undefined,
  prefix: string
): void {
  const label = prefix.slice(0, -1) || 'input'
  const other = otherNameOf(
    input,
    (name) => Object.hasOwn(fields, name) || ignored?.includes(name) === true,
    `${label} could not be read`
  )
  if (other === undefined) return
  const shown = echoableName(other)
  throw refused(
    shown === undefined
      ? `${label} holds a name this input does not take`
      : `${prefix}${shown} is not a field of this input`
  )
}
