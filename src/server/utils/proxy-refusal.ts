/**
 * @fileoverview The refusal of a Proxy, and the one read of a prototype that makes it. The traps of a Proxy run host code on every question put
 * to it, so a Proxy a store takes or returns, or one that stands as the prototype of a record, is refused before any question is asked.
 * @layer server
 */

import { types } from 'node:util'

/** Raised for a Proxy offered as a record or a list, or standing as the prototype of one: its traps run host code on every question, so none is asked. */
export class ProxyRefusedError extends TypeError {}

/** Refuses a Proxy before any question is put to it, `Array.isArray` and the prototype included. */
export function refuseProxy(value: object): void {
  if (types.isProxy(value))
    throw new ProxyRefusedError('a Proxy is not a record a store takes or returns')
}

/**
 * The prototype of an object, once it is certain that it is no Proxy: a Proxy that is a prototype is refused before it is asked anything, so
 * the walk up a prototype chain never runs a trap of it. The object itself is asked as it is, which is the caller's decision to make.
 *
 * @param value The object whose prototype is read.
 * @returns The prototype, or `null` when it has none.
 * @throws {ProxyRefusedError} When the prototype is a Proxy.
 */
export function prototypeOf(value: object): object | null {
  const prototype = Object.getPrototypeOf(value) as object | null
  if (prototype !== null) refuseProxy(prototype)
  return prototype
}

/** The longest prototype chain {@link refuseProxyChain} walks: a list has two links, so a longer chain is not one a store hands over. */
const MAX_CHAIN = 32

/**
 * Refuses a Proxy anywhere on the prototype chain of an object, before any question is put to it. A hole in a list is read from the whole
 * chain, so the first link alone is not enough.
 *
 * @param value The object whose chain is walked.
 * @throws {ProxyRefusedError} When a prototype on the chain is a Proxy.
 * @throws {RangeError} When the chain is longer than a list's.
 */
export function refuseProxyChain(value: object): void {
  let holder: object | null = value
  for (let depth = 0; holder !== null; depth += 1) {
    if (depth > MAX_CHAIN)
      throw new RangeError('a prototype chain is longer than a record a store takes or returns has')
    holder = prototypeOf(holder)
  }
}
