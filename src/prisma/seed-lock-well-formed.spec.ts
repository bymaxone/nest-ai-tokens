/**
 * @fileoverview The seed lock key goes to `hashtext`, which reads it as UTF-8: a lone surrogate would hash as U+FFFD and take the
 * lock of another key. A key with one is refused before any query runs; U+FFFD and a valid pair are taken as they are.
 * @layer prisma
 */

import { PrismaAiTokensStore } from './index'

/** A client that answers every query with a lock taken, and counts the queries. */
function lockingClient(): {
  client: ConstructorParameters<typeof PrismaAiTokensStore>[0]
  queries: () => number
} {
  let queries = 0
  const client: ConstructorParameters<typeof PrismaAiTokensStore>[0] = {
    $queryRawUnsafe: <T>(): Promise<T> => {
      queries += 1
      return Promise.resolve([{ acquired: true }] as T)
    },
    $executeRawUnsafe: () => Promise.resolve(0),
    $transaction: () => Promise.reject(new Error('no transaction expected'))
  }
  return { client, queries: () => queries }
}

/** The deprecated method is reached by name, as the lint refuses to see it called. */
function acquire(store: PrismaAiTokensStore, key: unknown): Promise<unknown> {
  const method: unknown = Reflect.get(store, 'acquireSeedLock')
  if (typeof method !== 'function') return Promise.reject(new Error('no method acquireSeedLock'))
  return Promise.resolve(Reflect.apply(method, store, [key]))
}

describe('acquireSeedLock with an ill-formed key', () => {
  it.each([
    ['a lone high surrogate', 'seed\ud800'],
    ['a lone low surrogate', '\udc00seed']
  ])('refuses %s before it runs a query', async (_label, key) => {
    const { client, queries } = lockingClient()
    await expect(acquire(new PrismaAiTokensStore(client), key)).rejects.toMatchObject({
      response: {
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'key must be well-formed UTF-16' }
        }
      }
    })
    expect(queries()).toBe(0)
  })

  it.each([
    ['U+FFFD', 'seed�'],
    ['a valid pair', 'seed😀']
  ])('takes the lock for a key with %s', async (_label, key) => {
    const { client, queries } = lockingClient()
    await expect(acquire(new PrismaAiTokensStore(client), key)).resolves.toBe(true)
    expect(queries()).toBe(1)
  })
})
