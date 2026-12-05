/**
 * @fileoverview What the guard around a store changes: every argument and every resolved row is a copy that holds only what it has, a store
 * is guarded once, and nothing else about the store changes: its methods, its properties and the methods it does not have.
 * @layer server
 */

import { types } from 'node:util'
import { guardedStore } from './guarded-store'
import { setRealmGuard } from './prototype-guard'
import { resolved } from '../../../test/fakes/settled'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

/** A store whose rows are class instances and plain objects, and that keeps what it was handed. */
class Store {
  readonly kept: unknown[] = []
  readonly label = 'store'

  find(): Promise<{ id: string; nested: { n: number } }> {
    return Promise.resolve({ id: 'r1', nested: { n: 1 } })
  }

  findSync(): { id: string } {
    return { id: 'sync' }
  }

  keep(input: unknown): Promise<void> {
    this.kept.push(input)
    return Promise.resolve()
  }
}

describe('guardedStore', () => {
  it('hands the store a copy of each argument and the caller a copy of each resolved row', async () => {
    const store = new Store()
    const guarded = guardedStore(store)
    const input = { a: 1 }
    await guarded.keep(input)
    expect(store.kept[0]).not.toBe(input)
    expect(Object.getPrototypeOf(store.kept[0])).toBeNull()
    const row = await guarded.find()
    expect(Object.getPrototypeOf(row)).toBeNull()
    expect(Object.getPrototypeOf(row.nested)).toBeNull()
    expect(row).toEqual(expect.objectContaining({ id: 'r1' }))
  })

  it('copies a row a method returns without a promise', () => {
    const row = guardedStore(new Store()).findSync()
    expect(Object.getPrototypeOf(row)).toBeNull()
    expect(row.id).toBe('sync')
  })

  it('does not find a key planted on Object.prototype on a row, and does not take a planted function for a method', async () => {
    Object.defineProperty(Object.prototype, 'extraUnits', {
      value: { planted: 1 },
      configurable: true,
      writable: true,
      enumerable: false
    })
    Object.defineProperty(Object.prototype, 'summarize', {
      value: () => 'planted',
      configurable: true,
      writable: true,
      enumerable: false
    })
    try {
      const guarded = guardedStore(new Store())
      expect(((await guarded.find()) as Record<string, unknown>).extraUnits).toBeUndefined()
      expect((guarded as unknown as Record<string, unknown>).summarize).toBeUndefined()
    } finally {
      Reflect.deleteProperty(Object.prototype, 'extraUnits')
      Reflect.deleteProperty(Object.prototype, 'summarize')
    }
  })

  it('answers a property that is not a method, and a symbol, as the store does', () => {
    const store = new Store()
    const guarded = guardedStore(store)
    expect(guarded.label).toBe('store')
    expect(Reflect.get(guarded, Symbol.toStringTag)).toBe(Reflect.get(store, Symbol.toStringTag))
  })

  it('calls the method the store has now, so a method put in its place is the one that runs', async () => {
    const store = new Store()
    const guarded = guardedStore(store)
    jest.spyOn(store, 'find').mockResolvedValue({ id: 'spied', nested: { n: 2 } })
    expect((await guarded.find()).id).toBe('spied')
  })

  it('guards a store once, however many services are given it', () => {
    const store = new Store()
    const once = guardedStore(store)
    expect(guardedStore(once)).toBe(once)
    expect(guardedStore(store)).not.toBe(once)
  })

  /**
   * A record with a `then` that is no function is a plain field and comes back as a row. A plain object whose own `then` is a function, and a
   * thenable that is no native promise (a class with a `then`), are thenables: the store's own answer is what they resolve with.
   */
  it('returns a row with a then field as a row, and waits for a callable own then and for a thenable that is no native promise', async () => {
    class Entity {
      readonly id = 'e1'
    }
    const store = {
      entity: (): unknown => new Entity(),
      fieldThen: (): unknown => ({ id: 'r1', then: 1 }),
      callableThen: (): unknown => ({
        id: 'r2',
        then: (resolve: (value: string) => void): void => {
          resolve('output')
        }
      }),
      promise: (): Promise<{ id: string }> => Promise.resolve({ id: 'p1' }),
      builder: (): unknown =>
        new (class Query {
          then(resolve: (value: { id: string }) => void): void {
            resolve({ id: 'q1' })
          }
        })()
    }
    const guarded = guardedStore(store)
    // An instance of a class with no then is a record: it comes back at once, as a copy, and is not wrapped in a promise.
    const entity = guarded.entity()
    expect(types.isPromise(entity)).toBe(false)
    expect((entity as { id: string }).id).toBe('e1')
    expect((guarded.fieldThen() as { id: string }).id).toBe('r1')
    expect(await guarded.promise()).toEqual({ id: 'p1' })
    await expect(guarded.callableThen() as Promise<unknown>).resolves.toBe('output')
    await expect(guarded.builder() as Promise<unknown>).resolves.toEqual({ id: 'q1' })
  })

  /** A row nested deeper than a store returns is refused with the library's error and never handed on uncopied, in either direction. */
  it("refuses a row and an argument nested too deep with the typed error, and passes a getter's own error through", async () => {
    let deep: unknown = { id: 'leaf' }
    for (let level = 0; level < 10; level += 1) deep = { next: deep }
    const guarded = guardedStore({
      keep: (input: unknown): Promise<unknown> => Promise.resolve(input),
      returns: (): unknown => deep,
      scalar: (): number | null => null,
      broken: (): unknown => ({
        get id(): string {
          throw new TypeError('own getter failure')
        }
      })
    })
    const nameOf = (run: () => unknown): string => {
      try {
        run()
      } catch (error) {
        return (error as Error).name
      }
      return 'none'
    }
    expect(nameOf(() => guarded.returns())).toBe('AiTokensException')
    expect(nameOf(() => guarded.keep(deep))).toBe('AiTokensException')
    expect(guarded.scalar()).toBeNull()
    expect(nameOf(() => guarded.broken())).toBe('TypeError')
    const tooDeep = {
      response: {
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: {
            reason:
              'a record a store takes or returns is nested too deep, or its class chain is too long'
          }
        }
      }
    }
    await expect(async () => {
      await resolved(undefined)
      return guarded.returns()
    }).rejects.toMatchObject(tooDeep)
  })

  /** A promise with a `constructor` of its own would answer the await in the store's place: it is refused, and the refusal says why. */
  it('refuses a promise that reads a constructor of its own', async () => {
    const planted = Promise.resolve('row')
    Reflect.defineProperty(planted, 'constructor', { value: Object })
    const guarded = guardedStore({ find: (): Promise<string> => planted })
    await expect(async () => guarded.find()).rejects.toMatchObject({
      response: {
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: {
            reason:
              'what a store returned reads a constructor or then of its own, or the arrays the library reads were replaced'
          }
        }
      }
    })
  })

  /** A store the host froze cannot have its properties changed, and the proxy must not have to: its methods are still wrapped. */
  it('guards a frozen plain-object store and a store with a method that is not configurable', async () => {
    const frozen = Object.freeze({
      findById: (id: string): Promise<{ id: string }> => Promise.resolve({ id }),
      label: 'frozen'
    })
    const guarded = guardedStore(frozen)
    const row = await guarded.findById('r1')
    expect(Object.getPrototypeOf(row)).toBeNull()
    expect(row.id).toBe('r1')
    expect(guarded.label).toBe('frozen')
    const sealed = Object.defineProperty({}, 'find', {
      value: (): { id: string } => ({ id: 's1' }),
      writable: false,
      configurable: false,
      enumerable: true
    }) as { find(): { id: string } }
    expect(Object.getPrototypeOf(guardedStore(sealed).find())).toBeNull()
  })

  /** The engine reads the fields of the descriptor a trap returns through its prototype chain: a planted `get` or `set` made `Object.hasOwn` throw. */
  it.each(['get', 'set', 'value', 'writable'])(
    'answers a question about a descriptor when %s is planted on Object.prototype, without throwing',
    (key) => {
      const store = { find: (): number => 1, label: 'store' }
      const guarded = guardedStore(store)
      Object.defineProperty(Object.prototype, key, {
        value: key === 'get' || key === 'set' ? (): number => 1 : true,
        configurable: true,
        writable: true
      })
      try {
        expect(Object.hasOwn(guarded, 'find')).toBe(true)
        expect(Object.hasOwn(guarded, 'absent')).toBe(false)
        expect(Reflect.getOwnPropertyDescriptor(guarded, 'label')?.value).toBe('store')
        expect(Object.keys(guarded)).toEqual(['find', 'label'])
      } finally {
        Reflect.deleteProperty(Object.prototype, key)
      }
    }
  )

  it('answers the questions about its keys and its names as the store does', () => {
    class Store {
      readonly label = 'store'
      find(): { id: string } {
        return { id: 'c1' }
      }
    }
    const store = new Store()
    const guarded = guardedStore(store)
    expect('find' in guarded).toBe(true)
    expect('absent' in guarded).toBe(false)
    expect(Object.keys(guarded)).toEqual(['label'])
    expect(Object.getPrototypeOf(guarded)).toBe(Store.prototype)
    expect(Object.getOwnPropertyDescriptor(guarded, 'label')?.value).toBe('store')
    expect(Object.getOwnPropertyDescriptor(guarded, 'absent')).toBeUndefined()
  })

  it('lets what a method throws through, as the store raised it', () => {
    const store = {
      fail: (): never => {
        throw new Error('boom')
      }
    }
    expect(() => guardedStore(store).fail()).toThrow('boom')
  })
})

/** The code and the reason a typed library error carries, which live in the body of its response. */
function refusalOf(error: unknown): { code: string; reason: unknown } | undefined {
  const body = (
    error as { getResponse?(): { error: { code: string; details?: { reason?: unknown } } } }
  ).getResponse?.().error
  return body === undefined ? undefined : { code: body.code, reason: body.details?.reason }
}

const PROXY_REFUSAL = {
  code: 'AI_TOKENS_INVALID_CONFIG',
  reason: 'a Proxy is not a record a store takes or returns'
}

describe('guardedStore and a Proxy', () => {
  /** A Proxy that counts every question put to it, and answers each as its target does. */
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

  /** A row a method returns, or resolves with, or an argument it is handed, that is a Proxy is refused with the library's error and no trap of it runs. */
  it.each([
    [
      'returned at once',
      'what a store returned reads a constructor or then of its own, or the arrays the library reads were replaced',
      (row: object, _reset: () => void) => ({ pick: (): object => row }),
      (guarded: { pick(): unknown }) => async (): Promise<unknown> => await guarded.pick()
    ],
    [
      'resolved by an async method',
      PROXY_REFUSAL.reason,
      (row: object, reset: () => void) => ({
        // Resolving a promise with an object reads its `then`: that read is the store's own and is not counted.
        pick: (): Promise<object> => {
          const pending = Promise.resolve(row)
          reset()
          return pending
        }
      }),
      (guarded: { pick(): unknown }) => async (): Promise<unknown> => await guarded.pick()
    ]
  ])('refuses a Proxy row %s without running a trap', async (_name, reason, makeStore, call) => {
    const { proxy, calls } = counted({ id: 'r1' })
    const guarded = guardedStore(
      makeStore(proxy, () => {
        calls.length = 0
      }) as { pick(): unknown }
    )
    const refusal = await call(guarded)().then(
      () => undefined,
      (error: unknown) => refusalOf(error)
    )
    expect(refusal).toEqual({ code: 'AI_TOKENS_INVALID_CONFIG', reason })
    expect(calls).toEqual([])
  })

  it('refuses a Proxy argument without running a trap', () => {
    const { proxy, calls } = counted({ id: 'r1' })
    const guarded = guardedStore({ keep: (_input: unknown): void => undefined })
    let refusal: { code: string; reason: unknown } | undefined
    try {
      guarded.keep(proxy)
    } catch (error) {
      refusal = refusalOf(error)
    }
    expect(refusal).toEqual(PROXY_REFUSAL)
    expect(calls).toEqual([])
  })

  /** A row whose prototype is a Proxy, returned at once, resolved by an async method, or handed in as an argument, is refused and no trap runs. */
  it.each([
    [
      'returned at once',
      'what a store returned reads a constructor or then of its own, or the arrays the library reads were replaced',
      (row: object, _reset: () => void) => ({ pick: (): object => row }),
      (guarded: { pick(): unknown }) => async (): Promise<unknown> => await guarded.pick()
    ],
    [
      'resolved by an async method',
      PROXY_REFUSAL.reason,
      (row: object, reset: () => void) => ({
        pick: (): Promise<object> => {
          const pending = Promise.resolve(row)
          reset()
          return pending
        }
      }),
      (guarded: { pick(): unknown }) => async (): Promise<unknown> => await guarded.pick()
    ]
  ])('refuses a row whose prototype is a Proxy, %s', async (_name, reason, makeStore, call) => {
    const { proxy, calls } = counted({ id: 'r1' })
    const row = Object.create(proxy) as object
    const guarded = guardedStore(
      makeStore(row, () => {
        calls.length = 0
      }) as { pick(): unknown }
    )
    const refusal = await call(guarded)().then(
      () => undefined,
      (error: unknown) => refusalOf(error)
    )
    expect(refusal).toEqual({ code: 'AI_TOKENS_INVALID_CONFIG', reason })
    expect(calls).toEqual([])
  })

  /** `isPlain` reads two links, so a Proxy three links up is met by the `then` read of the thenable test, which must refuse it before a trap runs. */
  it.each([
    ['returned at once', false],
    ['resolved by an async method', true]
  ])('refuses a row with a Proxy three links up its chain, %s', async (_name, resolves) => {
    const { proxy, calls } = counted({ id: 'r1' })
    const row = Object.create(Object.create(Object.create(proxy) as object) as object) as object
    const guarded = guardedStore({
      pick: (): unknown => {
        if (!resolves) return row
        const pending = Promise.resolve(row)
        calls.length = 0
        return pending
      }
    })
    const refusal = await Promise.resolve()
      .then(() => guarded.pick())
      .then(
        () => undefined,
        (error: unknown) => refusalOf(error)
      )
    expect(refusal?.code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(calls).toEqual([])
  })

  /** A Proxy row a synchronous method returns is no thenable: the refusal is thrown by the call itself, not delivered as a rejected promise. */
  it.each([
    ['a Proxy', (proxy: object): object => proxy],
    ['a row whose prototype is a Proxy', (proxy: object): object => Object.create(proxy) as object]
  ])('throws at once for %s returned by a synchronous method', async (_name, build) => {
    const { proxy, calls } = counted({ id: 'r1' })
    const row = build(proxy)
    const guarded = guardedStore({ pick: (): object => row })
    let thrown: unknown
    let returned: unknown
    try {
      returned = guarded.pick()
    } catch (error) {
      thrown = error
    }
    // A rejected promise is settled here so that a failure of this case is an assertion and not an unhandled rejection.
    if (returned instanceof Promise)
      await returned.then(
        () => undefined,
        () => undefined
      )
    expect(returned).toBeUndefined()
    expect(refusalOf(thrown)?.code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(calls).toEqual([])
  })

  it('refuses an argument whose prototype is a Proxy without running a trap', () => {
    const { proxy, calls } = counted({ id: 'r1' })
    const guarded = guardedStore({ keep: (_input: unknown): void => undefined })
    let refusal: { code: string; reason: unknown } | undefined
    try {
      guarded.keep(Object.create(proxy) as object)
    } catch (error) {
      refusal = refusalOf(error)
    }
    expect(refusal).toEqual(PROXY_REFUSAL)
    expect(calls).toEqual([])
  })

  /** A refusal of a Proxy is the only error the thenable test swallows: a chain longer than a class hierarchy is a RangeError and reaches the caller. */
  it('does not swallow the error of a prototype chain that is too long', () => {
    let row: object = {}
    for (let index = 0; index < 40; index += 1) row = Object.create(row) as object
    const guarded = guardedStore({ pick: (): object => row })
    expect(() => guarded.pick()).toThrow(RangeError)
  })
})
