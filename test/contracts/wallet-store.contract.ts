/**
 * @fileoverview The store-agnostic wallet contract suite (spec §9.4/§9.5, §15.2).
 * `runWalletStoreContract` proves that ANY {@link IWalletStore} moves money
 * race-safely: two concurrent debits with headroom for one leave exactly one
 * winner, the overdraft boundary is honored to the nano-USD, a debit replay is
 * idempotent, a key reused with a different payload conflicts, and `reconcile`
 * repairs a skewed materialized balance. It runs against the in-memory fake here
 * and, unchanged, against Testcontainers PostgreSQL in the Prisma e2e — the same
 * assertions on both stores are the phase's atomicity proof.
 * @layer test
 */

import {
  walletStoreCases1,
  walletStoreCases2,
  walletStoreCases3,
  walletStoreCases4
} from './wallet-store.contract.basics'
import {
  walletStoreCases5,
  walletStoreCases6,
  walletStoreCases7,
  walletStoreCases8,
  walletStoreCases9
} from './wallet-store.contract.activation'
import {
  walletStoreCases10,
  walletStoreCases11,
  walletStoreCases12,
  walletStoreCases13,
  walletStoreCases14,
  walletStoreCases15
} from './wallet-store.contract.listing'
import type { WalletContractStore, WalletKit } from './wallet-store.contract.kit'

export { debitEntry, grantEntry } from './wallet-store.contract.kit'
export type { WalletContractStore } from './wallet-store.contract.kit'

/**
 * Register the shared wallet-store contract against a store factory.
 *
 * @param label A human-readable store name for the describe block.
 * @param make Produces a fresh store (+ skew hook) per test.
 */
export function runWalletStoreContract(
  label: string,
  make: () => Promise<WalletContractStore> | WalletContractStore
): void {
  const kit: WalletKit = {
    make,
    ref: { tenantId: 'wallet-contract', ownerType: 'user', ownerId: 'u1' }
  }

  describe(`IWalletStore contract — ${label}`, () => {
    walletStoreCases1(kit)
    walletStoreCases2(kit)
    walletStoreCases3(kit)
    walletStoreCases4(kit)
    walletStoreCases5(kit)
    walletStoreCases6(kit)
    walletStoreCases7(kit)
    walletStoreCases8(kit)
    walletStoreCases9(kit)
    walletStoreCases10(kit)
    walletStoreCases11(kit)
    describe('commit order and balanceAfter', () => {
      walletStoreCases12(kit)
      walletStoreCases13(kit)
    })
    describe('balance at an instant', () => {
      walletStoreCases14(kit)
      walletStoreCases15(kit)
    })
  })
}
