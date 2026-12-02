/**
 * @fileoverview The reads of the fields of an object a host built, and that a Proxy standing anywhere on its prototype chain is refused before
 * any trap of it runs, since a trap answers with host code on every question.
 * @layer server
 */

import { fieldNamesOf, fieldOf, methodOf } from './field-names'
import { ProxyRefusedError } from './proxy-refusal'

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

describe('fields of an object whose prototype chain holds a Proxy', () => {
  /** A Proxy at the first link, and one two links up behind a class that is no Proxy: the walk stops at each before it asks anything. */
  const shapes: [string, (proxy: object) => object][] = [
    ['as the prototype', (proxy) => Object.create(proxy) as object],
    [
      'behind a class',
      (proxy) => {
        const Base = function Base(): void {
          /* a constructor with no body */
        } as unknown as new () => object
        Object.setPrototypeOf(Base.prototype, proxy)
        const Row = class extends Base {
          readonly id = 'r1'
        }
        return new Row()
      }
    ]
  ]

  /** `fieldNamesOf` lists the keys of every link, so a Proxy on the chain would be asked for its own. */
  it.each(shapes)('fieldNamesOf refuses a Proxy %s without running a trap', (_name, build) => {
    const { proxy, calls } = counted({ hidden: true })
    expect(() => fieldNamesOf(build(proxy), true)).toThrow(ProxyRefusedError)
    expect(calls).toEqual([])
  })

  /** `fieldOf` asks each holder for a key in turn, so a Proxy on the chain would be asked `hasOwn`, and then `get`. */
  it.each(shapes)(
    'fieldOf refuses a Proxy %s without running a trap, for a key found and for one that is not',
    (_name, build) => {
      const { proxy, calls } = counted({ hidden: true })
      const row = build(proxy)
      expect(() => fieldOf(row, 'hidden', true)).toThrow(ProxyRefusedError)
      expect(() => fieldOf(row, 'absent', true)).toThrow(ProxyRefusedError)
      expect(calls).toEqual([])
    }
  )

  /** The host's own object, a store or its options, is not untrusted data: a Proxy on its chain is walked as before, and no refusal is raised. */
  it('walks a Proxy on the chain of an object that is not untrusted, and refuses nothing', () => {
    const { proxy } = counted({ run: () => 1, hidden: true })
    const host = Object.create(proxy) as object
    expect(typeof methodOf(host, 'run')).toBe('function')
    expect(fieldOf(host, 'hidden')).toBe(true)
    expect(fieldNamesOf(host)).toContain('hidden')
  })

  /** A chain with no Proxy on it is read as before, a class and its parent included. */
  it('reads the fields of a chain that holds no Proxy', () => {
    class Base {
      readonly kind: string = 'base'
      get label(): string {
        return this.kind
      }
    }
    class Row extends Base {
      readonly id = 'r1'
    }
    const row = new Row()
    expect(fieldNamesOf(row).sort()).toEqual(['id', 'kind', 'label'])
    expect(fieldOf(row, 'label')).toBe('base')
  })
})
