/**
 * @fileoverview The summary of one wallet owner: the balance, what the pending holds reserve, how much lapses soon, what was spent in a
 * period, and when the wallet last moved. It only reads. An owner with no wallet is a summary of zero amounts and `isCreated: false`; the
 * wallet is not created. What a store cannot tell is `null`, never zero: a store without `heldFor` leaves `held` null, and one without
 * `balanceBreakdown` leaves `expiring` null.
 * @layer admin
 */

import { AiTokensException, settled } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, IWalletStore, Wallet, WalletRef } from '@bymax-one/nest-ai-tokens'
import { creditsText, nanoUsdText } from './admin-money'
import { bounded, requireMethod, requireWallets } from './admin-reads-common'
import type { AdminReadContext, CreditFormat, WalletReadContext } from './admin-reads-common'
import { abortSignal, expiringWithin, owner, params, text, window } from './admin-validation'
import type {
  AdminWalletExpiring,
  AdminWalletHeld,
  AdminWalletSpent,
  WalletSummaryView
} from './admin-views.types'

interface SummaryQuery {
  readonly ref: WalletRef
  readonly within: number
  readonly period: { readonly from: Date; readonly to: Date } | undefined
  readonly signal: AbortSignal | undefined
}

function money(nanoUsd: bigint, credits: CreditFormat): { nanoUsd: string; credits: string } {
  return {
    nanoUsd: nanoUsdText(nanoUsd),
    credits: creditsText(nanoUsd, credits.rate, credits.decimals)
  }
}

function summaryQuery(context: AdminReadContext, given: unknown): SummaryQuery {
  const input = params(given)
  const tenantId = text('tenantId', input.tenantId)
  const who = owner(input.owner)
  const period = input.period === undefined ? undefined : periodOf(context, input.period)
  return {
    ref: { tenantId, ownerType: who.type, ownerId: who.id },
    within: expiringWithin(input.expiringWithinMs),
    period,
    signal: abortSignal(input.signal)
  }
}

function periodOf(
  context: AdminReadContext,
  value: unknown
): { readonly from: Date; readonly to: Date } {
  const given = params(value)
  return window(given.from, given.to, context.bounds)
}

/** One asking of the store; it refuses to start once the read has ended, whether at its limit or by abort. */
type Read = <T>(ask: () => Promise<T>) => Promise<T>

async function heldOf(
  read: Read,
  store: IWalletStore,
  ref: WalletRef,
  credits: CreditFormat
): Promise<AdminWalletHeld | null> {
  const heldFor = store.heldFor?.bind(store)
  if (heldFor === undefined) return null
  const held = await read(() => heldFor(ref))
  return { ...money(held.nanoUsd, credits), count: held.count }
}

async function expiringOf(
  read: Read,
  store: IWalletStore,
  ref: WalletRef,
  asOf: Date,
  within: number,
  credits: CreditFormat
): Promise<AdminWalletExpiring | null> {
  const breakdown = store.balanceBreakdown?.bind(store)
  if (breakdown === undefined) return null
  const { buckets } = await read(() => breakdown(ref, asOf))
  return expiringAt(buckets, asOf.getTime(), within, credits)
}

/**
 * What lapses within a span of an instant: the buckets with something left that expire after it, and the first of them to do so.
 *
 * @param buckets The buckets of the balance.
 * @param now The instant, in milliseconds.
 * @param within The span, in milliseconds; a bucket that expires exactly at its end counts.
 * @param credits How to show money in credits.
 * @returns The span, the amount that lapses within it and the first expiry, which is `null` when no bucket lapses.
 */
export function expiringAt(
  buckets: readonly { readonly remainingNanoUsd: bigint; readonly expiresAt?: Date }[],
  now: number,
  within: number,
  credits: CreditFormat
): AdminWalletExpiring {
  const live = buckets.flatMap((bucket) =>
    bucket.expiresAt !== undefined &&
    bucket.remainingNanoUsd > 0n &&
    bucket.expiresAt.getTime() > now
      ? [{ at: bucket.expiresAt.getTime(), nanoUsd: bucket.remainingNanoUsd }]
      : []
  )
  const soon = live.filter((bucket) => bucket.at <= now + within)
  return {
    withinMs: within,
    ...money(
      soon.reduce((sum, bucket) => sum + bucket.nanoUsd, 0n),
      credits
    ),
    nextExpiresAt:
      live.length === 0
        ? null
        : new Date(Math.min(...live.map((bucket) => bucket.at))).toISOString()
  }
}

type Summarize = NonNullable<IAiTokensStore['summarize']>

/**
 * The last instant a ledger filter should keep for a period that ends before `end`. A period excludes its end, while a ledger filter keeps a
 * record at its own `to`, so the filter is given the millisecond before it.
 */
function beforeEnd(end: Date): Date {
  return new Date(end.getTime() - 1)
}

async function spentOf(
  read: Read,
  summarizeUsage: Summarize | undefined,
  query: SummaryQuery,
  credits: CreditFormat
): Promise<AdminWalletSpent | undefined> {
  const { period } = query
  if (period === undefined || summarizeUsage === undefined) return undefined
  const rows = await read(() =>
    summarizeUsage(
      {
        tenantId: query.ref.tenantId,
        scope: { type: query.ref.ownerType, id: query.ref.ownerId },
        isSystemCost: false,
        status: ['posted'],
        enforcedOnly: true,
        from: period.from,
        to: beforeEnd(period.to)
      },
      []
    )
  )
  const [total] = rows
  return {
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    ...money(total?.billedCostNanoUsd ?? 0n, credits),
    calls: total?.records ?? 0
  }
}

async function lastMovement(
  read: Read,
  store: IWalletStore,
  ref: WalletRef
): Promise<string | null> {
  const { entries } = await read(() => store.listEntries(ref, { limit: 1, order: 'desc' }))
  return entries[0]?.createdAt.toISOString() ?? null
}

/**
 * The summary of one wallet owner.
 *
 * @param context The context of the read.
 * @param given `tenantId`, `owner`, and optionally `period: { from, to }`, `expiringWithinMs` and `signal`.
 * @returns The summary.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED`,
 * `AI_TOKENS_NOT_SUPPORTED` (a period without `summarize`) or `AI_TOKENS_STORE_UNAVAILABLE`.
 */
export async function getWalletSummary(
  context: AdminReadContext,
  given: unknown
): Promise<WalletSummaryView> {
  const wallets = requireWallets(context)
  const query = summaryQuery(context, given)
  const usage = query.period === undefined ? undefined : requireMethod(wallets.store, 'summarize')
  return bounded(wallets, query.signal, (stop) => summarize(wallets, query, usage, stop))
}

async function summarize(
  context: WalletReadContext,
  query: SummaryQuery,
  usage: Summarize | undefined,
  stop: AbortSignal
): Promise<WalletSummaryView> {
  const { store, credits } = context
  const read: Read = (ask) => {
    stop.throwIfAborted()
    return settled(ask())
  }
  const asOf = new Date()
  const wallet = await read(() => store.getWallet(query.ref))
  const owned = { type: query.ref.ownerType, id: query.ref.ownerId }
  if (wallet === null) return emptySummary(context, query, asOf, credits)
  if (wallet.tenantId !== query.ref.tenantId) {
    throw new AiTokensException('AI_TOKENS_STORE_UNAVAILABLE', undefined, { reason: 'foreign' })
  }
  const balance = money(wallet.balanceNanoUsd, credits)
  const spent = await spentOf(read, usage, query, credits)
  return {
    owner: owned,
    isCreated: true,
    asOf: asOf.toISOString(),
    balanceNanoUsd: balance.nanoUsd,
    balanceCredits: balance.credits,
    held: await heldOf(read, store, query.ref, credits),
    overdraftRemainingNanoUsd: overdraftLeft(context, wallet),
    expiring: await expiringOf(read, store, query.ref, asOf, query.within, credits),
    ...(spent === undefined ? {} : { spent }),
    lastMovementAt: await lastMovement(read, store, query.ref)
  }
}

/** Floor a bigint at zero. Compared with `1n`, not `0n`, so that no other comparison operator gives the same answers. */
function floorAtZero(value: bigint): bigint {
  return value < 1n ? 0n : value
}

function overdraftLeft(context: WalletReadContext, wallet: Wallet): string {
  const overdrawn = wallet.balanceNanoUsd - floorAtZero(wallet.balanceNanoUsd)
  return nanoUsdText(floorAtZero(context.overdraftNanoUsd + overdrawn))
}

function emptySummary(
  context: WalletReadContext,
  query: SummaryQuery,
  asOf: Date,
  credits: CreditFormat
): WalletSummaryView {
  const zero = money(0n, credits)
  const { store } = context
  return {
    owner: { type: query.ref.ownerType, id: query.ref.ownerId },
    isCreated: false,
    asOf: asOf.toISOString(),
    balanceNanoUsd: zero.nanoUsd,
    balanceCredits: zero.credits,
    held: store.heldFor === undefined ? null : { ...zero, count: 0 },
    overdraftRemainingNanoUsd: '0',
    expiring:
      store.balanceBreakdown === undefined
        ? null
        : { withinMs: query.within, ...zero, nextExpiresAt: null },
    ...(query.period === undefined
      ? {}
      : {
          spent: {
            from: query.period.from.toISOString(),
            to: query.period.to.toISOString(),
            ...zero,
            calls: 0
          }
        }),
    lastMovementAt: null
  }
}
