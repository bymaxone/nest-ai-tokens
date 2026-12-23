/**
 * @fileoverview What the public methods do with an argument of the right kind that cannot be used, for the inputs that nest or come from
 * elsewhere: a list or an object nested in an input, a field the host defines as not enumerable, an input from another realm, the keys
 * of a nested record, the reference of a wallet, and an object that answers by a get trap. Each is refused naming the field, never with
 * the host's own error.
 * @layer server
 */

import { createContext, runInContext, runInNewContext } from 'node:vm'
import { rig } from '../test/fakes/call-registry'
import { callOf, reasonOf, setAt, at } from '../test/fakes/argument-values-fixtures'
import { AiTokensException } from './server/errors'
import { assertWalletRef, keysOf, readField } from './server/utils/argument-guards'
import { snapshotOf } from './server/utils/date-guards'
import { setRealmGuard } from './server/utils/prototype-guard'
import { defined } from '../test/fakes/defined'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

/** The reason a snapshot of `input`, whose one field is `inner`, refuses with; `undefined` when it reads. */
function innerReason(inner: unknown): string | undefined {
  try {
    snapshotOf({ inner }, { inner: true })
  } catch (error) {
    const body = (error as AiTokensException).getResponse() as {
      error: { details?: { reason?: string } }
    }
    return body.error.details?.reason
  }
  return undefined
}

describe('a list or an object nested in an input', () => {
  const throwing = (target: unknown[]): unknown[] =>
    new Proxy(target, {
      get: (): never => {
        throw new Error('host-private-text')
      }
    })
  const withLength = (target: unknown[], length: unknown): unknown[] =>
    new Proxy(target, {
      get: (inner, key) => (key === 'length' ? length : (Reflect.get(inner, key) as unknown))
    })

  const LIST_ROWS: readonly (readonly [string, (string | number)[], string, string])[] = [
    ['budgets.upsertBudget', [0], 'features', 'features'],
    ['budgets.upsertBudget', [0], 'softThresholds', 'softThresholds'],
    ['ledger.query', [0], 'status', 'status'],
    ['reports.summarize', [0], 'groupBy', 'groupBy']
  ]

  it.each(LIST_ROWS)(
    'refuses a Proxy list that throws at %s %j for %s',
    async (name, path, field, named) => {
      const { run, args } = await callOf(name)
      at(args, path)[field] = throwing(['day'])
      expect(await reasonOf(() => run(args))).toBe(
        `AI_TOKENS_INVALID_CONFIG ${named} could not be read`
      )
    }
  )

  it.each([
    ['a negative length', -1],
    ['a length that is not a number', 'many'],
    ['a list of two million elements', 2_000_000],
    ['a fraction', 1.5]
  ])('refuses a list with %s', async (_label, length) => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).features = withLength(['a'], length)
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG features could not be read'
    )
  })

  it('reads each element of a list once', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    const reads = new Map<string, number>()
    at(args, [0]).features = new Proxy(['a', 'b'], {
      get(target, key): unknown {
        reads.set(String(key), (reads.get(String(key)) ?? 0) + 1)
        return Reflect.get(target, key) as unknown
      }
    })
    expect(await reasonOf(() => run(args))).toBeUndefined()
    expect([reads.get('length'), reads.get('0'), reads.get('1')]).toEqual([1, 1, 1])
  })

  it('reads a getter of a nested object once', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    let reads = 0
    at(args, [0]).scope = {
      type: 'user',
      get id(): string {
        reads += 1
        if (reads > 1) throw new Error('host-private-text')
        return 'u1'
      }
    }
    expect(await reasonOf(() => run(args))).toBeUndefined()
    expect(reads).toBe(1)
  })

  it('refuses an object that contains itself, and nesting deeper than eight levels', () => {
    const loop: Record<string, unknown> = { type: 'user', id: 'u' }
    loop.self = loop
    expect(innerReason(loop)).toMatch(/^inner.* could not be read$/)
    let deep: Record<string, unknown> = { type: 'user', id: 'u' }
    for (let level = 0; level < 9; level += 1) deep = { inner: deep }
    expect(innerReason(deep)).toMatch(/could not be read$/)
  })

  it('keeps the values of honest nested lists and objects', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).features = ['f1', 'f2']
    at(args, [0]).softThresholds = [0.5, 1]
    at(args, [0]).scope = { type: 'user', id: 'nested' }
    const budget = (await run(args)) as {
      features?: string[]
      softThresholds: number[]
      scope: { type: string; id: string }
    }
    expect(budget.features).toEqual(['f1', 'f2'])
    expect(budget.softThresholds).toEqual([0.5, 1])
    expect({ ...budget.scope }).toEqual({ type: 'user', id: 'nested' })
  })

  /** The caps are refusals with the library code and the field named, on the line and one step past it, never a silent cut. */
  it.each([
    [100_000, undefined],
    [100_001, 'features could not be read']
  ])('reads a list of %s elements: %s', async (length, refusal) => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).features = new Proxy([], {
      get: (target, key) =>
        key === 'length'
          ? length
          : key === 'constructor'
            ? Array
            : (Reflect.get(target, key) as unknown)
    })
    const reason = await reasonOf(() => run(args))
    expect(reason).toBe(
      refusal === undefined
        ? 'AI_TOKENS_INVALID_CONFIG features must be a list of strings'
        : `AI_TOKENS_INVALID_CONFIG ${refusal}`
    )
  })

  it.each([
    [6, undefined],
    [7, 'inner.n1.n2.n3.n4.n5.n6.n7 could not be read']
  ])('reads an object nested %s levels below a field: %s', (levels, refusal) => {
    let nested: Record<string, unknown> = {}
    for (let level = levels; level >= 1; level -= 1) nested = { [`n${String(level)}`]: nested }
    expect(innerReason({ type: 'user', id: 'u', ...nested })).toBe(refusal)
  })

  /** A scope of a budget is read by the names of a scope, so a name beyond its two is refused whatever it holds. */
  it('refuses a name in the scope of a budget, nested or not', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).scope = { type: 'user', id: 'u', n1: { n2: {} } }
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG scope.n1 is not a field of this input'
    )
  })

  it('names the element of a list that cannot be read, and the field of a nested object', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).features = new Proxy(['a', 'b'], {
      get: (target, key) => {
        if (key === '1') throw new Error('host-private-text')
        return Reflect.get(target, key) as unknown
      }
    })
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG features[1] could not be read'
    )
    at(args, [0]).features = ['a']
    at(args, [0]).scope = {
      type: 'user',
      get id(): string {
        throw new Error('host-private-text')
      }
    }
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG scope.id could not be read'
    )
  })

  it('counts the nesting of lists inside lists against the cap', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    let nested: unknown[] = []
    for (let level = 0; level < 9; level += 1) nested = [nested]
    at(args, [0]).features = nested
    expect(await reasonOf(() => run(args))).toMatch(
      /^AI_TOKENS_INVALID_CONFIG features(\[0\])+ could not be read$/
    )
  })

  it('copies a nested object to one whose fields are enumerable', () => {
    const copy = snapshotOf({ inner: { b: 1, c: 2 } }, { inner: true })
    expect(Object.keys(copy.inner).sort()).toEqual(['b', 'c'])
  })

  /** A key of the host's object is the host's, or an end user's: it never reaches a refusal as it is. */
  describe('a hostile key of a nested object', () => {
    const HOSTILE_KEYS: readonly (readonly [string, string])[] = [
      ['a line break', 'bad\nkey SENTINEL'],
      ['a bidirectional control', 'bad\u202Ekey SENTINEL'],
      ['10000 characters', `${'k'.repeat(10_000)}SENTINEL`]
    ]

    it.each(HOSTILE_KEYS)(
      'is written as a marker when it holds %s and its getter throws',
      (_label, key) => {
        const inner: Record<string, unknown> = { type: 'user', id: 'u' }
        Object.defineProperty(inner, key, {
          get: (): never => {
            throw new Error('host-private-text')
          },
          enumerable: true
        })
        expect(innerReason(inner)).toBe('inner.<key> could not be read')
      }
    )

    it.each(HOSTILE_KEYS)(
      'is written as a marker when it holds %s and the nesting under it is too deep',
      (_label, key) => {
        let deep: Record<string, unknown> = {}
        for (let level = 0; level < 9; level += 1) deep = { [key]: deep }
        const reason = innerReason({ type: 'user', id: 'u', ...deep }) ?? ''
        expect(reason).toMatch(/^inner(\.<key>)+ could not be read$/)
        expect(reason).not.toContain('SENTINEL')
      }
    )

    it('is written as it is when it is a plain key', () => {
      const inner: Record<string, unknown> = { type: 'user', id: 'u' }
      Object.defineProperty(inner, 'plainKey1', {
        get: (): never => {
          throw new Error('host-private-text')
        },
        enumerable: true
      })
      expect(innerReason(inner)).toBe('inner.plainKey1 could not be read')
    })

    /** A call that refuses a name its input does not take never repeats one that holds a line break or a control character. */
    it.each(HOSTILE_KEYS)(
      'is not repeated by a call that refuses it when it holds %s',
      async (_label, key) => {
        const { run, args } = await callOf('budgets.upsertBudget')
        at(args, [0]).scope = { type: 'user', id: 'u', [key]: 1 }
        const reason = (await reasonOf(() => run(args))) ?? ''
        expect(reason).not.toContain('SENTINEL')
        expect(reason).toMatch(
          /^AI_TOKENS_INVALID_CONFIG (scope holds a name this input does not take|scope\.k{64} is not a field of this input)$/
        )
      }
    )

    it('is never read at the top of the input of a call that takes only the names of its type', async () => {
      const { run, args } = await callOf('pricing.resolveRate')
      Object.defineProperty(at(args, [0]), 'bad\nkey SENTINEL', {
        get: (): never => {
          throw new Error('host-private-text')
        },
        enumerable: true
      })
      expect(await reasonOf(() => run(args))).toBeUndefined()
    })
  })
})

describe('a field the host defines as not enumerable', () => {
  /** The services read a field by name, so a field defined without enumerability is still the caller's field and must reach the check and the store. */
  it.each([
    ['ledger.query', 'tenantId', 5, 'AI_TOKENS_INVALID_CONFIG tenantId must be a string'],
    [
      'wallets.getEntries',
      'limit',
      'many',
      'AI_TOKENS_INVALID_CONFIG limit must be a whole number of 0 or more'
    ]
  ] as const)('reaches the check of %s for %s', async (name, field, value, reason) => {
    const { run, args } = await callOf(name)
    const target = name === 'ledger.query' ? at(args, [0]) : at(args, [1])
    Object.defineProperty(target, field, { value, enumerable: false, configurable: true })
    expect(await reasonOf(() => run(args))).toBe(reason)
  })

  it('keeps a non-enumerable field that is valid, as the same value the store sees', async () => {
    const getEntries = (await rig()).calls['wallets.getEntries']
    if (getEntries === undefined) throw new Error('no call')
    const [ref] = await getEntries.base()
    const filter = Object.defineProperty({}, 'from', {
      value: new Date('2100-01-01T00:00:00Z'),
      enumerable: false
    })
    const page = (await getEntries.run([ref, filter])) as { entries: unknown[] }
    expect(page.entries).toHaveLength(0)
  })
})

describe('an input from another realm', () => {
  /** A `vm` context has its own `Object.prototype`: a nested object of it is copied with its own fields and not with the methods of that root. */
  it('is copied with its own fields only, a nested object included', async () => {
    const { run, args } = await callOf('budgets.upsertBudget')
    at(args, [0]).scope = runInNewContext("({ type: 'user', id: 'foreign' })")
    const budget = (await run(args)) as { scope: Record<string, unknown> }
    expect(Object.keys(budget.scope).sort()).toEqual(['id', 'type'])
    expect(budget.scope).toEqual(expect.objectContaining({ type: 'user', id: 'foreign' }))
  })

  it('is read by name at the top of the input, with the fields of its own realm', async () => {
    const { run, args } = await callOf('wallets.getEntries')
    args[1] = runInNewContext('({ limit: 5 })')
    expect(await reasonOf(() => run(args))).toBeUndefined()
    args[1] = runInNewContext("({ limit: 'many' })")
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG limit must be a whole number of 0 or more'
    )
  })
})

describe('the keys of a nested record', () => {
  /** The first `AiTokensException` reason a call raises, or `undefined` when it returns. */
  function refusal(run: () => unknown): string | undefined {
    try {
      run()
    } catch (error) {
      if (!(error instanceof AiTokensException)) throw error
      return (error.getResponse() as { error: { details?: { reason?: string } } }).error.details
        ?.reason
    }
    return undefined
  }

  it('lists a class chain of 31 levels and refuses one of 40, naming the object', () => {
    const chain = (levels: number): object => {
      let proto: object = { deep: 1 }
      for (let level = 1; level < levels; level += 1) proto = Object.create(proto) as object
      return Object.create(proto) as object
    }
    expect(keysOf(chain(30), 'input')).toEqual(['deep'])
    expect(refusal(() => keysOf(chain(40), 'input'))).toBe('input could not be read')
  })

  it('refuses a chain that never ends, naming the object', () => {
    const make = (): object => new Proxy({}, { getPrototypeOf: make })
    expect(refusal(() => keysOf(make(), 'input'))).toBe('input could not be read')
  })

  it('does not list what the Object.prototype of another realm holds', () => {
    expect(keysOf(runInNewContext('({ a: 1 })') as object, 'input')).toEqual(['a'])
    expect(
      keysOf(runInNewContext('new (class { get g() { return 1 } })()') as object, 'input')
    ).toEqual(['g'])
  })

  it('reads the prototype of each level of the chain once', () => {
    let reads = 0
    const level = new Proxy(
      { inherited: 1 },
      {
        getPrototypeOf: (target) => {
          reads += 1
          return Reflect.getPrototypeOf(target)
        }
      }
    )
    expect(keysOf(level, 'input')).toEqual(['inherited'])
    expect(reads).toBe(1)
  })

  it('lists the own keys of an object with no prototype', () => {
    expect(keysOf(Object.assign(Object.create(null) as object, { only: 1 }), 'input')).toEqual([
      'only'
    ])
  })

  it('names the object when a trap throws', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: (): never => {
          throw new Error('host-private-text')
        }
      }
    )
    expect(refusal(() => keysOf(hostile, 'record'))).toBe('record could not be read')
  })
})

describe('the reference of a wallet', () => {
  const refusal = (value: unknown): string | undefined => {
    try {
      assertWalletRef(value)
    } catch (error) {
      if (!(error instanceof AiTokensException)) throw error
      return (error.getResponse() as { error: { details?: { reason?: string } } }).error.details
        ?.reason
    }
    return undefined
  }

  it('is refused naming the wallet, or the field that is not a string', () => {
    expect(refusal(5)).toBe('wallet must be an object')
    expect(refusal({ tenantId: 1, ownerType: 'user', ownerId: 'u' })).toBe(
      'wallet.tenantId must be a string'
    )
    expect(refusal({ tenantId: 't', ownerType: 1, ownerId: 'u' })).toBe(
      'wallet.ownerType must be a string'
    )
    expect(refusal({ tenantId: 't', ownerType: 'user', ownerId: 1 })).toBe(
      'wallet.ownerId must be a string'
    )
    expect(refusal({ tenantId: 't', ownerType: 'user', ownerId: 'u' })).toBeUndefined()
  })

  it.each(['tenantId', 'ownerType', 'ownerId'])(
    'is refused by wallets.getBalance naming %s when reading it throws',
    async (field) => {
      const { run, args } = await callOf('wallets.getBalance')
      Object.defineProperty(args[0], field, {
        get: (): never => {
          throw new Error('host-private-text')
        }
      })
      expect(await reasonOf(() => run(args))).toBe(
        `AI_TOKENS_INVALID_CONFIG wallet.${field} could not be read`
      )
    }
  )
})

describe('a field the host does not have', () => {
  it('is absent from the snapshot, and so is one set to undefined', () => {
    const copy = snapshotOf<{ a: number; b?: number | undefined; c?: number }>(
      { a: 1, b: undefined },
      { a: true, b: true, c: true }
    )
    expect(Object.keys(copy)).toEqual(['a'])
  })
})

describe('an object that answers by a get trap and holds no key of its own', () => {
  /** A Proxy over an empty target: `Object.hasOwn` says it has no key, and only its `get` trap knows the values. */
  const lazy = (source: Record<string, unknown>): object =>
    new Proxy({}, { get: (_target, key) => source[key as string] })

  it.each([
    ['wallets.getBalance', [0], { tenantId: 't', ownerType: 'user', ownerId: 'u' }],
    ['budgets.status', [1], { type: 'user', id: 'u' }],
    ['budgets.list', [1], { type: 'user', id: 'u' }]
  ] as const)('is read by %s at %j', async (name, path, source) => {
    const { run, args } = await callOf(name)
    const own = { ...(at(args, path.slice(0, -1))[defined(path.at(-1))] as object), ...source }
    setAt(args, [...path], lazy(own))
    expect(await reasonOf(() => run(args))).toBeUndefined()
  })

  it('is read by pricing.resolveRate', async () => {
    const { run, args } = await callOf('pricing.resolveRate')
    setAt(args, [0], lazy({ ...(args[0] as object), model: 'gpt-4o' }))
    expect(await reasonOf(() => run(args))).toBeUndefined()
  })

  it('keeps a field of a filter, so that a value that is not valid is refused and not dropped', async () => {
    const { run, args } = await callOf('wallets.getEntries')
    setAt(args, [1], lazy({ limit: 'many' }))
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG limit must be a whole number of 0 or more'
    )
  })

  it('keeps the elements of a list whose length and elements are answered by the trap', async () => {
    const { run, args } = await callOf('ledger.query')
    const answered = (items: string[]): object =>
      new Proxy([], {
        get: (_target, key) => (key === 'length' ? items.length : items[Number(key)])
      })
    setAt(args, [0, 'features'], answered(['f']))
    expect(((await run(args)) as unknown[]).length).toBeGreaterThan(0)
    setAt(args, [0, 'features'], answered(['no-such-feature']))
    expect(await run(args)).toEqual([])
  })
})

describe('a chain that ends in an object the host built', () => {
  it('gives up the keys of a null-prototype object that ends the chain, whatever its constructor says, and keeps its own', () => {
    const ancestor = Object.assign(Object.create(null) as object, {
      constructor: function Own() {
        return 1
      },
      surcharge: 7
    })
    const child = Object.create(ancestor) as object
    expect(keysOf(child, 'input')).toEqual([])
    expect(readField(child, 'surcharge', 'input')).toBeUndefined()
    expect(readField(child, 'constructor', 'input')).toBeUndefined()
    expect(readField(ancestor, 'surcharge', 'input')).toBe(7)
    expect(keysOf(Object.assign(Object.create(ancestor) as object, { own: 1 }), 'input')).toEqual([
      'own'
    ])
  })

  it('keeps a method a class shares with the root, and the fields of an object that is the root itself', () => {
    class Shared {
      toString(): string {
        return 'own'
      }
    }
    expect(readField(new Shared(), 'toString', 'input')).toBe(
      Reflect.get(Shared.prototype, 'toString')
    )
    expect(readField(Object.prototype, 'hasOwnProperty', 'input')).toBe(
      Reflect.get(Object.prototype, 'hasOwnProperty')
    )
  })

  /** A realm: its `Object.prototype`, and a host object that is made in that same realm, so that the pollution is the one the object inherits. */
  function realmOf(name: 'this realm' | 'another realm'): {
    root: Record<string, unknown>
    host: () => object
  } {
    if (name === 'this realm')
      return {
        root: Object.prototype as unknown as Record<string, unknown>,
        host: () => ({ a: 1 })
      }
    const context = createContext({})
    return {
      root: runInContext('Object.prototype', context) as Record<string, unknown>,
      host: () => runInContext('({ a: 1 })', context) as object
    }
  }

  it.each(['this realm', 'another realm'] as const)(
    'does not read a key planted on the Object.prototype of %s after its constructor is overwritten or deleted',
    (name) => {
      const { root: prototype, host } = realmOf(name)
      const saved = Object.getOwnPropertyDescriptor(prototype, 'constructor')
      const planted = ['isSystemCost', 'limit']
      try {
        for (const key of planted)
          Object.defineProperty(prototype, key, {
            value: 1,
            configurable: true,
            writable: true,
            enumerable: false
          })
        expect(Object.getPrototypeOf(host())).toBe(prototype)
        expect((host() as Record<string, unknown>).isSystemCost).toBe(1)
        for (const change of [
          () =>
            Object.defineProperty(prototype, 'constructor', {
              value: 5,
              configurable: true,
              writable: true
            }),
          () => Reflect.deleteProperty(prototype, 'constructor')
        ]) {
          change()
          expect(readField(host(), 'isSystemCost', 'input')).toBeUndefined()
          expect(readField(host(), 'a', 'input')).toBe(1)
          expect(keysOf(host(), 'input')).toEqual(['a'])
        }
      } finally {
        for (const key of planted) Reflect.deleteProperty(prototype, key)
        if (saved !== undefined) Object.defineProperty(prototype, 'constructor', saved)
      }
    }
  )

  it('still skips the Object.prototype of the realm and of another realm', () => {
    expect(readField(runInNewContext('({})') as object, 'toString', 'input')).toBeUndefined()
    expect(readField({}, 'toString', 'input')).toBeUndefined()
    expect(
      keysOf(Object.create(runInNewContext('({ a: 1 })') as object) as object, 'input')
    ).toEqual(['a'])
  })
})
