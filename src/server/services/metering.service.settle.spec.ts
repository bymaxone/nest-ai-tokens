/**
 * @fileoverview The settlement edges: streaming capture, telemetry, the content sidecar, the money invariant and the budget window boundary.
 * @layer server
 */

import fc from 'fast-check'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import type { ResolvedAiTokensOptions } from '../config'
import type { IContentStore, ITelemetrySink, ITokenizer } from '../interfaces'
import { providerPresets } from '../config/provider-presets'
import { StreamUsageCollector } from '../streaming/stream-usage-collector'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'
import { defined } from '../../../test/fakes/defined'
import { codeOf, context, normalized, ESTIMATE_A } from '../../../test/fakes/metering-data'
import {
  type Built,
  build,
  seedGpt5,
  grant,
  upsertBudget
} from '../../../test/fakes/metering-harness'

describe('MeteringService additional edges', () => {
  /** A release that loses the void race (transition null) is a silent no-op. */
  it('no-ops a release that lost the void race', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    jest.spyOn(built.ledgerStore, 'transition').mockResolvedValueOnce(null)
    await built.service.release(hold, context(), 'raced')
    expect(built.events.holdReleased).not.toHaveBeenCalled()
  })

  /** meter without an estimate forwards the context preset to record. */
  it('forwards the preset on the post-hoc meter path', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const { usage } = await built.service.meter(
      () =>
        Promise.resolve({ model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } }),
      context({ preset: providerPresets.openaiChat }),
      (r) => r
    )
    expect(usage.enforced).toBe(true)
    expect(usage.inputTokens).toBe(1000)
  })

  /** Reverse tolerates the original vanishing after the compensating record is written. */
  it('reverses using the compensating record when the original vanishes', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({ usage: normalized(), context: context() })
    const original = await built.ledgerStore.findById(record.id)
    jest
      .spyOn(built.ledgerStore, 'findById')
      .mockResolvedValueOnce(original)
      // The annotation reads the record once more, to check it is not a compensating one.
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(null)
    const compensating = await built.service.reverse(record.id, 'gone')
    expect(built.events.usageReversed).toHaveBeenCalledWith(compensating, compensating.id, 'gone')
  })

  /** A record-only setup with no holds option still holds, releases, and rejects a stale capture. */
  it('uses the default hold TTL when no holds option is configured', async () => {
    const ledgerStore = new InMemoryLedgerStore()
    const pricingStore = new InMemoryPricingStore()
    await seedGpt5(pricingStore)
    const options = {
      ratingMode: 'rate-table',
      markup: 1,
      ledger: { hashChain: false },
      pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
    } as ResolvedAiTokensOptions
    const service = new MeteringService(
      new LedgerService(ledgerStore, options),
      new PricingService(options, pricingStore),
      new MarkupResolver(options),
      options
    )
    const hold = await service.hold(context(), ESTIMATE_A)
    expect(hold.expiresAt.getTime()).toBeGreaterThan(Date.now())
    await service.release(hold, context(), 'x')
    const error = await service.capture(hold, context(), normalized()).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_HOLD_ALREADY_SETTLED')
  })

  /** A 'key' payer scope skips the wallet leg but still reserves the budget. */
  it('skips the wallet for a key-scope hold', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context({ scope: { type: 'key', id: 'k1' } }), ESTIMATE_A)
    expect(hold.estimatedCostNanoUsd).toBe(6_250_000n)
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'key', id: 'k1' }))[0]
    expect(budget?.spent.count).toBe(1)
  })

  /** A $0 hold (variant C amount 0) never touches the wallet on reserve or release. */
  it('never debits the wallet for a $0 hold', async () => {
    const built = build({ wallets: true })
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context({ preset: providerPresets.openaiChat }), {
      amountNanoUsd: 0n
    })
    await built.service.release(hold, context(), 'x')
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

  /** getStatus treats a soft (allow) budget as never hard-blocking. */
  it('does not block on a soft budget', async () => {
    const built = build({ budgets: true })
    await upsertBudget(built, { policy: 'allow', limitCount: 1 })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.hasAccess).toBe(true)
  })

  /** getStatus blocks on a cost-exhausted hard budget. */
  it('blocks on a cost-exhausted hard budget', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 6_250_000n })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.blockedBy).toBe('budget')
  })

  /** getStatus blocks on a token-exhausted hard budget. */
  it('blocks on a token-exhausted hard budget', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitTokens: 1500 })
    await built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.blockedBy).toBe('budget')
  })

  /** getStatus floors a below-overdraft wallet remainder at zero. */
  it('floors an over-drafted wallet remainder at zero', async () => {
    const built = build({ wallets: true, overdraft: 1_000_000n })
    await grant(built, 1_000n)
    built.walletStore.forceBalance(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      -5_000_000n
    )
    const status = await built.service.getStatus('tenant-1', { type: 'user', id: 'u1' })
    expect(status.wallet?.overdraftRemainingNanoUsd).toBe(0n)
  })

  /** compensateHold with wallets-only unwinds the wallet debit. */
  it('compensates a wallet-only hold on a failed insert', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('insert down'))
    await expect(built.service.hold(context(), ESTIMATE_A)).rejects.toThrow('insert down')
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

  /** Reversing a wallet-only enforced record refunds without a budget release. */
  it('reverses a wallet-only enforced record', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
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
  })

  /** Post-hoc enforcement rolls the budget back when the wallet debit fails. */
  it('rolls the budget back on a post-hoc wallet shortfall', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n, limitTokens: 100_000, limitCount: 100 })
    const error = await built.service
      .record({ usage: normalized(), context: context({ enforce: true }) })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent.nanoUsd).toBe(0n)
  })

  /** A budget-only capture adjusts the window with no wallet leg. */
  it('captures with budgets only', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(
      hold,
      context(),
      normalized({ inputTokens: 500, outputTokens: 250 })
    )
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent.nanoUsd).toBe(3_125_000n)
  })

  /** A wallet-only hold whose debit fails rethrows without a budget release. */
  it('rethrows a wallet-only hold shortfall', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000n)
    const error = await built.service.hold(context(), ESTIMATE_A).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
  })

  /** A budget-only hold whose insert fails releases the budget with no wallet leg. */
  it('compensates a budget-only hold on a failed insert', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('insert down'))
    await expect(built.service.hold(context(), ESTIMATE_A)).rejects.toThrow('insert down')
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent.nanoUsd).toBe(0n)
  })

  /** Capturing an isSystemCost hold settles the ledger without any wallet/budget move. */
  it('captures an isSystemCost hold without money movement', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built)
    const hold = await built.service.hold(context({ isSystemCost: true }), ESTIMATE_A)
    const record = await built.service.capture(hold, context(), normalized())
    expect(record.isSystemCost).toBe(true)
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

  /** Reversing a budget-only enforced record releases the budget with no wallet leg. */
  it('reverses a budget-only enforced record', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitTokens: 100_000, limitCount: 100 })
    const record = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true })
    })
    await built.service.reverse(record.id, 'refund')
    const budget = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]
    expect(budget?.spent).toEqual({ nanoUsd: 0n, tokens: 0, count: 0 })
  })

  /** A wallet-only capture below the estimate refunds without a budget adjust. */
  it('captures below the estimate with wallets only', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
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
  })
})

describe('MeteringService.capture — streaming collector', () => {
  const wordTokenizer: ITokenizer = {
    countTokens: ({ text }): number => (text.trim() === '' ? 0 : text.trim().split(/\s+/).length)
  }

  /** An aborted stream settles via the tokenizer, taking input tokens from the hold estimate. */
  it('captures an aborted stream using the hold estimate for input', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat }),
      ESTIMATE_A
    )
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-5',
      tokenizer: wordTokenizer
    })
    collector.push({ choices: [{ delta: { content: 'one two three' } }] })
    const record = await built.service.capture(
      hold,
      context(),
      collector,
      providerPresets.openaiChat
    )
    expect(record.status).toBe('posted')
    expect(record.inputTokens).toBe(1500) // hold.estimatedTokens (variant A total) — the §5.6 input fallback
    expect(record.outputTokens).toBe(3)
  })

  /** A stream with provider-final usage settles on the reported actuals. */
  it('captures a stream with provider-final usage', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat }),
      ESTIMATE_A
    )
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-5',
      preset: providerPresets.openaiChat
    })
    collector.push({
      model: 'gpt-5',
      choices: [],
      usage: { prompt_tokens: 800, completion_tokens: 400 }
    })
    const record = await built.service.capture(hold, context(), collector)
    expect(record.inputTokens).toBe(800)
    expect(record.outputTokens).toBe(400)
  })

  /**
   * A provider-final stream carrying a NEGATIVE count is clamped before settlement.
   * The collector path must sanitize just as the non-stream path does — returning the
   * collector's final raw let a negative reach the signed wallet/budget leg and credit
   * it. Pins the `normalizeCaptureUsage` wrap on the streaming branch.
   */
  it('refuses a negative provider-final count on the streaming path, which would credit the wallet', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat }),
      ESTIMATE_A
    )
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-5',
      preset: providerPresets.openaiChat
    })
    collector.push({
      model: 'gpt-5',
      choices: [],
      usage: { prompt_tokens: 800, completion_tokens: -400 }
    })
    await expect(built.service.capture(hold, context(), collector)).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_USAGE_MALFORMED' } }
    })
  })

  /** A NON-fallback stream that reports zero prompt tokens keeps input at 0 — the estimate fallback must NOT trigger. */
  it('keeps zero input tokens when a non-fallback stream reports zero prompt tokens', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat }),
      ESTIMATE_A
    ) // estimatedTokens 1500
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-5',
      preset: providerPresets.openaiChat
    })
    collector.push({
      model: 'gpt-5',
      choices: [],
      usage: { prompt_tokens: 0, completion_tokens: 400 }
    })
    const record = await built.service.capture(hold, context(), collector)
    // usedFallback is false, so `usedFallback && inputTokens === 0` is false. The LogicalOperator (&& → ||) and the
    // `usedFallback` → true (CE) mutations would flip the guard and overwrite input with the 1500-token estimate.
    expect(record.inputTokens).toBe(0)
    expect(record.outputTokens).toBe(400)
  })

  /** A fallback stream that DID count prompt tokens keeps that count — the estimate must not override a non-zero input. */
  it('keeps the fallback prompt-token count over the hold estimate when input tokens are non-zero', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(
      context({ preset: providerPresets.openaiChat }),
      ESTIMATE_A
    ) // estimatedTokens 1500
    const collector = new StreamUsageCollector({
      provider: 'openai',
      model: 'gpt-5',
      tokenizer: wordTokenizer
    })
    collector.setPromptTokens(700)
    collector.push({ choices: [{ delta: { content: 'one two three' } }] })
    const record = await built.service.capture(
      hold,
      context(),
      collector,
      providerPresets.openaiChat
    )
    // usedFallback is true but finalized.inputTokens is 700 (≠ 0), so the guard stays false. The `inputTokens === 0`
    // → true (CE) mutation would overwrite the real 700 count with the 1500-token estimate.
    expect(record.inputTokens).toBe(700)
    expect(record.outputTokens).toBe(3)
  })
})

describe('MeteringService telemetry (§14.1)', () => {
  /** record() emits gen_ai.* usage through the sink. */
  it('records usage telemetry on record()', async () => {
    const sink: ITelemetrySink = { recordUsage: jest.fn(), recordDuration: jest.fn() }
    const built = build({ telemetry: sink })
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({ usage: normalized(), context: context() })
    expect(Reflect.get(sink, 'recordUsage')).toHaveBeenCalledWith(
      expect.objectContaining({
        'gen_ai.provider.name': 'openai',
        'gen_ai.usage.input_tokens': 1000
      }),
      record
    )
  })

  /** capture() emits usage telemetry for the settled record. */
  it('records usage telemetry on capture()', async () => {
    const sink: ITelemetrySink = { recordUsage: jest.fn() }
    const built = build({ telemetry: sink, wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(hold, context(), normalized())
    expect(Reflect.get(sink, 'recordUsage')).toHaveBeenCalledTimes(1)
  })

  /** meter() records the operation duration when the sink supports it. */
  it('records duration on meter()', async () => {
    const sink: ITelemetrySink = { recordUsage: jest.fn(), recordDuration: jest.fn() }
    const built = build({ telemetry: sink, wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await built.service.meter(
      () => Promise.resolve({ usage: normalized() }),
      context(),
      (r) => r.usage,
      ESTIMATE_A
    )
    expect(Reflect.get(sink, 'recordDuration')).toHaveBeenCalledWith(
      expect.objectContaining({ 'gen_ai.operation.name': 'chat' }),
      expect.any(Number)
    )
    // duration = now() - startedAt: the real clock gives a small positive value (~1ms).
    // The ArithmeticOperator mutation (now() + startedAt) would produce ≈ 3.5×10¹² — far above 1000.
    const [[, duration]] = (sink.recordDuration as jest.Mock<unknown[], unknown[]>).mock.calls as [
      [unknown, number]
    ]
    expect(duration).toBeGreaterThanOrEqual(0)
    expect(duration).toBeLessThan(1_000)
  })

  /** meter() without an estimate still records duration. */
  it('records duration on the post-hoc meter path', async () => {
    const sink: ITelemetrySink = { recordUsage: jest.fn(), recordDuration: jest.fn() }
    const built = build({ telemetry: sink, wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await built.service.meter(
      () => Promise.resolve({ usage: normalized() }),
      context(),
      (r) => r.usage
    )
    // The ArithmeticOperator mutation (now() + startedAt) would produce ≈ 3.5×10¹² — far above 1000.
    const [[, duration]] = (sink.recordDuration as jest.Mock<unknown[], unknown[]>).mock.calls as [
      [unknown, number]
    ]
    expect(duration).toBeGreaterThanOrEqual(0)
    expect(duration).toBeLessThan(1_000)
  })
})

describe('MeteringService content sidecar (§14.2)', () => {
  /** With content configured, record() forwards masked text to the sidecar and the ledger stays text-free. */
  it('captures record content into the sidecar', async () => {
    const puts: { role: string; text: string }[] = []
    const store: IContentStore = {
      put: (i) => (puts.push({ role: i.role, text: i.text }), Promise.resolve()),
      purge: () => Promise.resolve(0)
    }
    const built = build({ content: store })
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: normalized(),
      context: context(),
      content: { prompt: 'question', completion: 'answer' }
    })
    expect(puts).toEqual([
      { role: 'prompt', text: 'question' },
      { role: 'completion', text: 'answer' }
    ])
    expect(
      JSON.stringify(record, (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))
    ).not.toContain('question')
  })

  /** With the sidecar disabled, content is silently dropped and the ledger stays text-free. */
  it('drops content when the sidecar is disabled', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: normalized(),
      context: context(),
      content: { prompt: 'secret' }
    })
    expect(record.status).toBe('posted')
    expect(
      JSON.stringify(record, (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))
    ).not.toContain('secret')
  })

  /** capture() forwards content to the sidecar. */
  it('captures capture content into the sidecar', async () => {
    const puts: string[] = []
    const store: IContentStore = {
      put: (i) => (puts.push(i.role), Promise.resolve()),
      purge: () => Promise.resolve(0)
    }
    const built = build({ content: store, wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    const hold = await built.service.hold(context(), ESTIMATE_A)
    await built.service.capture(hold, context(), normalized(), undefined, {
      completion: 'streamed reply'
    })
    expect(puts).toEqual(['completion'])
  })
})

describe('MeteringService hold→capture money invariant', () => {
  /** For any estimate/actual, the final wallet balance and budget window equal the ACTUAL cost. */
  it('settles wallet and budget to the exact actual across random estimate/actual pairs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        async (estimate, actual) => {
          const built = build({ wallets: true, budgets: true, ratingMode: 'provider-reported' })
          await grant(built, 1_000_000_000n)
          await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
          const hold = await built.service.hold(context({ preset: providerPresets.openrouter }), {
            amountNanoUsd: estimate
          })
          const usage = normalized({
            provider: 'openrouter',
            inputTokens: 0,
            outputTokens: 0,
            providerReportedCostNanoUsd: actual
          })
          await built.service.capture(hold, context(), usage, providerPresets.openrouter)
          const balance = (
            await defined(built.wallets).getBalance({
              tenantId: 'tenant-1',
              ownerType: 'user',
              ownerId: 'u1'
            })
          ).nanoUsd
          const window = (
            await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
          )[0]
          expect(balance).toBe(1_000_000_000n - actual)
          expect(window?.spent.nanoUsd).toBe(actual)
        }
      ),
      { numRuns: 40 }
    )
  })
})

describe('MeteringService hold settlement across a budget window boundary (§10.7)', () => {
  const DAY_ONE = new Date('2026-06-10T23:59:00.000Z')
  const DAY_TWO = new Date('2026-06-11T00:10:00.000Z')
  const WINDOW_ONE = new Date('2026-06-10T00:00:00.000Z')
  const WINDOW_TWO = new Date('2026-06-11T00:00:00.000Z')
  /** The billed cost of ESTIMATE_A on the seeded gpt-5 price. */
  const RESERVED = 6_250_000n

  /** A shared mutable clock, a seeded price, a 'block' day budget with room for exactly one hold. */
  async function boundaryFixture(): Promise<{
    built: Built
    clock: { at: Date }
    budgetId: string
  }> {
    const clock = { at: DAY_ONE }
    const built = build({ budgets: true, clock: () => clock.at })
    await seedGpt5(built.pricingStore)
    const budget = await upsertBudget(built, { window: 'day', limitNanoUsd: RESERVED })
    return { built, clock, budgetId: budget.id }
  }

  /** The nano-USD spent in a window, 0 when it has no row. */
  async function spentIn(built: Built, budgetId: string, windowStart: Date): Promise<bigint> {
    return (await built.budgetStore.getWindow(budgetId, windowStart))?.spentNanoUsd ?? 0n
  }

  /** A hold released after the boundary returns its reservation to the window it was taken in, and the next window stays full. */
  it('releases the window the hold consumed, not the current one', async () => {
    const { built, clock, budgetId } = await boundaryFixture()
    const hold = await built.service.hold(context(), ESTIMATE_A)
    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(RESERVED)

    clock.at = DAY_TWO
    await defined(built.budgets).consume(context(), { nanoUsd: RESERVED, tokens: 0, count: 0 })
    await built.service.release(hold, context(), 'client gave up')

    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(0n)
    expect(await spentIn(built, budgetId, WINDOW_TWO)).toBe(RESERVED)
    const next = await built.service.hold(context(), ESTIMATE_A).catch((e: unknown) => e)
    expect(codeOf(next)).toBe('AI_TOKENS_BUDGET_EXCEEDED')
  })

  /** A capture that settles below the estimate after the boundary credits the window the hold consumed. */
  it('settles a capture against the window the hold consumed', async () => {
    const { built, clock, budgetId } = await boundaryFixture()
    const hold = await built.service.hold(context(), ESTIMATE_A)

    clock.at = DAY_TWO
    await defined(built.budgets).consume(context(), { nanoUsd: RESERVED, tokens: 0, count: 0 })
    await built.service.capture(hold, context(), normalized({ inputTokens: 0, outputTokens: 0 }))

    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(0n)
    expect(await spentIn(built, budgetId, WINDOW_TWO)).toBe(RESERVED)
  })

  /** A back-dated enforced record is charged to its own window, and its reversal gives that same window back. */
  it('charges a back-dated enforced record to its window and nets it to zero on reversal', async () => {
    const { built, clock, budgetId } = await boundaryFixture()
    clock.at = DAY_TWO

    const recorded = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true }),
      occurredAt: DAY_ONE
    })
    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(RESERVED)
    expect(await spentIn(built, budgetId, WINDOW_TWO)).toBe(0n)

    await built.service.reverse(recorded.id, 'back-dated reversal')
    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(0n)
    expect(await spentIn(built, budgetId, WINDOW_TWO)).toBe(0n)
  })

  /** Control: the same flow inside one window releases that window. */
  it('releases the current window when no boundary was crossed', async () => {
    const { built, clock, budgetId } = await boundaryFixture()
    const hold = await built.service.hold(context(), ESTIMATE_A)
    clock.at = new Date('2026-06-10T23:59:30.000Z')

    await built.service.release(hold, context(), 'client gave up')

    expect(await spentIn(built, budgetId, WINDOW_ONE)).toBe(0n)
  })
})
