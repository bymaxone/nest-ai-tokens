/**
 * @fileoverview Pins how `record()` treats a second call with an idempotency key the ledger already
 * holds: the same request returns the stored record and does nothing else, a different request
 * conflicts, a key that belongs to a hold is not replayed, and a provider-reported cost is part of the request. A replay must not
 * move a budget, wallet, event, metric or content store a second time.
 * @layer server
 */
import type { AiTokensErrorResponse } from '../../shared'
import { providerPresets } from '../config/provider-presets'
import { AiTokensException } from '../errors'
import type { MeteringContext } from '../interfaces'
import type { MeteringService } from './index'
import { resolved } from '../../../test/fakes/settled'
import {
  CONTENT,
  CONTEXT,
  OCCURRED_AT,
  RAW,
  appendInputOf,
  boot,
  conflictCode,
  snapshot
} from '../../../test/fakes/metering-replay-fixtures'
import type { Booted } from '../../../test/fakes/metering-replay-fixtures'
import { putPrice } from '../../../test/fakes/put-price'

describe('record(): a retry of the same request', () => {
  /**
   * The retry repeats the request, so it is the same call. It returns the stored record and moves
   * nothing: not the budget, the wallet, the events (price-missing included), the metric or the
   * content store.
   */
  it.each([
    ['with the same occurredAt', { occurredAt: OCCURRED_AT }],
    ['without an occurredAt', {}]
  ])('returns the stored record and leaves every side effect alone %s', async (_name, retry) => {
    const booted = await boot(false)
    const first = await booted.metering.record({
      usage: { ...RAW, model: 'unpriced-model' },
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      content: CONTENT,
      occurredAt: OCCURRED_AT
    })
    const afterFirst = await snapshot(booted)

    const replay = await booted.metering.record({
      usage: { ...RAW, model: 'unpriced-model' },
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      content: CONTENT,
      ...retry
    })

    expect(first.priceMissing).toBe(true)
    expect(replay.id).toBe(first.id)
    expect(afterFirst.events).toContain('ai_tokens.price.missing')
    expect(await snapshot(booted)).toEqual(afterFirst)
  })

  /** The values computed while serving the call are not part of the request. */
  it('returns the stored record, with its original cost, when the price changed between attempts', async () => {
    const booted = await boot()
    const first = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })
    await putPrice(booted.store, {
      provider: 'openai',
      model: 'gpt-5-mini',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: 9_000_000_000n,
      outputNanoUsdPerMillion: 9_000_000_000n,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z')
    })

    const replay = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })

    expect(replay.id).toBe(first.id)
    expect(replay.rawCostNanoUsd).toBe(first.rawCostNanoUsd)
  })

  /** A row an earlier version stored with the empty model, a defaulted occurredAt and its own rating. */
  it('returns a row stored by the previous release when the retry names no occurredAt', async () => {
    const source = await boot(false)
    const filled = await source.metering.record({
      usage: { usage: { inputTokens: 1000, outputTokens: 500 } },
      preset: providerPresets.bedrock,
      context: { ...CONTEXT, enforce: false, baseModel: 'claude-sonnet-4-5' },
      occurredAt: new Date('2026-01-01T00:00:00.000Z')
    })
    const target = await boot(false)
    const stored = await target.ledger.append(
      appendInputOf(filled, {
        model: '',
        priceVersionId: 'price-from-last-week',
        billedCostNanoUsd: 7n
      }),
      CONTEXT.idempotencyKey
    )

    const replay = await target.metering.record({
      usage: { usage: { inputTokens: 1000, outputTokens: 500 } },
      preset: providerPresets.bedrock,
      context: { ...CONTEXT, enforce: false, baseModel: 'claude-sonnet-4-5' }
    })

    expect(replay.id).toBe(stored.id)
    expect(replay.billedCostNanoUsd).toBe(7n)
  })
})

describe('record(): a retry of a different request', () => {
  /** Each case changes one request field under the key the first call used. */
  it.each([
    [
      'another token count',
      { usage: { model: 'gpt-5-mini', usage: { prompt_tokens: 1001, completion_tokens: 500 } } },
      {}
    ],
    [
      'another model',
      { usage: { model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } } },
      {}
    ],
    ['another feature', {}, { feature: 'g' }],
    ['another tag', {}, { tags: ['x'] }],
    ['another baseModel', {}, { baseModel: 'gpt-5' }],
    [
      'another occurredAt that the retry supplies',
      { occurredAt: new Date('2026-06-02T00:00:00.000Z') },
      {}
    ]
  ])('conflicts for %s and moves nothing', async (_name, change, contextChange) => {
    const booted = await boot()
    await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      content: CONTENT,
      occurredAt: OCCURRED_AT
    })
    const afterFirst = await snapshot(booted)

    const error = await booted.metering
      .record({
        usage: RAW,
        preset: providerPresets.openaiChat,
        context: { ...CONTEXT, ...contextChange },
        content: CONTENT,
        occurredAt: OCCURRED_AT,
        ...change
      })
      .catch((e: unknown) => e)

    expect(conflictCode(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
    expect(await snapshot(booted)).toEqual(afterFirst)
  })

  /**
   * When the lookup misses but the store holds the key (a concurrent first attempt), a payload that
   * differs only in a defaulted value is reported as a conflict; the fields decide it, so the same
   * request resolves to the stored row and runs nothing.
   */
  it('resolves a conflict reported by the store against the stored row', async () => {
    const booted = await boot()
    const first = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })
    const afterFirst = await snapshot(booted)
    jest.spyOn(booted.ledger, 'findByIdempotencyKey').mockResolvedValueOnce(null)

    const replay = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      content: CONTENT
    })

    expect(replay.id).toBe(first.id)
    expect(await snapshot(booted)).toEqual(afterFirst)
  })

  /** The store's conflict stays a conflict when the fields differ. */
  it('rethrows the store conflict when the stored row is another request', async () => {
    const booted = await boot()
    await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })
    jest.spyOn(booted.ledger, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    const error = await booted.metering
      .record({
        usage: { model: 'gpt-5-mini', usage: { prompt_tokens: 7, completion_tokens: 5 } },
        preset: providerPresets.openaiChat,
        context: CONTEXT,
        occurredAt: OCCURRED_AT
      })
      .catch((e: unknown) => e)
    expect(conflictCode(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
  })

  /** A conflict whose row has gone is rethrown, not guessed at. */
  it('rethrows the store conflict when the row cannot be found again', async () => {
    const booted = await boot()
    await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })
    jest.spyOn(booted.ledger, 'findByIdempotencyKey').mockResolvedValue(null)
    const error = await booted.metering
      .record({ usage: RAW, preset: providerPresets.openaiChat, context: CONTEXT })
      .catch((e: unknown) => e)
    expect(conflictCode(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
  })

  /** Only the idempotency conflict is resolved; any other store failure reaches the caller as it is. */
  it('lets any other store failure through', async () => {
    const booted = await boot()
    const failure = new Error('store down')
    jest.spyOn(booted.ledger, 'append').mockRejectedValueOnce(failure)
    await expect(
      booted.metering.record({ usage: RAW, preset: providerPresets.openaiChat, context: CONTEXT })
    ).rejects.toBe(failure)
  })

  /** Without a key nothing is looked up, so a call never waits on or matches another. */
  it('looks nothing up when the call has no idempotency key', async () => {
    const booted = await boot()
    const find = jest.spyOn(booted.ledger, 'findByIdempotencyKey')
    const { idempotencyKey: _unused, ...keyless } = CONTEXT
    await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: keyless
    })
    expect(find).not.toHaveBeenCalled()
  })
})

describe('record(): a key that belongs to a hold', () => {
  const ESTIMATE = {
    provider: 'openai',
    model: 'gpt-5-mini',
    operation: 'chat',
    inputTokens: 1000,
    maxOutputTokens: 500
  } as const
  const HOLD_CONTEXT: MeteringContext = { ...CONTEXT, preset: providerPresets.openaiChat }

  /** A hold that has not settled is not a recorded call, so reusing its key to record is a different request. */
  it.each([
    [
      'pending',
      (_booted: Booted, _hold: Awaited<ReturnType<MeteringService['hold']>>): Promise<void> =>
        resolved(undefined)
    ],
    [
      'released',
      async (booted: Booted, hold: Awaited<ReturnType<MeteringService['hold']>>): Promise<void> =>
        booted.metering.release(hold, CONTEXT, 'test')
    ]
  ])('conflicts with a %s hold and leaves it as it was', async (status, settle) => {
    const booted = await boot()
    const hold = await booted.metering.hold(HOLD_CONTEXT, ESTIMATE)
    await settle(booted, hold)
    const afterHold = await snapshot(booted)

    const error = await booted.metering
      .record({ usage: RAW, preset: providerPresets.openaiChat, context: CONTEXT })
      .catch((e: unknown) => e)

    expect(conflictCode(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
    expect((await booted.ledger.findById(hold.id))?.status).toBe(status)
    expect(await snapshot(booted)).toEqual(afterHold)
  })

  /** A hold that was captured is a recorded call; recording it again under its key is a replay. */
  it('returns the settled record of a captured hold and moves nothing', async () => {
    const booted = await boot()
    const hold = await booted.metering.hold(HOLD_CONTEXT, ESTIMATE)
    const captured = await booted.metering.capture(hold, CONTEXT, RAW, providerPresets.openaiChat)
    const afterCapture = await snapshot(booted)

    const replay = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT
    })

    expect(replay.id).toBe(captured.id)
    expect(await snapshot(booted)).toEqual(afterCapture)
  })
})

describe('record(): a provider-reported cost is part of the request', () => {
  const reported = (cost?: number): unknown => ({
    model: 'any-model',
    usage: { prompt_tokens: 1000, completion_tokens: 500, ...(cost === undefined ? {} : { cost }) }
  })

  /** The provider's own cost is what the caller reported, so a retry repeating it is the same request. */
  it('returns the stored record for a retry that reports the same cost', async () => {
    const booted = await boot()
    const first = await booted.metering.record({
      usage: reported(0.01),
      preset: providerPresets.openrouter,
      context: CONTEXT
    })
    const replay = await booted.metering.record({
      usage: reported(0.01),
      preset: providerPresets.openrouter,
      context: CONTEXT
    })
    expect(replay.id).toBe(first.id)
  })

  /** A retry that reports another cost is another request, unlike a rate-table price that changed on our side. */
  it('conflicts for a retry that reports another cost', async () => {
    const booted = await boot()
    await booted.metering.record({
      usage: reported(0.01),
      preset: providerPresets.openrouter,
      context: CONTEXT
    })
    const error = await booted.metering
      .record({ usage: reported(0.02), preset: providerPresets.openrouter, context: CONTEXT })
      .catch((e: unknown) => e)
    expect(conflictCode(error)).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
  })

  /** A provider-reported call without a cost is malformed whether or not the key is already stored. */
  it.each([
    ['a stored cost of zero', 0],
    ['a stored cost above zero', 0.01],
    ['no stored row', undefined]
  ])('refuses a retry that reports no cost, with %s', async (_name, storedCost) => {
    const booted = await boot()
    if (storedCost !== undefined)
      await booted.metering.record({
        usage: reported(storedCost),
        preset: providerPresets.openrouter,
        context: CONTEXT
      })

    const error = await booted.metering
      .record({ usage: reported(), preset: providerPresets.openrouter, context: CONTEXT })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(AiTokensException)
    expect(((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code).toBe(
      'AI_TOKENS_USAGE_MALFORMED'
    )
    expect(await booted.ledger.query({ tenantId: 't' })).toHaveLength(
      storedCost === undefined ? 0 : 1
    )
  })
})
