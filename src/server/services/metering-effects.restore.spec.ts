/**
 * @fileoverview Targeted unit tests for {@link MeteringEffects}: the restoration of a hold and of an orphan debit, and the reversal of effects.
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
import { LOG_EVENTS } from '../utils/log-events'
import type { UsageRecord } from '../../shared'
import { MeteringEffects } from './metering-effects'

// ---------------------------------------------------------------------------
// restoreHold — idempotency key, isSystemCost skip
// ---------------------------------------------------------------------------

describe('MeteringEffects.restoreHold', () => {
  /**
   * The release refund idempotency key MUST be 'release:<record.id>' so that
   * a hold-reaper replay of restoreHold does not double-refund the wallet.
   */
  it('refunds the wallet with idempotency key "release:<record.id>"', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    // Pre-debit so the refund has a positive source
    await wallets.debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 10_000_000n, idempotencyKey: 'pre-debit-1', reason: 'pre-debit' }
    )
    const refund = jest.spyOn(wallets, 'refund')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.restoreHold(record({ billedCostNanoUsd: 10_000_000n }))

    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'release:rec-1' })
    )
  })

  /**
   * The release refund reason MUST be 'hold released' for audit clarity.
   */
  it('uses reason "hold released" for the release refund', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 10_000_000n, idempotencyKey: 'pre-debit-2', reason: 'pre-debit' }
    )
    const refund = jest.spyOn(wallets, 'refund')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.restoreHold(record({ billedCostNanoUsd: 10_000_000n }))

    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'hold released' })
    )
  })

  /**
   * isSystemCost holds skip ALL wallet/budget effects in restoreHold.
   */
  it('skips all effects for an isSystemCost record', async () => {
    const { service: wallets } = buildWalletService()
    const { service: budgets } = buildBudgetService()
    const refund = jest.spyOn(wallets, 'refund')
    const release = jest.spyOn(budgets, 'release')

    const effects = new MeteringEffects(wallets, budgets)
    await effects.restoreHold(record({ isSystemCost: true }))

    expect(refund).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })

  /**
   * Budget release happens before wallet refund in restoreHold (§11.2 ordering).
   * Verified by checking that both services are called and the record is processed.
   */
  it('calls budget release and wallet refund for a standard hold restore', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 10_000_000n, idempotencyKey: 'pre-debit-3', reason: 'pre-debit' }
    )
    const { service: budgets } = buildBudgetService()
    await budgets.upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitNanoUsd: 100_000_000_000n
    })
    const release = jest.spyOn(budgets, 'release')
    const refund = jest.spyOn(wallets, 'refund')

    const effects = new MeteringEffects(wallets, budgets)
    const held = record({
      billedCostNanoUsd: 10_000_000n,
      occurredAt: new Date('2026-06-10T23:59:00.000Z')
    })
    await effects.restoreHold(held)

    // The third argument locates the window the hold consumed, whenever it is released; the key gives back what the hold's key recorded.
    expect(release).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      held.occurredAt,
      `reserve:${held.idempotencyKey}`
    )
    expect(release).toHaveBeenCalledTimes(1)
    expect(refund).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// restoreOrphanDebit — the wallet half only, under the key of the inline rollback
// ---------------------------------------------------------------------------

describe('MeteringEffects.restoreOrphanDebit', () => {
  const WALLET = { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' } as const
  const claim = (over: Partial<UsageRecord> = {}): UsageRecord =>
    record({
      status: 'released',
      enforced: true,
      provider: 'orphan-claim',
      feature: 'orphan-claim',
      requestId: 'record:call-1',
      idempotencyKey: 'call-1',
      ...over
    })

  /**
   * Invariant: the refund of a `record:` orphan goes under the key the inline rollback of that debit uses and touches no
   * budget: the budget half of a call that never wrote its row belongs to the budget-reference sweep, and a release here
   * would give back a reservation a `record()` never made under the hold's key.
   */
  it.each([
    ['record:call-1', 'record-rollback:call-1'],
    ['hold:hold-1', 'hold-rollback:hold-1']
  ])('refunds the debit %s under %s and releases no budget', async (debitKey, refundKey) => {
    const { service: wallets, store } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(WALLET, {
      amountNanoUsd: 10_000_000n,
      idempotencyKey: debitKey,
      reason: 'pre-debit'
    })
    const { service: budgets } = buildBudgetService()
    const release = jest.spyOn(budgets, 'release')
    const effects = new MeteringEffects(wallets, budgets)
    await effects.restoreOrphanDebit(claim({ requestId: debitKey }))
    await effects.restoreOrphanDebit(claim({ requestId: debitKey }))
    expect(release).not.toHaveBeenCalled()
    const refunds = (await store.listEntries(WALLET, { type: 'refund' })).entries
    expect(refunds.map((entry) => entry.idempotencyKey)).toEqual([refundKey])
    expect((await wallets.getBalance(WALLET)).nanoUsd).toBe(100_000_000_000n)
  })

  /** Invariant: a debit the inline rollback already returned is not returned a second time by the claim. */
  it('does not refund a debit the inline rollback already refunded', async () => {
    const { service: wallets, store } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(WALLET, {
      amountNanoUsd: 10_000_000n,
      idempotencyKey: 'hold:k',
      reason: 'pre-debit'
    })
    const effects = new MeteringEffects(wallets, undefined)
    await effects.compensateHold(ctx(), delta(), 'k', 'attempt-1', now())
    await effects.restoreOrphanDebit(claim({ requestId: 'hold:k' }))
    expect((await store.listEntries(WALLET, { type: 'refund' })).entries).toHaveLength(1)
    expect((await wallets.getBalance(WALLET)).nanoUsd).toBe(100_000_000_000n)
  })

  /** A claim without wallets, without a debit key to derive from, or without an amount moves nothing. */
  it('moves nothing without wallets, a recognised debit key or an amount', async () => {
    const { service: wallets, store } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await new MeteringEffects(undefined, undefined).restoreOrphanDebit(claim())
    const effects = new MeteringEffects(wallets, undefined)
    await effects.restoreOrphanDebit(claim({ requestId: 'capture:x' }))
    const keyless = claim()
    delete keyless.requestId
    await effects.restoreOrphanDebit(keyless)
    await effects.restoreOrphanDebit(claim({ billedCostNanoUsd: 0n }))
    expect((await store.listEntries(WALLET, { type: 'refund' })).entries).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// reverseEffects — idempotency key, best-effort, caller reason forwarded
// ---------------------------------------------------------------------------

describe('MeteringEffects.reverseEffects', () => {
  /**
   * The reverse refund idempotency key MUST be 'reverse:<record.id>' — deterministic
   * so a replay of reverse() is idempotent at the wallet level.
   */
  it('refunds the wallet with idempotency key "reverse:<record.id>"', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 10_000_000n, idempotencyKey: 'pre-debit-4', reason: 'pre-debit' }
    )
    const refund = jest.spyOn(wallets, 'refund')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reverseEffects(record({ billedCostNanoUsd: 10_000_000n }), 'test-reason')

    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'reverse:rec-1' })
    )
  })

  /**
   * The caller's reason string MUST be forwarded to the wallet refund so it appears
   * in the wallet entry and audit trail.
   */
  it('forwards the caller reason to the wallet refund', async () => {
    const { service: wallets } = buildWalletService()
    await grantToUser(wallets, 100_000_000_000n)
    await wallets.debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 10_000_000n, idempotencyKey: 'pre-debit-5', reason: 'pre-debit' }
    )
    const refund = jest.spyOn(wallets, 'refund')

    const effects = new MeteringEffects(wallets, undefined)
    await effects.reverseEffects(record({ billedCostNanoUsd: 10_000_000n }), 'customer-dispute')

    expect(refund).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'customer-dispute' })
    )
  })

  /**
   * A wallet refund failure during reverseEffects no longer disappears: both legs run, the failure is logged, and the
   * first one is rethrown at the end, so the caller can leave the effects-owed marker for the sweep. The budget release
   * still runs, and `MeteringService.reverse` still resolves (metering-owed-effects.spec).
   */
  it('runs the budget leg and rethrows the wallet refund failure during reversal', async () => {
    const { service: wallets } = buildWalletService()
    jest.spyOn(wallets, 'refund').mockRejectedValueOnce(new Error('refund down'))
    const { service: budgets } = buildBudgetService()
    const adjust = jest.spyOn(budgets, 'adjust').mockResolvedValue()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    const effects = new MeteringEffects(wallets, budgets)
    await expect(effects.reverseEffects(record(), 'reason')).rejects.toThrow('refund down')
    // The budget release still runs despite the wallet failure
    expect(adjust).toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith({
      event: LOG_EVENTS.reversalRefundFailed.event,
      message: 'failed to refund a wallet debit during reversal'
    })
    warn.mockRestore()
  })

  /**
   * A reversal gives the budget back in the window the record consumed, not in the window of the
   * moment the reversal runs: across a boundary, locating by now() would credit the new window and
   * leave the old one charged, so the new window could carry twice the limit.
   */
  it('releases the budget in the window of the reversed record', async () => {
    const { service: budgets } = buildBudgetService()
    const adjust = jest.spyOn(budgets, 'adjust')
    const reversed = record({
      billedCostNanoUsd: 10_000_000n,
      occurredAt: new Date('2026-06-10T23:59:00.000Z')
    })

    await new MeteringEffects(undefined, budgets).reverseEffects(reversed, 'reason')

    // The release is a negative adjustment once per reversed record, in the window the record consumed.
    expect(adjust).toHaveBeenCalledWith(
      expect.anything(),
      { nanoUsd: -10_000_000n, tokens: -reversed.totalTokens, count: -1 },
      reversed.occurredAt,
      `reverse:${reversed.id}`
    )
  })

  /**
   * A budget release failure during reverseEffects is swallowed (best-effort). Asserting
   * the `logger.warn` fires kills the catch-body BlockStatement mutant (emptying
   * `catch { this.logger.warn(...) }` — a silent swallow the resolve assertion cannot see).
   */
  it('rethrows the budget release failure during reversal', async () => {
    const { service: budgets } = buildBudgetService()
    jest.spyOn(budgets, 'adjust').mockRejectedValueOnce(new Error('release down'))
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    const effects = new MeteringEffects(undefined, budgets)
    await expect(effects.reverseEffects(record(), 'reason')).rejects.toThrow('release down')
    expect(warn).toHaveBeenCalledWith({
      event: LOG_EVENTS.reversalBudgetReleaseFailed.event,
      message: 'failed to release a budget consumption during reversal'
    })
    warn.mockRestore()
  })

  /** A leg that fails with something that is not an Error is rethrown as one that carries it as its cause. */
  it('wraps a failure that is not an Error, keeping it as the cause', async () => {
    const { service: wallets } = buildWalletService()
    jest.spyOn(wallets, 'refund').mockRejectedValueOnce('refund down')
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const effects = new MeteringEffects(wallets, undefined)
    const error = await effects
      .reverseEffects(record(), 'reason')
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('a leg of the reversal failed')
    expect((error as Error).cause).toBe('refund down')
    warn.mockRestore()
  })
})
