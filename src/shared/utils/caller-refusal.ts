/**
 * @fileoverview An internal mark on a refusal of a service that the value of the caller caused, naming the argument. The admin plane reads
 * it to answer such a refusal as a bad query; a direct caller of the service keeps the canonical refusal, with the mark in no body, no `details` and no JSON. The mark is a non-enumerable
 * property under a registry symbol, so it is in no response body, no `details`, no JSON and no public type, and both bundles read the same key.
 * Internal, not exported from the public barrel.
 * @layer shared
 */

/** The key the mark lives under. */
const CALLER_REFUSAL = Symbol.for('@bymax-one/nest-ai-tokens/caller-refusal')

/**
 * Mark a refusal as caused by the value the caller gave for `argument`.
 *
 * @param error The refusal.
 * @param argument The name of the argument, as the admin plane reports it.
 * @returns `error`, the same object.
 */
export function markCallerRefusal<E extends object>(error: E, argument: string): E {
  // A descriptor with no prototype, so an accessor planted on `Object.prototype` is not read as part of it.
  const own = Object.assign(Object.create(null) as PropertyDescriptor, {
    value: argument,
    enumerable: false
  })
  Object.defineProperty(error, CALLER_REFUSAL, own)
  return error
}

/**
 * The argument a refusal was marked with.
 *
 * @param error Whatever was thrown.
 * @returns The argument, or `undefined` when the refusal is not marked.
 */
export function callerRefusalArgument(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const found = (error as { readonly [CALLER_REFUSAL]?: unknown })[CALLER_REFUSAL]
  return typeof found === 'string' ? found : undefined
}
