/**
 * @fileoverview Stores and consumer modules shared by the module-wiring specs: a store that passes validation for every feature, a
 * store whose ledger and pricing really run, and consumers living in a separate module that resolve the library's global exports.
 * @layer test
 */

import { Inject, Injectable, Module } from '@nestjs/common'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { InMemoryPricingStore } from './in-memory-pricing-store'
import type { IAiTokensStore } from '../../src/server/interfaces'
import { BudgetGuard } from '../../src/server/enforcement'
import { MeteringService, WalletService } from '../../src/server/services'

/** A store passing validation for every feature: real pricing, stubbed ledger/wallet/budget. */
export function makeStore(): IAiTokensStore {
  const noop = (): Promise<never> => Promise.reject(new Error('not used in this test'))
  return Object.assign(new InMemoryPricingStore(), {
    append: noop,
    transition: noop,
    findByIdempotencyKey: noop,
    findById: noop,
    findExpiredHolds: noop,
    query: noop,
    sumCost: noop,
    lastHash: noop,
    findEffectsOwed: noop,
    findEffectsOwedFor: noop,
    clearEffectsOwed: noop,
    getWallet: noop,
    appendEntry: noop,
    conditionalDebit: noop,
    openGrants: noop,
    listEntries: noop,
    reconcile: noop,
    upsert: noop,
    remove: noop,
    findBudgetById: noop,
    findMatching: noop,
    conditionalConsume: noop,
    adjustWindow: noop,
    consumeWindowOnce: noop,
    adjustWindowOnce: noop,
    commitReference: noop,
    dropReference: noop,
    getWindow: noop,
    setWindowStart: noop
  })
}

/** A store with working ledger + pricing halves (wallet/budget unused this phase). */
export function makeLiveStore(): IAiTokensStore {
  const ledger = new InMemoryLedgerStore()
  const pricing = new InMemoryPricingStore()
  const reject = (): Promise<never> => Promise.reject(new Error('feature not enabled'))
  return {
    append: ledger.append.bind(ledger),
    transition: ledger.transition.bind(ledger),
    findByIdempotencyKey: ledger.findByIdempotencyKey.bind(ledger),
    findById: ledger.findById.bind(ledger),
    findExpiredHolds: ledger.findExpiredHolds.bind(ledger),
    query: ledger.query.bind(ledger),
    sumCost: ledger.sumCost.bind(ledger),
    lastHash: ledger.lastHash.bind(ledger),
    findEffectsOwed: ledger.findEffectsOwed.bind(ledger),
    findEffectsOwedFor: ledger.findEffectsOwedFor.bind(ledger),
    clearEffectsOwed: ledger.clearEffectsOwed.bind(ledger),
    resolveRate: pricing.resolveRate.bind(pricing),
    nextPriceFrom: pricing.nextPriceFrom.bind(pricing),
    upsertPriceVersion: pricing.upsertPriceVersion.bind(pricing),
    getPriceHistory: pricing.getPriceHistory.bind(pricing),
    listModels: pricing.listModels.bind(pricing),
    getWallet: reject,
    appendEntry: reject,
    conditionalDebit: reject,
    openGrants: reject,
    listEntries: reject,
    reconcile: reject,
    upsert: reject,
    remove: reject,
    findBudgetById: reject,
    findMatching: reject,
    conditionalConsume: reject,
    adjustWindow: reject,
    consumeWindowOnce: reject,
    adjustWindowOnce: reject,
    commitReference: reject,
    dropReference: reject,
    getWindow: reject,
    setWindowStart: reject
  }
}

/**
 * A consumer living in a SEPARATE module — it can only resolve these providers if
 * `BymaxAiTokensModule` (which is `@Global`) actually EXPORTS them. Removing an export
 * (the `exports` array or a feature-export `if`) makes this module fail to compile.
 */
@Injectable()
export class ExportConsumer {
  constructor(
    @Inject(MeteringService) readonly metering: MeteringService,
    @Inject(WalletService) readonly wallet: WalletService,
    @Inject(BudgetGuard) readonly budgetGuard: BudgetGuard
  ) {}
}

/** Injects a service that only exists when its options block is set. */
@Injectable()
export class WalletConsumer {
  constructor(@Inject(WalletService) readonly wallet: WalletService) {}
}

/** A module that imports nothing from the library, relying on its global exports. */
@Module({ providers: [ExportConsumer] })
export class ExportConsumerModule {}
