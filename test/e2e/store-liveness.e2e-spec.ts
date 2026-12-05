/**
 * @fileoverview E2E: the two liveness reads of the PostgreSQL store against a real database, on the client in use (Prisma 6's engine
 * or Prisma 7's driver adapter). `countActiveHolds` reads the `holds` column the statement aliases, so the number a driver returns
 * for it is the one the gauge reports; `ping` answers on a live database and rejects for a signal that is already aborted.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { HoldEstimate } from '@bymax-one/nest-ai-tokens'
import {
  bootMeteringModule,
  e2eContext,
  grantWallet,
  seedPrice,
  startPostgres,
  type Booted,
  type PostgresFixture
} from './harness'

const ESTIMATE: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}

let pg: PostgresFixture
let app: Booted
beforeAll(async () => {
  pg = await startPostgres()
  app = await bootMeteringModule({ store: pg.store })
  await seedPrice(app.pricing)
  await grantWallet(app.wallets, 100_000_000n)
}, 180_000)
afterAll(async () => {
  await app.close()
  await pg.stop()
})

describe('countActiveHolds against PostgreSQL', () => {
  /** A database with no hold counts zero, as a number. */
  it('counts zero with no hold', async () => {
    await expect(pg.store.countActiveHolds()).resolves.toBe(0)
  })

  /** Each pending hold is counted, and a released one is not. */
  it('counts the pending holds and not a released one', async () => {
    const first = await app.metering.hold(e2eContext({ idempotencyKey: 'live-1' }), ESTIMATE)
    await app.metering.hold(e2eContext({ idempotencyKey: 'live-2' }), ESTIMATE)
    await expect(pg.store.countActiveHolds()).resolves.toBe(2)
    await app.metering.release(first, e2eContext(), 'released by the test')
    await expect(pg.store.countActiveHolds()).resolves.toBe(1)
  })
})

describe('ping against PostgreSQL', () => {
  /** A live database answers. */
  it('resolves on a live database', async () => {
    await expect(pg.store.ping()).resolves.toBeUndefined()
  })

  /** A signal that is already aborted rejects with the typed store error. */
  it('rejects with the typed store error for a signal that is already aborted', async () => {
    const error: unknown = await pg.store
      .ping(AbortSignal.abort())
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AiTokensException)
    expect((error as AiTokensException).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_STORE_ERROR' }
    })
  })
})
