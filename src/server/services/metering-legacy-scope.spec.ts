/**
 * @fileoverview Scope types: new spend on a scope outside tenant, team, user or key is refused at entry, and a row already stored
 * under another type is still released, captured, reversed and swept, with its money back in its wallet.
 * @layer test
 */

import { Logger } from '@nestjs/common'
import type { CallHandler } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { defer, lastValueFrom, of } from 'rxjs'
import type { Budget, NormalizedUsage, WalletRef } from '../../shared'
import { makeFullStore } from '../../../test/fakes/full-store'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import { applyDefaults } from '../config'
import type { RequestAiTokens } from '../enforcement/budget.guard'
import { Meter } from '../enforcement/decorators'
import { MeteringInterceptor } from '../enforcement/metering.interceptor'
import { HoldReaper } from '../enforcement/hold-reaper'
import { OrphanDebitSweeper } from '../enforcement/orphan-debit-sweeper'
import type { AiTokensException } from '../errors'
import type { Hold, HoldEstimate, MeteringContext } from '../interfaces'
import * as guards from '../utils/argument-guards'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'
import { WalletService } from './wallet.service'
import { asHttp } from '../../../test/fakes/http-execution-context'

const GRANT = 10_000_000_000n
const GRACE = 300
const SCOPE = { type: 'project' as never, id: 'p1' }
const CALLER = { tenantId: 't1', scope: SCOPE }
const WALLET: WalletRef = { tenantId: 't1', ownerType: 'project' as never, ownerId: 'p1' }
const ESTIMATE: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}
const USAGE: NormalizedUsage = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 400,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  audioInTokens: 0,
  audioOutTokens: 0,
  imageInTokens: 0,
  imageOutTokens: 0
}

function context(over: Partial<MeteringContext> = {}): MeteringContext {
  return { ...CALLER, feature: 'chat.reply', ...over }
}

type ResolvedOptions = ReturnType<typeof applyDefaults>

/** The resolved options of this spec, with wallets and budgets enabled, and the parts the services take. */
function fixtureOptions(): {
  options: ResolvedOptions
  walletOptions: Extract<ResolvedOptions['wallets'], { enabled: true }>
  budgetOptions: Extract<ResolvedOptions['budgets'], { enabled: true }>
} {
  const options = applyDefaults({
    store: makeFullStore(),
    markup: 1,
    pricing: { strict: true, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
    holds: { ttlSeconds: 3_600, reaperIntervalSeconds: 300 },
    wallets: { creditRateNanoUsd: 1_000_000_000n, overdraftNanoUsd: 0n, burnOrder: 'expiry' },
    budgets: { defaultPolicy: 'block' },
    settlement: { graceSeconds: GRACE }
  })
  if (!options.wallets.enabled || !options.budgets.enabled)
    throw new Error('the fixture enables wallets and budgets')
  return { options, walletOptions: options.wallets, budgetOptions: options.budgets }
}

/** Price gpt-5 and give the tenant a monthly budget. */
async function seedPriceAndBudget(
  pricingStore: InMemoryPricingStore,
  budgets: BudgetService
): Promise<void> {
  await pricingStore.upsertPrice({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
  await budgets.upsertBudget({
    tenantId: 't1',
    scope: { type: 'tenant', id: 't1' },
    window: 'month',
    limitNanoUsd: 5_000_000_000n
  } as Partial<Budget> as never)
}

/** The orphan-debit sweeper and the hold reaper over the same clock. */
function sweepersOf(
  walletStore: InMemoryWalletStore,
  ledger: LedgerService,
  metering: MeteringService,
  options: ResolvedOptions,
  now: () => Date
): { orphans: OrphanDebitSweeper; reaper: HoldReaper } {
  const settings = {
    graceSeconds: options.settlement.graceSeconds,
    retentionSeconds: options.settlement.retentionSeconds
  }
  const orphans = new OrphanDebitSweeper(walletStore, ledger, settings, now, (owed) =>
    metering.settleOwedEffects(owed)
  )
  const reaper = new HoldReaper(ledger, metering, options, now, undefined, orphans)
  return { orphans, reaper }
}

/** A metering service with wallets, budgets and settlement over in-memory stores, on a clock that moves only when told to. */
async function build(): Promise<{
  metering: MeteringService
  wallets: WalletService
  ledgerStore: InMemoryLedgerStore
  orphans: OrphanDebitSweeper
  reaper: HoldReaper
  balance: () => Promise<bigint>
  spent: () => Promise<bigint>
  advance: (seconds: number) => void
}> {
  let at = Date.now()
  const now = (): Date => new Date((at += 1))
  const ledgerStore = new InMemoryLedgerStore(now)
  const walletStore = new InMemoryWalletStore({ now })
  const pricingStore = new InMemoryPricingStore()
  const { options, walletOptions, budgetOptions } = fixtureOptions()
  const ledger = new LedgerService(ledgerStore, options)
  const wallets = new WalletService(walletStore, walletOptions)
  const budgets = new BudgetService(new InMemoryBudgetStore({ now }), ledger, budgetOptions, now)
  const metering = new MeteringService(
    ledger,
    new PricingService(options, pricingStore),
    new MarkupResolver(options),
    options,
    undefined,
    wallets,
    budgets,
    now
  )
  await seedPriceAndBudget(pricingStore, budgets)
  const { orphans, reaper } = sweepersOf(walletStore, ledger, metering, options, now)
  const balance = async (): Promise<bigint> => (await wallets.getBalance(WALLET)).nanoUsd
  const spent = async (): Promise<bigint> =>
    (await budgets.status('t1', { type: 'tenant', id: 't1' }))[0]?.spent.nanoUsd ?? -1n
  const advance = (seconds: number): void => void (at += seconds * 1000)
  return { metering, wallets, ledgerStore, orphans, reaper, balance, spent, advance }
}

type Built = Awaited<ReturnType<typeof build>>

/**
 * Run `seed` with the scope type and owner type checks switched off, so that it can store rows under a type entry refuses. Both checks
 * are restored before it returns.
 */
async function withoutTypeChecks<T>(seed: () => Promise<T>): Promise<T> {
  const spies = [jest.spyOn(guards, 'assertScopeType'), jest.spyOn(guards, 'assertOwnerType')]
  for (const spy of spies) spy.mockImplementation(() => undefined)
  try {
    return await seed()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

/** A funded wallet of the legacy owner. */
async function funded(): Promise<Built> {
  const built = await build()
  await withoutTypeChecks(() =>
    built.wallets.grant(WALLET, { amountNanoUsd: GRANT, idempotencyKey: 'g', reason: 'seed' })
  )
  return built
}

/** A funded wallet with one pending hold of the legacy scope. */
async function held(): Promise<Built & { hold: Hold }> {
  const built = await funded()
  const hold = await withoutTypeChecks(() => built.metering.hold(context(), ESTIMATE))
  expect(await built.balance()).toBeLessThan(GRANT)
  expect(await built.spent()).toBeGreaterThan(0n)
  return { ...built, hold }
}

/** The reason of the refusal `act` rejects with. */
async function reasonOf(act: Promise<unknown>): Promise<unknown> {
  const error = await act.then(
    () => {
      throw new Error('accepted')
    },
    (thrown: unknown) => thrown as AiTokensException
  )
  return error.getResponse()
}

describe('scope types at entry', () => {
  const entries: [string, string, (built: Built, type: string) => Promise<unknown>][] = [
    [
      'record()',
      'context.scope',
      (b, type) =>
        b.metering.record({
          usage: USAGE,
          context: context({ scope: { type: type as never, id: 'p1' }, enforce: true })
        })
    ],
    [
      'record() without enforcement',
      'context.scope',
      (b, type) =>
        b.metering.record({
          usage: USAGE,
          context: context({ scope: { type: type as never, id: 'p1' } })
        })
    ],
    [
      'hold()',
      'context.scope',
      (b, type) => b.metering.hold(context({ scope: { type: type as never, id: 'p1' } }), ESTIMATE)
    ],
    [
      'getStatus()',
      'scope',
      (b, type) => b.metering.getStatus('t1', { type: type as never, id: 'p1' })
    ]
  ]

  /** New spend on a scope of an unknown type is refused, with nothing written. */
  it.each(entries)('refuses an unknown scope type on %s', async (_name, argument, call) => {
    const built = await funded()
    const append = jest.spyOn(built.ledgerStore, 'append')
    for (const type of ['project', 'Tenant', '', 'toString', '__proto__']) {
      expect(await reasonOf(call(built, type))).toMatchObject({
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: `${argument}.type must be one of tenant, team, user or key` }
        }
      })
    }
    expect(append).not.toHaveBeenCalled()
    expect(await built.balance()).toBe(GRANT)
    expect(await built.spent()).toBe(0n)
  })

  /** Without an estimate there is no hold to refuse the scope, so `meter()` refuses it itself, before the metered call is made. */
  it.each([false, true])(
    'refuses an unknown scope type on meter() before its function runs (system cost: %s)',
    async (isSystemCost) => {
      const built = await funded()
      const fn = jest.fn(() => Promise.resolve(USAGE))
      expect(
        await reasonOf(built.metering.meter(fn, context({ isSystemCost }), (usage) => usage))
      ).toMatchObject({
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'context.scope.type must be one of tenant, team, user or key' }
        }
      })
      expect(fn).not.toHaveBeenCalled()
      expect(await built.balance()).toBe(GRANT)
    }
  )

  /** A context with no usable payer is refused by name, also before the metered call is made. */
  it('refuses a context with no scope on meter() before its function runs', async () => {
    const built = await funded()
    const fn = jest.fn(() => Promise.resolve(USAGE))
    expect(
      await reasonOf(
        built.metering.meter(fn, context({ scope: undefined as never }), (usage) => usage)
      )
    ).toMatchObject({
      error: {
        code: 'AI_TOKENS_INVALID_CONFIG',
        details: { reason: 'context.scope must be an object' }
      }
    })
    expect(fn).not.toHaveBeenCalled()
  })

  /** A context with no tenant is refused by name before the metered call is made: the record is written under that tenant. */
  it('refuses a context with no tenant on meter() before its function runs', async () => {
    const built = await funded()
    const fn = jest.fn(() => Promise.resolve(USAGE))
    expect(
      await reasonOf(
        built.metering.meter(fn, context({ tenantId: undefined as never }), (usage) => usage)
      )
    ).toMatchObject({
      error: {
        code: 'AI_TOKENS_INVALID_CONFIG',
        details: { reason: 'context.tenantId must be a string' }
      }
    })
    expect(fn).not.toHaveBeenCalled()
  })

  /** A caller that passes no context at all gets the typed refusal, not a failed property read. */
  it.each([undefined, null])(
    'refuses %s as the context of meter() before its function runs',
    async (given) => {
      const built = await funded()
      const fn = jest.fn(() => Promise.resolve(USAGE))
      expect(
        await reasonOf(built.metering.meter(fn, given as never, (usage) => usage))
      ).toMatchObject({
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'context must be an object' }
        }
      })
      expect(fn).not.toHaveBeenCalled()
    }
  )

  /** The four scope types are unaffected. */
  it.each(['tenant', 'team', 'user', 'key'] as const)(
    'records, holds and reports for a %s scope',
    async (type) => {
      const built = await build()
      const scope = { type, id: 'a1' }
      if (type !== 'key')
        await built.wallets.grant(
          { tenantId: 't1', ownerType: type, ownerId: 'a1' },
          { amountNanoUsd: GRANT, idempotencyKey: 'g', reason: 'seed' }
        )
      await expect(
        built.metering.record({ usage: USAGE, context: context({ scope }) })
      ).resolves.toMatchObject({ scope })
      await expect(built.metering.hold(context({ scope }), ESTIMATE)).resolves.toBeDefined()
      await expect(built.metering.getStatus('t1', scope)).resolves.toMatchObject({
        hasAccess: true
      })
    }
  )
})

class Route {
  @Meter({ feature: 'chat.reply' })
  metered(): void {
    /* Never called: only the function itself is read. */
  }
}

/** A scope of a known type, so that the refusal under test is the text's and not the type's. */
const KNOWN_SCOPE = { type: 'user', id: 'a1' } as const

/** A route whose feature is over the record bound: on the resolver path the call's feature is the decorator's. */
class LongFeatureRoute {
  @Meter({ feature: 'f'.repeat(257) })
  metered(): void {
    /* Never called: only the function itself is read. */
  }
}

/** A route whose preset names a provider no record can be written under, on either source of the payer. */
class BadPresetRoute {
  @Meter({
    feature: 'f',
    preset: {
      provider: 'p'.repeat(257),
      normalizer: (raw: unknown) => raw,
      ratingMode: 'rate-table'
    } as never
  })
  metered(): void {
    /* Never called: only the function itself is read. */
  }
}

/** Run the interceptor over a route whose payer comes from the host's resolver, or from the guard's request enrichment. */
function intercept(
  built: Built,
  payer: unknown,
  from: 'resolver' | 'guard',
  handler: () => unknown,
  route: typeof Route = Route
): Promise<unknown> {
  const request =
    from === 'guard'
      ? { aiTokens: { status: [], context: payer } as unknown as RequestAiTokens }
      : {}
  const http = { getRequest: (): object => request, getResponse: (): object => ({}) }
  const execution = asHttp({
    getHandler: () => Reflect.get(route.prototype, 'metered') as unknown,
    getClass: () => route,
    switchToHttp: () => http
  })
  const next: CallHandler = { handle: () => defer(() => of(handler())) }
  const interceptor = new MeteringInterceptor(new Reflector(), built.metering, {
    scopeResolver: () => payer as MeteringContext
  })
  return lastValueFrom(interceptor.intercept(execution, next))
}

describe('MeteringInterceptor without a hold', () => {
  /** Nothing records what the handler spends for an unknown scope type, so the handler is not run. */
  it.each(['resolver', 'guard'] as const)(
    'refuses an unknown scope type from the %s before the handler runs',
    async (from) => {
      const built = await funded()
      const append = jest.spyOn(built.ledgerStore, 'append')
      const settleFailed = jest.spyOn(built.metering, 'reportSettleFailure')
      const handler = jest.fn(() => ({ usage: USAGE }))
      expect(await reasonOf(intercept(built, context(), from, handler))).toMatchObject({
        error: {
          code: 'AI_TOKENS_INVALID_CONFIG',
          details: { reason: 'context.scope.type must be one of tenant, team, user or key' }
        }
      })
      expect(handler).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
      expect(settleFailed).not.toHaveBeenCalled()
      expect(await built.balance()).toBe(GRANT)
    }
  )

  /** A scope id the record bound refuses is refused before the handler runs, from either source of the payer. */
  it.each(['resolver', 'guard'] as const)(
    'refuses a scope id over the record bound from the %s before the handler runs',
    async (from) => {
      const built = await build()
      const append = jest.spyOn(built.ledgerStore, 'append')
      const handler = jest.fn(() => ({ usage: USAGE }))
      const payer = context({ scope: { type: 'user', id: 'a'.repeat(257) } })
      const refusal = await reasonOf(intercept(built, payer, from, handler))
      expect(refusal).toMatchObject({ error: { code: 'AI_TOKENS_INVALID_CONFIG' } })
      expect(JSON.stringify(refusal)).toContain('context.scope.id')
      expect(handler).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
    }
  )

  /**
   * Every text of the payer's context is checked before the handler runs, from either source of the payer: a call served and then refused
   * at the record is spend nothing meters. The provider, model and operation of the usage come from the handler's result, so they can only
   * be checked after it.
   */
  describe.each(['resolver', 'guard'] as const)(
    'a record text over the bound from the %s',
    (from) => {
      it.each([
        ['context.beneficiary.type', { beneficiary: { type: 'u'.repeat(257), id: 'b1' } }],
        ['context.beneficiary.id', { beneficiary: { type: 'user', id: 'b'.repeat(257) } }],
        ['context.baseModel', { baseModel: 'm'.repeat(257) }],
        ['context.systemCostCategory', { systemCostCategory: 'c'.repeat(257) }],
        ['context.baseModel', { baseModel: 'm\u0007' }],
        ['context.beneficiary.id', { beneficiary: { type: 'user', id: 'b\u0000' } }]
      ] as const)('refuses %s before the handler runs', async (field, over) => {
        const built = await build()
        const append = jest.spyOn(built.ledgerStore, 'append')
        const handler = jest.fn(() => ({ usage: USAGE }))
        const refusal = await reasonOf(
          intercept(
            built,
            context({ scope: KNOWN_SCOPE, ...(over as Partial<MeteringContext>) }),
            from,
            handler
          )
        )
        expect(refusal).toMatchObject({ error: { code: 'AI_TOKENS_INVALID_CONFIG' } })
        expect(JSON.stringify(refusal)).toContain(field)
        expect(handler).not.toHaveBeenCalled()
        expect(append).not.toHaveBeenCalled()
      })
    }
  )

  /** On the guard path the feature is the request's, on the resolver path the decorator's: each is refused before the handler runs. */
  it('refuses a feature over the bound from the guard before the handler runs', async () => {
    const built = await build()
    const append = jest.spyOn(built.ledgerStore, 'append')
    const handler = jest.fn(() => ({ usage: USAGE }))
    const refusal = await reasonOf(
      intercept(built, context({ scope: KNOWN_SCOPE, feature: 'f'.repeat(257) }), 'guard', handler)
    )
    expect(JSON.stringify(refusal)).toContain('context.feature')
    expect(handler).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
  })

  it('refuses a decorator feature over the bound from the resolver before the handler runs', async () => {
    const built = await build()
    const append = jest.spyOn(built.ledgerStore, 'append')
    const handler = jest.fn(() => ({ usage: USAGE }))
    const refusal = await reasonOf(
      intercept(built, context({ scope: KNOWN_SCOPE }), 'resolver', handler, LongFeatureRoute)
    )
    expect(JSON.stringify(refusal)).toContain('context.feature')
    expect(handler).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
  })

  /** A preset provider the bound refuses is spend nothing meters once the handler has run, so it is refused before. */
  it.each(['resolver', 'guard'] as const)(
    'refuses a preset provider over the bound from the %s before the handler runs',
    async (from) => {
      const built = await build()
      const append = jest.spyOn(built.ledgerStore, 'append')
      const handler = jest.fn(() => ({ usage: USAGE }))
      const refusal = await reasonOf(
        intercept(built, context({ scope: KNOWN_SCOPE }), from, handler, BadPresetRoute)
      )
      expect(JSON.stringify(refusal)).toContain('preset.provider')
      expect(handler).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
    }
  )

  /** A known scope type runs the handler and records what it returned. */
  it('runs the handler and records for a known scope type', async () => {
    const built = await build()
    await built.wallets.grant(
      { tenantId: 't1', ownerType: 'user', ownerId: 'a1' },
      { amountNanoUsd: GRANT, idempotencyKey: 'g', reason: 'seed' }
    )
    const append = jest.spyOn(built.ledgerStore, 'append')
    const result = { usage: USAGE }
    await expect(
      intercept(built, context({ scope: { type: 'user', id: 'a1' } }), 'resolver', () => result)
    ).resolves.toBe(result)
    expect(append).toHaveBeenCalledTimes(1)
  })
})

describe('a row stored under another scope type drains', () => {
  beforeEach(() => void jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
  afterEach(() => void jest.restoreAllMocks())

  /** Releasing gives the whole reservation back to the wallet and the budget. */
  it('releases a hold', async () => {
    const built = await held()
    await built.metering.release(built.hold, CALLER, 'abandoned')
    expect(await built.balance()).toBe(GRANT)
    expect(await built.spent()).toBe(0n)
  })

  /** Capturing settles the difference, and reversing the captured record returns the rest. */
  it('captures a hold, then reverses the record', async () => {
    const built = await held()
    const record = await built.metering.capture(built.hold, CALLER, USAGE)
    expect(record.status).toBe('posted')
    expect(record.billedCostNanoUsd).toBeGreaterThan(0n)
    expect(await built.balance()).toBe(GRANT - record.billedCostNanoUsd)
    expect(await built.spent()).toBe(record.billedCostNanoUsd)
    await built.metering.reverse(record.id, 'refunded')
    expect(await built.balance()).toBe(GRANT)
    expect(await built.spent()).toBe(0n)
  })

  /** The reaper reclaims an expired hold. */
  it('reaps an expired hold', async () => {
    const built = await held()
    built.advance(3_601)
    await built.reaper.sweep()
    expect(await built.balance()).toBe(GRANT)
    expect(await built.spent()).toBe(0n)
    expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
  })

  /** A capture whose wallet leg failed keeps its marker, and the sweep finishes it. */
  it('sweeps the effects a capture still owes', async () => {
    const built = await held()
    jest.spyOn(built.wallets, 'settleAdjustment').mockRejectedValueOnce(new Error('wallet down'))
    await expect(built.metering.capture(built.hold, CALLER, USAGE)).rejects.toThrow('wallet down')
    built.advance(GRACE + 1)
    await built.reaper.sweep()
    const record = await built.ledgerStore.findById(built.hold.id)
    expect(await built.balance()).toBe(GRANT - (record?.billedCostNanoUsd ?? 0n))
    expect(await built.spent()).toBe(record?.billedCostNanoUsd)
  })

  /** A debit whose append failed, with no row behind it, is refunded by the sweep. */
  it('sweeps a debit no row stands behind', async () => {
    const built = await funded()
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await withoutTypeChecks(async () => {
      await expect(built.metering.hold(context({ idempotencyKey: 'k' }), ESTIMATE)).rejects.toThrow(
        'connection reset'
      )
    })
    expect(await built.balance()).toBeLessThan(GRANT)
    built.advance(GRACE + 1)
    await built.orphans.sweep()
    expect(await built.balance()).toBe(GRANT)
  })
})
