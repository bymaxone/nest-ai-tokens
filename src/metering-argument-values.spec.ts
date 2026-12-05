/**
 * @fileoverview What the metering calls do with the arguments that take a hold: an estimate is read by the names of the variant it is,
 * a collector given to `capture()` is used as it is, and the lists and maps a call reads are read once.
 * @layer server
 */

import { callOf, reasonOf, setAt } from '../test/fakes/argument-values-fixtures'
import { lists, refusalOf } from '../test/fakes/metering-argument-values-fixtures'
import { providerPresets } from './server/config/provider-presets'
import { StreamUsageCollector } from './server/streaming/stream-usage-collector'
import { newVisit, readDeep } from './server/utils/argument-guards'
import { readHoldEstimate, readShape } from './server/utils/date-guards'
import { setRealmGuard } from './server/utils/prototype-guard'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

describe('the estimate of a hold', () => {
  /** A getter that throws, on a field the estimate's own variant does not have: the variant is told by the name that is present (`provider`, then `tokens`), so only a field the variant's own list does not hold can be trapped. */
  const trap = (target: Record<string, unknown>, field: string): Record<string, unknown> =>
    Object.defineProperty(target, field, {
      get: (): never => {
        throw new Error('host-private-text')
      },
      enumerable: true
    })

  it.each([
    [
      'rated',
      {
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'chat',
        inputTokens: 10,
        maxOutputTokens: 10
      },
      ['tokens', 'amountNanoUsd']
    ],
    ['tokens', { tokens: 10 }, ['amountNanoUsd', 'model']],
    ['amount', { amountNanoUsd: 5n }, ['model', 'inputTokens']]
  ] as const)('reads only the fields of the %s variant', async (_variant, estimate, others) => {
    const { run, args } = await callOf('metering.hold')
    const own: Record<string, unknown> = { ...estimate }
    for (const other of others) if (!(other in estimate)) trap(own, other)
    setAt(args, [1], own)
    // A token estimate needs a preset in the context to be rated, so it may be refused for that; it is never refused for a field it cannot read.
    expect((await reasonOf(() => run(args))) ?? '').not.toContain('could not be read')
  })

  it.each([
    [
      'rated',
      {
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'chat',
        inputTokens: 10,
        maxOutputTokens: 10
      }
    ],
    ['amount', { amountNanoUsd: 5n }]
  ] as const)(
    'accepts a %s estimate that is a Proxy over an empty target and answers by its get trap',
    async (_variant, source) => {
      const { run, args } = await callOf('metering.hold')
      setAt(
        args,
        [1],
        new Proxy({}, { get: (_target, key) => (source as Record<string, unknown>)[key as string] })
      )
      expect(await reasonOf(() => run(args))).toBeUndefined()
    }
  )

  it.each(['provider', 'tokens'] as const)(
    'names the estimate field %s when it cannot be read',
    async (field) => {
      const { run, args } = await callOf('metering.hold')
      setAt(
        args,
        [1],
        Object.defineProperty({}, field, {
          get: (): never => {
            throw new Error('host-private-text')
          },
          enumerable: true
        })
      )
      expect(await reasonOf(() => run(args))).toBe(
        `AI_TOKENS_INVALID_CONFIG estimate.${field} could not be read`
      )
    }
  )

  it.each(['provider', 'tokens'] as const)(
    'reads the %s of an estimate once: a getter that answers a value and then throws settles on the first',
    async (field) => {
      const { run, args } = await callOf('metering.hold')
      let reads = 0
      const base =
        field === 'provider'
          ? { model: 'gpt-4o', operation: 'chat', inputTokens: 10, maxOutputTokens: 10 }
          : {}
      const estimate = Object.defineProperty({ ...base }, field, {
        enumerable: true,
        get: (): unknown => {
          reads += 1
          if (reads > 1) throw new Error('host-private-text')
          return field === 'provider' ? 'openai' : 100
        }
      })
      setAt(args, [1], estimate)
      expect((await reasonOf(() => run(args))) ?? '').not.toContain('could not be read')
      expect(reads).toBe(1)
    }
  )

  it('names the field of a rated estimate that cannot be read, and the discriminator that holds a value that cannot be read', async () => {
    const rated = {
      provider: 'openai',
      model: 'gpt-4o',
      operation: 'chat',
      inputTokens: 10,
      maxOutputTokens: 10
    }
    const { run, args } = await callOf('metering.hold')
    setAt(
      args,
      [1],
      Object.defineProperty({ ...rated }, 'model', {
        get: (): never => {
          throw new Error('host-private-text')
        },
        enumerable: true
      })
    )
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG estimate.model could not be read'
    )
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    setAt(args, [1], { ...rated, provider: cyclic })
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG estimate.provider.self could not be read'
    )
    setAt(args, [1], { tokens: cyclic })
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG estimate.tokens.self could not be read'
    )
  })

  it('gives the snapshot of an estimate the discriminator as a field a spread and a write both see', () => {
    for (const estimate of [
      { provider: 'openai', model: 'm', operation: 'chat', inputTokens: 1, maxOutputTokens: 1 },
      { tokens: 5 }
    ]) {
      const copy = readHoldEstimate(estimate as never, newVisit()) as Record<string, unknown>
      const key = 'provider' in estimate ? 'provider' : 'tokens'
      expect(Object.keys(copy)).toContain(key)
      expect(Object.getOwnPropertyDescriptor(copy, key)).toEqual({
        value: (estimate as Record<string, unknown>)[key],
        writable: true,
        enumerable: true,
        configurable: false
      })
    }
  })

  it('tells a tokens estimate that answers by its get trap from an amount, and refuses it only for the preset a tokens estimate needs', async () => {
    const { run, args } = await callOf('metering.hold')
    setAt(
      args,
      [1],
      new Proxy(
        {},
        { get: (_target, key) => (({ tokens: 10 }) as Record<string, unknown>)[key as string] }
      )
    )
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG a { tokens } hold estimate requires context.preset to identify the provider'
    )
  })
})

describe('a capture that is repeated', () => {
  /** An object whose every field answers the first read and throws at every later one, as a usage a host builds once may. */
  const answersOnce = (source: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source)) {
      let read = false
      Object.defineProperty(out, key, {
        enumerable: true,
        get: (): unknown => {
          if (read) throw new Error('host-private-text')
          read = true
          return source[key]
        }
      })
    }
    return out
  }

  it('returns the record it posted without reading the usage again', async () => {
    const { run, args } = await callOf('metering.capture')
    args[2] = answersOnce(args[2] as Record<string, unknown>)
    const first = (await run(args)) as { id: string }
    const second = (await run(args)) as { id: string }
    expect(second.id).toBe(first.id)
  })
})

describe('a collector given to capture', () => {
  it('is used as it is, and the field of it the settlement reads is read once', async () => {
    const { run, args } = await callOf('metering.capture')
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-4o',
      preset: providerPresets.openaiChat
    })
    collector.push({
      model: 'gpt-4o',
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 4 }
    })
    let reads = 0
    Object.defineProperty(collector, 'usedFallback', {
      get: (): boolean => {
        reads += 1
        return false
      }
    })
    args[2] = collector
    expect(await reasonOf(() => run(args))).toBeUndefined()
    expect(reads).toBe(1)
  })

  it('is refused as data, not leaked, when it is a Proxy whose prototype trap throws', async () => {
    const { run, args } = await callOf('metering.capture')
    args[2] = new Proxy(
      {},
      {
        getPrototypeOf: (): never => {
          throw new Error('host-private-text')
        }
      }
    )
    expect(await reasonOf(() => run(args))).toBe(
      'AI_TOKENS_INVALID_CONFIG usage.provider could not be read'
    )
  })
})

describe('the lists and maps a call reads once', () => {
  it('refuses a list that holds itself, and reads a value shared twice without a cycle as two copies', () => {
    const list: unknown[] = []
    list.push(list)
    expect(() => readDeep(list, 'list', 0, 64)).toThrow()
    const shared = { a: 1 }
    expect(readDeep({ x: shared, y: shared }, 'pair', 0, 64)).toEqual(
      expect.objectContaining({ x: { a: 1 }, y: { a: 1 } })
    )
  })

  it('refuses a value that shares a child between its branches 40 levels deep, after reading no more than the budget of objects', () => {
    let reads = 0
    let shared: Record<string, unknown> = { leaf: 1 }
    for (let level = 0; level < 40; level += 1) {
      const child = shared
      shared = {
        get left(): unknown {
          reads += 1
          return child
        },
        get right(): unknown {
          reads += 1
          return child
        }
      }
    }
    expect(refusalOf(() => readDeep(shared, 'usage', 0, 64))).toMatch(
      /^usage(\.left|\.right)+ could not be read$/
    )
    expect(reads).toBeLessThanOrEqual(10_001)
  })

  it('reads a batch of embeddings and a structured output of 3_000 rows', () => {
    const embeddings = Array.from({ length: 100 }, () => ({
      embedding: Array.from({ length: 3072 }, (_, index) => index)
    }))
    expect(readDeep({ data: embeddings }, 'usage', 0, 64)).toEqual(
      expect.objectContaining({ data: expect.any(Array) as unknown })
    )
    const rows = Array.from({ length: 3_000 }, (_, index) => ({ id: index, detail: { ok: true } }))
    expect((readDeep({ rows }, 'usage', 0, 64) as { rows: unknown[] }).rows).toHaveLength(3_000)
  })

  it('reads exactly as many different lists and objects as the budget holds, and refuses one more', () => {
    const objects = (count: number): unknown[] => Array.from({ length: count }, () => ({}))
    expect(() => readDeep(objects(9_999), 'usage', 0, 64)).not.toThrow()
    expect(() => readDeep(objects(10_000), 'usage', 0, 64)).toThrow()
  })

  it('reads exactly as many values as the budget holds, counting each list and the root, and refuses one more', () => {
    const nine = Array.from({ length: 9 }, () => 100_000)
    expect(() => readDeep(lists([...nine, 99_989]), 'usage', 0, 64)).not.toThrow()
    expect(() => readDeep(lists([...nine, 99_990]), 'usage', 0, 64)).toThrow()
  })

  it('refuses distinct lists of 100_000 elements that all return one shared child, after reading no more than the budget of values', () => {
    let reads = 0
    const shared = { leaf: 1 }
    const list = (): unknown[] =>
      new Proxy<unknown[]>(
        Array.from({ length: 100_000 }, () => 0),
        {
          get: (target, key): unknown => {
            if (typeof key === 'string' && /^\d+$/.test(key)) {
              reads += 1
              return shared
            }
            return Reflect.get(target, key) as unknown
          }
        }
      )
    expect(refusalOf(() => readDeep(Array.from({ length: 12 }, list), 'usage', 0, 64))).toMatch(
      /^usage\[\d+\]\[\d+\] could not be read$/
    )
    expect(reads).toBeLessThanOrEqual(1_000_000)
  })

  it('shares the budget between the fields of one call, and gives each call its own', () => {
    const big = (): number[][] =>
      Array.from({ length: 6 }, () => Array.from({ length: 100_000 }, () => 0))
    const shape = { fields: { a: true, b: true } }
    expect(() => readShape({ a: big() }, shape, '')).not.toThrow()
    expect(() => readShape({ a: big(), b: big() }, shape, '')).toThrow()
    expect(() => readShape({ a: big() }, shape, '')).not.toThrow()
  })

  it('refuses an object that holds more keys than a list may hold elements, and reads one that holds that many', () => {
    const keyed = (count: number): Record<string, number> =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${String(index)}`, index]))
    expect(Object.keys(readDeep(keyed(100_000), 'usage', 0, 64) as object)).toHaveLength(100_000)
    expect(() => readDeep(keyed(100_001), 'usage', 0, 64)).toThrow()
  })

  it('refuses a value that makes two new objects of every object it is asked for, after at most the budget of objects', () => {
    let made = 0
    const lazy = (): object => ({
      get left(): object {
        made += 1
        return lazy()
      },
      get right(): object {
        made += 1
        return lazy()
      }
    })
    expect(() => readDeep(lazy(), 'usage', 0, 64)).toThrow()
    expect(made).toBeLessThanOrEqual(10_001)
  })

  it('refuses a Proxy that lists no key, which answers by its get trap for names nobody can list, and reads an empty object', () => {
    expect(refusalOf(() => readDeep(new Proxy({}, { get: () => 5 }), 'unitRates', 1))).toBe(
      'unitRates could not be read'
    )
    expect(readDeep({}, 'unitRates', 1)).toEqual({})
    expect(readDeep(new Proxy({ a: 1 }, {}), 'unitRates', 1)).toEqual({ a: 1 })
  })

  it('keeps a Buffer and a typed array by reference, whatever their size', () => {
    const buffer = Buffer.alloc(5_000_000)
    const floats = new Float32Array(1_000_000)
    const copy = readDeep({ buffer, floats }, 'usage', 0, 64) as {
      buffer: unknown
      floats: unknown
    }
    expect(copy.buffer).toBe(buffer)
    expect(copy.floats).toBe(floats)
  })
})
