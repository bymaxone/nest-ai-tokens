/**
 * @fileoverview The two price writes of the PostgreSQL store answer a bad input with a rejected promise and never with a throw, as the
 * `async` methods they were moved from did: a caller that awaits, or chains `.catch`, sees the failure either way.
 * @layer prisma
 */

import type { NewPriceVersion } from '../shared'
import { PrismaAiTokensStore } from './index'
import { seedPriceWithin, upsertPriceWithin } from './price-writes'
import type { PrismaRawClient, SqlClient } from './raw-client'

/** An input that cannot be read: the tier is read before the transaction opens. */
const NO_INPUT = undefined as unknown as NewPriceVersion
/** A client the writes never reach: the input fails first. */
const NO_CLIENT = {} as unknown as SqlClient

describe('the price writes', () => {
  /** Invariant: a failure before the transaction is a rejection, for the two functions and the two methods. */
  it('reject, and do not throw, when the input cannot be read', async () => {
    const store = new PrismaAiTokensStore({} as unknown as PrismaRawClient)
    const calls: (() => Promise<unknown>)[] = [
      () => upsertPriceWithin(NO_CLIENT, NO_INPUT, () => ({ effectiveFrom: new Date() })),
      () => seedPriceWithin(NO_CLIENT, NO_INPUT),
      () => store.upsertPriceVersion(NO_INPUT, () => ({ effectiveFrom: new Date() })),
      () => store.seedPrice(NO_INPUT)
    ]
    for (const call of calls) {
      let promise: Promise<unknown> | undefined
      expect(() => {
        promise = call()
      }).not.toThrow()
      await expect(promise).rejects.toBeDefined()
    }
  })
})
