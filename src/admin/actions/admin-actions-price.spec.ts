/**
 * @fileoverview The price action of the admin plane: what a save accepts and stores, what it refuses before the store is written, how a
 * scheduled version is dated and replaced, and that the pricing service's own audit event is the only one recorded.
 * @layer test
 */

import { runInNewContext } from 'node:vm'
import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { AiTokensEvent, AiTokensException } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../../test/fakes/full-store'
import { BymaxAiTokensAdminModule } from '../admin.module'
import { AI_TOKENS_ERROR_STATUS } from '../../server/errors/ai-tokens-error-status'
import { AiTokensAdminActionsService } from './admin-actions.service'

type Compiled = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

const booted: Compiled[] = []

afterEach(async () => {
  await Promise.all(booted.splice(0).map((moduleRef) => moduleRef.close()))
})

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const HOUR = 3_600_000

/** The code a typed refusal carries, and the argument it names. */
function refusal(error: unknown): { code: string; argument: unknown } {
  const body = (error as AiTokensException).getResponse() as {
    error: { code: string; details?: { argument?: unknown } }
  }
  return { code: body.error.code, argument: body.error.details?.argument }
}

/** What a rejected promise threw. */
async function refused(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

interface Harness {
  readonly actions: AiTokensAdminActionsService
  /** The pricing service the admin plane calls, for a direct call. */
  readonly pricing: { upsertPrice(input: object, options?: object): Promise<unknown> }
  readonly writes: string[]
  /** The versions the store holds of the model `save` writes, newest first. */
  readonly history: () => Promise<unknown[]>
  readonly audits: AiTokensEvent[]
  /** The types of the events the sink rejected. */
  readonly rejected: string[]
}

/** The store, with every call that writes a price noted in `writes`. */
function recordingStore<T extends object>(base: T, writes: string[]): T {
  return new Proxy(base, {
    get(target, name, receiver): unknown {
      const member: unknown = Reflect.get(target, name, receiver)
      if (typeof member !== 'function') return member
      return (...args: unknown[]): unknown => {
        if (name === 'upsertPriceVersion') writes.push('upsertPriceVersion')
        return Reflect.apply(member, target, args)
      }
    }
  })
}

/** Both modules over a store that records the calls that write a price. */
async function boot(options: { throwing?: boolean } = {}): Promise<Harness> {
  const writes: string[] = []
  const base = makeFullStore()
  const store = recordingStore(base, writes)
  const audits: AiTokensEvent[] = []
  const rejected: string[] = []
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      if (event.type === 'ai_tokens.audit') audits.push(event)
      if (options.throwing !== true) return Promise.resolve()
      rejected.push(event.type)
      return Promise.reject(new Error('sink down'))
    }
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store,
        scopeResolver: (): never => {
          throw new Error('unused')
        },
        events: { sink }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  booted.push(moduleRef)
  await moduleRef.init()
  const actions = moduleRef.get(AiTokensAdminActionsService)
  const context = Reflect.get(actions, 'price') as { read: object; pricing: object }
  Reflect.set(context.read, 'now', () => new Date(NOW))
  Reflect.set(context.pricing, 'now', () => NOW)
  writes.length = 0
  return {
    actions,
    pricing: context.pricing as Harness['pricing'],
    writes,
    history: () => base.getPriceHistory('openai', 'gpt-test', 'chat'),
    audits,
    rejected
  }
}

/** A save's parameters, with `over` replacing members and `undefined` removing one. */
function save(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    provider: 'openai',
    model: 'gpt-test',
    operation: 'chat',
    rates: { inputNanoUsdPerMillion: '1000', outputNanoUsdPerMillion: '4000' },
    reason: 'contract change',
    actor: 'op-1',
    ...over
  }
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined))
}

describe('price actions: a save', () => {
  it('stores a version dated now, answers it as a view and records one audit event with the actor and reason', async () => {
    const { actions, writes, audits } = await boot()
    const view = await actions.upsertPrice(save({ reason: '  contract change  ' }))
    expect(view).toMatchObject({
      provider: 'openai',
      model: 'gpt-test',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: '1000',
      outputNanoUsdPerMillion: '4000',
      cacheReadNanoUsdPerMillion: '0',
      tierThresholdTokens: null,
      tierInputNanoUsdPerMillion: null,
      unitRates: {},
      state: 'current',
      source: 'manual'
    })
    expect(writes).toEqual(['upsertPriceVersion'])
    const actions_ = audits.filter((event) => event.type === 'ai_tokens.audit')
    expect(actions_).toHaveLength(1)
    expect(actions_[0]).toMatchObject({
      data: { actor: 'op-1', action: 'ai_tokens.price.upserted' }
    })
    expect(JSON.stringify(actions_[0])).toContain('contract change')
    expect(JSON.stringify(actions_[0])).not.toContain('  contract change')
  })

  it('takes every optional member and stores it', async () => {
    const { actions } = await boot()
    const view = await actions.upsertPrice(
      save({
        serviceTier: 'priority',
        rates: {
          inputNanoUsdPerMillion: '1',
          tierInputNanoUsdPerMillion: '2',
          tierOutputNanoUsdPerMillion: '3'
        },
        unitRates: { web_search_requests: '10000000' },
        tierThresholdTokens: 200_000,
        effectiveFrom: new Date(NOW + HOUR)
      })
    )
    expect(view).toMatchObject({
      serviceTier: 'priority',
      tierThresholdTokens: 200_000,
      tierInputNanoUsdPerMillion: '2',
      tierOutputNanoUsdPerMillion: '3',
      unitRates: { web_search_requests: '10000000' },
      effectiveFrom: new Date(NOW + HOUR).toISOString(),
      state: 'scheduled'
    })
  })

  it('stores a tier rate left out as null beside a threshold, and a base rate left out as 0', async () => {
    const { actions } = await boot()
    const view = await actions.upsertPrice(
      save({
        rates: { inputNanoUsdPerMillion: '5' },
        tierThresholdTokens: 200_000
      })
    )
    expect(view).toMatchObject({
      inputNanoUsdPerMillion: '5',
      outputNanoUsdPerMillion: '0',
      tierThresholdTokens: 200_000,
      tierInputNanoUsdPerMillion: null,
      tierOutputNanoUsdPerMillion: null
    })
  })

  it.each([0, 2_147_483_647])(
    'takes a threshold of %d, the two ends of what the column holds',
    async (threshold) => {
      const { actions } = await boot()
      const view = await actions.upsertPrice(save({ tierThresholdTokens: threshold }))
      expect(view.tierThresholdTokens).toBe(threshold)
    }
  )

  it('keeps the saved price and answers normally when the audit sink throws', async () => {
    const { actions, audits, writes, rejected } = await boot({ throwing: true })
    const view = await actions.upsertPrice(save())
    expect(view).toMatchObject({ provider: 'openai' })
    expect(writes).toEqual(['upsertPriceVersion'])
    expect(audits).toHaveLength(1)
    expect(rejected).toEqual(['ai_tokens.audit'])
  })

  it('takes an explicit 0 as a base rate, and tier rates beside a base rate and a threshold', async () => {
    const { actions } = await boot()
    const view = await actions.upsertPrice(
      save({
        rates: {
          inputNanoUsdPerMillion: '0',
          tierInputNanoUsdPerMillion: '7',
          tierOutputNanoUsdPerMillion: '9'
        },
        tierThresholdTokens: 200_000
      })
    )
    expect(view).toMatchObject({
      inputNanoUsdPerMillion: '0',
      tierInputNanoUsdPerMillion: '7',
      tierOutputNanoUsdPerMillion: '9',
      tierThresholdTokens: 200_000
    })
  })

  it('keeps a unit named __proto__ as a unit of its own', async () => {
    const { actions } = await boot()
    const params = save({ unitRates: JSON.parse('{"__proto__":"5"}') as unknown })
    const view = await actions.upsertPrice(params)
    expect(Object.keys(view.unitRates)).toEqual(['__proto__'])
  })

  it('refuses a rate above 2^63 - 1 as a bad query naming the rate, before the service', async () => {
    const { actions, writes } = await boot()
    const error = await refused(
      actions.upsertPrice(save({ rates: { inputNanoUsdPerMillion: '9'.repeat(30) } }))
    )
    expect(refusal(error)).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument: 'rates.inputNanoUsdPerMillion'
    })
    expect((error as AiTokensException).getStatus()).toBe(
      AI_TOKENS_ERROR_STATUS.AI_TOKENS_INVALID_QUERY
    )
    expect(writes).toEqual([])
  })
})

describe('price actions: scheduled versions', () => {
  it('refuses a version dated on or before a scheduled one unless replaceScheduled is true', async () => {
    const { actions, writes } = await boot()
    await actions.upsertPrice(save({ effectiveFrom: new Date(NOW + 2 * HOUR) }))
    writes.length = 0
    const error = await refused(actions.upsertPrice(save({ effectiveFrom: new Date(NOW + HOUR) })))
    expect(refusal(error)).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument: 'replaceScheduled'
    })
    expect((error as AiTokensException).getStatus()).toBe(
      AI_TOKENS_ERROR_STATUS.AI_TOKENS_INVALID_QUERY
    )
    const replaced = await actions.upsertPrice(
      save({ effectiveFrom: new Date(NOW + HOUR), replaceScheduled: true })
    )
    expect(replaced.state).toBe('scheduled')
    const kept = await refused(
      actions.upsertPrice(save({ effectiveFrom: new Date(NOW + HOUR), replaceScheduled: false }))
    )
    expect(refusal(kept)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'replaceScheduled' })
  })

  it('refuses a date in the past', async () => {
    const { actions, audits, history } = await boot()
    const error = await refused(actions.upsertPrice(save({ effectiveFrom: new Date(NOW - HOUR) })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'effectiveFrom' })
    expect(audits).toEqual([])
    expect(await history()).toEqual([])
  })

  it('leaves the current price as it was when a date in the past is refused', async () => {
    const { actions, history } = await boot()
    await actions.upsertPrice(save())
    const before = await history()
    expect(before).toHaveLength(1)
    const error = await refused(
      actions.upsertPrice(
        save({
          effectiveFrom: new Date(NOW - HOUR),
          rates: { inputNanoUsdPerMillion: '7', outputNanoUsdPerMillion: '9' }
        })
      )
    )
    expect(refusal(error).argument).toBe('effectiveFrom')
    expect(await history()).toEqual(before)
  })
})

describe('price actions: what is refused before the store is written', () => {
  const huge = new Date(Number.NaN)
  it.each([
    ['not an object', 'x', 'params'],
    ['a name it does not take', save({ markup: '1' }), 'markup'],
    ['a missing provider', save({ provider: undefined }), 'provider'],
    ['an empty model', save({ model: '' }), 'model'],
    ['an unknown operation', save({ operation: 'nap' }), 'operation'],
    ['the operation responses, which chat prices', save({ operation: 'responses' }), 'operation'],
    [
      'rates with only tier rates',
      save({ rates: { tierInputNanoUsdPerMillion: '5' }, tierThresholdTokens: 10 }),
      'rates'
    ],
    [
      'a tier rate without a threshold',
      save({ rates: { inputNanoUsdPerMillion: '1', tierOutputNanoUsdPerMillion: '5' } }),
      'rates'
    ],
    ['an unknown tier', save({ serviceTier: 'gold' }), 'serviceTier'],
    ['no rates', save({ rates: undefined }), 'rates'],
    ['an array of rates', save({ rates: [] }), 'rates'],
    ['an empty rates object', save({ rates: {} }), 'rates'],
    ['a rate name it does not take', save({ rates: { foo: '1' } }), 'rates'],
    [
      'a rate as a number',
      save({ rates: { inputNanoUsdPerMillion: 5 } }),
      'rates.inputNanoUsdPerMillion'
    ],
    [
      'a negative rate',
      save({ rates: { inputNanoUsdPerMillion: '-1' } }),
      'rates.inputNanoUsdPerMillion'
    ],
    [
      'a rate with a decimal point',
      save({ rates: { inputNanoUsdPerMillion: '1.5' } }),
      'rates.inputNanoUsdPerMillion'
    ],
    [
      'a rate of 31 digits',
      save({ rates: { inputNanoUsdPerMillion: '1'.repeat(31) } }),
      'rates.inputNanoUsdPerMillion'
    ],
    [
      'an empty rate',
      save({ rates: { inputNanoUsdPerMillion: '' } }),
      'rates.inputNanoUsdPerMillion'
    ],
    ['unitRates as an array', save({ unitRates: [] }), 'unitRates'],
    ['an empty unit name', save({ unitRates: { '': '1' } }), 'unitRates'],
    ['a unit rate as a number', save({ unitRates: { web: 1 } }), 'unitRates'],
    ['a fractional threshold', save({ tierThresholdTokens: 1.5 }), 'tierThresholdTokens'],
    ['a negative threshold', save({ tierThresholdTokens: -1 }), 'tierThresholdTokens'],
    [
      'a threshold above 32 bits',
      save({ tierThresholdTokens: 2_147_483_648 }),
      'tierThresholdTokens'
    ],
    ['a threshold as text', save({ tierThresholdTokens: '5' }), 'tierThresholdTokens'],
    ['a date as text', save({ effectiveFrom: '2027-01-01' }), 'effectiveFrom'],
    ['an invalid date', save({ effectiveFrom: huge }), 'effectiveFrom'],
    ['replaceScheduled as text', save({ replaceScheduled: 'true' }), 'replaceScheduled'],
    ['replaceScheduled as 1', save({ replaceScheduled: 1 }), 'replaceScheduled'],
    ['no reason', save({ reason: undefined }), 'reason'],
    ['a blank reason', save({ reason: '   ' }), 'reason'],
    ['a reason of 501 characters', save({ reason: 'r'.repeat(501) }), 'reason'],
    ['a reason with NUL', save({ reason: 'a\u0000b' }), 'reason'],
    ['no actor', save({ actor: undefined }), 'actor'],
    ['an actor with NUL', save({ actor: 'a\u0000b' }), 'actor']
  ])('%s', async (_label, params, argument) => {
    const { actions, writes, audits } = await boot()
    const error = await refused(actions.upsertPrice(params))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
    expect(writes).toEqual([])
    expect(audits).toEqual([])
  })

  it('takes a Date from another realm', async () => {
    const { actions } = await boot()
    const foreign = runInNewContext(`new Date(${String(NOW + HOUR)})`) as Date
    const view = await actions.upsertPrice(save({ effectiveFrom: foreign }))
    expect(view.state).toBe('scheduled')
  })
})

/** What a caller's own value can get wrong, and what the admin plane answers: the input, the argument named and the store writes attempted. */
const CALLER_REFUSALS: readonly (readonly [string, Record<string, unknown>, string, number])[] = [
  // The date rule runs inside the store, so the store is asked once and stores nothing.
  ['a date in the past', { effectiveFrom: new Date(NOW - 10 * 60_000) }, 'effectiveFrom', 1],
  ['a model that is empty once normalised', { model: 'models/' }, 'model', 0],
  ['a unit rate above 2^63 - 1', { unitRates: { searches: '9223372036854775808' } }, 'unitRates', 0]
]

describe('price actions: a refusal of a value the caller gave', () => {
  it('accepts a unit rate of exactly 2^63 - 1', async () => {
    const { actions } = await boot()
    const view = await actions.upsertPrice(save({ unitRates: { searches: '9223372036854775807' } }))
    expect(view.unitRates).toEqual({ searches: '9223372036854775807' })
  })

  it.each(CALLER_REFUSALS)(
    'answers %s as a bad query naming it',
    async (_name, over, argument, attempts) => {
      const { actions, writes, audits } = await boot()
      expect(writes).toEqual([])
      const error = await refused(actions.upsertPrice(save(over)))
      expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
      expect((error as AiTokensException).getStatus()).toBe(
        AI_TOKENS_ERROR_STATUS.AI_TOKENS_INVALID_QUERY
      )
      expect(audits).toEqual([])
      expect(writes).toHaveLength(attempts)
    }
  )

  it('accepts a date within the tolerance and refuses one just beyond it', async () => {
    const { actions } = await boot()
    expect((await actions.upsertPrice(save({ effectiveFrom: new Date(NOW - 4_000) }))).state).toBe(
      'current'
    )
    const error = await refused(
      actions.upsertPrice(save({ model: 'other', effectiveFrom: new Date(NOW - 6_000) }))
    )
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'effectiveFrom' })
  })

  it('answers a direct call of the service with the canonical configuration refusal, with the mark in neither its body nor its JSON', async () => {
    const { pricing } = await boot()
    const error = (await refused(
      pricing.upsertPrice({
        provider: 'openai',
        model: 'gpt-test',
        operation: 'chat',
        inputNanoUsdPerMillion: 1000n,
        outputNanoUsdPerMillion: 4000n,
        effectiveFrom: new Date(NOW - HOUR)
      })
    )) as AiTokensException
    expect(error.getStatus()).toBe(AI_TOKENS_ERROR_STATUS.AI_TOKENS_INVALID_CONFIG)
    // The whole body is the canonical refusal, with no mark in it.
    expect(JSON.parse(JSON.stringify(error.getResponse()))).toEqual({
      error: {
        code: 'AI_TOKENS_INVALID_CONFIG',
        message:
          'The AI tokens module configuration is invalid; check markup, limits, currency/fx, and store port methods.',
        details: { reason: 'effectiveFrom must not be in the past' }
      }
    })
    expect(Object.keys(error)).not.toContain('argument')
    expect(JSON.stringify(error)).not.toMatch(/caller|argument/)
  })

  it('names the actor when the actor is not text', async () => {
    const { actions } = await boot()
    const error = await refused(actions.upsertPrice(save({ actor: 12 })))
    expect(refusal(error).argument).toBe('actor')
  })
})
