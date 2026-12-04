/**
 * @fileoverview E2E: the two counter scripts of the Redis store on a real Redis. A positive adjustment the library makes
 * against the ceiling it uses lands in the counter, and a rollback still runs on a Redis at its memory limit and keeps the
 * key's TTL.
 * @layer test
 */

import { UNBOUNDED_COUNTER_LIMIT } from '../../src/server/services/budget-counters'
import { startRedis, type RedisFixture } from './harness'

let redis: RedisFixture
beforeAll(async () => {
  redis = await startRedis()
}, 240_000)
afterAll(async () => {
  await redis.stop()
})
afterEach(async () => {
  await redis.client.config('SET', 'maxmemory', '0')
})

describe('the counter scripts on a real Redis', () => {
  /** The limit of an unconditional increment is one the script accepts, so the counter moves instead of throwing. */
  it('increments a counter against the ceiling of an unconditional adjustment', async () => {
    expect(await redis.counter.incrIfBelow('scripts:ceiling', 5n, UNBOUNDED_COUNTER_LIMIT, 60)).toBe(true)
    expect(await redis.client.get('scripts:ceiling')).toBe('5')
  })

  /** A rollback on a Redis at its memory limit still runs: the leading write that takes no memory lets the decrement through. */
  it('gives back a counter while Redis refuses writes that take memory', async () => {
    await redis.counter.incrIfBelow('scripts:oom', 50n, 1_000n, 600)
    await redis.client.config('SET', 'maxmemory-policy', 'noeviction')
    await redis.client.config('SET', 'maxmemory', '1')
    await redis.counter.decr('scripts:oom', 10n)
    await redis.client.config('SET', 'maxmemory', '0')
    expect(await redis.client.get('scripts:oom')).toBe('40')
  })

  /** Flooring at zero keeps the TTL the key had, so the counter still expires with its window. */
  it('keeps the TTL when a decrement floors the counter at zero', async () => {
    await redis.counter.incrIfBelow('scripts:ttl', 5n, 1_000n, 600)
    await redis.counter.decr('scripts:ttl', 10n)
    expect(await redis.client.get('scripts:ttl')).toBe('0')
    const left = await redis.client.pttl('scripts:ttl')
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(600_000)
  })

  /** A key that is gone has nothing to give back, and the decrement does not leave a key that never expires. */
  it('does not create a key when it decrements one that is gone', async () => {
    await redis.counter.decr('scripts:absent', 3n)
    expect(await redis.client.exists('scripts:absent')).toBe(0)
  })
})
