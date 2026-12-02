/**
 * @fileoverview The one read of a prototype that refuses a Proxy: what it hands back for an ordinary chain, and that a Proxy standing as a
 * prototype is refused before any trap of it runs.
 * @layer server
 */

import { prototypeOf, ProxyRefusedError, refuseProxy, refuseProxyChain } from './proxy-refusal'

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

describe('refuseProxyChain', () => {
  /** A chain with no Proxy, of any short length, is walked to its end and nothing is raised. */
  it('walks an honest chain and refuses nothing', () => {
    expect(() => {
      refuseProxyChain(Object.create(Object.create(null) as object) as object)
    }).not.toThrow()
  })

  /** A Proxy anywhere on the chain is refused, however far up. */
  it('refuses a Proxy that stands several links up', () => {
    const proxy = new Proxy({}, {})
    const chain = Object.create(Object.create(Object.create(proxy) as object) as object) as object
    expect(() => {
      refuseProxyChain(chain)
    }).toThrow(ProxyRefusedError)
  })

  /** The bound is inclusive: a chain of exactly 32 links is walked, one of 33 is refused, and the refusal says why. */
  it('walks a chain of exactly the bound and refuses one link more', () => {
    const chainOf = (links: number): object => {
      let chain: object = Object.create(null) as object
      for (let index = 1; index < links; index += 1) chain = Object.create(chain) as object
      return Object.create(chain) as object
    }
    expect(() => {
      refuseProxyChain(chainOf(32))
    }).not.toThrow()
    expect(() => {
      refuseProxyChain(chainOf(33))
    }).toThrow('a prototype chain is longer than a record a store takes or returns has')
  })

  /** A chain longer than any list has is refused as a RangeError and never walked to its end. */
  it('refuses a chain longer than the bound', () => {
    let chain: object = {}
    for (let index = 0; index < 40; index += 1) chain = Object.create(chain) as object
    expect(() => {
      refuseProxyChain(chain)
    }).toThrow(RangeError)
  })
})
