/**
 * @fileoverview The manager of a budget: the name of the plane that saves, removes and rotates it, read from the input or the options
 * of an admin-plane call and checked before the call writes anything. Like the actor it is trusted input: the host takes it from its
 * verified auth context, never from a request body or a query.
 * @layer server
 */

import { AiTokensException } from '../errors'
import { markCallerRefusal } from '../../shared/utils/caller-refusal'
import { readField } from './argument-guards'

/** The names a manager may have: 1 to 64 characters of letters, digits, `.`, `_`, `:` and `-`. */
const MANAGER = /^[A-Za-z0-9._:-]{1,64}$/

/**
 * The manager a caller passed, checked.
 *
 * @param value The `managedBy` the caller passed, or `undefined` for a call that names none.
 * @returns The manager, or `undefined` when none was given.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG`, naming `managedBy`, unless it is a string of 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`.
 */
export function readManager(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && MANAGER.test(value)) return value
  throw markCallerRefusal(
    new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
      reason: 'managedBy must be 1 to 64 characters of letters, digits, ".", "_", ":" and "-"'
    }),
    'managedBy'
  )
}

/** The names the options of a removal or a rotation take besides `actor`. */
export const MANAGER_OPTION_NAMES: readonly string[] = ['managedBy']

/**
 * The manager of the options of a method, checked; the names the options take are judged by `readActorOption`, which the caller runs first.
 *
 * @param options The options the caller passed, already judged by `readActorOption`.
 * @returns The manager, or `undefined` when the options name none.
 * @throws {AiTokensException} As {@link readManager}.
 */
export function readManagerOption(options: object | undefined): string | undefined {
  return options === undefined
    ? undefined
    : readManager(readField(options, 'managedBy', 'options.managedBy'))
}

/**
 * A budget definition without the manager, which only `replaceManaged` writes.
 *
 * @param budget The definition.
 * @returns The same fields but `managedBy`.
 */
export function withoutManager<T extends { managedBy?: string }>(budget: T): Omit<T, 'managedBy'> {
  const { managedBy: _managed, ...rest } = budget
  return rest
}

/**
 * The refusal of a call that names a manager to a store that cannot check one: nothing was written.
 *
 * @param method The optional method of the store the call needs.
 * @returns The exception to throw.
 */
export function managerNotSupported(method: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_NOT_SUPPORTED', undefined, {
    reason: `the budget store does not implement ${method}, so a call that names a manager cannot be checked`
  })
}
