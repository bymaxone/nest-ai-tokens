/**
 * @fileoverview `meter`, `reverse` and `getStatus`, with the coverage edges and the estimate variants.
 * @layer server
 */

import type { NormalizedUsage } from '../../shared'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import type { ResolvedAiTokensOptions } from '../config'
import { providerPresets } from '../config/provider-presets'
import { AiTokensException } from '../errors'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'
import { defined } from '../../../test/fakes/defined'
import { codeOf, context, normalized, ESTIMATE_A } from '../../../test/fakes/metering-data'
import { build, seedGpt5, grant, upsertBudget } from '../../../test/fakes/metering-harness'

describe('MeteringService.meter', () => {
  /** The happy path returns the result and settled usage. */
  it('holds, runs, and captures', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const { result, usage } = await built.service.meter(
      () => Promise.resolve({ usage: normalized() }),
      context({ preset: providerPresets.openaiChat }),
      (r) => r.usage,
      ESTIMATE_A
    )
    expect(result.usage.provider).toBe('openai')
    expect(usage.status).toBe('posted')
  })

  /** A throwing function releases the hold and rethrows. */
  it('releases the hold when the function throws', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const boom = new Error('llm failed')
    await expect(
      built.service.meter(
        () => Promise.reject(boom),
        context(),
        (r: { usage: unknown }) => r.usage,
        ESTIMATE_A
      )
    ).rejects.toBe(boom)
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    // The release carries the fixed 'metered function threw' reason — kills the StringLiteral → "" mutation.
    expect(built.events.holdReleased).toHaveBeenCalledWith(
      expect.anything(),
      'metered function threw',
      false
    )
  })

  /** A capture failure releases the hold and rethrows (no stranded reservation). */
  it('releases the hold when capture fails', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const error = await built.service
      .meter(
        () => Promise.resolve({ not: 'usable' }),
        context(),
        (r) => r,
        ESTIMATE_A
      )
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
    expect(
      (
        await defined(built.wallets).getBalance({
          tenantId: 'tenant-1',
          ownerType: 'user',
          ownerId: 'u1'
        })
      ).nanoUsd
    ).toBe(100_000_000n)
    // The cleanup release carries the fixed 'capture failed' reason — kills the StringLiteral → "" mutation.
    expect(built.events.holdReleased).toHaveBeenCalledWith(
      expect.anything(),
      'capture failed',
      false
    )
  })

  /** A release failure during capture cleanup is swallowed; the original error propagates. */
  it('propagates the capture error even when the cleanup release fails', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    jest.spyOn(built.service, 'release').mockRejectedValue(new Error('release down'))
    const error = await built.service
      .meter(
        () => Promise.resolve({ not: 'usable' }),
        context(),
        (r) => r,
        ESTIMATE_A
      )
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** Without an estimate, meter runs record({ enforce: true }). */
  it('enforces post-hoc without an estimate', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const { usage } = await built.service.meter(
      () => Promise.resolve({ usage: normalized() }),
      context(),
      (r) => r.usage
    )
    expect(usage.enforced).toBe(true)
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
})

describe('MeteringService.reverse', () => {
  /** Reversing an enforced record restores wallet + all three budget dimensions. */
  it('restores wallet and budget for an enforced record', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const record = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true })
    })
    await built.service.reverse(record.id, 'refund')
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
    expect(built.events.usageReversed).toHaveBeenCalled()
    expect(built.events.audit).toHaveBeenCalledWith(
      'ai_tokens.usage.reversed',
      expect.objectContaining({ reason: 'refund' })
    )
  })

  /** Reversing a non-enforced record touches only the ledger. */
  it('reverses a non-enforced record without wallet effects', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const record = await built.service.record({ usage: normalized(), context: context() })
    const compensating = await built.service.reverse(record.id, 'admin')
    expect(compensating.billedCostNanoUsd).toBe(-6_250_000n)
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

  /** A second reverse of the same record is a conflict. */
  it('rejects a double reverse', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({ usage: normalized(), context: context() })
    await built.service.reverse(record.id, 'once')
    const error = await built.service.reverse(record.id, 'twice').catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
  })
})

describe('MeteringService.getStatus', () => {
  /** Reflects wallet + budgets with access granted. */
  it('reports wallet balance and budgets', async () => {
    const built = build({ wallets: true, budgets: true, overdraft: 5_000_000n })
    await grant(built, 50_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.hasAccess).toBe(true)
    expect(status.wallet?.balanceNanoUsd).toBe(50_000_000n)
    expect(status.wallet?.overdraftRemainingNanoUsd).toBe(5_000_000n)
    expect(status.budgets).toHaveLength(1)
  })

  /** A depleted wallet blocks access with blockedBy: 'wallet'. */
  it('blocks on an empty wallet', async () => {
    const built = build({ wallets: true })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.hasAccess).toBe(false)
    expect(status.blockedBy).toBe('wallet')
  })

  /** An exhausted hard budget blocks access with blockedBy: 'budget'. */
  it('blocks on an exhausted hard budget', async () => {
    const built = build({ wallets: true, budgets: true })
    await grant(built, 50_000_000n)
    await upsertBudget(built, { limitCount: 1 })
    await seedGpt5(built.pricingStore)
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.hasAccess).toBe(false)
    expect(status.blockedBy).toBe('budget')
  })

  /** The wallet section is absent when wallets are disabled. */
  it('omits the wallet section when wallets are disabled', async () => {
    const built = build({ budgets: true })
    await upsertBudget(built)
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.wallet).toBeUndefined()
    expect(status.hasAccess).toBe(true)
  })

  /** A 'key' scope reports budgets only (keys spend their owner's wallet). */
  it('omits the wallet section for a key scope', async () => {
    const built = build({ wallets: true })
    const status = await built.service.getStatus('tenant-1', { type: 'key', id: 'k1' })
    expect(status.wallet).toBeUndefined()
  })

  /** With remaining overdraft the wallet is not blocked — kills balance+overdraft vs balance-overdraft ArithOp mutation. */
  it('allows access when balance is zero but overdraft is available', async () => {
    const built = build({ wallets: true, overdraft: 5_000_000n })
    // Grant exactly what we spend so balance = 0 after debit, but overdraft = 5M still available.
    await grant(built, 10_000_000n)
    await defined(built.wallets).debit(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      {
        amountNanoUsd: 10_000_000n,
        idempotencyKey: 'spend-all',
        reason: 'deplete-grant'
      }
    )
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    // balance = 0, overdraftRemaining = 5M; balance + overdraftRemaining = 5M > 0 → not blocked.
    // With the - mutation: 0 - 5M = -5M <= 0 → wrongly blocked.
    expect(status.hasAccess).toBe(true)
    expect(status.wallet?.balanceNanoUsd).toBe(0n)
    expect(status.wallet?.overdraftRemainingNanoUsd).toBe(5_000_000n)
  })

  /** budgets.some (not .every) is used — blocks when ONE budget exhausted out of two. */
  it('blocks when at least one hard budget is exhausted even if another has headroom', async () => {
    const built = build({ wallets: true, budgets: true })
    await grant(built, 100_000_000n)
    await seedGpt5(built.pricingStore)
    // First budget: count limit 1 (will be exhausted after one record)
    await defined(built.budgets).upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitCount: 1
    })
    // Second budget: very high cost limit (still has headroom)
    await defined(built.budgets).upsertBudget({
      tenantId: 'tenant-1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      limitNanoUsd: 1_000_000_000_000n
    })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    // some(): true because first budget is exhausted; every() would be false (second still has headroom)
    expect(status.hasAccess).toBe(false)
    expect(status.blockedBy).toBe('budget')
  })

  /** An EXHAUSTED soft (allow) budget never hard-blocks — the `policy !== 'block'` early return must stand. */
  it('does not block on an exhausted soft budget', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { policy: 'allow', limitCount: 1 })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) }) // spent.count → 1 (== limit)
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    // Original: `policy !== 'block'` → return false (allow never hard-blocks). CE → false skips it and, seeing
    // spent.count 1 >= limit 1, would wrongly report a hard block.
    expect(status.hasAccess).toBe(true)
  })

  /** A block budget with TOKEN headroom is not hard-exhausted — pins the `spent.tokens >= limit.tokens` check. */
  it('does not hard-block a block budget that still has token headroom', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitTokens: 100_000 })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) }) // 1500 tokens ≪ 100_000
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    // Original: 1500 >= 100_000 is false → not exhausted. The token-clause → true (CE) would wrongly hard-block.
    expect(status.hasAccess).toBe(true)
  })

  /** A block budget with COUNT headroom is not hard-exhausted — pins the `spent.count >= limit.count` check. */
  it('does not hard-block a block budget that still has count headroom', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitCount: 100 })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) }) // count 1 ≪ 100
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    // Original: 1 >= 100 is false → not exhausted. The count-clause → true (CE) would wrongly hard-block.
    expect(status.hasAccess).toBe(true)
  })
})

describe('MeteringService coverage edges', () => {
  /** A preset normalizer that throws a plain error becomes USAGE_MALFORMED at capture. */
  it('wraps a throwing capture normalizer as USAGE_MALFORMED', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const preset = {
      provider: 'openai' as const,
      ratingMode: 'rate-table' as const,
      normalizer: (): NormalizedUsage => {
        throw new Error('boom')
      }
    }
    const error = await built.service.capture(hold, context(), {}, preset).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** A preset normalizer that throws a typed error is rethrown unchanged at capture. */
  it('rethrows a typed capture normalizer error', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const preset = {
      provider: 'openai' as const,
      ratingMode: 'rate-table' as const,
      normalizer: (): NormalizedUsage => {
        throw new AiTokensException('AI_TOKENS_STORE_ERROR')
      }
    }
    const error = await built.service.capture(hold, context(), {}, preset).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_STORE_ERROR')
  })

  /** A capture that loses the settle race (transition null) re-checks the reloaded record. */
  it('re-checks a hold that lost the settle race', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    jest.spyOn(built.ledgerStore, 'transition').mockResolvedValueOnce(null)
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_ALREADY_SETTLED')
  })

  /** A capture whose record vanishes mid-settle fails HOLD_NOT_FOUND. */
  it('fails HOLD_NOT_FOUND when the record vanishes mid-settle', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    const pending = await built.ledgerStore.findById(hold.id)
    jest.spyOn(built.ledgerStore, 'transition').mockResolvedValueOnce(null)
    jest
      .spyOn(built.ledgerStore, 'findById')
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(null)
    const error = await built.service
      .capture(hold, context(), normalized())
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_NOT_FOUND')
  })

  /** Rollback failures during hold compensation are logged, never masking the insert error. */
  it('logs rollback failures during hold compensation', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('insert down'))
    jest.spyOn(defined(built.wallets), 'refund').mockRejectedValueOnce(new Error('refund down'))
    jest.spyOn(defined(built.budgets), 'release').mockRejectedValueOnce(new Error('release down'))
    await expect(built.service.hold(context(), ESTIMATE_A)).rejects.toThrow('insert down')
  })

  /** Reversal store failures are logged; the reversal still completes. */
  it('logs partial store failures during reversal', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const record = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true })
    })
    jest.spyOn(defined(built.wallets), 'refund').mockRejectedValueOnce(new Error('refund down'))
    jest.spyOn(defined(built.budgets), 'release').mockRejectedValueOnce(new Error('release down'))
    const compensating = await built.service.reverse(record.id, 'refund')
    expect(compensating.reversesRecordId).toBe(record.id)
  })

  /** The default no-op hooks run for release and reverse. */
  it('uses no-op hooks for release and reverse', async () => {
    const ledgerStore = new InMemoryLedgerStore()
    const pricingStore = new InMemoryPricingStore()
    await seedGpt5(pricingStore)
    const options = {
      ratingMode: 'rate-table',
      markup: 1,
      ledger: { hashChain: false },
      pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
      holds: { ttlSeconds: 3_600, reaperIntervalSeconds: 300 }
    } as ResolvedAiTokensOptions
    const service = new MeteringService(
      new LedgerService(ledgerStore, options),
      new PricingService(options, pricingStore),
      new MarkupResolver(options),
      options
    )
    const hold = await service.hold(context(), ESTIMATE_A)
    await service.release(hold, context(), 'noop')
    const record = await service.record({ usage: normalized(), context: context() })
    const compensating = await service.reverse(record.id, 'noop')
    expect(compensating.reversesRecordId).toBe(record.id)
  })
})

describe('MeteringService estimate variants', () => {
  /** Variant A resolves the price via context.baseModel. */
  it('rates a { provider, model } estimate via baseModel', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const hold = await built.service.hold(context({ baseModel: 'gpt-5' }), {
      provider: 'openai',
      model: 'my-deploy',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500
    })
    expect(hold.estimatedCostNanoUsd).toBe(6_250_000n)
  })

  /** Variant A with an estimate serviceTier and a non-strict miss reserves $0. */
  it('reserves $0 for a { provider, model } estimate on a non-strict miss', async () => {
    const built = build({ strict: false })
    const hold = await built.service.hold(context(), {
      provider: 'openai',
      model: 'unseeded',
      operation: 'chat',
      serviceTier: 'flex',
      inputTokens: 10,
      maxOutputTokens: 10
    })
    expect(hold.estimatedCostNanoUsd).toBe(0n)
  })

  /** Variant C without a preset records a placeholder provider. */
  it('accepts a { amountNanoUsd } estimate without a preset', async () => {
    const built = build({ markup: 2 })
    const hold = await built.service.hold(context({ serviceTier: 'flex' }), {
      amountNanoUsd: 1_000n
    })
    expect(hold.estimatedCostNanoUsd).toBe(2_000n)
    expect((await built.ledgerStore.findById(hold.id))?.provider).toBe('unspecified')
  })

  /** Variant B with a baseModel but a non-strict price miss reserves $0. */
  it('reserves $0 for a { tokens } estimate on a non-strict baseModel miss', async () => {
    const built = build({ strict: false })
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat, baseModel: 'unseeded' }),
      { tokens: 100 }
    )
    expect(hold.estimatedCostNanoUsd).toBe(0n)
  })
})
