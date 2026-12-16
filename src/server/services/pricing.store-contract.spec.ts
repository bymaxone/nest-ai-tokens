/**
 * @fileoverview Runs the shared pricing-store contract against the in-memory pricing store, so the fake the unit
 * suite relies on keeps the same effective-date behaviour the Prisma adapter shows in the e2e run.
 * @layer server
 */

import { runPricingStoreContract } from '../../../test/contracts/pricing-store.contract'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'

runPricingStoreContract('in-memory', () => new InMemoryPricingStore())
