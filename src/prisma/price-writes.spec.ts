/**
 * @fileoverview The two price writes of the PostgreSQL store answer a bad input with a rejected promise and never with a throw, so a caller
 * that awaits, or chains `.catch`, sees the failure either way; and `seedPriceWithin` inserts a row only when its tuple has none.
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
    const store = new PrismaAiTokensStore({} as PrismaRawClient)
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

/** A client whose transaction runs its callback on an executor that records each statement and answers `existing` to every query. */
function seedClient(existing: unknown[]): { client: SqlClient; sent: string[] } {
  const sent: string[] = []
  const executor = {
    execute: (statement: { text: string }): Promise<number> => {
      sent.push(statement.text)
      return Promise.resolve(0)
    },
    query: (statement: { text: string }): Promise<unknown[]> => {
      sent.push(statement.text)
      return Promise.resolve(existing)
    }
  }
  const client = {
    transaction: (fn: (tx: typeof executor) => Promise<unknown>): Promise<unknown> => fn(executor)
  } as unknown as SqlClient
  return { client, sent }
}

const PRICE = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputNanoUsdPerMillion: 1n,
  outputNanoUsdPerMillion: 2n
} as NewPriceVersion

describe('seedPriceWithin', () => {
  /** Invariant: the tuple is locked first, and a tuple that has a row is left alone and answers false. */
  it('locks the tuple and inserts nothing when it has a row', async () => {
    const { client, sent } = seedClient([{ id: 'p1' }])
    await expect(seedPriceWithin(client, PRICE)).resolves.toBe(false)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain('pg_advisory_xact_lock(hashtext(')
    expect(sent[1]).toContain('SELECT')
  })

  /** Invariant: a tuple with no row gets exactly one insert after the lock and the check, and answers true. */
  it('inserts once and answers true when the tuple has no row', async () => {
    const { client, sent } = seedClient([])
    await expect(seedPriceWithin(client, PRICE)).resolves.toBe(true)
    expect(sent).toHaveLength(3)
    expect(sent[0]).toContain('pg_advisory_xact_lock(hashtext(')
    expect(sent[2]).toContain('INSERT INTO')
  })
})
