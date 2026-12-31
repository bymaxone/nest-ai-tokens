/**
 * @fileoverview `WalletService` — the prepaid-credit facade over `IWalletStore`
 * (spec §9.2). Wallets hold nano-USD balances as append-only entries
 * (grant/debit/refund/adjustment/expiry) with a materialized balance column for
 * atomic debits. `grant`/`debit`/`refund`/`adjust` each carry a per-wallet
 * idempotency key (replay-or-conflict, §15.2); `debit` is the race-safe
 * conditional path (§9.4) — the store reserves against the materialized balance,
 * sweeps expired grants, and records the grant burn-down allocation trail (§9.3) in
 * one atomic operation, so the service never does a check-then-write. `getBalance`
 * reports the materialized balance; grant/adjust are admin-plane mutations that the
 * host MUST restrict to privileged roles and that emit `ai_tokens.audit` (§14.4).
 * `'key'` scopes cannot own money (§9.1). All amounts are bigint nano-USD.
 * @layer server
 */

import { Injectable } from '@nestjs/common'
import type {
  NewWalletEntry,
  WalletDepletedEventData,
  WalletInsufficientEventData,
  WalletEntry,
  WalletGrantedEventData,
  WalletRef
} from '../../shared'
import type { ResolvedWalletsOptions } from '../config'
import { AiTokensException } from '../errors'
import { suppliedDetails } from '../utils/detail-text'
import { attachCause } from '../errors/attach-cause'
import {
  assertObject,
  assertOptionalCount,
  assertOptionalText,
  assertOwnerType,
  assertText,
  assertWalletRef
} from '../utils/argument-guards'
import { readShape, snapshotOf, snapshotStrict, withStrictDates } from '../utils/date-guards'
import {
  ADJUST_SHAPE,
  BALANCE_OPTION_SHAPE,
  DEBIT_SHAPE,
  GRANT_SHAPE,
  REFUND_SHAPE,
  SETTLE_ADJUSTMENT_FIELDS,
  WALLET_ENTRY_FILTER_SHAPE,
  WALLET_REF_FIELDS
} from '../utils/input-fields'
import { isNonZeroBigint, isPositiveBigint } from '../utils/numeric-guards'
import { storeFailureCode } from '../errors/store-availability'
import type {
  AdminCallOptions,
  AppendEntryOptions,
  IWalletStore,
  WalletEntryFilter,
  WalletEntryPage
} from '../interfaces'
import { auditOf, readActor, readActorOption } from '../utils/actor'
import { guardedStore } from '../utils/guarded-store'
import { isoOrNull } from './budget-audit'
import { isLedgerIdempotencyConflict } from './ledger-idempotency-conflict'

/** The resolved wallet settings the service consumes (the enabled half of the union). */
export type WalletServiceOptions = Extract<ResolvedWalletsOptions, { enabled: true }>

/** A wallet balance in nano-USD plus its presentation credits. */
export interface WalletBalance {
  nanoUsd: bigint
  credits: number
  /** Present only on a balance asked for with options: the instant the answer was evaluated at. */
  asOf?: Date
}

/** Options of {@link WalletService.getBalance} and {@link WalletService.getBalanceBreakdown}. */
export interface BalanceOptions {
  /** The instant to answer for; defaults to now. Up to 5 seconds behind now is evaluated at now; further behind is refused. */
  asOf?: Date
}

/** One grant that still holds value, in the breakdown of a balance. */
export interface WalletBalanceBucket {
  grantEntryId: string
  remainingNanoUsd: bigint
  remainingCredits: number
  priority: number
  expiresAt?: Date
  reason?: string
}

/** What a debit at `asOf` could spend without overdraft, split by grant. */
export interface WalletBalanceBreakdownResult {
  asOf: Date
  nanoUsd: bigint
  credits: number
  /** The part no grant holds (overdraft, an unallocated refund); may be negative. */
  unallocatedNanoUsd: bigint
  unallocatedCredits: number
  buckets: WalletBalanceBucket[]
}

/** The modes a refund may restore in. */
const RESTORE_MODES = ['source', 'unallocated'] as const

/** How far behind now an `asOf` may be and still be evaluated at now: the time between reading a clock and calling. */
const AS_OF_TOLERANCE_MS = 5000

/** Input to {@link WalletService.grant}. */
export interface GrantInput {
  amountNanoUsd: bigint
  priority?: number
  effectiveAt?: Date
  expiresAt?: Date
  idempotencyKey: string
  reason: string
  /** Who made the grant, for the audit event only; see {@link AdminCallOptions.actor}. */
  actor?: string
}

/** Input to {@link WalletService.debit}. */
export interface DebitInput {
  amountNanoUsd: bigint
  usageRecordId?: string
  idempotencyKey: string
  reason?: string
}

/** Input to {@link WalletService.refund}. */
export interface RefundInput {
  amountNanoUsd: bigint
  usageRecordId?: string
  idempotencyKey: string
  reason: string
  /**
   * `'unallocated'` (default) credits the wallet without touching any grant. `'source'` puts the refund back on the grants the debit burned,
   * in proportion, so their remaining rises and their expiry and priority are unchanged; an expired grant's part is written off.
   */
  restore?: 'source' | 'unallocated'
  /** With `restore: 'source'`: the debit to restore; when absent, the single debit of the wallet with this `usageRecordId`. */
  debitEntryId?: string
}

/** Input to {@link WalletService.adjust}. */
export interface AdjustInput {
  amountNanoUsd: bigint
  idempotencyKey: string
  reason: string
  /** Who made the correction, for the audit event only; see {@link AdminCallOptions.actor}. */
  actor?: string
}

/** Input to {@link WalletService.settleAdjustment}: the signed capture ±delta. */
export interface SettleAdjustmentInput {
  /** The signed adjustment amount (`!= 0`): `+` credits, `−` debits. */
  amountNanoUsd: bigint
  usageRecordId?: string
  idempotencyKey: string
  reason: string
}

/**
 * The event hooks `WalletService` fires; the module wires them to the dispatcher
 * (default no-op so the service has no dependency cycle on the event dispatcher).
 */
export interface WalletEventHooks {
  granted(ref: WalletRef, data: WalletGrantedEventData): void | Promise<void>
  depleted(ref: WalletRef, data: WalletDepletedEventData): void | Promise<void>
  /** A debit was refused for lack of credit. */
  insufficient(ref: WalletRef, data: WalletInsufficientEventData): void | Promise<void>
  audit(action: string, details: Record<string, unknown>, actor?: string): void | Promise<void>
}

/** The no-op hooks used until the event dispatcher is wired. */
const NOOP_WALLET_HOOKS: WalletEventHooks = {
  granted: (): void => undefined,
  depleted: (): void => undefined,
  insufficient: (): void => undefined,
  audit: (): void => undefined
}

/**
 * Prepaid-credit facade over {@link IWalletStore}. Wallets hold nano-USD
 * balances as append-only entries (grant/debit/refund/adjust) with a
 * materialized balance column for atomic debits. See file overview.
 */
@Injectable()
export class WalletService {
  /**
   * @param store The wallet persistence port.
   * @param options The resolved wallet settings (credit rate, overdraft).
   * @param events The event hooks; the module wires them to the dispatcher.
   * @param now The injected clock; every grant's effective and expiry instant is judged on it, by the store too.
   */
  private readonly store: IWalletStore

  constructor(
    store: IWalletStore,
    private readonly options: WalletServiceOptions,
    private readonly events: WalletEventHooks = NOOP_WALLET_HOOKS,
    private readonly now: () => Date = (): Date => new Date()
  ) {
    this.store = guardedStore(store)
  }

  /**
   * The current balance (§9.2). Reads the materialized balance; crediting a grant that falls due
   * and expiring one that lapses are applied lazily on debit and on `reconcile`, so a grant that
   * becomes effective or lapses purely with the passage of time is counted or still counted
   * until the next debit or `reconcile` (the documented §9.3 lazy-materialization trade-off).
   *
   * @param ref The wallet owner (a `'tenant' | 'team' | 'user'`, never `'key'`).
   * @returns The nano-USD balance and its presentation credits.
   */
  async getBalance(ref: WalletRef, options?: BalanceOptions): Promise<WalletBalance> {
    ref = this.storedOwner(ref)
    if (options === undefined) {
      const wallet = await this.store.getWallet(ref)
      const nanoUsd = wallet?.balanceNanoUsd ?? 0n
      return { nanoUsd, credits: this.toCredits(nanoUsd) }
    }
    const asOf = this.resolveAsOf(options)
    if (this.store.balanceAt === undefined)
      throw this.invalid(
        'the store does not implement balanceAt, which getBalance with options needs'
      )
    let nanoUsd: bigint
    try {
      nanoUsd = await this.store.balanceAt(ref, asOf)
    } catch (error) {
      throw this.mapStoreError(error, ref)
    }
    return { nanoUsd, credits: this.toCredits(nanoUsd), asOf }
  }

  /**
   * What a debit at `asOf` could spend without overdraft, split by the grants that hold it: due grants in, pending and expired ones out, by the
   * same predicates the conditional debit applies. Reads one snapshot and writes nothing.
   *
   * @param ref The wallet owner.
   * @param options `asOf`, defaulting to now; up to 5 seconds behind now is evaluated at now, further behind is refused.
   * @returns The total, the part held by no grant, and the grants in burn order, with the instant used.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for an `asOf` that is invalid or too far behind, or a store without `balanceBreakdown`.
   */
  async getBalanceBreakdown(
    ref: WalletRef,
    options?: BalanceOptions
  ): Promise<WalletBalanceBreakdownResult> {
    ref = this.storedOwner(ref)
    const asOf = this.resolveAsOf(options ?? {})
    if (this.store.balanceBreakdown === undefined)
      throw this.invalid('the store does not implement balanceBreakdown')
    let found: Awaited<ReturnType<NonNullable<IWalletStore['balanceBreakdown']>>>
    try {
      found = await this.store.balanceBreakdown(ref, asOf)
    } catch (error) {
      throw this.mapStoreError(error, ref)
    }
    return {
      asOf,
      nanoUsd: found.nanoUsd,
      credits: this.toCredits(found.nanoUsd),
      unallocatedNanoUsd: found.unallocatedNanoUsd,
      unallocatedCredits: this.toCredits(found.unallocatedNanoUsd),
      buckets: found.buckets.map((bucket) => ({
        grantEntryId: bucket.grantEntryId,
        remainingNanoUsd: bucket.remainingNanoUsd,
        remainingCredits: this.toCredits(bucket.remainingNanoUsd),
        priority: bucket.priority,
        ...(bucket.expiresAt === undefined ? {} : { expiresAt: bucket.expiresAt }),
        ...(bucket.reason === undefined ? {} : { reason: bucket.reason })
      }))
    }
  }

  /** The instant a balance is evaluated at: now when none is given, now for one up to the tolerance behind it, a refusal for one further behind. */
  private resolveAsOf(given: BalanceOptions): Date {
    assertObject('options', given)
    const read = withStrictDates(given, BALANCE_OPTION_SHAPE, ['asOf'], 'options ')
    const asOf = read.asOf as Date | undefined
    const now = this.now()
    if (asOf === undefined) return now
    if (asOf.getTime() < now.getTime() - AS_OF_TOLERANCE_MS)
      throw this.invalid(
        'asOf is in the past: a balance is answered for now or later, not for an instant that is gone'
      )
    return new Date(Math.max(asOf.getTime(), now.getTime()))
  }

  /**
   * Grant credits (allowance, purchase, promo). Auto-creates the wallet on the
   * first grant. ADMIN PLANE (§14.4): the host MUST restrict this to privileged
   * roles. Emits `ai_tokens.wallet.granted` and `ai_tokens.audit`.
   *
   * @param ref The wallet owner.
   * @param given The grant amount (`> 0`), optional schedule, key, and reason.
   * @returns The appended grant entry.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` on a non-positive amount / `'key'` owner; `AI_TOKENS_IDEMPOTENCY_CONFLICT` on a key reuse with a different payload.
   */
  async grant(ref: WalletRef, given: GrantInput): Promise<WalletEntry> {
    ref = this.assertOwner(ref)
    assertObject('input', given)
    const input = withStrictDates(given, GRANT_SHAPE, ['effectiveAt', 'expiresAt'], 'grant ')
    assertEntryText(input, true)
    const actor = readActor(input.actor)
    const now = this.now()
    if (!isPositiveBigint(input.amountNanoUsd))
      throw this.invalid('grant amount must be a bigint from 1 to 9223372036854775807')
    this.assertGrantFields(input)
    // A grant that has lapsed on the application's clock is never credited, however far behind that clock the database's is: its instant is its expiry, which is not due on the database's clock while that is behind it and never due after.
    const lapsedAt =
      input.expiresAt !== undefined && input.expiresAt.getTime() <= now.getTime()
        ? input.expiresAt
        : undefined
    const grant: Omit<NewWalletEntry, 'walletId'> = {
      type: 'grant',
      amountNanoUsd: input.amountNanoUsd,
      priority: input.priority ?? 0,
      effectiveAt:
        lapsedAt !== undefined
          ? new Date(
              Math.max(input.effectiveAt?.getTime() ?? Number.NEGATIVE_INFINITY, lapsedAt.getTime())
            )
          : (input.effectiveAt ?? now),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      idempotencyKey: input.idempotencyKey,
      reason: input.reason
    }
    // An instant that is not after now is the caller's present or past: the store keeps the earlier of it and its own clock, so that the grant is due as it is appended.
    const replay = replayWatch()
    const entry = await this.append(ref, grant, {
      effectiveAtDefaulted:
        lapsedAt === undefined &&
        (input.effectiveAt === undefined || input.effectiveAt.getTime() <= now.getTime()),
      onReplay: replay.onReplay
    })
    if (!replay.seen()) await this.announceGranted(ref, entry, input.reason, actor)
    return entry
  }

  /** Emit `ai_tokens.wallet.granted` and the audit record of an appended grant. */
  private async announceGranted(
    ref: WalletRef,
    entry: WalletEntry,
    reason: string,
    actor: string | undefined
  ): Promise<void> {
    const granted: WalletGrantedEventData = {
      walletId: entry.walletId,
      entryId: entry.id,
      amountNanoUsd: entry.amountNanoUsd,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {})
    }
    await this.events.granted(ref, granted)
    await auditOf(
      this.events,
      'ai_tokens.wallet.granted',
      {
        tenantId: ref.tenantId,
        walletId: entry.walletId,
        owner: { type: ref.ownerType, id: ref.ownerId },
        entryId: entry.id,
        amountNanoUsd: entry.amountNanoUsd.toString(),
        expiresAt: isoOrNull(entry.expiresAt),
        reason
      },
      actor
    )
  }

  /**
   * Atomic conditional debit (§9.4). `usageRecordId` links usage-driven debits;
   * a non-usage debit (e.g. a voucher reservation) omits it and MUST carry a
   * `reason`. The store reserves against the materialized balance and records the
   * grant burn-down allocation in one atomic step — never a check-then-write.
   *
   * @param ref The wallet owner.
   * @param given The debit amount (`> 0`), optional `usageRecordId`, key, and reason.
   * @returns The appended debit entry.
   * @throws {AiTokensException} `AI_TOKENS_INSUFFICIENT_CREDITS` (402) when the balance would fall below `-overdraft`; `AI_TOKENS_INVALID_CONFIG` when neither `usageRecordId` nor `reason` is present, or the amount is not positive.
   */
  async debit(ref: WalletRef, given: DebitInput): Promise<WalletEntry> {
    ref = this.assertOwner(ref)
    assertObject('input', given)
    const input = snapshotStrict(given, DEBIT_SHAPE)
    assertEntryText(input, false)
    const now = this.now()
    if (!isPositiveBigint(input.amountNanoUsd))
      throw this.invalid('debit amount must be a bigint from 1 to 9223372036854775807')
    if (input.usageRecordId === undefined && input.reason === undefined) {
      throw this.invalid('a debit without a usageRecordId must carry a reason')
    }
    const entry: NewWalletEntry = {
      walletId: '',
      type: 'debit',
      amountNanoUsd: -input.amountNanoUsd,
      priority: 0,
      effectiveAt: now,
      ...(input.usageRecordId !== undefined ? { usageRecordId: input.usageRecordId } : {}),
      idempotencyKey: input.idempotencyKey,
      ...(input.reason !== undefined ? { reason: input.reason } : {})
    }
    const replay = replayWatch()
    const debited = await this.conditionalDebit(
      ref,
      entry,
      input.amountNanoUsd,
      now,
      replay.onReplay
    )
    const balance = replay.seen() ? null : await this.store.getWallet(ref)
    if (balance !== null && balance.balanceNanoUsd <= 0n) {
      await this.events.depleted(ref, {
        walletId: debited.walletId,
        balanceNanoUsd: balance.balanceNanoUsd
      })
    }
    return debited
  }

  /**
   * Refund a previous debit. With no `restore`, or `restore: 'unallocated'`, a plain `refund` credit entry that no grant owns: it never resurrects an
   * expired grant, the credit is unallocated balance (§9.3). With `restore: 'source'`, the amount goes back on the grants the debit burned. Refunds are always
   * allowed (they can restore a negative balance).
   *
   * @param ref The wallet owner.
   * @param given The refund amount (`> 0`), optional `usageRecordId`, key, and reason.
   * @returns The appended refund entry.
   */
  async refund(ref: WalletRef, given: RefundInput): Promise<WalletEntry> {
    ref = this.storedOwner(ref)
    assertObject('input', given)
    const input = snapshotStrict(given, REFUND_SHAPE)
    assertEntryText(input, true)
    const now = this.now()
    if (!isPositiveBigint(input.amountNanoUsd))
      throw this.invalid('refund amount must be a bigint from 1 to 9223372036854775807')
    if (
      input.restore !== undefined &&
      !(RESTORE_MODES as readonly unknown[]).includes(input.restore)
    )
      throw this.invalid("refund restore must be 'source' or 'unallocated'")
    assertOptionalText('debitEntryId', input.debitEntryId)
    if (input.debitEntryId !== undefined && input.restore !== 'source')
      throw this.invalid(
        "a debitEntryId names the debit a refund restores: it needs restore: 'source'"
      )
    if (input.restore === 'source') return this.refundToSource(ref, input, now)
    return this.append(ref, {
      type: 'refund',
      amountNanoUsd: input.amountNanoUsd,
      priority: 0,
      effectiveAt: now,
      ...(input.usageRecordId !== undefined ? { usageRecordId: input.usageRecordId } : {}),
      idempotencyKey: input.idempotencyKey,
      reason: input.reason
    })
  }

  /** Refund into the grants the debit burned: one store transaction, never an unallocated fallback when the store lacks it. */
  private async refundToSource(
    ref: WalletRef,
    input: RefundInput,
    now: Date
  ): Promise<WalletEntry> {
    if (this.store.refundToSource === undefined)
      throw this.invalid(
        "the store does not implement refundToSource, which restore: 'source' needs"
      )
    try {
      return await this.store.refundToSource(ref, {
        entry: {
          walletId: '',
          type: 'refund',
          amountNanoUsd: input.amountNanoUsd,
          priority: 0,
          effectiveAt: now,
          ...(input.usageRecordId !== undefined ? { usageRecordId: input.usageRecordId } : {}),
          idempotencyKey: input.idempotencyKey,
          reason: input.reason
        },
        ...(input.debitEntryId !== undefined ? { debitEntryId: input.debitEntryId } : {}),
        now
      })
    } catch (error) {
      throw this.mapStoreError(error, ref, input.idempotencyKey)
    }
  }

  /**
   * Signed manual correction (ADMIN PLANE — §14.4; the host MUST restrict this to
   * privileged roles). A positive adjustment auto-creates the wallet. Emits
   * `ai_tokens.audit`.
   *
   * @param ref The wallet owner.
   * @param given The signed amount (`!= 0`), key, and reason.
   * @returns The appended adjustment entry.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` on a zero amount / `'key'` owner.
   */
  async adjust(ref: WalletRef, given: AdjustInput): Promise<WalletEntry> {
    ref = this.assertOwner(ref)
    assertObject('input', given)
    const input = snapshotStrict(given, ADJUST_SHAPE)
    assertEntryText(input, true)
    const actor = readActor(input.actor)
    const now = this.now()
    if (!isNonZeroBigint(input.amountNanoUsd))
      throw this.invalid(
        'adjustment amount must be a non-zero bigint within -9223372036854775808 to 9223372036854775807'
      )
    const replay = replayWatch()
    const entry = await this.append(
      ref,
      {
        type: 'adjustment',
        amountNanoUsd: input.amountNanoUsd,
        priority: 0,
        effectiveAt: now,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason
      },
      {
        onReplay: replay.onReplay
      }
    )
    if (!replay.seen())
      await auditOf(
        this.events,
        'ai_tokens.wallet.adjusted',
        {
          tenantId: ref.tenantId,
          walletId: entry.walletId,
          owner: { type: ref.ownerType, id: ref.ownerId },
          entryId: entry.id,
          amountNanoUsd: entry.amountNanoUsd.toString(),
          reason: input.reason
        },
        actor
      )
    return entry
  }

  /**
   * Apply an unconditional signed settlement adjustment — the capture ±delta vs a
   * hold (§11.2). Unlike {@link debit} it NEVER blocks on the balance (capture must
   * settle actuals even into overdraft) and unlike {@link adjust} it emits NO admin
   * audit (it is a system settlement, not a manual correction). Appends an
   * `adjustment` entry; a positive amount credits (refund of an over-reservation), a
   * negative amount debits (top-up when actuals exceeded the estimate).
   *
   * @param ref The wallet owner.
   * @param input The signed amount (`!= 0`), optional `usageRecordId`, key, and reason.
   * @returns The appended adjustment entry.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` on a zero amount / `'key'` owner.
   */
  async settleAdjustment(ref: WalletRef, given: SettleAdjustmentInput): Promise<WalletEntry> {
    ref = this.storedOwner(ref)
    assertObject('input', given)
    const input = snapshotOf(given, SETTLE_ADJUSTMENT_FIELDS)
    assertEntryText(input, true)
    const now = this.now()
    if (!isNonZeroBigint(input.amountNanoUsd))
      throw this.invalid(
        'settlement adjustment amount must be a non-zero bigint within -9223372036854775808 to 9223372036854775807'
      )
    return this.append(ref, {
      type: 'adjustment',
      amountNanoUsd: input.amountNanoUsd,
      priority: 0,
      effectiveAt: now,
      ...(input.usageRecordId !== undefined ? { usageRecordId: input.usageRecordId } : {}),
      idempotencyKey: input.idempotencyKey,
      reason: input.reason
    })
  }

  /**
   * Paginated entry history with type/date filters — the transaction listing a
   * usage meter renders. An `adjustment` entry keyed `activate:<grantId>` (reason
   * `grant activated`) is not an operator adjustment: the store writes it when it credits
   * a grant that was not yet due as it was appended, and its amount is that grant's.
   *
   * @param ref The wallet owner.
   * @param filter Optional type/date filters and pagination.
   * @returns A page of entries and the total match count.
   */
  async getEntries(ref: WalletRef, filter?: WalletEntryFilter): Promise<WalletEntryPage> {
    ref = this.storedOwner(ref)
    if (filter !== undefined) assertObject('filter', filter)
    const clean =
      filter === undefined
        ? undefined
        : withStrictDates(filter, WALLET_ENTRY_FILTER_SHAPE, ['from', 'to'])
    if (clean !== undefined) {
      assertOptionalCount('limit', clean.limit)
      assertOptionalCount('offset', clean.offset)
      if (clean.order !== undefined && clean.order !== 'asc' && clean.order !== 'desc')
        throw this.invalid("order must be 'asc' or 'desc'")
    }
    return this.store.listEntries(ref, clean)
  }

  /**
   * Recompute and repair the materialized balance from the entry ledger (§9.4).
   * ADMIN PLANE (§14.4): the host MUST restrict this to privileged roles. Emits
   * `ai_tokens.audit`.
   *
   * @param ref The wallet owner.
   * @param options The actor behind the call, for the audit event.
   * @returns The reconciled nano-USD balance and its presentation credits.
   */
  async reconcile(ref: WalletRef, options?: AdminCallOptions): Promise<WalletBalance> {
    ref = this.assertOwner(ref)
    const actor = readActorOption(options)
    let wallet: Awaited<ReturnType<IWalletStore['reconcile']>>
    try {
      wallet = await this.store.reconcile(ref, this.now())
    } catch (error) {
      throw this.mapStoreError(error, ref)
    }
    await auditOf(
      this.events,
      'ai_tokens.wallet.reconciled',
      {
        tenantId: ref.tenantId,
        walletId: wallet.id,
        balanceNanoUsd: wallet.balanceNanoUsd.toString()
      },
      actor
    )
    return { nanoUsd: wallet.balanceNanoUsd, credits: this.toCredits(wallet.balanceNanoUsd) }
  }

  /** Append a non-debit entry, mapping a store idempotency/missing-wallet signal to the catalog. */
  private async append(
    ref: WalletRef,
    entry: Omit<NewWalletEntry, 'walletId'>,
    options: AppendEntryOptions = {}
  ): Promise<WalletEntry> {
    try {
      return await this.store.appendEntry(ref, { walletId: '', ...entry }, undefined, {
        ...options,
        effectiveAtDefaulted: options.effectiveAtDefaulted ?? false
      })
    } catch (error) {
      throw this.mapStoreError(error, ref, entry.idempotencyKey)
    }
  }

  /** Run the atomic conditional debit, mapping `null` to insufficient credits (§9.4). */
  private async conditionalDebit(
    ref: WalletRef,
    entry: NewWalletEntry,
    requested: bigint,
    now: Date,
    onReplay: () => void
  ): Promise<WalletEntry> {
    let result: WalletEntry | null
    try {
      result = await this.store.conditionalDebit(ref, entry, this.options.overdraftNanoUsd, now, {
        onReplay
      })
    } catch (error) {
      if (isWalletMissing(error)) await this.announceInsufficient(ref, 0n, requested)
      throw this.mapStoreError(error, ref, entry.idempotencyKey)
    }
    if (result === null) {
      const wallet = await this.store.getWallet(ref)
      await this.announceInsufficient(ref, wallet?.balanceNanoUsd ?? 0n, requested)
      throw new AiTokensException('AI_TOKENS_INSUFFICIENT_CREDITS', undefined, {
        balanceNanoUsd: (wallet?.balanceNanoUsd ?? 0n).toString(),
        requestedNanoUsd: requested.toString()
      })
    }
    return result
  }

  /** Announce a refused debit. A hook that fails never replaces the typed error the caller is about to get. */
  private async announceInsufficient(
    ref: WalletRef,
    balanceNanoUsd: bigint,
    requestedNanoUsd: bigint
  ): Promise<void> {
    try {
      await this.events.insufficient(ref, { balanceNanoUsd, requestedNanoUsd })
    } catch {
      // The dispatcher behind the hook logs its own failures; the refusal itself is what the caller must see.
    }
  }

  /** Map a store idempotency conflict / missing-wallet signal to the typed catalog error. */
  private mapStoreError(
    error: unknown,
    ref: WalletRef,
    idempotencyKey?: string
  ): AiTokensException {
    if (isLedgerIdempotencyConflict(error)) {
      return new AiTokensException(
        'AI_TOKENS_IDEMPOTENCY_CONFLICT',
        undefined,
        suppliedDetails({ tenantId: ref.tenantId, idempotencyKey })
      )
    }
    if (isWalletMissing(error)) {
      return new AiTokensException('AI_TOKENS_INSUFFICIENT_CREDITS', undefined, {
        reason: 'wallet does not exist'
      })
    }
    return error instanceof AiTokensException
      ? error
      : attachCause(new AiTokensException(storeFailureCode(error), undefined, {}), error)
  }

  /** Snapshot the reference of a wallet and refuse an owner type other than a tenant, a team or a user (§9.1). */
  private assertOwner(given: WalletRef): WalletRef {
    const ref = this.storedOwner(given)
    assertOwnerType(ref.ownerType)
    return ref
  }

  /**
   * Snapshot the reference of a wallet that may already be stored under another owner type, refusing only a `'key'` owner (§9.1).
   * The reads take it, so that such a wallet can be seen; so do a refund and a settlement, which are how it is released, captured,
   * reversed and swept.
   */
  private storedOwner(given: WalletRef): WalletRef {
    assertObject('wallet', given)
    const ref = readShape(given, { fields: WALLET_REF_FIELDS }, 'wallet.')
    assertWalletRef(ref)
    const ownerType: string = ref.ownerType
    if (ownerType === 'key') throw this.invalid("'key' scopes cannot own a wallet")
    return ref
  }

  /** Present a nano-USD balance as credits (presentation-only division). */
  private toCredits(nanoUsd: bigint): number {
    return Number(nanoUsd) / Number(this.options.creditRateNanoUsd)
  }

  /** Refuse a grant whose priority is not a whole number or whose dates are not valid dates: an `Invalid Date` compares false with every instant. */
  private assertGrantFields(input: GrantInput): void {
    if (input.priority !== undefined && !Number.isInteger(input.priority))
      throw this.invalid('grant priority must be a whole number')
  }

  /** Build the invalid-config exception with an actionable reason. */
  private invalid(reason: string): AiTokensException {
    return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
  }
}

/** The structural shape of the wallet-missing store signal. */
interface WalletMissingShape {
  isWalletMissing: true
}

/** Narrow an unknown thrown value to the wallet-missing store signal. */
function isWalletMissing(error: unknown): error is WalletMissingShape {
  if (typeof error !== 'object' || error === null) return false
  return (error as Record<string, unknown>).isWalletMissing === true
}

/** Throw unless the entry is an object whose idempotency key, reason and record id are strings, the reason being required when `reasonRequired`. */
function assertEntryText(
  input: { idempotencyKey: unknown; reason?: unknown; usageRecordId?: unknown },
  reasonRequired: boolean
): void {
  assertText('idempotencyKey', input.idempotencyKey)
  if (reasonRequired) assertText('reason', input.reason)
  else assertOptionalText('reason', input.reason)
  assertOptionalText('usageRecordId', input.usageRecordId)
}

/** A flag a store raises through `onReplay`: whether the write it was given was an earlier call's. */
function replayWatch(): { onReplay: () => void; seen: () => boolean } {
  let replayed = false
  return {
    onReplay: (): void => {
      replayed = true
    },
    seen: (): boolean => replayed
  }
}
