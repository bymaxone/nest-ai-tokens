/**
 * @fileoverview The copy of a value that holds only what it has: its own keys and, for an instance of a class, the fields its class chain
 * defines, never a key found only on the `Object.prototype` of its realm. A reader that asks an object for a name it lacks is otherwise
 * answered by that root, where another library, or prototype pollution, may have put a key, and a class instance is no exception: an absent
 * field resolves through its class to the same root. The copy has no prototype, so a name it lacks is `undefined` however it is read, and a
 * getter of a class is read once and counts as a field; a field defined as not enumerable is a field, and the class itself is not kept, so
 * `instanceof` of the copy is false. Plain objects, instances of classes and arrays are copied to the depth of {@link MAX_DEPTH} levels, and
 * a record nested deeper is refused, never handed on uncopied: a subtree that kept its prototype would read the root again. A `Date`, a `Map`,
 * a typed array and the other built-in objects, known by their internal slot and not by the tag they claim, a `bigint` and a function are
 * handed on as they are.
 * @layer server
 */

import { types } from 'node:util'
import { mapList } from '../../shared/utils/native-promise'
import { fieldNamesOf, fieldOf } from './field-names'
import { prototypeOf, refuseProxy, refuseProxyChain } from './proxy-refusal'

export { ProxyRefusedError } from './proxy-refusal'

/** The deepest level copied: a record a store takes or returns has a record or a list in it, never a long chain; a record nested deeper is refused. */
const MAX_DEPTH = 8

/**
 * Whether `value` is a plain object of any realm, or one with no prototype: its prototype is none or the root that ends every chain.
 *
 * @throws {ProxyRefusedError} When `value`, or a prototype of it that is read, is a Proxy, whose `getPrototypeOf` trap would run.
 */
export function isPlain(value: object): boolean {
  refuseProxy(value)
  const prototype = prototypeOf(value)
  return prototype === null || prototypeOf(prototype) === null
}

/**
 * Whether `value` is a genuine abort signal, decided by whether the `aborted` getter of the class accepts it as its receiver: an object that only has
 * the prototype of a signal is refused there with a `TypeError`. The chain is refused first, because the error of a failed check can read the
 * chain of the value and so run a trap standing on it. This is also where every value that is none of the other built-ins has its chain
 * refused, before `fieldNamesOf` walks it.
 */
function isAbortSignal(value: object): boolean {
  refuseProxyChain(value)
  try {
    Reflect.get(AbortSignal.prototype, 'aborted', value)
    return true
  } catch {
    return false
  }
}

/**
 * The tests of the built-in objects that are handed on whole. Each reads the internal slot of the value through `util.types` and runs nothing
 * on it, which a call such as `RegExp.prototype.test` would (it changes the `lastIndex` of a global RegExp), and none consults the tag the
 * value claims: an own `Symbol.toStringTag`, or one planted on `Object.prototype`, names any record a Date or a Map.
 */
const BUILT_INS: readonly ((value: object) => boolean)[] = [
  types.isDate,
  types.isRegExp,
  types.isMap,
  types.isSet,
  types.isWeakMap,
  types.isWeakSet,
  types.isAnyArrayBuffer,
  types.isArrayBufferView,
  types.isPromise,
  types.isBoxedPrimitive,
  types.isGeneratorObject,
  types.isMapIterator,
  types.isSetIterator,
  isAbortSignal
]

/** Whether `value` is one of the {@link BUILT_INS}. A plain object is none, so only the other objects are tested. */
function isBuiltIn(value: object): boolean {
  return BUILT_INS.some((is) => is(value))
}

/**
 * A copy of a value in which every object that is a record (a plain object or an instance of a class) has no prototype and holds its own
 * fields and its class's, and every array is copied element by element.
 *
 * @param value Any value; an input a store takes or a row it returns.
 * @param depth The level of the value inside the record, for the limit.
 * @returns The copy, or the value itself when it is not a record or an array.
 * @throws {ProxyRefusedError} When the value, or a record or a list in it, or a prototype of one, is a Proxy; none of its traps runs.
 * @throws {RangeError} When a record or a list is nested deeper than {@link MAX_DEPTH} levels, or the prototype chain of a class instance is longer than a class hierarchy; whatever a getter of the value throws.
 */
export function ownCopy<T>(value: T, depth = 0): T {
  if (typeof value !== 'object' || value === null) return value
  if (depth > MAX_DEPTH)
    throw new RangeError('a record is nested deeper than a store takes or returns')
  refuseProxy(value)
  if (Array.isArray(value)) {
    // A hole in a list is read from its whole prototype chain, so a Proxy standing anywhere on it is refused before the elements are read.
    refuseProxyChain(value)
    const copied = mapList(value as unknown[], (element: unknown) => ownCopy(element, depth + 1))
    return copied as T
  }
  const plain = isPlain(value)
  // A Date, a Map, a typed array and the like are not records, and their methods live on a prototype that must stay. A method called on one later
  // reads its whole chain, so a Proxy standing anywhere on it is refused before the value is handed on. A value that is none of them reached
  // `isAbortSignal` through `isBuiltIn`, which refused its chain, so the walk below meets no Proxy.
  if (!plain && isBuiltIn(value)) {
    refuseProxyChain(value)
    return value
  }
  const copy = Object.create(null) as Record<string, unknown>
  for (const key of plain ? Object.getOwnPropertyNames(value) : fieldNamesOf(value))
    copy[key] = ownCopy(fieldOf(value, key, true), depth + 1)
  return copy as T
}
