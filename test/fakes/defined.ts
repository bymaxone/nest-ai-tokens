/**
 * @fileoverview Narrowing helpers for tests. Each one fails with an error where a
 * non-null assertion would let `undefined` travel on to a later, less clear line.
 * @layer test
 */

/**
 * Return `value`, or throw when it is `null` or `undefined`.
 *
 * @param value - The value the test expects to be there.
 * @returns The same value, typed without `null` and `undefined`.
 * @throws Error when the value is `null` or `undefined`.
 */
export function defined<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error('expected a value and found none')
  return value
}

/** True when `target` carries the optional member `name`. */
function carries<T extends object, K extends keyof T>(
  target: T,
  name: K
): target is T & Required<Pick<T, K>> {
  return target[name] !== undefined
}

/**
 * Return `target` typed as implementing an optional port method, so the method is
 * still called on its object.
 *
 * @param target - A store whose optional method the test is about to call.
 * @param name - The method the store must implement.
 * @returns The same object.
 * @throws Error when the store does not implement the method.
 */
export function implementing<T extends object, K extends keyof T>(
  target: T,
  name: K
): T & Required<Pick<T, K>> {
  if (!carries(target, name)) throw new Error(`the store does not implement ${String(name)}`)
  return target
}
