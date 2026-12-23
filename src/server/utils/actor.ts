/**
 * @fileoverview The actor of an admin-plane call: who the host says performed it, read from the input or the options of the method,
 * checked before the method writes anything, and handed to the audit hook and to nothing else. It is trusted input of the same kind as
 * `scopeResolver`: the host takes it from its verified auth context, never from a body or a query.
 * @layer server
 */

import { AiTokensException } from '../errors'
import type { AiTokensAdminAudit } from '../interfaces/admin-options.interface'
import { assertObject, assertText, readField } from './argument-guards'

/** The longest actor, in UTF-16 code units. */
export const MAX_ACTOR_LENGTH = 256

/** A control character: a line break or an escape in an actor would forge a second line in a log that prints it. */
const CONTROL_CHARACTER = /\p{Cc}/u

/**
 * A character that breaks a line or reorders the text around it without being a `Cc`: the line and paragraph separators
 * (U+2028, U+2029) and the bidirectional embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069).
 */
const LINE_OR_ORDER_CHARACTER = /[\u2028\u2029\u202A-\u202E\u2066-\u2069]/u

/** The typed refusal of an actor, which never repeats it. */
function refused(reason: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
}

/**
 * The actor a caller passed, checked.
 *
 * @param value The `actor` the caller passed, or `undefined`.
 * @returns The actor, or `undefined` when none was given.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a string of 1 to 256 characters, holds a control character
 * (NUL included), a line or paragraph separator or a text-direction control, or is not well-formed UTF-16.
 */
export function readActor(value: unknown): string | undefined {
  if (value === undefined) return undefined
  assertText('actor', value)
  if (value.length === 0 || value.length > MAX_ACTOR_LENGTH)
    throw refused(`actor must be from 1 to ${String(MAX_ACTOR_LENGTH)} characters`)
  if (CONTROL_CHARACTER.test(value)) throw refused('actor must not contain a control character')
  if (LINE_OR_ORDER_CHARACTER.test(value))
    throw refused('actor must not contain a line separator or a text-direction control')
  return value
}

/** The longest option name a refusal repeats, in UTF-16 code units. */
const MAX_OPTION_NAME = 64

/** A name that may be repeated in a refusal: no control, format or separator character, and well-formed UTF-16. */
const REPEATABLE_NAME = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+$/u

/**
 * The actor of the options of a method, checked. An own name of the options that is neither `actor` nor in `others` is refused, so a
 * misspelled `actor` never reads as no actor and the audit event never loses the operator it should name.
 *
 * @param options The options the caller passed, or `undefined`.
 * @param others The other names this call takes in its options; omitted when it takes only `actor`.
 * @returns The actor, or `undefined` when the options hold none.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the options are not an object, cannot be read, hold a name the call does not
 * take (the name is repeated cut to 64 characters, and only when it holds no control, format or separator character; the value never is),
 * or hold an invalid actor.
 */
export function readActorOption(options: unknown, others?: readonly string[]): string | undefined {
  if (options === undefined) return undefined
  assertObject('options', options)
  let unknown: string | undefined
  try {
    unknown = Object.keys(options).find((key) => key !== 'actor' && others?.includes(key) !== true)
  } catch {
    throw refused('options could not be read')
  }
  if (unknown !== undefined) {
    const cut = unknown.slice(0, MAX_OPTION_NAME)
    throw refused(
      REPEATABLE_NAME.test(cut)
        ? `options.${cut} is not an option of this call`
        : 'options holds a name this call does not take'
    )
  }
  return readActor(readField(options, 'actor', 'options.actor'))
}

/** An object with the `audit` hook of the admin plane. */
interface AuditHooks {
  audit: (action: string, details: Record<string, unknown>, actor?: string) => void | Promise<void>
}

/**
 * Hand an audit record to its hook. A hook that throws, or rejects, never fails the mutation the record is about: the mutation is
 * already stored, and the dispatcher behind the hook logs its own delivery failures.
 *
 * @param hooks The object whose `audit` hook it is.
 * @param action The admin action performed.
 * @param details The context of the action.
 * @param actor Who performed it, when the caller said.
 */
export async function auditOf(
  hooks: AuditHooks,
  action: string,
  details: Record<string, unknown>,
  actor: string | undefined
): Promise<void> {
  try {
    await (actor === undefined ? hooks.audit(action, details) : hooks.audit(action, details, actor))
  } catch {
    // The mutation stands; the hook's own failure is the dispatcher's to log.
  }
}

/**
 * The audit hook of the admin subpath, over a dispatcher.
 *
 * @param hooks The object whose `audit` records the event.
 * @returns The hook: it refuses a bad `options.actor` with `AI_TOKENS_INVALID_CONFIG` and swallows a failure of the delivery.
 */
export function adminAuditThrough(hooks: AuditHooks): AiTokensAdminAudit {
  return async (action, details, options) => {
    await auditOf(hooks, action, details, readActorOption(options))
  }
}
