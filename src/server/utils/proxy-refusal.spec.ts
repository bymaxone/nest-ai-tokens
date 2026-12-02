/**
 * @fileoverview The one read of a prototype that refuses a Proxy: what it hands back for an ordinary chain, and that a Proxy standing as a
 * prototype is refused before any trap of it runs.
 * @layer server
 */

import { prototypeOf, ProxyRefusedError, refuseProxy } from './proxy-refusal'

/** A Proxy that records every trap that runs, and answers each as its target does. */
function counted(target: object): { proxy: object; calls: string[] } {
  const calls: string[] = []
  const handler: ProxyHandler<object> = {}
  for (const name of [
    'getPrototypeOf',
    'get',
    'has',
    'ownKeys',
    'getOwnPropertyDescriptor'
  ] as const) {
    handler[name] = (...args: unknown[]): never => {
      calls.push(name)
      return (Reflect[name] as (...a: unknown[]) => never)(...args)
    }
  }
  return { proxy: new Proxy(target, handler), calls }
}

describe('prototypeOf', () => {
  /** An ordinary chain is read as `Object.getPrototypeOf` reads it, a null prototype included. */
  it('returns the prototype of an object, and null when it has none', () => {
    const parent = { kind: 'parent' }
    expect(prototypeOf(Object.create(parent) as object)).toBe(parent)
    expect(prototypeOf(Object.create(null) as object)).toBeNull()
    expect(prototypeOf({})).toBe(Object.prototype)
  })

  /** A prototype that is a Proxy is refused without a question put to it, whether it is the first or a later link. */
  it('refuses a Proxy that stands as the prototype without running a trap', () => {
    const { proxy, calls } = counted({})
    const record = Object.create(proxy) as object
    expect(() => prototypeOf(record)).toThrow(ProxyRefusedError)
    expect(() => prototypeOf(record)).toThrow('a Proxy is not a record a store takes or returns')
    expect(calls).toEqual([])
  })
})

describe('refuseProxy', () => {
  /** An object that is no Proxy is let through, whatever stands on its chain. */
  it('lets an object that is no Proxy through', () => {
    expect(() => {
      refuseProxy({})
    }).not.toThrow()
  })
})
