/**
 * @fileoverview `MeteringEffects` — the wallet + budget + live-counter movements
 * behind the metering lifecycle (spec §11.2 side-effect matrix). It owns the exact
 * signs and the deterministic, hold-derived idempotency keys so every money path is
 * crash-safe on replay: a hold reserves (budget consume → wallet debit, each step
 * compensating the previous), a capture settles the ±delta (never re-blocking), a
 * release/reverse restores in full, and post-hoc `record({ enforce })` consumes
 * after the ledger write. All amounts are bigint nano-USD; a `'key'` payer scope is
 * skipped on the wallet leg (keys spend their owner's wallet, resolved by the host).
 * Internal — not part of the public barrel.
 * @layer server
 */

import { claimShares, isOrphanClaim, rollbackOfDebit } from '../utils/orphan-claim'
import {
  WALLET_CAPTURE_KEY_PREFIX,
  WALLET_HOLD_KEY_PREFIX,
  WALLET_HOLD_ROLLBACK_KEY_PREFIX,
  WALLET_RECORD_KEY_PREFIX,
  WALLET_RECORD_ROLLBACK_KEY_PREFIX,
  WALLET_RELEASE_KEY_PREFIX,
  WALLET_REVERSE_KEY_PREFIX
} from '../utils/wallet-keys'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { MeteringScope, UsageRecord, WalletRef } from '../../shared'
import type { LedgerAppendInput } from './ledger.service'
import { sumTokens } from './ledger.service'
import type { BudgetDelta, MeteringContext } from '../interfaces'
import { recordKey, reserveKey } from '../utils/budget-references'
import { sameScope, scopeOwnsWallet, scopeToWalletRef } from '../utils/scope-wallet'
import type { BudgetService } from './budget.service'
import type { WalletService } from './wallet.service'

/** The reservation an effects call moves across the three budget dimensions. */
export interface EffectDelta {
  billedNanoUsd: bigint
  tokens: number
  count: number
}

/** A resolvable wallet leg: the wallet service plus the owner ref for a payer scope. */
interface WalletLeg {
  wallets: WalletService
  ref: WalletRef
}

/** Build a budget delta from an effect delta. */
function budgetDelta(delta: EffectDelta): BudgetDelta {
  return { nanoUsd: delta.billedNanoUsd, tokens: delta.tokens, count: delta.count }
}

/** What one post-hoc enforcement moves; see {@link MeteringEffects.enforcementOf}. */
export interface Enforcement {
  tenantId: string
  scope: MeteringScope
  feature: string
  occurredAt: Date
  billedNanoUsd: bigint
  tokens: number
  key: string
  /** This attempt's id, unique per attempt: the budget consumption is recorded as this attempt's. */
  attempt: string
}

/** The budget delta of an enforcement: its cost, its tokens and one call. */
function enforcementDelta(enforcement: Enforcement): BudgetDelta {
  return budgetDelta({
    billedNanoUsd: enforcement.billedNanoUsd,
    tokens: enforcement.tokens,
    count: 1
  })
}

/** The scope-context the budget service reads an enforcement through. */
function enforcementContext(enforcement: Enforcement): MeteringContext {
  return { tenantId: enforcement.tenantId, scope: enforcement.scope, feature: enforcement.feature }
}

/** Rebuild a scope-context for the budget service from a persisted record. */
function contextOf(record: UsageRecord): MeteringContext {
  return { tenantId: record.tenantId, scope: record.scope, feature: record.feature }
}

/** The wallet/budget/counter movements behind the metering lifecycle. */
export class MeteringEffects {
  private readonly logger = new Logger(MeteringEffects.name)

  /**
   * @param wallets The wallet service, when the wallet feature is enabled.
   * @param budgets The budget service, when the budget feature is enabled.
   */
  constructor(
    private readonly wallets: WalletService | undefined,
    private readonly budgets: BudgetService | undefined
  ) {}

  /**
   * The wallet leg for a payer scope, or `null` when there is nothing to move:
   * wallets disabled, a `'key'` scope (spends its owner's wallet), or a
   * non-billable amount (`≤ 0` for a debit/refund, `= 0` for a signed settlement).
   */
  private legFor(
    tenantId: string,
    scope: MeteringScope,
    amount: bigint,
    signed: boolean
  ): WalletLeg | null {
    if (this.wallets === undefined || !scopeOwnsWallet(scope)) return null
    if (signed ? amount === 0n : amount <= 0n) return null
    return { wallets: this.wallets, ref: scopeToWalletRef(tenantId, scope) }
  }

  /**
   * Reserve a hold: consume the budget window/counter, then debit the wallet — the
   * §11.2 ordering (cheapest to roll back first). A wallet shortfall compensates the
   * budget consumption before rethrowing.
   *
   * @param context The metering context (payer scope, feature).
   * @param delta The estimated reservation.
   * @param ledgerKey The stable key deriving the wallet debit idempotency key.
   * @param attempt This attempt's id, unique per attempt: the budget movement is recorded as this attempt's, so a rollback gives back only what it applied.
   * @param occurredAt The instant stamped on the hold's row. It locates the windows the reservation charges, so that the commit, the release and the reaper act on the windows it moved even when a boundary falls between the stamp and this call.
   * @throws {AiTokensException} The dimension's budget/quota/credits error on a shortfall (prior steps compensated).
   */
  async reserveHold(
    context: MeteringContext,
    delta: EffectDelta,
    ledgerKey: string,
    attempt: string,
    occurredAt: Date
  ): Promise<void> {
    if (this.budgets !== undefined)
      await this.budgets.consume(
        context,
        budgetDelta(delta),
        occurredAt,
        reserveKey(ledgerKey),
        attempt
      )
    const leg = this.legFor(context.tenantId, context.scope, delta.billedNanoUsd, false)
    if (leg === null) return
    try {
      await leg.wallets.debit(leg.ref, {
        amountNanoUsd: delta.billedNanoUsd,
        idempotencyKey: `${WALLET_HOLD_KEY_PREFIX}${ledgerKey}`,
        reason: 'auth-hold reservation'
      })
    } catch (error) {
      if (this.budgets !== undefined)
        await this.budgets.release(
          context,
          budgetDelta(delta),
          occurredAt,
          reserveKey(ledgerKey),
          attempt
        )
      throw error
    }
  }

  /**
   * Compensate a hold whose pending ledger insert failed: give back the budget movement recorded under the hold's key
   * when `releaseBudget` is set and, when `refundWallet` is set, refund the wallet debit. A keyed hold whose retry replays its debit leaves `refundWallet` unset.
   * Best-effort — failures are logged so the original insert error surfaces unmasked.
   *
   * @param context The metering context.
   * @param delta The reservation to unwind.
   * @param ledgerKey The stable key deriving the wallet rollback idempotency key.
   * @param attempt The id of the attempt that reserved: only what it applied is given back.
   * @param occurredAt The instant the reservation was charged at, which locates the windows it is given back from.
   * @param refundWallet Whether the wallet debit is this attempt's own to refund.
   * @param releaseBudget Whether the budget movement recorded under the hold's key is this attempt's own to give back.
   */
  async compensateHold(
    context: MeteringContext,
    delta: EffectDelta,
    ledgerKey: string,
    attempt: string,
    occurredAt: Date,
    refundWallet = true,
    releaseBudget = true
  ): Promise<void> {
    const leg = refundWallet
      ? this.legFor(context.tenantId, context.scope, delta.billedNanoUsd, false)
      : null
    if (leg !== null) {
      try {
        await leg.wallets.refund(leg.ref, {
          amountNanoUsd: delta.billedNanoUsd,
          idempotencyKey: `${WALLET_HOLD_ROLLBACK_KEY_PREFIX}${ledgerKey}`,
          reason: 'hold rollback'
        })
      } catch {
        logEvent(
          this.logger,
          LOG_EVENTS.rollbackHoldRefundFailed,
          'failed to refund a hold debit during rollback'
        )
      }
    }
    if (this.budgets === undefined || !releaseBudget) return
    try {
      await this.budgets.release(
        context,
        budgetDelta(delta),
        occurredAt,
        reserveKey(ledgerKey),
        attempt
      )
    } catch {
      logEvent(
        this.logger,
        LOG_EVENTS.rollbackBudgetReleaseFailed,
        'failed to release a budget reservation during rollback'
      )
    }
  }

  /**
   * Whether the ledger row found for a hold's key stands for the wallet debit this hold attempt shares: a row of the
   * same payer, enforced, not a system cost, whose payer owns a wallet and owed an amount, in any status. A pending or
   * released row is a hold; a posted or reversed row is a captured hold or a `record()` row, which nothing on the row
   * tells apart, so it counts too: the loser keeps its debit, which can overcharge one reservation but never refunds a
   * settled one.
   *
   * @param row The record stored under the key.
   * @param scope The payer of the attempt that is asking.
   */
  sharesHoldDebit(row: UsageRecord, scope: MeteringScope): boolean {
    const shared =
      row.enforced &&
      !row.isSystemCost &&
      sameScope(row.scope, scope) &&
      this.legFor(row.tenantId, row.scope, row.billedCostNanoUsd, false) !== null
    return shared && (!isOrphanClaim(row) || claimShares(row, WALLET_HOLD_KEY_PREFIX))
  }

  /**
   * Whether the ledger row found for a key is the same call as an attempt, so that the references the attempt took are the
   * movements the row stands for: an enforced row of the same payer, feature and billed amount, and the same instant when
   * the caller supplied one (a call that supplies none is stamped with the moment of each attempt, so its attempts differ by
   * that). A hold attempt matches only a pending hold, because a released hold gave its reservation back and a posted row is
   * a captured hold, whose references are committed already, or a record, which holds another application; a `record()`
   * attempt matches only a posted or reversed record. A wrong verdict for an identical call is harmless: the first of two
   * commits names `row` and the other drops its own.
   *
   * @param row The record stored under the key.
   * @param call The attempt's kind, payer, feature and billed amount, and its instant when the caller supplied it.
   */
  sameCall(
    row: UsageRecord,
    call: {
      kind: 'hold' | 'record'
      scope: MeteringScope
      feature: string
      billedCostNanoUsd: bigint
      occurredAt?: Date
    }
  ): boolean {
    const status =
      call.kind === 'hold'
        ? row.status === 'pending'
        : row.status === 'posted' || row.status === 'reversed'
    const instant =
      call.occurredAt === undefined || row.occurredAt.getTime() === call.occurredAt.getTime()
    return (
      status &&
      instant &&
      row.enforced &&
      !row.isSystemCost &&
      sameScope(row.scope, call.scope) &&
      row.feature === call.feature &&
      row.billedCostNanoUsd === call.billedCostNanoUsd
    )
  }

  /**
   * Commit the budget references of a hold whose pending row stands: its reservation is the row's.
   *
   * @param context The metering context.
   * @param delta The reservation.
   * @param ledgerKey The hold's key.
   * @param attempt The attempt that reserved.
   * @param occurredAt The instant that located the budget windows.
   */
  async commitHoldBudget(
    context: MeteringContext,
    delta: EffectDelta,
    ledgerKey: string,
    attempt: string,
    occurredAt: Date
  ): Promise<void> {
    if (this.budgets !== undefined)
      await this.budgets.commit(
        context,
        budgetDelta(delta),
        occurredAt,
        reserveKey(ledgerKey),
        attempt
      )
  }

  /**
   * Commit the budget references of an enforced call whose row stands: its consumption is the row's.
   *
   * @param enforcement The movement {@link enforce} made.
   */
  async commitBudget(enforcement: Enforcement): Promise<void> {
    if (this.budgets !== undefined)
      await this.budgets.commit(
        enforcementContext(enforcement),
        enforcementDelta(enforcement),
        enforcement.occurredAt,
        recordKey(enforcement.key),
        enforcement.attempt
      )
  }

  /**
   * Settle a capture: apply the signed ±delta between the actual and the reserved
   * estimate to the budget window/counter and the wallet — never re-blocking.
   *
   * @param record The now-posted record (the payer/feature source).
   * @param reservedBilledNanoUsd The hold's billed estimate.
   * @param reservedTokens The hold's estimated tokens.
   * @param actualBilledNanoUsd The settled billed cost.
   * @param actualTokens The settled token total.
   */
  async settleCapture(
    record: UsageRecord,
    reservedBilledNanoUsd: bigint,
    reservedTokens: number,
    actualBilledNanoUsd: bigint,
    actualTokens: number
  ): Promise<void> {
    if (record.isSystemCost) return
    if (this.budgets !== undefined) {
      await this.budgets.adjust(
        contextOf(record),
        {
          nanoUsd: actualBilledNanoUsd - reservedBilledNanoUsd,
          tokens: actualTokens - reservedTokens,
          count: 0
        },
        record.occurredAt,
        `capture:${record.id}`
      )
    }
    const walletDelta = reservedBilledNanoUsd - actualBilledNanoUsd
    const leg = this.legFor(record.tenantId, record.scope, walletDelta, true)
    if (leg === null) return
    await leg.wallets.settleAdjustment(leg.ref, {
      amountNanoUsd: walletDelta,
      usageRecordId: record.id,
      idempotencyKey: `${WALLET_CAPTURE_KEY_PREFIX}${record.id}`,
      reason: 'hold capture settlement'
    })
  }

  /**
   * Restore a hold in full — the shared code path for `release()` and the reaper.
   * Releases the reserved budget and refunds the reserved wallet debit.
   *
   * @param record The pending record being voided (carries the reserved amounts).
   */
  async restoreHold(record: UsageRecord): Promise<void> {
    if (record.isSystemCost) return
    if (this.budgets !== undefined) {
      await this.budgets.release(
        contextOf(record),
        { nanoUsd: record.billedCostNanoUsd, tokens: record.totalTokens, count: 1 },
        record.occurredAt,
        reserveKey(record.idempotencyKey)
      )
    }
    const leg = this.legFor(record.tenantId, record.scope, record.billedCostNanoUsd, false)
    if (leg === null) return
    await leg.wallets.refund(leg.ref, {
      amountNanoUsd: record.billedCostNanoUsd,
      usageRecordId: record.id,
      idempotencyKey: `${WALLET_RELEASE_KEY_PREFIX}${record.id}`,
      reason: 'hold released'
    })
  }

  /**
   * Give back the wallet debit a claim row stands for, and nothing else: the budget half of a call that never wrote its row is
   * the budget-reference sweep's. The refund repeats the key and reason of the inline rollback of that same debit, so a debit
   * the rollback already returned is not returned twice: the wallet replays a refund only for an identical payload.
   *
   * @param record The claim row; its `requestId` is the wallet debit key and its billed amount the debit.
   */
  async restoreOrphanDebit(record: UsageRecord): Promise<void> {
    const refund = record.requestId === undefined ? null : rollbackOfDebit(record.requestId)
    if (refund === null) return
    const leg = this.legFor(record.tenantId, record.scope, record.billedCostNanoUsd, false)
    if (leg === null) return
    await leg.wallets.refund(leg.ref, {
      amountNanoUsd: record.billedCostNanoUsd,
      idempotencyKey: refund.key,
      reason: refund.reason
    })
  }

  /**
   * Compensate a reversed posted record — best-effort across stores (§8.5 step 3;
   * cross-store 2PC is out of scope, deterministic keys make retries safe).
   *
   * @param record The reversed (annotated) original record.
   * @param reason The caller's stated reason (echoed on the wallet refund).
   */
  async reverseEffects(record: UsageRecord, reason: string): Promise<void> {
    let failure: unknown
    const leg = this.legFor(record.tenantId, record.scope, record.billedCostNanoUsd, false)
    if (leg !== null) {
      try {
        await leg.wallets.refund(leg.ref, {
          amountNanoUsd: record.billedCostNanoUsd,
          usageRecordId: record.id,
          idempotencyKey: `${WALLET_REVERSE_KEY_PREFIX}${record.id}`,
          reason
        })
      } catch (error) {
        failure = error
        logEvent(
          this.logger,
          LOG_EVENTS.reversalRefundFailed,
          'failed to refund a wallet debit during reversal'
        )
      }
    }
    if (this.budgets !== undefined) {
      try {
        await this.budgets.adjust(
          contextOf(record),
          { nanoUsd: -record.billedCostNanoUsd, tokens: -record.totalTokens, count: -1 },
          record.occurredAt,
          `reverse:${record.id}`
        )
      } catch (error) {
        failure ??= error
        logEvent(
          this.logger,
          LOG_EVENTS.reversalBudgetReleaseFailed,
          'failed to release a budget consumption during reversal'
        )
      }
    }
    if (failure !== undefined)
      throw failure instanceof Error
        ? failure
        : new Error('a leg of the reversal failed', { cause: failure })
  }

  /**
   * What the enforcement of one `record({ enforce: true })` call moves, or `null` when the call moves nothing (a
   * system cost). `key` names the call: the idempotency key when there is one, so a retry moves the same wallet
   * entry, else a fresh id.
   *
   * @param input The record about to be appended.
   * @param key The call's idempotency key, or a fresh id.
   */
  enforcementOf(input: LedgerAppendInput, key: string): Enforcement | null {
    if (input.isSystemCost) return null
    return {
      tenantId: input.tenantId,
      scope: input.scope,
      feature: input.feature,
      occurredAt: input.occurredAt,
      billedNanoUsd: input.billedCostNanoUsd,
      tokens: sumTokens(input),
      key,
      attempt: randomUUID()
    }
  }

  /**
   * Whether the ledger row found for a key is the same call shape as `enforcement`, so that the debit under that
   * call's key is the one both attempts share: a posted or reversed row, enforced, not a system cost, of the same
   * payer, whose payer owns a wallet and owes an amount. A pending or released row is a hold, whose wallet reservation
   * is keyed differently. A hold that was already captured is posted and cannot be told from a `record()` row, so it
   * passes. It is an allowlist read from the conditions {@link enforcementOf} and {@link enforce} apply, so any other
   * row (another path, payer or scope reusing the key) leaves the loser's debit its own to refund.
   *
   * @param row The record stored under the key.
   * @param scope The payer of the attempt that is asking.
   */
  sharesDebit(row: UsageRecord, scope: MeteringScope): boolean {
    const record =
      row.status === 'posted' ||
      row.status === 'reversed' ||
      claimShares(row, WALLET_RECORD_KEY_PREFIX)
    return (
      record &&
      row.enforced &&
      !row.isSystemCost &&
      sameScope(row.scope, scope) &&
      this.legFor(row.tenantId, row.scope, row.billedCostNanoUsd, false) !== null
    )
  }

  /**
   * Post-hoc enforcement for `record({ enforce: true })`: consume the budget, then debit the wallet, BEFORE the
   * ledger row is appended, so the row of an enforced call exists only when both accepted it. A refused call
   * leaves no row and no effect, and a retry of it is decided afresh. A wallet shortfall rolls the budget
   * consumption back before rethrowing.
   *
   * @param enforcement The movement derived from the record about to be appended.
   * @throws {AiTokensException} A budget/quota/credits error when a limit is exhausted.
   */
  async enforce(enforcement: Enforcement): Promise<void> {
    const delta = enforcementDelta(enforcement)
    const context = enforcementContext(enforcement)
    if (this.budgets !== undefined)
      await this.budgets.consume(
        context,
        delta,
        enforcement.occurredAt,
        recordKey(enforcement.key),
        enforcement.attempt
      )
    const leg = this.legFor(
      enforcement.tenantId,
      enforcement.scope,
      enforcement.billedNanoUsd,
      false
    )
    if (leg === null) return
    try {
      await leg.wallets.debit(leg.ref, {
        amountNanoUsd: enforcement.billedNanoUsd,
        idempotencyKey: `${WALLET_RECORD_KEY_PREFIX}${enforcement.key}`,
        reason: 'post-hoc enforcement'
      })
    } catch (error) {
      if (this.budgets !== undefined)
        await this.budgets.release(
          context,
          delta,
          enforcement.occurredAt,
          recordKey(enforcement.key),
          enforcement.attempt
        )
      throw error
    }
  }

  /**
   * Undo {@link enforce} for a call whose ledger row was not appended. The budget movement recorded under the call's key is
   * given back unless `releaseBudget` is unset; the wallet debit is refunded only when `refundWallet` is set, which a caller leaves unset when another attempt
   * with the same key appended its row, because that attempt's debit is the one the debit key replays.
   * Best-effort: a failure is logged so the original error surfaces unmasked.
   *
   * @param enforcement The movement {@link enforce} made.
   * @param refundWallet Whether to refund the wallet debit as well.
   * @param releaseBudget Whether the budget movement recorded under the call's key is this attempt's own to give back.
   */
  async withdraw(
    enforcement: Enforcement,
    refundWallet: boolean,
    releaseBudget = true
  ): Promise<void> {
    const leg = refundWallet
      ? this.legFor(enforcement.tenantId, enforcement.scope, enforcement.billedNanoUsd, false)
      : null
    if (leg !== null) {
      try {
        await leg.wallets.refund(leg.ref, {
          amountNanoUsd: enforcement.billedNanoUsd,
          idempotencyKey: `${WALLET_RECORD_ROLLBACK_KEY_PREFIX}${enforcement.key}`,
          reason: 'enforcement rollback'
        })
      } catch {
        logEvent(
          this.logger,
          LOG_EVENTS.withdrawRefundFailed,
          'failed to refund a wallet debit while withdrawing'
        )
      }
    }
    if (this.budgets === undefined || !releaseBudget) return
    try {
      await this.budgets.release(
        enforcementContext(enforcement),
        enforcementDelta(enforcement),
        enforcement.occurredAt,
        recordKey(enforcement.key),
        enforcement.attempt
      )
    } catch {
      logEvent(
        this.logger,
        LOG_EVENTS.withdrawBudgetReleaseFailed,
        'failed to release a budget consumption while withdrawing'
      )
    }
  }
}
