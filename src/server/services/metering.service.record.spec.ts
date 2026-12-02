/**
 * @fileoverview `record` and `estimateCost`: the rating, the enforcement flags and the cost preview.
 * @layer server
 */

import type { AiTokensErrorResponse, NormalizedUsage } from '../../shared'
import type { ResolvedAiTokensOptions } from '../config'
import type { IMarkupPolicy } from '../interfaces'
import { providerPresets } from '../config/provider-presets'
import { AiTokensException } from '../errors'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'
import { defined } from '../../../test/fakes/defined'
import { codeOf, context, normalized } from '../../../test/fakes/metering-data'
import {
  build,
  seedGpt5,
  grant,
  upsertBudget,
  buildPolicyService
} from '../../../test/fakes/metering-harness'

/** A complete normalized usage with one required field removed, returned opaquely. */
function withoutField(field: keyof NormalizedUsage): unknown {
  return Object.fromEntries(Object.entries(normalized()).filter(([key]) => key !== field))
}

/** A complete normalized usage with one field replaced by a wrong-typed value. */
function withField(field: string, value: unknown): unknown {
  return { ...normalized(), [field]: value }
}

describe('MeteringService.record', () => {
  /** Raw usage + preset → a correct posted, observe-only record. */
  it('records raw usage via a preset with markup applied', async () => {
    const built = build({ markup: 4 })
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: { model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      preset: providerPresets.openaiChat,
      context: context({ idempotencyKey: 'k1' })
    })
    expect(record.status).toBe('posted')
    expect(record.enforced).toBe(false)
    expect(record.rawCostNanoUsd).toBe(6_250_000n)
    expect(record.billedCostNanoUsd).toBe(25_000_000n)
    expect(built.events.usageRecorded).toHaveBeenCalledWith(record)
  })

  /** An already-normalized usage is accepted with no preset; the currency, priceMissing flag, and no-op price-missing hook are pinned. */
  it('accepts an already-normalized usage without a preset', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: normalized({ serviceTier: 'standard' }),
      context: context()
    })
    expect(record.rawCostNanoUsd).toBe(6_250_000n)
    // A posted record always carries USD (kills the currency StringLiteral mutation).
    expect(record.currency).toBe('USD')
    // A found rate-table price sets priceMissing false (kills the BooleanLiteral mutation on the rate-table branch)...
    expect(record.priceMissing).toBe(false)
    // ...and MUST NOT fire the price-missing hook (kills the `if (rating.priceMissing)` → true ConditionalExpression mutation).
    expect(built.events.priceMissing).not.toHaveBeenCalled()
  })

  /** Un-normalizable input is rejected as UNKNOWN_PROVIDER. */
  it.each([
    null,
    'nope',
    { prompt_tokens: 1 },
    { provider: 'x' },
    { provider: 'x', inputTokens: 1 }
  ])('rejects un-normalizable input %p as UNKNOWN_PROVIDER', async (usage) => {
    const error = await build()
      .service.record({ usage, context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_UNKNOWN_PROVIDER')
  })

  /** An object missing any required NormalizedUsage field is not accepted as normalized. */
  it.each([
    ['provider', withoutField('provider')],
    ['model', withoutField('model')],
    ['operation', withoutField('operation')],
    ['inputTokens', withoutField('inputTokens')],
    ['imageOutTokens', withoutField('imageOutTokens')]
  ])('rejects a normalized usage missing %s', async (_field, usage) => {
    const error = await build()
      .service.record({ usage, context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_UNKNOWN_PROVIDER')
  })

  /** An object mistyping a required field is rejected. */
  it.each([
    ['operation not in the catalog', withField('operation', 'not-an-operation')],
    ['inputTokens not a number', withField('inputTokens', '1000')],
    ['outputTokens NaN', withField('outputTokens', Number.NaN)],
    ['cacheReadTokens Infinity', withField('cacheReadTokens', Number.POSITIVE_INFINITY)]
  ])('rejects a normalized usage with %s', async (_case, usage) => {
    const error = await build()
      .service.record({ usage, context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_UNKNOWN_PROVIDER')
  })

  /** When no tags are provided, the record's tags defaults to [] — kills ArrayDeclaration mutation. */
  it('defaults tags to an empty array when context has no tags', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({ usage: normalized(), context: context() }) // no tags
    expect(record.tags).toEqual([])
  })

  /** All attribution fields land on the record. */
  it('persists every attribution field', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: normalized(),
      context: context({
        beneficiary: { type: 'user', id: 'client-1' },
        requestedBy: 'actor-1',
        tags: ['team:research'],
        extraUnits: { web_search_requests: 2 },
        correlationId: 'corr-1',
        isSystemCost: true,
        systemCostCategory: 'retry'
      })
    })
    expect(record.beneficiary).toEqual({ type: 'user', id: 'client-1' })
    expect(record.requestedBy).toBe('actor-1')
    expect(record.tags).toEqual(['team:research'])
    expect(record.extraUnits).toEqual({ web_search_requests: 2 })
    expect(record.isSystemCost).toBe(true)
    expect(record.systemCostCategory).toBe('retry')
    // A supplied correlationId must land on the record — kills the EqualityOperator (!== → ===) and
    // ObjectLiteral ({...} → {}) mutations on the correlationId spread, both of which drop it when defined.
    expect(record.correlationId).toBe('corr-1')
  })

  /** A non-strict rate miss records zero cost + priceMissing + fires the hook. */
  it('records a price-missing row and fires the price-missing hook', async () => {
    const built = build({ strict: false })
    const record = await built.service.record({
      usage: normalized({ model: 'unseeded' }),
      context: context()
    })
    expect(record.priceMissing).toBe(true)
    expect(record.rawCostNanoUsd).toBe(0n)
    expect(built.events.priceMissing).toHaveBeenCalledWith(record)
  })

  /** Strict mode propagates PRICE_NOT_FOUND on a miss. */
  it('propagates PRICE_NOT_FOUND in strict mode', async () => {
    const error = await build({ strict: true })
      .service.record({ usage: normalized({ model: 'unseeded' }), context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_PRICE_NOT_FOUND')
  })

  /** Provider-reported mode uses the reported cost and applies markup. */
  it('rates in provider-reported mode with markup', async () => {
    const built = build({ markup: 4, ratingMode: 'provider-reported' })
    const record = await built.service.record({
      usage: normalized({ provider: 'openrouter', providerReportedCostNanoUsd: 5_000_000n }),
      context: context()
    })
    expect(record.rawCostNanoUsd).toBe(5_000_000n)
    expect(record.billedCostNanoUsd).toBe(20_000_000n)
    // Provider-reported rating is never price-missing — kills the BooleanLiteral mutation on that branch.
    expect(record.priceMissing).toBe(false)
    expect(built.events.priceMissing).not.toHaveBeenCalled()
  })

  /** A negative provider-reported cost, a negative token count and a negative tool unit count are refused with the malformed-usage error, and nothing is written: a negative one would credit the wallet and the budget. */
  it.each([
    [
      'a negative provider-reported cost',
      { provider: 'openrouter', providerReportedCostNanoUsd: -500_000_000n }
    ],
    ['a negative token count', { inputTokens: -990, outputTokens: 10 }],
    ['a negative tool unit count', { serverToolUse: { web_search: -3, code_run: 2 } }],
    ['a token count past the largest safe integer', { inputTokens: 2 ** 53 }]
  ])('refuses %s', async (_name, over) => {
    const built = build({ markup: 4, ratingMode: 'provider-reported' })
    const error = await built.service
      .record({ usage: normalized(over), context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
    expect(
      ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.details?.reason
    ).toBe(
      'every token and tool unit count of a usage must be a whole number from 0 to the largest safe integer, and a reported cost must not be negative'
    )
    expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
  })

  /** Provider-reported mode without a reported cost is malformed. */
  it('rejects provider-reported mode without a reported cost', async () => {
    const error = await build({ ratingMode: 'provider-reported' })
      .service.record({ usage: normalized(), context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** A context ratingMode overrides the module default. */
  it('lets the context override the rating mode', async () => {
    const record = await build({ markup: 2, ratingMode: 'rate-table' }).service.record({
      usage: normalized({ providerReportedCostNanoUsd: 3_000_000n }),
      context: context({ ratingMode: 'provider-reported' })
    })
    expect(record.billedCostNanoUsd).toBe(6_000_000n)
  })

  /** baseModel resolves the price and lands as requestedModel. */
  it('resolves the price via baseModel and records requestedModel', async () => {
    const built = build()
    await seedGpt5(built.pricingStore)
    const record = await built.service.record({
      usage: normalized({ model: 'my-deployment' }),
      context: context({ baseModel: 'gpt-5' })
    })
    expect(record.requestedModel).toBe('gpt-5')
    expect(record.rawCostNanoUsd).toBe(6_250_000n)
  })

  /** enforce: true without wallets/budgets is rejected. */
  it('rejects enforce: true without wallets/budgets', async () => {
    const error = await build()
      .service.record({ usage: normalized(), context: context({ enforce: true }) })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** enforce: true debits the wallet and consumes the budget after the ledger write. */
  it('enforces post-hoc: debits the wallet and consumes the budget', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built, { limitNanoUsd: 100_000_000n, limitTokens: 100_000, limitCount: 100 })
    const record = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true })
    })
    expect(record.enforced).toBe(true)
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
    expect(budget?.spent.count).toBe(1)
    expect(budget?.spent.nanoUsd).toBe(6_250_000n)
  })

  /** A refused post-hoc enforcement leaves no row: the row of an enforced record exists only when the call was enforced. */
  it('throws and keeps no record when post-hoc credit is insufficient', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000n)
    const error = await built.service
      .record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'ek' }) })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(await built.ledgerStore.findByIdempotencyKey('tenant-1', 'ek')).toBeNull()
  })

  /** isSystemCost enforce never touches the wallet or budget. */
  it('skips wallet/budget for an isSystemCost enforced record', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 100_000_000n)
    await upsertBudget(built)
    await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, isSystemCost: true })
    })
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

  /** A normalizer that throws a plain error becomes USAGE_MALFORMED. */
  it('wraps a plain normalizer failure as USAGE_MALFORMED', async () => {
    const normalizer = (): NormalizedUsage => {
      throw new Error('cannot read usage')
    }
    const error = await build()
      .service.record({ usage: {}, normalizer, context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** With no injected hooks, the default no-op hooks run for both events. */
  it('uses no-op event hooks by default', async () => {
    const built = build({ strict: false })
    await seedGpt5(built.pricingStore)
    const service = new MeteringService(
      new LedgerService(built.ledgerStore, {
        ratingMode: 'rate-table',
        markup: 1,
        ledger: { hashChain: false },
        pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
      } as ResolvedAiTokensOptions),
      new PricingService(
        {
          ratingMode: 'rate-table',
          markup: 1,
          pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
        } as ResolvedAiTokensOptions,
        built.pricingStore
      ),
      new MarkupResolver({ markup: 1 }),
      { ratingMode: 'rate-table' }
    )
    expect((await service.record({ usage: normalized(), context: context() })).status).toBe(
      'posted'
    )
    expect(
      (await service.record({ usage: normalized({ model: 'unseeded' }), context: context() }))
        .priceMissing
    ).toBe(true)
  })

  /** A normalizer that throws a typed error is rethrown unchanged. */
  it('rethrows a typed normalizer error', async () => {
    const normalizer = (): NormalizedUsage => {
      throw new AiTokensException('AI_TOKENS_STORE_ERROR')
    }
    const error = await build()
      .service.record({ usage: {}, normalizer, context: context() })
      .catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_STORE_ERROR')
  })
})

describe('MeteringService.estimateCost', () => {
  /** Estimates the raw and billed cost with zero side effects. */
  it('estimates raw and billed cost without side effects', async () => {
    const built = build({ markup: 4 })
    await seedGpt5(built.pricingStore)
    const estimate = await built.service.estimateCost({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500,
      scope: { type: 'user', id: 'u1' },
      feature: 'chat.reply'
    })
    expect(estimate.rawCostNanoUsd).toBe(6_250_000n)
    expect(estimate.billedCostNanoUsd).toBe(25_000_000n)
    expect(built.ledgerStore.all()).toHaveLength(0)
  })

  /** A non-strict rate miss estimates zero. */
  it('estimates zero on a non-strict rate miss', async () => {
    const estimate = await build({ strict: false }).service.estimateCost({
      provider: 'openai',
      model: 'unseeded',
      operation: 'chat',
      inputTokens: 10,
      maxOutputTokens: 10
    })
    expect(estimate.rawCostNanoUsd).toBe(0n)
  })

  /** With no scope, the neutral ESTIMATE_SCOPE carries an EMPTY id — a markup policy sees `''`, not a placeholder string. */
  it('resolves markup against the empty neutral scope id when no scope is given', async () => {
    const seen: string[] = []
    const policy: IMarkupPolicy = {
      resolve: (ctx): number => (seen.push(ctx.scope.id), ctx.scope.id === '' ? 2 : 5)
    }
    const { service, pricingStore } = buildPolicyService(policy)
    await seedGpt5(pricingStore)
    const estimate = await service.estimateCost({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500
    })
    // ESTIMATE_SCOPE.id === '' → policy multiplier 2 → 6_250_000 × 2. Mutating '' to any other literal → ×5.
    expect(seen).toContain('')
    expect(estimate.billedCostNanoUsd).toBe(12_500_000n)
  })

  /** A supplied feature reaches the markup policy on the estimate path; omitting the spread would drop it to undefined. */
  it('forwards a provided feature to the markup policy when estimating', async () => {
    const seen: (string | undefined)[] = []
    const policy: IMarkupPolicy = {
      resolve: (ctx): number => (seen.push(ctx.feature), ctx.feature === 'chat.reply' ? 2 : 5)
    }
    const { service, pricingStore } = buildPolicyService(policy)
    await seedGpt5(pricingStore)
    const estimate = await service.estimateCost({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500,
      scope: { type: 'user', id: 'u1' },
      feature: 'chat.reply'
    })
    // feature 'chat.reply' reaches the policy → ×2 → 12_500_000n. EqualityOperator (=== undefined) or ObjectLiteral ({}) → feature dropped → undefined → ×5.
    expect(seen).toContain('chat.reply')
    expect(estimate.billedCostNanoUsd).toBe(12_500_000n)
  })
})
