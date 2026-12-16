/**
 * @fileoverview E2E: the shared pricing-store contract against the official `PrismaAiTokensStore` on a real
 * PostgreSQL, so the effective-date behaviour the in-memory fake shows is the behaviour the adapter has.
 * @layer test
 */

import { runPricingStoreContract } from '../contracts/pricing-store.contract'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture

beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)

afterAll(async () => {
  await pg.stop()
})

runPricingStoreContract('Prisma / PostgreSQL', async () => {
  await pg.prisma.$executeRawUnsafe('TRUNCATE TABLE "ai_model_prices"')
  return pg.store
})
