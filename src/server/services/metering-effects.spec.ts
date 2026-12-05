/**
 * @fileoverview Targeted unit tests for {@link MeteringEffects}: the reservation of a hold, its compensation and the settlement of a capture.
 *
 * Tests the side-effect matrix (spec §11.2) at the MeteringEffects level directly:
 * correct idempotency-key prefixes on every wallet operation, correct budget API call
 * order, compensation semantics on failures, isSystemCost skip, and the legFor
 * boundary conditions (amount = 0, signed vs unsigned, key-type scope).
 *
 * These tests do NOT go through MeteringService — they construct MeteringEffects with
 * spy-able WalletService and BudgetService instances so that exact arguments are
 * verifiable.
 *
 * @layer test/unit
 */

import { Logger } from '@nestjs/common'
import {
  buildBudgetService,
  buildWalletService,
  ctx,
  delta,
  grantToUser,
  now,
  record
} from '../../../test/fakes/metering-effects-fixtures'
import type { MeteringContext } from '../interfaces'
import { LOG_EVENTS } from '../utils/log-events'
import { MeteringEffects } from './metering-effects'

// ---------------------------------------------------------------------------
// reserveHold — wallet idempotency key, budget consume order
// ---------------------------------------------------------------------------

describe('MeteringEffects.reserveHold', () => {
  /**
   * The wallet debit idempotency key MUST use the `hold:${ledgerKey}` prefix so
   * replays of reserveHold with the same ledger key hit the same idempotency slot
   * and are therefore no-ops (spec §8.4 / §11.2).
   */
  it('debits the wallet with idempotency key "hold:<ledgerKey>"', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets)
    const debit = jest.spyOn(wallets, 'debit')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(ctx(), delta(), 'ledger-key-abc', 'attempt-1', now())

    expect(debit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' }),
      expect.objectContaining({ idempotencyKey: 'hold:ledger-key-abc' })
    )
  })

  /**
   * The debit reason MUST be 'auth-hold reservation' so wallet entries are
   * self-describing in audit logs.
   */
  it('uses reason "auth-hold reservation" for the wallet debit', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets)
    const debit = jest.spyOn(wallets, 'debit')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(ctx(), delta(), 'key-1', 'attempt-1', now())

    expect(debit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'auth-hold reservation' })
    )
  })

  /**
   * Budget consume happens BEFORE the wallet debit (§11.2 ordering: cheapest
   * rollback first). If the budget fails, the wallet must NOT be debited.
   */
  it('consumes the budget before debiting the wallet', async () => {
    const { service: budgets } = buildBudgetService()
    // Set up a budget that will block (limit = 0 tokens)
    await budgets.upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitTokens: 0
    })
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets)
    const debit = jest.spyOn(wallets, 'debit')

    const effects = new MeteringEffects(wallets, budgets)
    await expect(effects.reserveHold(ctx(), delta(), 'key-2', 'attempt-1', now())).rejects.toThrow()
    // Wallet debit must NOT have been called when budget blocked
    expect(debit).not.toHaveBeenCalled()
  })

  /**
   * When the wallet debit fails, the budget consumption is rolled back (the
   * compensating release keeps the net state at zero).
   */
  it('releases the budget when the wallet debit fails', async () => {
    const { service: budgets } = buildBudgetService()
    await budgets.upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitNanoUsd: 100_000_000_000n
    })
    const { service: wallets } = buildWalletService()
    // No grant → debit will fail (insufficient credits)
    const release = jest.spyOn(budgets, 'release')

    const effects = new MeteringEffects(wallets, budgets)
    await expect(effects.reserveHold(ctx(), delta(), 'key-3', 'attempt-1', now())).rejects.toThrow()
    expect(release).toHaveBeenCalled()
  })

  /**
   * With wallets disabled (undefined), reserveHold only calls budget.consume —
   * no wallet operation is attempted.
   */
  it('skips the wallet debit when wallets are disabled', async () => {
    const { service: budgets } = buildBudgetService()
    await budgets.upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitNanoUsd: 100_000_000_000n
    })
    const consume = jest.spyOn(budgets, 'consume')

    const effects = new MeteringEffects(undefined, budgets)
    await effects.reserveHold(ctx(), delta(), 'key-4', 'attempt-1', now())
    expect(consume).toHaveBeenCalledTimes(1)
  })

  /**
   * A zero-amount delta produces no wallet leg (legFor returns null for amount ≤ 0n).
   */
  it('skips the wallet debit for a zero-amount delta', async () => {
    const { service: wallets } = buildWalletService()
    const debit = jest.spyOn(wallets, 'debit')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(ctx(), delta({ billedNanoUsd: 0n }), 'key-5', 'attempt-1', now())
    expect(debit).not.toHaveBeenCalled()
  })

  /**
   * A 'key' scope does not own a wallet (scopeOwnsWallet → false) so no
   * wallet debit is attempted regardless of amount.
   */
  it('skips the wallet debit for a key-type scope', async () => {
    const { service: wallets } = buildWalletService()
    const debit = jest.spyOn(wallets, 'debit')
    const keyCtx: MeteringContext = {
      tenantId: 'tenant-1',
      scope: { type: 'key', id: 'api-key-1' },
      feature: 'chat.reply'
    }

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(keyCtx, delta(), 'key-6', 'attempt-1', now())
    expect(debit).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// compensateHold — idempotency key, best-effort semantics
// ---------------------------------------------------------------------------

describe('MeteringEffects.compensateHold', () => {
  /**
   * The rollback refund idempotency key MUST be 'hold-rollback:<ledgerKey>' so that
   * a compensateHold replay does not re-refund if the first attempt partially succeeded.
   */
  it('refunds the wallet with idempotency key "hold-rollback:<ledgerKey>"', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets)
    // First reserve so there is a debit to refund
    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(ctx(), delta(), 'lk-1', 'attempt-1', now())
    const refund = jest.spyOn(wallets, 'refund')

    await effects.compensateHold(ctx(), delta(), 'lk-1', 'attempt-1', now())
    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'hold-rollback:lk-1' })
    )
  })

  /**
   * The rollback refund reason MUST be 'hold rollback' so wallet entries identify the
   * source operation in audit logs and cross-reference the rolled-back reservation.
   */
  it('uses reason "hold rollback" for the rollback refund', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets)
    const effects = new MeteringEffects(wallets, undefined)
    await effects.reserveHold(ctx(), delta(), 'lk-5', 'attempt-1', now())
    const refund = jest.spyOn(wallets, 'refund')

    await effects.compensateHold(ctx(), delta(), 'lk-5', 'attempt-1', now())

    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'hold rollback' })
    )
  })

  /**
   * A wallet refund failure during compensateHold must NOT mask the original error:
   * compensateHold is best-effort and always resolves (the rollback failure is logged).
   * Asserting the `logger.warn` fires also kills the catch-body BlockStatement mutant
   * (emptying `catch { this.logger.warn(...) }`): an empty body swallows silently with no
   * warn, so the spy assertion fails — while the resolve assertion alone cannot observe it.
   */
  it('does not throw when the rollback wallet refund fails', async () => {
    const { service: wallets } = buildWalletService()
    jest.spyOn(wallets, 'refund').mockRejectedValueOnce(new Error('refund down'))
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    const effects = new MeteringEffects(wallets, undefined)
    await expect(
      effects.compensateHold(ctx(), delta(), 'lk-2', 'attempt-1', now())
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith({
      event: LOG_EVENTS.rollbackHoldRefundFailed.event,
      message: 'failed to refund a hold debit during rollback'
    })
    warn.mockRestore()
  })

  /**
   * A budget release failure during compensateHold must NOT throw: the rollback is
   * best-effort so it does not mask the original insert failure. Asserting that
   * budgets.release is actually attempted kills the BlockStatement mutation that would
   * empty the `try { await this.budgets.release(...) }` body (an empty body would never
   * call release), and asserting the `logger.warn` fires kills the distinct catch-body
   * BlockStatement mutant (emptying `catch { this.logger.warn(...) }` — silent swallow).
   */
  it('does not throw when the rollback budget release fails', async () => {
    const { service: budgets } = buildBudgetService()
    const release = jest.spyOn(budgets, 'release').mockRejectedValueOnce(new Error('release down'))
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    const effects = new MeteringEffects(undefined, budgets)
    await expect(
      effects.compensateHold(ctx(), delta(), 'lk-3', 'attempt-1', now())
    ).resolves.toBeUndefined()
    expect(release).toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith({
      event: LOG_EVENTS.rollbackBudgetReleaseFailed.event,
      message: 'failed to release a budget reservation during rollback'
    })
    warn.mockRestore()
  })

  /**
   * With budgets disabled, compensateHold returns early after the optional wallet
   * refund — no budget release is attempted.
   */
  it('skips budget release when budgets are disabled', async () => {
    const { service: wallets } = buildWalletService()
    const refund = jest.spyOn(wallets, 'refund').mockResolvedValue({} as never)

    const effects = new MeteringEffects(wallets, undefined)
    await effects.compensateHold(ctx(), delta(), 'lk-4', 'attempt-1', now())
    expect(refund).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// settleCapture — signed wallet delta, isSystemCost skip
// ---------------------------------------------------------------------------

describe('MeteringEffects.settleCapture', () => {
  /**
   * The settle-adjustment idempotency key MUST be 'capture:<record.id>' — a stable
   * key that prevents double-settlement if capture() is called twice (spec §11.1
   * idempotent capture).
   */
  it('settles the wallet adjustment with idempotency key "capture:<record.id>"', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    const settle = jest.spyOn(wallets, 'settleAdjustment')

    const effects = new MeteringEffects(wallets, undefined)
    const rec = record({ billedCostNanoUsd: 10_000_000n })
    // reserve > actual → walletDelta = 5_000_000n (refund)
    await effects.settleCapture(rec, 15_000_000n, 1500, 10_000_000n, 1000)

    expect(settle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'capture:rec-1' })
    )
  })

  /**
   * The settle-adjustment reason MUST be 'hold capture settlement' so wallet entries
   * are self-describing in audit logs and cross-reference the original hold.
   */
  it('uses reason "hold capture settlement" for the wallet settlement', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    const settle = jest.spyOn(wallets, 'settleAdjustment')

    const effects = new MeteringEffects(wallets, undefined)
    // reserve > actual → positive walletDelta triggers settleAdjustment
    await effects.settleCapture(
      record({ billedCostNanoUsd: 10_000_000n }),
      15_000_000n,
      1500,
      10_000_000n,
      1000
    )

    expect(settle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'hold capture settlement' })
    )
  })

  /**
   * isSystemCost records skip ALL wallet/budget effects in settleCapture
   * (the system-cost payer scope is internal; its costs are not billed to a wallet).
   */
  it('skips all effects for an isSystemCost record', async () => {
    const { service: wallets } = buildWalletService()
    const { service: budgets } = buildBudgetService()
    const settle = jest.spyOn(wallets, 'settleAdjustment')
    const adjust = jest.spyOn(budgets, 'adjust')

    const effects = new MeteringEffects(wallets, budgets)
    await effects.settleCapture(record({ isSystemCost: true }), 10_000_000n, 1000, 5_000_000n, 500)

    expect(settle).not.toHaveBeenCalled()
    expect(adjust).not.toHaveBeenCalled()
  })

  /**
   * When actual > reserve (walletDelta < 0), settleAdjustment IS called with the
   * negative delta (a debit adjustment to collect the overage). The signed=true guard
   * in legFor only skips when walletDelta === 0n exactly.
   */
  it('calls settleAdjustment with the negative delta when actual cost exceeds the reserve', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    const settle = jest.spyOn(wallets, 'settleAdjustment')

    const effects = new MeteringEffects(wallets, undefined)
    // reserved=5_000_000n, actual=10_000_000n → walletDelta = -5_000_000n
    await effects.settleCapture(
      record({ billedCostNanoUsd: 10_000_000n }),
      5_000_000n,
      500,
      10_000_000n,
      1000
    )

    expect(settle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountNanoUsd: -5_000_000n })
    )
  })

  /**
   * When reserve === actual (walletDelta = 0n), no wallet settlement is needed
   * (the amount = 0 guard in legFor for signed mode returns null).
   */
  it('skips the wallet settle when actual cost equals the reserve exactly', async () => {
    const { service: wallets } = buildWalletService()
    const settle = jest.spyOn(wallets, 'settleAdjustment')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.settleCapture(
      record({ billedCostNanoUsd: 10_000_000n }),
      10_000_000n,
      1000,
      10_000_000n,
      1000
    )

    expect(settle).not.toHaveBeenCalled()
  })

  /**
   * settleCapture applies the signed ±delta between actuals and the reserve to the
   * budget window/counter (§11.2). Asserting budgets.adjust is invoked with the exact
   * bigint nano-USD and token deltas kills the BlockStatement mutation that would empty
   * the `if (this.budgets !== undefined) { await this.budgets.adjust(...) }` body — an
   * empty body would never reconcile the budget with the settled actuals. Wallets are
   * left undefined to isolate the budget leg.
   */
  it('adjusts the budget by the signed actual-minus-reserved delta', async () => {
    const { service: budgets } = buildBudgetService()
    const adjust = jest.spyOn(budgets, 'adjust')

    // reserved 15M nano-USD / 1500 tokens vs actual 10M / 1000 → delta -5M / -500, count 0.
    const effects = new MeteringEffects(undefined, budgets)
    const settled = record({
      billedCostNanoUsd: 10_000_000n,
      occurredAt: new Date('2026-06-10T23:59:00.000Z')
    })
    await effects.settleCapture(settled, 15_000_000n, 1500, 10_000_000n, 1000)

    // The third argument locates the window the hold consumed, whenever the capture lands.
    expect(adjust).toHaveBeenCalledWith(
      expect.anything(),
      { nanoUsd: -5_000_000n, tokens: -500, count: 0 },
      settled.occurredAt,
      'capture:rec-1'
    )
  })
})
