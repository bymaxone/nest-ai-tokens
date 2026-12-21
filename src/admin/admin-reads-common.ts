/**
 * @fileoverview What every admin read shares: the context it runs in, the refusal of a feature that is switched off or a store method
 * that is missing, and the bound that stops a read at the time limit or the caller's signal.
 * @layer admin
 */

import { AiTokensException, settled } from '@bymax-one/nest-ai-tokens'
import type {
  IAiTokensStore,
  IWalletStore,
  ResolvedAiTokensOptions
} from '@bymax-one/nest-ai-tokens'
import type { ResolvedAdminOptions } from './admin-options'
import { withBound } from './admin-time'

/** What a read needs of the module: the store it reads, the wallet options and the admin bounds. */
export interface AdminReadContext {
  readonly store: IAiTokensStore
  readonly wallets: ResolvedAiTokensOptions['wallets']
  /** The budget options; a context without them is one of a module with no budgets. */
  readonly budgets?: ResolvedAiTokensOptions['budgets']
  /** The clock a read judges a window or a price at; the system clock when absent. */
  readonly now?: () => Date
  readonly bounds: ResolvedAdminOptions
}

/** The credit figures of a read: what one credit is worth and how many digits to show. */
export interface CreditFormat {
  readonly rate: bigint
  readonly decimals: number
}

/** What a wallet read needs once the module is known to have wallets. */
export interface WalletReadContext extends AdminReadContext {
  readonly store: IAiTokensStore & IWalletStore
  readonly credits: CreditFormat
  readonly overdraftNanoUsd: bigint
}

/**
 * The context of a wallet read, or a refusal when the module has no wallets.
 *
 * @param context The context of the read.
 * @returns The context with the wallet store and the credit figures.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` naming `wallets`.
 */
export function requireWallets(context: AdminReadContext): WalletReadContext {
  const { wallets } = context
  if (!wallets.enabled) {
    throw new AiTokensException('AI_TOKENS_FEATURE_DISABLED', undefined, { feature: 'wallets' })
  }
  return {
    ...context,
    store: context.store as IAiTokensStore & IWalletStore,
    credits: { rate: wallets.creditRateNanoUsd, decimals: context.bounds.creditDecimals },
    overdraftNanoUsd: wallets.overdraftNanoUsd
  }
}

/**
 * The refusal of a budget read when the module has no budgets.
 *
 * @param context The context of the read.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` naming `budgets`.
 */
export function requireBudgets(context: AdminReadContext): void {
  if (context.budgets?.enabled !== true) {
    throw new AiTokensException('AI_TOKENS_FEATURE_DISABLED', undefined, { feature: 'budgets' })
  }
}

/**
 * The credit figures of a read, or `undefined` while wallets are off and no rate defines a credit.
 *
 * @param context The context of the read.
 * @returns The rate and the digits to show.
 */
export function creditFormatOf(context: AdminReadContext): CreditFormat | undefined {
  const { wallets } = context
  return wallets.enabled
    ? { rate: wallets.creditRateNanoUsd, decimals: context.bounds.creditDecimals }
    : undefined
}

/**
 * The instant a read judges a window or a price at.
 *
 * @param context The context of the read.
 * @returns A new `Date` of the context's clock, or of the system clock.
 */
export function readNow(context: AdminReadContext): Date {
  return context.now === undefined ? new Date() : context.now()
}

/**
 * The optional store method a read needs, or a refusal. A read never falls back to another method when it is missing.
 *
 * @param store The store.
 * @param method The name of the optional method.
 * @returns The method, bound to the store.
 * @throws {AiTokensException} `AI_TOKENS_NOT_SUPPORTED` naming the method.
 */
export function requireMethod<K extends keyof IAiTokensStore>(
  store: IAiTokensStore,
  method: K
): NonNullable<IAiTokensStore[K]> {
  // The store is read by a method name only to learn whether the host implemented the optional method.
  const found: unknown = Reflect.get(store, method)
  if (typeof found !== 'function') {
    throw new AiTokensException('AI_TOKENS_NOT_SUPPORTED', undefined, { method })
  }
  return (found as (...given: unknown[]) => unknown).bind(store) as NonNullable<IAiTokensStore[K]>
}

/** The refusal of a store that failed or answered what its port does not allow; nothing of its failure is shown. */
export function storeFailed(): AiTokensException {
  return new AiTokensException('AI_TOKENS_STORE_UNAVAILABLE', undefined, { reason: 'failed' })
}

/** The refusal of a row that belongs to another tenant than the one asked for. */
export function foreignRow(): AiTokensException {
  return new AiTokensException('AI_TOKENS_STORE_UNAVAILABLE', undefined, { reason: 'foreign' })
}

/**
 * Runs the work of a read under the time limit and the caller's signal. A failure of the store that is not already a typed error becomes
 * `AI_TOKENS_STORE_UNAVAILABLE`, so a driver's message never reaches a caller.
 *
 * @param context The context of the read.
 * @param signal The caller's signal, if any.
 * @param work The read; it is given a signal that fires at the limit or on abort, so that it asks the store for nothing more.
 * @returns What the work returns.
 * @throws {AiTokensException} `AI_TOKENS_STORE_UNAVAILABLE` at the limit, on abort, or when the store failed.
 */
export function bounded<T>(
  context: AdminReadContext,
  signal: AbortSignal | undefined,
  work: (stop: AbortSignal) => Promise<T>
): Promise<T> {
  return withBound(
    async (stop) => {
      try {
        return await settled(work(stop))
      } catch (error) {
        if (error instanceof AiTokensException) throw error
        throw storeFailed()
      }
    },
    context.bounds.timeoutMs,
    signal
  )
}
