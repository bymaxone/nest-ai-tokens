/**
 * @fileoverview What `ownCopy` keeps: the own keys of every plain object and the fields an instance of a class defines, in objects with no
 * prototype, to a bounded depth, and nothing the root of the realm supplies. Dates, Maps, bigints and the values past the depth are handed
 * on as they are.
 * @layer server
 */

import { runInNewContext } from 'node:vm'
import { isPlain, ownCopy, ProxyRefusedError } from './own-copy'

/** The wrapper object of a primitive. */
function boxed(value: unknown): object {
  return Object(value) as object
}

describe('ownCopy', () => {
  /** The copy has no prototype, so a name it lacks is undefined however it is read. */
  it('copies a plain object into one with no prototype and keeps its own keys', () => {
    const copy = ownCopy({ a: 1, b: 'x', c: 2n })
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(Object.keys(copy)).toEqual(['a', 'b', 'c'])
    expect(copy).toEqual(expect.objectContaining({ a: 1, b: 'x', c: 2n }))
  })

  it('copies the plain objects and the arrays inside it, element by element', () => {
    const copy = ownCopy({ scope: { type: 'user', id: 'u1' }, tags: [{ k: 1 }, 'x'] })
    expect(Object.getPrototypeOf(copy.scope)).toBeNull()
    expect(Array.isArray(copy.tags)).toBe(true)
    expect(Object.getPrototypeOf(copy.tags[0])).toBeNull()
    expect(copy.tags[1]).toBe('x')
  })

  it('does not copy a key inherited from the prototype of a plain object', () => {
    Object.defineProperty(Object.prototype, 'planted', {
      value: 1,
      configurable: true,
      writable: true,
      enumerable: true
    })
    try {
      const copy = ownCopy({ a: 1 }) as Record<string, unknown>
      expect(Object.keys(copy)).toEqual(['a'])
      expect(copy.planted).toBeUndefined()
    } finally {
      Reflect.deleteProperty(Object.prototype, 'planted')
    }
  })

  /** A Date, a Map, a function and a primitive are not records: they are handed on as they are. */
  it('hands on a Date, a Map, a function and the primitives', () => {
    const date = new Date(0)
    const map = new Map([['k', 1]])
    const fn = (): number => 1
    expect(ownCopy(date)).toBe(date)
    expect(ownCopy(map)).toBe(map)
    expect(ownCopy(fn)).toBe(fn)
    expect(ownCopy(5)).toBe(5)
    expect(ownCopy(null)).toBeNull()
    expect(ownCopy<unknown>(undefined)).toBeUndefined()
    expect(ownCopy('s')).toBe('s')
    expect(ownCopy(3n)).toBe(3n)
  })

  /** A signal is a live handle, not a record: a copy of it would keep its flag and lose every abort that comes after the call starts. */
  it('hands on an abort signal itself, so an abort after the call is still seen', () => {
    const controller = new AbortController()
    const copy = ownCopy(controller.signal)
    expect(copy).toBe(controller.signal)
    controller.abort()
    expect(copy.aborted).toBe(true)
  })

  /** The prototype of a signal does not make a signal: an object made on it is not handed on as a signal, and a record that merely has an `aborted` field is copied. */
  it('does not hand on an object that only has the prototype of a signal, and copies a record with the name of its field', () => {
    const fake = Object.assign(Object.create(AbortSignal.prototype) as object, { id: 'r1' })
    let thrown: unknown
    try {
      ownCopy(fake)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ code: 'ERR_INVALID_THIS' })
    const named = { aborted: false, id: 'r2' }
    expect(ownCopy(named)).not.toBe(named)
    expect(ownCopy(named)).toEqual(named)
  })

  /** An instance of a class is a record too: its absent fields resolve through the class to the same root, so it is copied by its fields. */
  it('copies an instance of a class by its own fields and the getters and methods its class defines', () => {
    class Row {
      readonly id = 'r1'
      get derived(): number {
        return this.id.length
      }

      method(): number {
        return 1
      }
    }
    const copy = ownCopy(new Row()) as unknown as Record<string, unknown>
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(copy.id).toBe('r1')
    expect(copy.derived).toBe(2)
    expect('method' in copy).toBe(true)
    expect(Object.keys(copy).sort()).toEqual(['derived', 'id', 'method'])
  })

  it('does not find a key planted on Object.prototype on the copy of an instance of a class', () => {
    class Row {
      readonly id = 'r1'
    }
    Object.defineProperty(Object.prototype, 'planted', {
      value: 1,
      configurable: true,
      writable: true,
      enumerable: false
    })
    try {
      const copy = ownCopy(new Row()) as unknown as Record<string, unknown>
      expect(copy.planted).toBeUndefined()
      expect(Object.keys(copy)).toEqual(['id'])
    } finally {
      Reflect.deleteProperty(Object.prototype, 'planted')
    }
  })

  it('copies a plain object of another realm and one with no prototype', () => {
    const foreign = runInNewContext('({ a: 1, nested: { b: 2 } })') as {
      a: number
      nested: { b: number }
    }
    const copy = ownCopy(foreign)
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(Object.getPrototypeOf(copy.nested)).toBeNull()
    const bare = Object.assign(Object.create(null) as object, { inner: { x: 1 } })
    expect(ownCopy(bare)).not.toBe(bare)
    expect(Object.getPrototypeOf(ownCopy(bare).inner)).toBeNull()
  })

  /** A record is a few levels deep: what is nested deeper is refused, never handed on with the prototype it has, which would read the root again. */
  function nest(levels: number, leaf: unknown = { id: 'leaf' }): Record<string, unknown> {
    let value: unknown = leaf
    for (let level = 0; level < levels; level += 1) value = { next: value }
    return value as Record<string, unknown>
  }

  it('copies a record to the deepest level it allows and refuses the one below it', () => {
    expect(() => ownCopy(nest(7))).not.toThrow()
    let copy: Record<string, unknown> = ownCopy(nest(7))
    for (let level = 0; level < 7; level += 1) {
      expect(Object.getPrototypeOf(copy)).toBeNull()
      copy = copy.next as Record<string, unknown>
    }
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(() => ownCopy(nest(9))).toThrow(RangeError)
  })

  /** The cap is exact: a record whose deepest level is the 8th below the top is copied, and the 9th is refused. */
  it('copies a leaf at the deepest allowed level and refuses the one a level below', () => {
    expect(() => ownCopy(nest(8))).not.toThrow()
    expect(() => ownCopy(nest(9))).toThrow(RangeError)
    expect(() => ownCopy(nest(9))).toThrow(
      'a record is nested deeper than a store takes or returns'
    )
  })

  it('refuses a list nested too deep and a record that contains itself', () => {
    let list: unknown = ['x']
    for (let level = 0; level < 9; level += 1) list = [list]
    expect(() => ownCopy(list)).toThrow()
    const loop: Record<string, unknown> = {}
    loop.self = loop
    expect(() => ownCopy(loop)).toThrow()
  })

  it('refuses a planted-key reader a subtree it would leave uncopied', () => {
    Object.defineProperty(Object.prototype, 'extraUnits', {
      value: { planted: 1 },
      configurable: true,
      writable: true,
      enumerable: false
    })
    try {
      expect(() => ownCopy(nest(9))).toThrow()
    } finally {
      Reflect.deleteProperty(Object.prototype, 'extraUnits')
    }
  })

  /** The tag a value claims is no brand: a row that names itself a Date is still a record, and a tag planted on the root is on every row. */
  it('copies a row that claims to be a Date, whether it says so itself or the root does', () => {
    const own = { id: 'r1', [Symbol.toStringTag]: 'Date' }
    expect(Object.getPrototypeOf(ownCopy(own))).toBeNull()
    Object.defineProperty(Object.prototype, Symbol.toStringTag, {
      value: 'Map',
      configurable: true,
      writable: true,
      enumerable: false
    })
    try {
      const copy = ownCopy({ id: 'r2' })
      expect(Object.getPrototypeOf(copy)).toBeNull()
      expect(copy.id).toBe('r2')
      class Row {
        readonly id = 'r3'
      }
      expect(Object.getPrototypeOf(ownCopy(new Row()))).toBeNull()
    } finally {
      Reflect.deleteProperty(Object.prototype, Symbol.toStringTag)
    }
  })

  /** A field defined as not enumerable is still a field of the row, as it is for the readers of the library and for an instance of a class. */
  it('keeps a non-enumerable own field of a plain object, at the top and nested', () => {
    const rate: { model: string; unitRates?: Record<string, bigint> } = { model: 'gpt-5' }
    Object.defineProperty(rate, 'unitRates', { value: { web_search: 10_000_000n } })
    const copy = ownCopy({ inner: rate })
    expect(copy.inner.unitRates?.web_search).toBe(10_000_000n)
    expect(copy.inner.model).toBe('gpt-5')
    expect(ownCopy(rate).unitRates?.web_search).toBe(10_000_000n)
  })

  /** Every built-in object is recognised by its internal slot, in this realm and in another, and handed on whatever tag the root claims. */
  const BUILT_INS: [string, () => object][] = [
    ['a Date', () => new Date(0)],
    ['a RegExp', () => /x/gu],
    ['a sticky RegExp', () => /x/y],
    ['a Map', () => new Map([['k', 1]])],
    ['a Set', () => new Set([1])],
    ['a WeakMap', () => new WeakMap()],
    ['a WeakSet', () => new WeakSet()],
    ['an ArrayBuffer', () => new ArrayBuffer(2)],
    ['a SharedArrayBuffer', () => new SharedArrayBuffer(2)],
    ['a Uint8Array', () => new Uint8Array(2)],
    ['a Float64Array', () => new Float64Array(2)],
    ['a BigInt64Array', () => new BigInt64Array(2)],
    ['a DataView', () => new DataView(new ArrayBuffer(2))],
    ['a Buffer', () => Buffer.from('ab')],
    ['a Promise', () => Promise.resolve(1)],
    ['a boxed Number', () => boxed(1)],
    ['a boxed String', () => boxed('s')],
    ['a boxed Boolean', () => boxed(true)],
    ['a boxed BigInt', () => boxed(1n)],
    ['a boxed Symbol', () => boxed(Symbol('s'))],
    [
      'a generator object',
      () =>
        (function* () {
          yield 1
        })()
    ],
    ['a Map iterator', () => new Map([['k', 1]]).keys()],
    ['a Set iterator', () => new Set([1]).values()]
  ]
  const FOREIGN: Record<string, string> = {
    'a Date': 'new Date(0)',
    'a RegExp': '/x/g',
    'a Map': 'new Map()',
    'a Set': 'new Set()',
    'a Uint8Array': 'new Uint8Array(2)',
    'an ArrayBuffer': 'new ArrayBuffer(2)',
    'a Promise': 'Promise.resolve(1)',
    'a boxed Number': 'Object(1)'
  }

  it.each(BUILT_INS)(
    'hands on %s as the same object, whatever the root claims to be',
    (_name, make) => {
      const value = make()
      expect(ownCopy(value)).toBe(value)
      expect(ownCopy({ nested: value }).nested).toBe(value)
      Object.defineProperty(Object.prototype, Symbol.toStringTag, {
        value: 'Object',
        configurable: true,
        writable: true,
        enumerable: false
      })
      try {
        expect(ownCopy(value)).toBe(value)
      } finally {
        Reflect.deleteProperty(Object.prototype, Symbol.toStringTag)
      }
    }
  )

  it.each(Object.entries(FOREIGN))(
    'hands on %s of another realm as the same object',
    (_name, source) => {
      const value = runInNewContext(source) as object
      expect(ownCopy(value)).toBe(value)
    }
  )

  /** What only looks like a built-in is a record: it is copied by its fields, and nothing it claims makes it otherwise. */
  it.each([
    ['an object made on the prototype of Date', () => Object.create(Date.prototype) as object],
    ['an object that claims to be a Map', () => ({ [Symbol.toStringTag]: 'Map', id: 'r1' })],
    [
      'an instance of a class that defines getTime and has',
      () =>
        new (class Row {
          readonly id = 'r1'
          getTime(): number {
            return 1
          }
          has(): boolean {
            return true
          }
        })()
    ]
  ])('copies %s as a record', (_name, make) => {
    const value = make()
    const copy = ownCopy(value)
    expect(copy).not.toBe(value)
    expect(Object.getPrototypeOf(copy)).toBeNull()
  })
})

describe('ownCopy and the state of a built-in it hands on', () => {
  /** Telling a RegExp from a record must not run it: a global RegExp keeps the `lastIndex` its owner set. */
  it('keeps the lastIndex of a global RegExp that crosses it', () => {
    const pattern = /x/g
    pattern.lastIndex = 3
    const copy = ownCopy({ pattern })
    expect(copy.pattern).toBe(pattern)
    expect(pattern.lastIndex).toBe(3)
  })
})

describe('ownCopy and a Proxy', () => {
  /** A Proxy is refused before any of its traps runs: the question that tells a record from an array or a class instance is itself a trap. */
  it.each([
    ['a Proxy of a record', (): object => ({ id: 'r1' })],
    ['a Proxy of a list', () => [1, 2] as object],
    [
      'a Proxy of a class instance',
      () =>
        new (class Row {
          readonly id = 'r1'
        })() as object
    ]
  ])('refuses %s without running a trap', (_name, make) => {
    const calls: string[] = []
    const proxy = new Proxy(make(), {
      getPrototypeOf(target) {
        calls.push('getPrototypeOf')
        return Reflect.getPrototypeOf(target)
      },
      get(target, key, receiver) {
        calls.push('get')
        return Reflect.get(target, key, receiver) as unknown
      },
      has(target, key) {
        calls.push('has')
        return Reflect.has(target, key)
      },
      ownKeys(target) {
        calls.push('ownKeys')
        return Reflect.ownKeys(target)
      },
      getOwnPropertyDescriptor(target, key) {
        calls.push('getOwnPropertyDescriptor')
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
    })
    expect(() => ownCopy(proxy)).toThrow(ProxyRefusedError)
    expect(() => ownCopy(proxy)).toThrow('a Proxy is not a record a store takes or returns')
    expect(() => ownCopy({ nested: [proxy] })).toThrow(ProxyRefusedError)
    expect(() => isPlain(proxy)).toThrow(ProxyRefusedError)
    expect(calls).toEqual([])
  })
})

describe('ownCopy and a built-in with a Proxy up its prototype chain', () => {
  /** A built-in is handed on as it is, and a later method call on it would run the trap of a Proxy on its chain, so it is refused first, however far up the Proxy stands. */
  it.each([
    ['a Date', (): object => new Date(0)],
    ['a Map', (): object => new Map()]
  ])(
    'refuses %s with a Proxy three links up its chain without running a trap, at any depth',
    (_name, make) => {
      const calls: string[] = []
      const proxy = new Proxy(
        {},
        {
          get: (target, key): unknown => {
            calls.push('get')
            return Reflect.get(target, key) as unknown
          },
          getPrototypeOf: (target) => {
            calls.push('getPrototypeOf')
            return Reflect.getPrototypeOf(target)
          }
        }
      )
      const row = make()
      Object.setPrototypeOf(row, Object.create(Object.create(proxy) as object) as object)
      expect(() => ownCopy(row)).toThrow(ProxyRefusedError)
      expect(() => ownCopy({ nested: [row] })).toThrow(ProxyRefusedError)
      expect(calls).toEqual([])
    }
  )
})

describe('ownCopy and a Proxy that stands as a prototype', () => {
  /** The question that tells a record from a class instance reads the prototype of the prototype, so a Proxy there is refused before it is asked. */
  it.each([
    [
      'a record whose prototype is a Proxy',
      (proxy: object): object => Object.create(proxy) as object,
      true
    ],
    // `isPlain` stops at the second link, a class, and never reaches the Proxy behind it: it is `fieldNamesOf` that meets it.
    [
      'a class instance whose class chain holds a Proxy',
      (proxy: object): object => {
        const Base = function Base(): void {
          /* a constructor with no body */
        } as unknown as new () => object
        Object.setPrototypeOf(Base.prototype, proxy)
        const Row = class extends Base {
          readonly id = 'r1'
        }
        return new Row()
      },
      false
    ],
    // `isPlain` reads two links; a Proxy a third one up is met only by the walk of `fieldNamesOf`.
    [
      'a record with a Proxy three links up its chain',
      (proxy: object): object =>
        Object.create(Object.create(Object.create(proxy) as object) as object) as object,
      false
    ]
  ])('refuses %s without running a trap, at any depth', (_name, build, plainRefuses) => {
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
    const row = build(new Proxy({}, handler))
    expect(() => ownCopy(row)).toThrow(ProxyRefusedError)
    expect(() => ownCopy({ nested: [row] })).toThrow(ProxyRefusedError)
    if (plainRefuses) expect(() => isPlain(row)).toThrow(ProxyRefusedError)
    else expect(isPlain(row)).toBe(false)
    expect(calls).toEqual([])
  })

  /** A getter of the record runs while it is copied and can put a Proxy on its chain, so each field is read with the chain refused again and not only listed once. */
  it('refuses a Proxy that a getter of a class instance puts on its chain before a later field is read', () => {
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
    const proxy = new Proxy({}, handler)
    class Row {
      get first(): number {
        Object.setPrototypeOf(this, proxy)
        return 1
      }
      get second(): number {
        return Number('2')
      }
    }
    expect(() => ownCopy(new Row())).toThrow(ProxyRefusedError)
    expect(calls).toEqual([])
  })

  /** A hole in a list is read from its prototype, so a list whose prototype is a Proxy is refused, dense or sparse, before an element is read. */
  it.each([
    ['a dense list', [1, 2, 3]],
    ['a sparse list', Object.assign([1], { length: 3 }) as unknown[]]
  ])('refuses %s whose prototype is a Proxy without running a trap', (_name, list) => {
    const calls: string[] = []
    const proxy = new Proxy([], {
      get: (target, key, receiver) => {
        calls.push(String(key))
        return Reflect.get(target, key, receiver) as unknown
      }
    })
    Object.setPrototypeOf(list, proxy)
    expect(() => ownCopy({ items: list })).toThrow(ProxyRefusedError)
    expect(calls).toEqual([])
  })

  /** The read of a hole walks the whole chain, so a Proxy two links up is refused as one at the first link is. */
  it('refuses a sparse list with a Proxy two links up its prototype chain without running a trap', () => {
    const calls: string[] = []
    const proxy = new Proxy([], {
      get: (target, key, receiver) => {
        calls.push(String(key))
        return Reflect.get(target, key, receiver) as unknown
      }
    })
    const list = Object.assign([1], { length: 3 }) as unknown[]
    Object.setPrototypeOf(list, Object.create(proxy) as object)
    expect(() => ownCopy({ items: list })).toThrow(ProxyRefusedError)
    expect(calls).toEqual([])
  })
})
