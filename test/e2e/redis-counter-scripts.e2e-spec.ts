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
    expect(
      await redis.counter.incrIfBelow('scripts:ceiling', 5n, UNBOUNDED_COUNTER_LIMIT, 60)
    ).toBe(true)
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

  /** The first call in a window that is refused leaves a zero that expires with the window, not one that never does. */
  it('gives a key a TTL when the first call in its window is refused', async () => {
    expect(await redis.counter.incrIfBelow('scripts:refused', 50n, 10n, 600)).toBe(false)
    const left = await redis.client.pttl('scripts:refused')
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(600_000)
  })

  /** A first call whose result leaves the counter range is undone and still leaves a key that expires. */
  it('gives a key a TTL when the first call in its window leaves the counter range', async () => {
    await redis.client.set('scripts:range', '9007199254740990')
    await redis.client.persist('scripts:range')
    await expect(
      redis.counter.incrIfBelow('scripts:range', 5n, 9_007_199_254_740_991n, 600)
    ).rejects.toBeDefined()
    const left = await redis.client.pttl('scripts:range')
    expect(left).toBeGreaterThan(0)
  })

  /** A key that is gone has nothing to give back, and the decrement does not leave a key that never expires. */
  it('does not create a key when it decrements one that is gone', async () => {
    await redis.counter.decr('scripts:absent', 3n)
    expect(await redis.client.exists('scripts:absent')).toBe(0)
  })
})
