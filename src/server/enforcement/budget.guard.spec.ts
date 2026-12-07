/**
 * @fileoverview The budget guard: how it reads the handler decorators, estimates a request, and allows or refuses it before the
 * handler runs.
 * @layer server
 */

import type { ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import type { AiTokensErrorResponse, MeteringScope } from '../../shared'
import type { MeteringContext } from '../interfaces'
import type { ResolvedAiTokensOptions } from '../config'
import { AiTokensException } from '../errors'
import {
  BudgetService,
  type BudgetServiceOptions,
  MarkupResolver,
  MeteringService,
  PricingService
} from '../services'
import { LedgerService } from '../services/ledger.service'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { providerPresets } from '../config/provider-presets'
import type { RequestAiTokens } from './budget.guard'
import { BudgetGuard } from './budget.guard'
import { AiFeature, Meter, RequireBudget } from './decorators'
import { setRealmGuard } from '../utils/prototype-guard'
import { defined } from '../../../test/fakes/defined'
import { asHttp } from '../../../test/fakes/http-execution-context'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

/** A MeteringService over the shared ledger + the budget service (no wallets). */
function makeMetering(
  ledger: LedgerService,
  budgets: BudgetService,
  now: () => Date,
  strict = false
): MeteringService {
  return meteringWorld(ledger, budgets, now, strict).metering
}

/** The metering service with the pricing service and the options it was built from, for a guard that asks the same price question. */
function meteringWorld(
  ledger: LedgerService,
  budgets: BudgetService,
  now: () => Date,
  strict: boolean
): { metering: MeteringService; pricing: PricingService; options: ResolvedAiTokensOptions } {
  const options = {
    ratingMode: 'rate-table',
    markup: 1,
    holds: { ttlSeconds: 3_600, reaperIntervalSeconds: 300 },
    wallets: { enabled: false },
    pricing: { strict, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
  } as ResolvedAiTokensOptions
  const prices = new InMemoryPricingStore()
  // The store adds the row synchronously, so the named-model estimate of the strict rows finds its price.
  void prices.seedPrice({
    provider: 'openai',
    model: 'gpt-4o',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 2_500_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
  const pricing = new PricingService(options, prices)
  return {
    metering: new MeteringService(
      ledger,
      pricing,
      new MarkupResolver(options),
      options,
      undefined,
      undefined,
      budgets,
      now
    ),
    pricing,
    options
  }
}

const TENANT = 't1'
const USER_SCOPE: MeteringScope = { type: 'user', id: 'u1' }
const NOW = new Date('2026-06-15T00:00:00.000Z')

/** A controller whose methods carry the enforcement decorators. */
class FixtureController {
  @Meter({ feature: 'meter.feat' })
  @AiFeature('ai.feat')
  metered(): string {
    return 'metered'
  }

  @RequireBudget({ feature: 'req.feat' })
  @Meter({ feature: 'meter.feat' })
  required(): string {
    return 'required'
  }

  @RequireBudget()
  bare(): string {
    return 'bare'
  }

  @RequireBudget({ estimate: { amountNanoUsd: 5_000_000n } })
  withEstimate(): string {
    return 'estimate'
  }

  @RequireBudget({ estimate: { tokens: 2_000 } })
  @Meter({ feature: 'meter.feat', preset: providerPresets.openaiChat })
  withPresetEstimate(): string {
    return 'preset-estimate'
  }

  @RequireBudget({ estimate: { tokens: 2_000 } })
  @Meter({ feature: 'meter.feat', preset: providerPresets.openrouter })
  withReportedEstimate(): string {
    return 'reported-estimate'
  }

  @RequireBudget({
    estimate: {
      provider: 'openai',
      model: 'gpt-4o',
      operation: 'chat',
      inputTokens: 100,
      maxOutputTokens: 100
    }
  })
  @Meter({ feature: 'meter.feat', preset: providerPresets.openaiChat })
  withNamedEstimate(): string {
    return 'named-estimate'
  }

  @RequireBudget({ estimate: { amountNanoUsd: 5_000_000n } })
  @Meter({ feature: 'meter.feat', preset: providerPresets.openaiChat })
  withPresetAmount(): string {
    return 'preset-amount'
  }

  plain(): string {
    return 'plain'
  }
}

const fixture = new FixtureController()

/** Read the typed error code from a thrown `AiTokensException`. */
function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** Assert a promise rejects with a specific `AiTokensException` code. */
async function expectRejectCode(promise: Promise<unknown>, code: string): Promise<void> {
  let thrown: unknown
  try {
    await promise
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(AiTokensException)
  expect(codeOf(thrown)).toBe(code)
}

/** A metering context (trusted input). */
function context(over: Partial<MeteringContext> = {}): MeteringContext {
  return { tenantId: TENANT, scope: USER_SCOPE, feature: 'default.feat', ...over }
}

/** A mock execution context bound to a handler and request. */
function executionContext(
  handler: () => unknown,
  request: Record<string, unknown> = {}
): ExecutionContext {
  return asHttp({
    getHandler: () => handler,
    getClass: () => FixtureController,
    switchToHttp: () => ({ getRequest: () => request })
  })
}

/** A guard + budget service over in-memory fakes; the scope resolver returns `ctx`. */
function makeGuard(
  ctx: MeteringContext = context(),
  strict = false
): {
  guard: BudgetGuard
  service: BudgetService
  ledgerStore: InMemoryLedgerStore
  metering: MeteringService
  pricing: PricingService
} {
  const store = new InMemoryBudgetStore({ now: () => NOW })
  const ledgerStore = new InMemoryLedgerStore()
  const ledger = new LedgerService(ledgerStore)
  const options: BudgetServiceOptions = {
    enabled: true,
    defaultPolicy: 'block',
    alertThresholds: [0.8, 1],
    failClosed: true
  }
  const service = new BudgetService(store, ledger, options, () => NOW)
  const world = meteringWorld(ledger, service, () => NOW, strict)
  const guard = new BudgetGuard(
    service,
    world.metering,
    new Reflector(),
    { ...world.options, scopeResolver: () => ctx },
    world.pricing
  )
  return { guard, service, ledgerStore, metering: world.metering, pricing: world.pricing }
}

describe('BudgetGuard', () => {
  /** A missing scopeResolver fails fast at construction. */
  it('rejects construction without a scopeResolver', () => {
    const service = new BudgetService(
      new InMemoryBudgetStore(),
      new LedgerService(new InMemoryLedgerStore()),
      { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true }
    )
    const ledger = new LedgerService(new InMemoryLedgerStore())
    expect(
      () =>
        new BudgetGuard(
          service,
          makeMetering(ledger, service, () => NOW),
          new Reflector(),
          {}
        )
    ).toThrow(AiTokensException)
  })

  /** An exhausted hard cost budget blocks with 402 before the handler runs. */
  it('blocks on an exhausted cost budget (402)', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 100n, tokens: 0, count: 0 })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'plain'))),
      'AI_TOKENS_BUDGET_EXCEEDED'
    )
  })

  /** An exhausted token budget blocks with 429. */
  it('blocks on an exhausted token budget (429)', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      limitTokens: 100,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 0n, tokens: 100, count: 0 })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'plain'))),
      'AI_TOKENS_QUOTA_EXCEEDED'
    )
  })

  /** An exhausted count budget blocks with 429. */
  it('blocks on an exhausted count budget (429)', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      limitCount: 1,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 0n, tokens: 0, count: 1 })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'plain'))),
      'AI_TOKENS_QUOTA_EXCEEDED'
    )
  })

  /** With headroom the guard passes and enriches the request with status + context. */
  it('passes and enriches the request', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 40n, tokens: 0, count: 0 })
    const request: Record<string, unknown> = {}
    await expect(
      guard.canActivate(executionContext(Reflect.get(fixture, 'plain'), request))
    ).resolves.toBe(true)
    const enriched = request.aiTokens as { status: unknown[]; context: MeteringContext }
    expect(enriched.status).toHaveLength(1)
    expect(enriched.context.feature).toBe('default.feat')
  })

  /** A soft (allow) budget over its limit does not block. */
  it('does not block a soft budget', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      policy: 'allow',
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 150n, tokens: 0, count: 0 })
    await expect(guard.canActivate(executionContext(Reflect.get(fixture, 'plain')))).resolves.toBe(
      true
    )
  })

  /**
   * A hard budget with an EMPTY features array applies to every feature (empty = all).
   * Kills CE→false on the `features.length === 0` operand of `featureMatches`: with it
   * forced false, an empty-features budget would be treated as non-matching and ignored
   * instead of blocking, so the guard would wrongly allow the exhausted call.
   */
  it('blocks on an exhausted budget with an empty features filter', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      features: [],
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context(), { nanoUsd: 100n, tokens: 0, count: 0 })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'plain'))),
      'AI_TOKENS_BUDGET_EXCEEDED'
    )
  })

  /** A budget whose feature filter excludes the request feature is ignored. */
  it('ignores a budget for another feature', async () => {
    const { guard, service } = makeGuard(context({ feature: 'other.feat' }))
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      features: ['workout.generate'],
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context({ feature: 'workout.generate' }), {
      nanoUsd: 100n,
      tokens: 0,
      count: 0
    })
    await expect(guard.canActivate(executionContext(Reflect.get(fixture, 'plain')))).resolves.toBe(
      true
    )
  })

  /** @Meter.feature wins over @AiFeature: the guard checks the meter feature's budget. */
  it('applies @Meter.feature over @AiFeature', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      features: ['meter.feat'],
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      features: ['ai.feat'],
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context({ feature: 'meter.feat' }), {
      nanoUsd: 100n,
      tokens: 0,
      count: 0
    })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'metered'))),
      'AI_TOKENS_BUDGET_EXCEEDED'
    )
  })

  /** @RequireBudget.feature wins over @Meter.feature. */
  it('applies @RequireBudget.feature over @Meter.feature', async () => {
    const { guard, service } = makeGuard()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      features: ['req.feat'],
      limitNanoUsd: 100n,
      window: 'month'
    })
    await service.consume(context({ feature: 'req.feat' }), { nanoUsd: 100n, tokens: 0, count: 0 })
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'required'))),
      'AI_TOKENS_BUDGET_EXCEEDED'
    )
  })

  /** A bare @RequireBudget() with no config falls back to the context feature and passes. */
  it('falls back to the context feature for a bare @RequireBudget', async () => {
    const { guard } = makeGuard()
    await expect(guard.canActivate(executionContext(Reflect.get(fixture, 'bare')))).resolves.toBe(
      true
    )
  })

  /** A @RequireBudget with an estimate places a hold and attaches it to the request. */
  it('places a hold for a @RequireBudget estimate', async () => {
    const { guard, ledgerStore } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await guard.canActivate(executionContext(Reflect.get(fixture, 'withEstimate'), request))
    expect(request.aiTokens?.hold?.estimatedCostNanoUsd).toBe(5_000_000n)
    expect(ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(1)
  })

  /** A @Meter preset flows into the hold context for a { tokens } estimate. */
  it('carries the @Meter preset into the placed hold', async () => {
    const { guard } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await guard.canActivate(executionContext(Reflect.get(fixture, 'withPresetEstimate'), request))
    expect(request.aiTokens?.hold).toBeDefined()
    expect(request.aiTokens?.context.preset?.provider).toBe('openai')
  })
})

describe('BudgetGuard and an estimate that names no model', () => {
  /** In strict pricing a settle of a model-less estimate fails after the provider call, so the guard refuses it before the handler, with a 5xx. */
  it('refuses a { tokens } estimate on a rate-table preset in strict pricing, with no hold and nothing spent', async () => {
    const { guard, service, ledgerStore } = makeGuard(context(), true)
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      limitTokens: 1_000_000,
      window: 'month'
    })
    const request: { aiTokens?: RequestAiTokens } = {}
    let thrown: unknown
    try {
      await guard.canActivate(executionContext(Reflect.get(fixture, 'withPresetEstimate'), request))
    } catch (error) {
      thrown = error
    }
    expect(codeOf(thrown)).toBe('AI_TOKENS_INVALID_CONFIG')
    expect((thrown as AiTokensException).getStatus()).toBe(500)
    expect(request.aiTokens).toBeUndefined()
    expect(ledgerStore.all()).toHaveLength(0)
    expect((await service.status(TENANT, USER_SCOPE))[0]?.spent).toEqual({
      nanoUsd: 0n,
      tokens: 0,
      count: 0
    })
  })

  /** An amountNanoUsd estimate on the default rate table is the same model-less case. */
  it('refuses an { amountNanoUsd } estimate with no preset in strict pricing', async () => {
    const { guard, ledgerStore } = makeGuard(context(), true)
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'withEstimate'))),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(ledgerStore.all()).toHaveLength(0)
  })

  /** A provider-reported preset never reads the model, so the model-less estimate settles. */
  it('passes a { tokens } estimate on a provider-reported preset in strict pricing', async () => {
    const { guard, ledgerStore } = makeGuard(context(), true)
    const request: { aiTokens?: RequestAiTokens } = {}
    await guard.canActivate(executionContext(Reflect.get(fixture, 'withReportedEstimate'), request))
    expect(request.aiTokens?.hold).toBeDefined()
    expect(ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(1)
  })

  /** Non-strict pricing records an unpriced call at 0 USD by design, so the guard leaves it as it was. */
  it('places the hold of a { tokens } estimate on a rate-table preset when pricing is not strict', async () => {
    const { guard, ledgerStore } = makeGuard(context(), false)
    const request: { aiTokens?: RequestAiTokens } = {}
    await guard.canActivate(executionContext(Reflect.get(fixture, 'withPresetEstimate'), request))
    expect(request.aiTokens?.hold).toBeDefined()
    expect(ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(1)
  })

  /** The settle prices context.baseModel, so a listed one is served and billed: the guard asks the price list, not the shape of the estimate. */
  it.each([
    ['{ tokens }', 'withPresetEstimate'],
    ['{ amountNanoUsd }', 'withPresetAmount']
  ] as const)(
    'places the hold and settles a %s estimate when baseModel is a listed model in strict pricing',
    async (_shape, handler) => {
      const { guard, metering, ledgerStore } = makeGuard(context({ baseModel: 'gpt-4o' }), true)
      const request: { aiTokens?: RequestAiTokens } = {}
      await guard.canActivate(executionContext(Reflect.get(fixture, handler), request))
      const hold = request.aiTokens?.hold
      expect(hold).toBeDefined()
      const usage = {
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'chat',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        reasoningTokens: 0,
        audioInTokens: 0,
        audioOutTokens: 0,
        imageInTokens: 0,
        imageOutTokens: 0
      }
      const posted = await metering.capture(
        defined(hold),
        { tenantId: TENANT, scope: USER_SCOPE },
        usage,
        providerPresets.openaiChat
      )
      expect(posted.status).toBe('posted')
      expect(posted.rawCostNanoUsd).toBe(7_500_000n)
      expect(ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(0)
    }
  )

  /** An unlisted baseModel is a settle with no price, like none: refused before the handler, with nothing held. */
  it.each([
    ['{ tokens }', 'withPresetEstimate'],
    ['{ amountNanoUsd }', 'withPresetAmount']
  ] as const)(
    'refuses a %s estimate when baseModel is not a listed model in strict pricing',
    async (_shape, handler) => {
      const { guard, ledgerStore } = makeGuard(context({ baseModel: 'not-listed' }), true)
      await expectRejectCode(
        guard.canActivate(executionContext(Reflect.get(fixture, handler))),
        'AI_TOKENS_INVALID_CONFIG'
      )
      expect(ledgerStore.all()).toHaveLength(0)
    }
  )

  /** A price lookup that fails for another reason is that failure, not a missing price: the guard does not rename it. */
  it.each([
    ['a plain error', (): Error => new Error('store down')],
    ['another typed code', (): Error => new AiTokensException('AI_TOKENS_INVALID_CONFIG')]
  ])('passes on %s from the price lookup', async (_name, make) => {
    const failure = make()
    const { guard, pricing, ledgerStore } = makeGuard(context(), true)
    jest.spyOn(pricing, 'resolveRate').mockRejectedValueOnce(failure)
    await expect(
      guard.canActivate(executionContext(Reflect.get(fixture, 'withPresetEstimate')))
    ).rejects.toBe(failure)
    expect(ledgerStore.all()).toHaveLength(0)
  })

  /** A rating mode the resolver puts on its context is read by record() only; the settle and the guard both read the preset's, else the module's. */
  it('decides from the preset and module rating mode, not from a ratingMode the scope resolver supplies', async () => {
    const { guard } = makeGuard(context({ ratingMode: 'provider-reported' }), true)
    await expectRejectCode(
      guard.canActivate(executionContext(Reflect.get(fixture, 'withPresetEstimate'))),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** An estimate that names provider and model is rated at capture, so strict pricing passes it. */
  it('passes an estimate that names the model in strict pricing', async () => {
    const { guard, ledgerStore } = makeGuard(context(), true)
    const request: { aiTokens?: RequestAiTokens } = {}
    await guard.canActivate(executionContext(Reflect.get(fixture, 'withNamedEstimate'), request))
    expect(request.aiTokens?.hold).toBeDefined()
    expect(ledgerStore.all().filter((r) => r.status === 'pending')).toHaveLength(1)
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

describe("BudgetGuard reads the decorators of a handler as the handler's own", () => {
  /** A key on Object.prototype named like an option of @RequireBudget is not one: it places no hold and re-attributes nothing. */
  it('places no hold for a handler without an estimate when estimate is planted on Object.prototype', async () => {
    const { guard, ledgerStore } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await planted('estimate', { amountNanoUsd: 5_000_000n }, () =>
      guard.canActivate(executionContext(Reflect.get(fixture, 'bare'), request))
    )
    expect(request.aiTokens?.hold).toBeUndefined()
    expect(await ledgerStore.query({ tenantId: TENANT })).toEqual([])
  })

  it('keeps the feature of the context for a handler that names none when feature is planted', async () => {
    const { guard } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await planted('feature', 'planted.feat', () =>
      guard.canActivate(executionContext(Reflect.get(fixture, 'bare'), request))
    )
    expect(request.aiTokens?.context.feature).toBe('default.feat')
  })

  it('carries no preset into the context of a handler that declares none when preset is planted', async () => {
    const { guard } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await planted('preset', providerPresets.openaiChat, () =>
      guard.canActivate(executionContext(Reflect.get(fixture, 'required'), request))
    )
    expect(request.aiTokens?.context.preset).toBeUndefined()
  })

  /** What the handler declared still wins over a planted key. */
  it('still places the hold a handler declares when a different estimate is planted', async () => {
    const { guard } = makeGuard()
    const request: { aiTokens?: RequestAiTokens } = {}
    await planted('estimate', { amountNanoUsd: 1n }, () =>
      guard.canActivate(executionContext(Reflect.get(fixture, 'withEstimate'), request))
    )
    expect(request.aiTokens?.hold?.estimatedCostNanoUsd).toBe(5_000_000n)
  })
})
