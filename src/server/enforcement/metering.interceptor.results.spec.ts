/**
 * @fileoverview The metering interceptor: what it refuses in a handler's result, which budget remaining it exposes, how it writes
 * headers, and that it reads the config of `@Meter` as the handler's own when a key is planted on `Object.prototype`.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import type { CallHandler } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { lastValueFrom, throwError } from 'rxjs'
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
import type { RequestAiTokens } from './budget.guard'
import { providerPresets } from '../config/provider-presets'
import { MeteringInterceptor } from './metering.interceptor'
import { setRealmGuard } from '../utils/prototype-guard'
import { LOG_EVENTS } from '../utils/log-events'
import { defined } from '../../../test/fakes/defined'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

describe('MeteringInterceptor', () => {
  /** A non-object handler result carries no default-extractable usage. */
  it('rejects a non-object result', async () => {
    const built = makeMetering(() => CONTEXT)
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const error = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered')),
        handlerOf('a string')
      )
    ).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /**
   * A null handler result (the extract function returns undefined for null, which then throws USAGE_MALFORMED).
   * With the LogicalOperator mutation (&&→||): `null.usage` throws a TypeError instead; test distinguishes this.
   * With CE→true on `value !== null`: `typeof null === 'object' && true` extracts `null.usage` → TypeError, not USAGE_MALFORMED.
   */
  it('rejects a null result with USAGE_MALFORMED (not a TypeError)', async () => {
    const built = makeMetering(() => CONTEXT)
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const error = await lastValueFrom(
      interceptor.intercept(executionContext(Reflect.get(fixture, 'metered')), handlerOf(null))
    ).catch((e: unknown) => e)
    // Must be an AiTokensException with code USAGE_MALFORMED, not a raw TypeError
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /**
   * A handler result whose extracted usage is EXPLICITLY null (`{ usage: null }`, not
   * merely absent) must fail as USAGE_MALFORMED at the extract guard. This kills the L144
   * ConditionalExpression `usage === null → false`: with that mutant the null slips past
   * the guard into `record()`, which (no preset) throws AI_TOKENS_UNKNOWN_PROVIDER instead
   * — a different code. The existing null-result test only reaches this via an undefined
   * extraction, so the `usage === null` operand is never the deciding branch there.
   */
  it('rejects an explicitly null extracted usage with USAGE_MALFORMED', async () => {
    const built = makeMetering(() => CONTEXT)
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    // The default extractor returns `.usage` (= null) for this object, so `usage` is null at the guard.
    const error = await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered')),
        handlerOf({ usage: null })
      )
    ).catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_USAGE_MALFORMED')
  })

  /** minBudgetRemaining picks the SMALLEST remaining — the first status is NOT always the minimum. */
  it('uses the MINIMUM remaining across statuses when the minimum is not first', async () => {
    // statuses ordered DESCENDING so CE→false (only-update-when-min-undefined) gives 100 instead of 42.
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
    // Largest first, smallest second — kills CE→false on `remaining < min`
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [status(100n), status(42n), status()], context: CONTEXT, hold }
    }
    const headers = new Map<string, string>()
    const response = {
      setHeader: (name: string, value: string): void => void headers.set(name, value)
    }
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'withHeaders'), request, response),
        handlerOf({ usage: normalized() })
      )
    )
    expect(headers.get('x-ai-tokens-budget-remaining')).toBe('42')
  })

  /** minBudgetRemaining with no statuses having nanoUsd emits no header. */
  it('omits the budget-remaining header when no status has a nanoUsd remaining', async () => {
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
    // All statuses have token-only remaining (no nanoUsd) — kills CE→true on remaining !== undefined
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [status(), status()], context: CONTEXT, hold }
    }
    const headers = new Map<string, string>()
    const response = {
      setHeader: (name: string, value: string): void => void headers.set(name, value)
    }
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {})
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'withHeaders'), request, response),
        handlerOf({ usage: normalized() })
      )
    )
    expect(headers.has('x-ai-tokens-budget-remaining')).toBe(false)
  })

  /** A response exposing no header method silently drops the headers (never throws). */
  it('tolerates a response with no header method', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    await expect(
      lastValueFrom(
        interceptor.intercept(
          executionContext(Reflect.get(fixture, 'withHeaders'), {}, {}),
          handlerOf({ usage: normalized() })
        )
      )
    ).resolves.toBeDefined()
  })

  /**
   * `exposeHeaders: true` must be EXPLICITLY set — absent or false must NOT write cost headers.
   * Kills CE→true mutation on `config.exposeHeaders === true` (always writes headers).
   */
  it('does not write cost headers when exposeHeaders is not set', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    const headers = new Map<string, string>()
    const response = {
      setHeader: (name: string, value: string): void => void headers.set(name, value)
    }
    // fixture.metered has no exposeHeaders — cost headers must be absent
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'metered'), {}, response),
        handlerOf({ usage: normalized() })
      )
    )
    expect(headers.has('x-ai-tokens-cost')).toBe(false)
    expect(headers.has('x-ai-tokens-billed-cost')).toBe(false)
  })

  /**
   * `@Meter.tags` must reach the recorded context on the no-guard record path.
   * Kills the EqualityOperator (`config.tags !== undefined` → `=== undefined`) and
   * ObjectLiteral (`{ tags: config.tags }` → `{}`) mutants: either drops the tags,
   * so `record()` would be called with a context carrying no `tags`.
   */
  it('carries @Meter tags into the recorded context', async () => {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(
      { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' },
      { amountNanoUsd: 100_000_000n, idempotencyKey: 'g1', reason: 'seed' }
    )
    const recordSpy = jest.spyOn(built.metering, 'record')
    const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
      scopeResolver: () => CONTEXT
    })
    // fixture.systemCost carries tags: ['audit']
    await lastValueFrom(
      interceptor.intercept(
        executionContext(Reflect.get(fixture, 'systemCost')),
        handlerOf({ usage: normalized() })
      )
    )
    expect(recordSpy).toHaveBeenCalledTimes(1)
    const [firstCall] = recordSpy.mock.calls
    expect(firstCall?.[0].context.tags).toEqual(['audit'])
    recordSpy.mockRestore()
  })

  /**
   * When the hold release fails after a handler error, the interceptor logs a
   * best-effort warning naming the hold. Kills the BlockStatement mutant that empties
   * the `.catch()` body: with an empty body no warning is emitted, yet the original
   * error still propagates (so the error assertion alone cannot observe the mutation).
   */
  it('logs a warning when the hold release fails after a handler error', async () => {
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
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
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
    expect(warnSpy).toHaveBeenCalledWith({
      event: LOG_EVENTS.holdReleaseFailed.event,
      holdId: 'h',
      message:
        'ai_tokens.hold.release_failed failed to release a hold after a handler error; the reaper will reclaim it'
    })
    warnSpy.mockRestore()
  })
})

/** Plant `value` as `key` on `Object.prototype`, run `run`, and remove it, whatever `run` does. */
async function planted<T>(key: string, value: unknown, run: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false
  })
  try {
    return await run()
  } finally {
    Reflect.deleteProperty(Object.prototype, key)
  }
}

describe("MeteringInterceptor reads the config of @Meter as the handler's own", () => {
  const WALLET = { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' } as const

  /** A world with a funded wallet, the interceptor and a record spy. */
  async function world(): Promise<{
    built: ReturnType<typeof makeMetering>
    interceptor: MeteringInterceptor
  }> {
    const built = makeMetering(() => CONTEXT)
    await seed(built.pricingStore)
    await built.wallets.grant(WALLET, {
      amountNanoUsd: 100_000_000n,
      idempotencyKey: 'g1',
      reason: 'seed'
    })
    return {
      built,
      interceptor: new MeteringInterceptor(new Reflector(), built.metering, {
        scopeResolver: () => CONTEXT
      })
    }
  }

  /** A key on Object.prototype named like an option is not an option of the handler: it must not make every metered call free. */
  it('bills a handler that omits isSystemCost although isSystemCost is planted on Object.prototype', async () => {
    const { built, interceptor } = await world()
    await planted('isSystemCost', true, () =>
      lastValueFrom(
        interceptor.intercept(
          executionContext(Reflect.get(fixture, 'metered')),
          handlerOf({ usage: normalized() })
        )
      )
    )
    expect((await built.wallets.getBalance(WALLET)).nanoUsd).toBe(93_750_000n)
  })

  /** What the handler declared still wins over a planted key. */
  it('still records a handler that declares isSystemCost without a debit when false is planted', async () => {
    const { built, interceptor } = await world()
    await planted('isSystemCost', false, () =>
      lastValueFrom(
        interceptor.intercept(
          executionContext(Reflect.get(fixture, 'systemCost')),
          handlerOf({ usage: normalized() })
        )
      )
    )
    expect((await built.wallets.getBalance(WALLET)).nanoUsd).toBe(100_000_000n)
  })

  /** A planted tags, preset or extract is not read as the handler's. */
  it.each([
    ['tags', ['planted']],
    ['preset', providerPresets.openaiChat]
  ])(
    'passes no %s to record() when one is planted and the handler declares none',
    async (key, value) => {
      const { built, interceptor } = await world()
      const record = jest.spyOn(built.metering, 'record')
      await planted(key, value, () =>
        lastValueFrom(
          interceptor.intercept(
            executionContext(Reflect.get(fixture, 'metered')),
            handlerOf({ usage: normalized() })
          )
        )
      )
      const input = defined(record.mock.calls[0])[0]
      expect(Object.keys(input.context)).not.toContain('tags')
      expect(input.preset).toBeUndefined()
      expect((await built.wallets.getBalance(WALLET)).nanoUsd).toBe(93_750_000n)
    }
  )

  it('extracts the usage of a handler by the default when extract is planted', async () => {
    const { built, interceptor } = await world()
    await planted(
      'extract',
      () => undefined,
      () =>
        lastValueFrom(
          interceptor.intercept(
            executionContext(Reflect.get(fixture, 'metered')),
            handlerOf({ usage: normalized() })
          )
        )
    )
    expect((await built.wallets.getBalance(WALLET)).nanoUsd).toBe(93_750_000n)
  })

  it('sets no cost header on a handler that does not ask for them when exposeHeaders is planted', async () => {
    const { interceptor } = await world()
    const headers = new Map<string, string>()
    const response = {
      setHeader: (name: string, value: string): void => void headers.set(name, value)
    }
    await planted('exposeHeaders', true, () =>
      lastValueFrom(
        interceptor.intercept(
          executionContext(Reflect.get(fixture, 'metered'), {}, response),
          handlerOf({ usage: normalized() })
        )
      )
    )
    expect([...headers.keys()]).toEqual([])
  })
})
