/**
 * @fileoverview A counter key with a lone surrogate is refused by every method of the Redis store: the client writes the key as UTF-8,
 * which turns the lone surrogate into U+FFFD, so two such keys would share one counter. The reason never repeats the key.
 * @layer redis
 */

import type { Redis } from 'ioredis'
import { RedisBudgetCounterStore } from './index'

/**
 * The recorder implements only `eval` and `del`, so tsc refuses a direct `as Redis` (the two types do not overlap enough);
 * the cast goes through `unknown`, once, here.
 */
function asRedis(recorder: KeyRecorder): Redis {
  return recorder as unknown as Redis
}

/** A client that records every key it is given. */
class KeyRecorder {
  readonly keys: string[] = []

  eval(_script: string, _numKeys: number, key: string): Promise<number> {
    this.keys.push(key)
    return Promise.resolve(1)
  }

  del(key: string): Promise<number> {
    this.keys.push(key)
    return Promise.resolve(1)
  }
}

const CALLS: [string, (store: RedisBudgetCounterStore, key: string) => Promise<unknown>][] = [
  ['incrIfBelow', (s, k) => s.incrIfBelow(k, 1n, 10n, 60)],
  ['decr', (s, k) => s.decr(k, 1n)],
  ['reset', (s, k) => s.reset(k)]
]

describe('RedisBudgetCounterStore with an ill-formed key', () => {
  it.each(
    CALLS.flatMap(
      ([name, call]) =>
        [
          [name, call, 'a lone high surrogate', 'b\ud800'],
          [name, call, 'a lone low surrogate', '\udc00b']
        ] as const
    )
  )(
    '%s refuses %s without reaching the client or repeating the key',
    async (_name, call, _label, key) => {
      const recorder = new KeyRecorder()
      const store = new RedisBudgetCounterStore(asRedis(recorder), { keyPrefix: 'p:' })
      const error: unknown = await call(store, key).then(
        () => undefined,
        (caught: unknown) => caught
      )
      expect(error).toMatchObject({
        response: {
          error: {
            code: 'AI_TOKENS_INVALID_CONFIG',
            details: { reason: 'key must be well-formed UTF-16' }
          }
        }
      })
      expect(JSON.stringify(error)).not.toMatch(/\\ud800|\\udc00/i)
      expect(recorder.keys).toEqual([])
    }
  )

  it.each([
    ['a lone high surrogate', 'p\ud800:'],
    ['a lone low surrogate', '\udc00p:']
  ])(
    'refuses a key prefix with %s when the store is built, without repeating it',
    (_label, keyPrefix) => {
      const recorder = new KeyRecorder()
      let error: unknown
      try {
        new RedisBudgetCounterStore(asRedis(recorder), { keyPrefix })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({
        response: {
          error: {
            code: 'AI_TOKENS_INVALID_CONFIG',
            details: { reason: 'keyPrefix must be well-formed UTF-16' }
          }
        }
      })
      expect(JSON.stringify(error)).not.toMatch(/\\ud800|\\udc00/i)
      expect(recorder.keys).toEqual([])
    }
  )

  it.each([
    ['U+FFFD', 'p�:'],
    ['a valid pair', 'p😀:']
  ])('takes a key prefix with %s', async (_label, keyPrefix) => {
    const recorder = new KeyRecorder()
    const store = new RedisBudgetCounterStore(asRedis(recorder), { keyPrefix })
    await store.reset('b')
    expect(recorder.keys).toEqual([`${keyPrefix}b`])
  })

  it.each(CALLS)('%s takes U+FFFD and a valid pair as distinct keys', async (_name, call) => {
    const recorder = new KeyRecorder()
    const store = new RedisBudgetCounterStore(asRedis(recorder), { keyPrefix: 'p:' })
    await call(store, 'b�')
    await call(store, 'b😀')
    expect(recorder.keys).toEqual(['p:b�', 'p:b😀'])
  })
})
