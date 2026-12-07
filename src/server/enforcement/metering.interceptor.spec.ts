/**
 * @fileoverview The metering interceptor: how it holds, captures and releases around a handler decorated for metering, and the
 * headers it writes and the usage it extracts.
 * @layer server
 */

import type { CallHandler, ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { lastValueFrom, throwError } from 'rxjs'
import type { AiTokensErrorResponse, NormalizedUsage } from '../../shared'
import {
  CONTEXT,
  codeOf,
  executionContext,
  fixture,
  handlerOf,
  makeMetering,
  normalized,
  seed,
  status
} from '../../../test/fakes/metering-interceptor-fixtures'
import type { AiTokensException } from '../errors'
import type { RequestAiTokens } from './budget.guard'
import { providerPresets } from '../config/provider-presets'
import { MeteringInterceptor } from './metering.interceptor'
import { setRealmGuard } from '../utils/prototype-guard'
import { defined } from '../../../test/fakes/defined'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

describe('MeteringInterceptor', () => {
  /** A handler with no @Meter is passed through untouched. */
  it('passes through a handler without @Meter', async () => {
    const { metering } = makeMetering()
    const interceptor = new MeteringInterceptor(new Reflector(), metering, {})
    const result = await lastValueFrom(
      interceptor.intercept(executionContext(Reflect.get(fixture, 'plain')), handlerOf('raw'))
    )
    expect(result).toBe('raw')
  })

  /** The guard's hold is captured with the handler's usage; all three headers are set. */
  it('captures the guard hold and exposes headers', async () => {
    const built = makeMetering()
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const hold = await built.metering.hold(CONTEXT, {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500
    })
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [status(42n), status(100n), status()], context: CONTEXT, hold }
    }
    const headers = new Map<string, string>()
    const response = {
      setHeader: (name: string, value: string): void => void headers.set(name, value)
    }
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    const result = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'withHeaders'), request, response),
        handlerOf({ usage: normalized() })
      )
    )
    expect((result as { usage: NormalizedUsage }).usage.provider).toBe('openai')
    expect(headers.get('x-ai-tokens-cost')).toBe('6250000')
    expect(headers.get('x-ai-tokens-billed-cost')).toBe('6250000')
    expect(headers.get('x-ai-tokens-budget-remaining')).toBe('42')
  })

  /** Without a guard hold, the interceptor records enforcing post-hoc via scopeResolver. */
  it('records enforcing when no guard ran', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered')),
        handlerOf({ usage: normalized() })
      )
    )
    expect(
      (await built.wallets.getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' }))
        .nanoUsd
    ).toBe(93_750_000n)
  })

  /** Without a guard, the context handed to a metering service the host supplies carries the handler's preset, over the resolver's own. */
  it.each([
    [
      'the handler preset',
      Reflect.get(fixture, 'presetMetered'),
      providerPresets.openaiChat,
      () => ({ model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } })
    ],
    [
      'the resolver preset when the handler names none',
      Reflect.get(fixture, 'metered'),
      providerPresets.openaiResponses,
      () => ({ usage: normalized() })
    ]
  ])('passes %s in the context of record()', async (_name, handler, expected, served) => {
    const built = makeMetering()
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const record = jest.spyOn(built.metering, 'record')
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => ({ ...CONTEXT, preset: providerPresets.openaiResponses })
    })
    await lastValueFrom(interceptor.intercept(executionContext(handler), handlerOf(served())))
    expect((defined(record.mock.calls[0])[0].context as { preset?: unknown }).preset).toBe(expected)
  })

  /** A custom extract pulls usage from a non-default field. */
  it('uses a custom extract', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const result = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'customExtract')),
        handlerOf({ u: normalized() })
      )
    )
    expect(result).toEqual({ u: normalized() })
  })

  /** A handler returning no extractable usage fails as USAGE_MALFORMED. */
  it('rejects a result with no extractable usage', async () => {
    const built = makeMetering(() => CONTEXT)
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const error = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'noUsage')),
        handlerOf({ nothing: true })
      )
    ).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
    expect(
      ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.details
    ).toEqual({ reason: 'the handler result carried no extractable usage' })
  })

  /** With neither a guard nor a scopeResolver there is no caller to record for, and the refusal says which option is missing. */
  it('names the missing scopeResolver when no guard ran', async () => {
    const built = makeMetering()
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    const error = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered')),
        handlerOf({ usage: normalized() })
      )
    ).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(
      ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.details
    ).toEqual({
      reason: 'MeteringInterceptor requires options.scopeResolver when no BudgetGuard ran'
    })
  })

  /** A handler error with a hold releases it and rethrows the ORIGINAL error. */
  it('releases the hold and rethrows on a handler error', async () => {
    const built = makeMetering()
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const hold = await built.metering.hold(CONTEXT, {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 1000,
      maxOutputTokens: 500
    })
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [], context: CONTEXT, hold }
    }
    const boom = new Error('handler exploded')
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    const handler: CallHandler = { handle: () => throwError(() => boom) }
    const error = await lastValueFrom(
      interceptor.intercept(executionContext(Reflect.get(fixture, 'metered'), request), handler)
    ).catch((e: unknown) => e)
    expect(error).toBe(boom)
    expect(
      (await built.wallets.getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' }))
        .nanoUsd
    ).toBe(100_000_000n)
  })

  /** A failing release during error handling is swallowed; the original error still propagates. */
  it('rethrows the original error even when release fails', async () => {
    const built = makeMetering()
    const hold = {
      id: 'h',
      tenantId: 'tenant-1',
      scope: { type: 'user' as const, id: 'u1' },
      estimatedTokens: 1,
      estimatedCostNanoUsd: 1n,
      expiresAt: new Date()
    }
    jest.spyOn(built.metering, 'release').mockRejectedValue(new Error('release down'))
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [], context: CONTEXT, hold }
    }
    const boom = new Error('handler exploded')
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    const handler: CallHandler = { handle: () => throwError(() => boom) }
    const error = await lastValueFrom(
      interceptor.intercept(executionContext(Reflect.get(fixture, 'metered'), request), handler)
    ).catch((e: unknown) => e)
    expect(error).toBe(boom)
  })

  /** A handler error with no hold rethrows unchanged. */
  it('rethrows a handler error without a hold', async () => {
    const built = makeMetering(() => CONTEXT)
    const boom = new Error('no hold error')
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const handler: CallHandler = { handle: () => throwError(() => boom) }
    const error = await lastValueFrom(
      interceptor.intercept(executionContext(Reflect.get(fixture, 'metered')), handler)
    ).catch((e: unknown) => e)
    expect(error).toBe(boom)
  })

  /** An isSystemCost @Meter records without touching the wallet. */
  it('records an isSystemCost handler without wallet movement', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'systemCost')),
        handlerOf({ usage: normalized() })
      )
    )
    expect(
      (await built.wallets.getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' }))
        .nanoUsd
    ).toBe(100_000_000n)
  })

  /** Headers fall back to a Fastify-style `header()` method; no budget → no remaining header. */
  it('writes headers via header() and omits an absent budget remaining', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const headers = new Map<string, string>()
    const response = {
      header: (name: string, value: string): void => void headers.set(name, value)
    }
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'withHeaders'), {}, response),
        handlerOf({ usage: normalized() })
      )
    )
    expect(headers.get('x-ai-tokens-cost')).toBe('6250000')
    expect(headers.has('x-ai-tokens-budget-remaining')).toBe(false)
  })

  /** Without a guard AND without a scopeResolver, the interceptor fails with INVALID_CONFIG. */
  it('fails without a guard or a scopeResolver', async () => {
    const built = makeMetering()
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    const error = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered')),
        handlerOf({ usage: normalized() })
      )
    ).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** A guard that ran WITHOUT placing a hold falls through to a post-hoc record with its context. */
  it('records via the guard context when no hold was placed', async () => {
    const built = makeMetering()
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const request: { aiTokens?: RequestAiTokens } = { aiTokens: { status: [], context: CONTEXT } }
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered'), request),
        handlerOf({ usage: normalized() })
      )
    )
    expect(
      (await built.wallets.getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' }))
        .nanoUsd
    ).toBe(93_750_000n)
  })

  /** The @Meter preset normalizes the raw handler result on the no-guard record path. */
  it('applies the @Meter preset on the record path', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'presetMetered')),
        handlerOf({ model: 'gpt-5', usage: { prompt_tokens: 1000, completion_tokens: 500 } })
      )
    )
    expect(
      (await built.wallets.getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' }))
        .nanoUsd
    ).toBe(93_750_000n)
  })

  /** Response headers exist on HTTP only: elsewhere the second handler argument is the caller's data or a transport context. */
  it('writes no header outside HTTP, whatever the second argument offers', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const setHeader = jest.fn()
    const args = [{}, { setHeader }]
    const rpc = {
      getHandler: () => Reflect.get(fixture, 'withHeaders') as unknown,
      getClass: () => fixture.constructor,
      getType: () => 'rpc',
      getArgs: () => args,
      switchToHttp: () => ({ getRequest: () => args[0], getResponse: () => args[1] })
    } as unknown as ExecutionContext
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await lastValueFrom(interceptor.intercept(rpc, handlerOf({ usage: normalized() })))
    expect(setHeader).not.toHaveBeenCalled()
  })
})
