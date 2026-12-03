/**
 * @fileoverview `hold`, `capture` and `release`: the reservation, its settlement with actuals and its release.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import type { Hold } from '../interfaces'
import { LOG_EVENTS } from '../utils/log-events'
import { providerPresets } from '../config/provider-presets'
import { defined } from '../../../test/fakes/defined'
import { codeOf, context, normalized, ESTIMATE_A } from '../../../test/fakes/metering-data'
import { build, seedGpt5, grant, upsertBudget } from '../../../test/fakes/metering-harness'

describe('MeteringService.hold', () => {
  /** Variant A rates against the estimate's model and reserves wallet + budget. */
  it('reserves wallet and budget for a { provider, model } estimate', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    expect(hold.estimatedCostNanoUsd).toBe(6_250_000n)
    expect(hold.estimatedTokens).toBe(1500)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(93_750_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 6_250_000n, tokens: 1500, count: 1 })
    const pending = built.ledgerStore.all()[0]
    expect(pending?.status).toBe('pending')
    expect(pending?.enforced).toBe(true)
    // A pending hold row is always USD and never price-missing — kills the currency StringLiteral and the priceMissing BooleanLiteral mutations in appendPending.
    expect(pending?.currency).toBe('USD')
    expect(pending?.priceMissing).toBe(false)
  })

  /** Variant B ({ tokens }) requires a preset and rates against baseModel's input rate. */
  it('rates a { tokens } estimate at the preset model input rate', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat, baseModel: 'gpt-5' }),
      { tokens: 2000 }
    )
    expect(hold.estimatedTokens).toBe(2000)
    expect(hold.estimatedCostNanoUsd).toBe(2_500_000n)
  })

  /** Variant B without a preset is INVALID_CONFIG. */
  it('rejects a { tokens } estimate without a preset', async () => {
    const error = await build()
      .service.hold(context(), { tokens: 100 })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** Variant B without a baseModel reserves quota only ($0 cost estimate). */
  it('reserves quota only for a { tokens } estimate without a baseModel', async () => {
    const built = build({ budgets: true })
    await upsertBudget(built, { limitTokens: 100_000 })
    const hold = await built.service.hold(context({ preset: providerPresets.openaiChat }), {
      tokens: 500
    })
    expect(hold.estimatedCostNanoUsd).toBe(0n)
    expect(hold.estimatedTokens).toBe(500)
  })

  /** Variant C ({ amountNanoUsd }) is pre-rated raw and marked up. */
  it('marks up a pre-rated { amountNanoUsd } estimate', async () => {
    const built = build({ markup: 2, wallets: true })
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context({ preset: providerPresets.openaiChat }), {
      amountNanoUsd: 4_000_000n
    })
    expect(hold.estimatedCostNanoUsd).toBe(8_000_000n)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(92_000_000n)
  })

  /** A JSON round-trip of a Hold preserves capture-ability. */
  it('produces a plain, JSON-serializable Hold', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const roundTripped = JSON.parse(
      JSON.stringify({ ...hold, estimatedCostNanoUsd: hold.estimatedCostNanoUsd.toString() })
    ) as Record<string, unknown>
    expect(roundTripped.id).toBe(hold.id)
    const captured = await built.service.capture({ ...hold }, context(), normalized())
    expect(captured.status).toBe('posted')
  })

  /** An isSystemCost hold skips wallet/budget/counter entirely. */
  it('skips wallet/budget for an isSystemCost hold', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built)
    const hold = await built.service.hold(
      context({ isSystemCost: true, systemCostCategory: 'retry' }),
      ESTIMATE_A
    )
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    const pending = await built.ledgerStore.findById(hold.id)
    expect(pending?.enforced).toBe(false)
    expect(pending?.systemCostCategory).toBe('retry')
    await built.service.release(hold, context(), 'system release')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
  })

  /** An isSystemCost hold whose pending insert fails skips compensation and rethrows. */
  it('does not compensate an isSystemCost hold on a failed insert', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('insert down'))
    await expect(built.service.hold(context({ isSystemCost: true }), ESTIMATE_A)).rejects.toThrow(
      'insert down'
    )
    // isSystemCost never reserved, so it must not compensate. The `if (!isSystemCost)` guard → true (CE) would
    // wrongly refund the wallet, inflating the balance above the granted amount.
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
  })

  /** A wallet shortfall compensates the budget consumption and throws. */
  it('compensates the budget when the wallet debit fails', async () => {
    const built = build({ wallets: true, budgets: true, overdraft: 0n })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n })
    const error = await built.service.hold(context(), ESTIMATE_A).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent.nanoUsd).toBe(0n)
  })

  /** A budget shortfall throws before any wallet debit. */
  it('throws a budget error without debiting the wallet on a quota shortfall', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100 })
    const error = await built.service.hold(context(), ESTIMATE_A).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_QUOTA_EXCEEDED')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
  })

  /** A repeated hold with the same idempotency key returns the same hold without re-reserving. */
  it('is idempotent on a repeated idempotency key', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const first = await built.service.hold(context({ idempotencyKey: 'h1' }), ESTIMATE_A)
    const second = await built.service.hold(context({ idempotencyKey: 'h1' }), ESTIMATE_A)
    expect(second.id).toBe(first.id)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(93_750_000n)
  })

  /** A pending-insert failure compensates the reservation. */
  it('compensates the reservation when the pending insert fails', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('store down'))
    await expect(built.service.hold(context(), ESTIMATE_A)).rejects.toThrow('store down')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent.nanoUsd).toBe(0n)
  })

  /** Two independent holds for one feature reserve separately. */
  it('composes two independent holds', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await built.service.hold(context(), ESTIMATE_A)
    await built.service.hold(context(), ESTIMATE_A)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(87_500_000n)
    expect(built.ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(2)
  })
})

describe('MeteringService.capture', () => {
  /** Capture equal to the estimate leaves the net reservation unchanged. */
  it('settles a capture equal to the estimate', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const record = await built.service.capture(hold, context(), normalized())
    expect(record.status).toBe('posted')
    expect(record.billedCostNanoUsd).toBe(6_250_000n)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(93_750_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 6_250_000n, tokens: 1500, count: 1 })
  })

  /** Capture below the estimate refunds the wallet and releases the budget delta. */
  it('refunds the wallet when actuals are below the estimate', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(
      hold,
      context(),
      normalized({ inputTokens: 500, outputTokens: 250 })
    )
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(96_875_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 3_125_000n, tokens: 750, count: 1 })
  })

  /** Capture above the estimate tops up the wallet debit and the budget window. */
  it('tops up when actuals exceed the estimate', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(
      hold,
      context(),
      normalized({ inputTokens: 2000, outputTokens: 1000 })
    )
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(87_500_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 12_500_000n, tokens: 3000, count: 1 })
  })

  /** Double capture returns the same posted record without doubling side effects. */
  it('is idempotent on a repeated capture', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const first = await built.service.capture(hold, context(), normalized())
    const second = await built.service.capture(hold, context(), normalized())
    expect(second.id).toBe(first.id)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(93_750_000n)
  })

  /** A repeat capture short-circuits at the status guard and NEVER reads the second usage (even malformed). */
  it('returns the settled record on a repeat capture without reading the second usage', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const first = await built.service.capture(hold, context(), normalized())
    // With the `status !== 'pending'` guard → false (CE), the repeat would fall through and throw on this malformed usage.
    const second = await built.service.capture(hold, context(), { not: 'usage' })
    expect(second.id).toBe(first.id)
    expect(second.status).toBe('posted')
  })

  /** Capture after release is a 409 conflict. */
  it('rejects capture after release with HOLD_ALREADY_SETTLED', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.release(hold, context(), 'abort')
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_ALREADY_SETTLED')
  })

  /** hold.expiresAt must be createdAt + ttlSeconds × 1000ms (not ÷ 1000ms) — kills ArithmeticOperator × vs ÷ mutation. */
  it('sets hold expiresAt to ttlSeconds × 1000 ms after creation — not ÷ 1000', async () => {
    const ttlSeconds = 60
    const built = build({ wallets: true, ttlSeconds })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const beforeMs = Date.now()
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const afterMs = Date.now()
    const expectedMin = beforeMs + ttlSeconds * 1_000
    const expectedMax = afterMs + ttlSeconds * 1_000
    // With * mutation: expiresAt ≈ now + 60000ms (≥ 59 s in the future)
    // With / mutation: expiresAt ≈ now + 0.06ms (far less than 59 s)
    expect(hold.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin)
    expect(hold.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax)
  })

  /** Capture of an expired-then-reclaimed hold is a 410. */
  it('rejects capture of an expired released hold with HOLD_EXPIRED', async () => {
    let clock = new Date(Date.now() + 3_600_000)
    const built = build({ wallets: true, ttlSeconds: 60, clock: () => clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    clock = new Date(clock.getTime() + 3_600_000)
    await built.service.release(hold, context(), 'expired')
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_EXPIRED')
  })

  /** A released hold captured WITHIN its TTL is a 409, not a 410 — pins ttlSeconds × 1000 (not ÷ 1000). */
  it('reports an unexpired released hold as already-settled, not expired', async () => {
    // Freeze the injected clock an hour ahead of real time so the wallet grant (whose effectiveAt is stamped from
    // the real clock) is always already-effective — otherwise the hold's conditionalDebit flakes under load.
    let clock = new Date(Date.now() + 3_600_000)
    const built = build({ wallets: true, ttlSeconds: 60, clock: () => clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const record = await built.ledgerStore.findById(hold.id)
    await built.service.release(hold, context(), 'abort')
    // Inject a clock 30 s past the record's real createdAt — inside the 60 s TTL. With `× 1000` the hold has NOT
    // expired (expiry = createdAt + 60_000 ms); a `÷ 1000` mutation collapses the TTL to ~0.06 ms → false expiry.
    clock = new Date(defined(record).createdAt.getTime() + 30_000)
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_ALREADY_SETTLED')
  })

  /** A reversed hold record is already-settled (409), never routed through the released-branch expiry check. */
  it('treats a reversed hold record as already-settled rather than expired', async () => {
    // Freeze the injected clock an hour ahead of real time so the wallet grant (whose effectiveAt is stamped from
    // the real clock) is always already-effective — otherwise the hold's conditionalDebit flakes under load.
    let clock = new Date(Date.now() + 3_600_000)
    const built = build({ wallets: true, ttlSeconds: 60, clock: () => clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(hold, context(), normalized())
    const record = await built.ledgerStore.findById(hold.id)
    await built.service.reverse(hold.id, 'refund') // posted → reversed
    // Move the injected clock far past the (real-clock) TTL. A 'released' record would read as expired here;
    // a 'reversed' one must NOT enter that branch. The `status === 'released'` → true (CE) mutation would
    // reclassify this as HOLD_EXPIRED.
    clock = new Date(defined(record).createdAt.getTime() + 3_600_000)
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_ALREADY_SETTLED')
  })

  /** A hold from another tenant captured under the caller's tenant is 404. */
  it('rejects a cross-tenant hold with HOLD_NOT_FOUND', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const error = await built.service
      .capture(hold, context({ tenantId: 'other' }), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_NOT_FOUND')
  })

  /** A missing hold id is 404. */
  it('rejects an unknown hold id with HOLD_NOT_FOUND', async () => {
    const built = build()
    const hold: Hold = {
      id: 'missing',
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      estimatedTokens: 0,
      estimatedCostNanoUsd: 0n,
      expiresAt: new Date()
    }
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_NOT_FOUND')
  })

  /** Malformed capture usage is 422. */
  it('rejects malformed capture usage', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const error = await built.service
      .capture(hold, context(), { not: 'usage' })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** Markup is re-resolved at capture against actuals; priceVersionId is set from occurredAt. */
  it('re-resolves markup at capture and sets priceVersionId', async () => {
    const built = build({ markup: 3, wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const record = await built.service.capture(
      hold,
      context(),
      normalized({ inputTokens: 1000, outputTokens: 500 })
    )
    expect(record.markupMultiplier).toBe(3)
    expect(record.billedCostNanoUsd).toBe(18_750_000n)
    expect(record.priceVersionId).not.toBeNull()
  })
})

describe('MeteringService.release', () => {
  /** Release restores wallet and budget in full and emits hold.released. */
  it('restores wallet and budget in full', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.release(hold, context(), 'user aborted')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 0n, tokens: 0, count: 0 })
    expect(built.events.holdReleased).toHaveBeenCalledWith(
      expect.objectContaining({ id: hold.id }),
      'user aborted',
      false
    )
  })

  /** Releasing twice restores only once. */
  it('restores only once when released twice', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.release(hold, context(), 'a')
    await built.service.release(hold, context(), 'b')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    expect(built.events.holdReleased).toHaveBeenCalledTimes(1)
  })

  /** Release after capture is a no-op warning and never bills. */
  it('is a no-op warning after capture', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(hold, context(), normalized())
    // The posted-hold branch fires a warn and returns; the `record.status === 'posted'` → false (CE)
    // mutation would skip that branch (no warn), so we assert the warn is emitted.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    await built.service.release(hold, context(), 'late')
    expect(warnSpy).toHaveBeenCalledWith({
      event: LOG_EVENTS.releaseCapturedHold.event,
      holdId: hold.id,
      message: 'release() called on an already-captured hold; ignoring (release never bills)'
    })
    warnSpy.mockRestore()
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(93_750_000n)
    expect(built.events.holdReleased).not.toHaveBeenCalled()
  })

  /** Release of a cross-tenant hold is 404. */
  it('rejects a cross-tenant hold', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const error = await built.service
      .release(hold, context({ scope: { type: 'user', id: 'other' } }), 'x')
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_NOT_FOUND')
  })

  /** A hold whose scope id matches but whose scope TYPE differs is a 404 — pins the scope-type comparison. */
  it('rejects a same-id different-type scope hold', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A) // scope { type: 'user', id: 'u1' }
    // Same id 'u1', different type 'key': sameScope must be false. The `a.type === b.type` → true (CE) mutation
    // would ignore the type mismatch and let the release proceed instead of throwing.
    const error = await built.service
      .release(hold, context({ scope: { type: 'key', id: 'u1' } }), 'x')
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_NOT_FOUND')
  })

  /** A repeat release of an already-released hold does NOT re-issue a ledger transition (the `!== 'pending'` guard returns early). */
  it('does not re-transition an already-released hold on a repeat release', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.release(hold, context(), 'first')
    const transitionSpy = jest.spyOn(built.ledgerStore, 'transition')
    // With the `record.status !== 'pending'` guard → false (CE), the second release would fall through and call
    // transition(pending → released) again on the already-released record.
    await built.service.release(hold, context(), 'second')
    expect(transitionSpy).not.toHaveBeenCalled()
  })
})
