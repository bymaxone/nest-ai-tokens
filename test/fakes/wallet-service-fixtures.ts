/**
 * @fileoverview The rig the wallet-service specs share: the wallet owner and options, the typed error code of a refusal, a service over
 * an in-memory store with recording hooks, and a store whose one method rejects.
 * @layer test
 */

import type { AiTokensErrorResponse, Wallet, WalletEntry, WalletRef } from '../../src/shared'
import type { IWalletStore } from '../../src/server/interfaces'
import { AiTokensException } from '../../src/server/errors'
import {
  WalletService,
  type WalletEventHooks,
  type WalletServiceOptions
} from '../../src/server/services/wallet.service'
import { InMemoryWalletStore, type BurnOrder } from './in-memory-wallet-store'

/** The wallet owner used across the suite (`'user'` — never `'key'`). */
export const REF: WalletRef = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' }

/** Default resolved wallet settings (1 credit = $1, no overdraft). */
export const OPTIONS: WalletServiceOptions = {
  enabled: true,
  creditRateNanoUsd: 1_000_000_000n,
  overdraftNanoUsd: 0n,
  burnOrder: 'expiry'
}

/** Read the typed error code from a thrown `AiTokensException`. */
export function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** Assert a promise rejects with a specific `AiTokensException` code. */
export async function expectRejectCode(promise: Promise<unknown>, code: string): Promise<void> {
  let thrown: unknown
  try {
    await promise
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(AiTokensException)
  expect(codeOf(thrown)).toBe(code)
}

/** One audit call a hook double saw: the actor is present only when the service passed one. */
export interface AuditRecord {
  action: string
  details: Record<string, unknown>
  actor?: string
}

/** A recording event-hooks double asserting emitted events. */
export function recordingHooks(): {
  hooks: WalletEventHooks
  granted: unknown[]
  depleted: unknown[]
  audits: AuditRecord[]
} {
  const granted: unknown[] = []
  const depleted: unknown[] = []
  const audits: AuditRecord[] = []
  return {
    granted,
    depleted,
    audits,
    hooks: {
      granted: (_ref, data): void => void granted.push(data),
      depleted: (_ref, data): void => void depleted.push(data),
      insufficient: (): void => undefined,
      audit: (action, details, ...rest): void => {
        const [actor] = rest
        audits.push({ action, details, ...(actor !== undefined ? { actor } : {}) })
      }
    }
  }
}

/** A fresh service over an in-memory fake with recording hooks. */
export function makeService(
  over: { options?: Partial<WalletServiceOptions>; burnOrder?: BurnOrder; now?: () => Date } = {}
): {
  service: WalletService
  store: InMemoryWalletStore
  granted: unknown[]
  depleted: unknown[]
  audits: AuditRecord[]
} {
  const store = new InMemoryWalletStore({
    burnOrder: over.burnOrder ?? 'expiry',
    ...(over.now !== undefined ? { now: over.now } : {})
  })
  const rec = recordingHooks()
  const service = new WalletService(store, { ...OPTIONS, ...over.options }, rec.hooks, over.now)
  return { service, store, granted: rec.granted, depleted: rec.depleted, audits: rec.audits }
}

/** A stub store whose named method rejects with `thrown`; the rest are inert. */
export function throwingStore(method: keyof IWalletStore, thrown: unknown): IWalletStore {
  // The double rejects with any value, to exercise the mapping of a rejection that is not an Error.
  const reject = jest.fn<Promise<never>, []>().mockRejectedValue(thrown)
  const base: IWalletStore = {
    getWallet: (): Promise<Wallet | null> => Promise.resolve(null),
    appendEntry: (): Promise<never> => Promise.reject(new Error('unused')),
    conditionalDebit: (): Promise<never> => Promise.reject(new Error('unused')),
    openGrants: (): Promise<never[]> => Promise.resolve([]),
    listEntries: (): Promise<{ entries: WalletEntry[]; total: number }> =>
      Promise.resolve({ entries: [], total: 0 }),
    reconcile: (): Promise<never> => Promise.reject(new Error('unused'))
  }
  return { ...base, [method]: reject }
}
