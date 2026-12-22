/**
 * @fileoverview The texts a record is written under are bounded where they enter, so every group a usage summary can form has a key a cursor can carry.
 * @layer server
 */
import type { HoldEstimate, MeteringContext } from '../interfaces'
import type { NormalizedUsage } from '../../shared'
import { build, type Built } from '../../../test/fakes/metering-harness'
import { codeOf, context, ESTIMATE_A, normalized } from '../../../test/fakes/metering-data'
import { PricingService } from './pricing.service'
import { MAX_RECORD_TEXT_LENGTH } from '../utils/argument-guards'

/** The reason of a refusal, or `undefined` when the call resolved. */
async function reasonOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
    return undefined
  } catch (error) {
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
    const body = (
      error as { getResponse(): { error: { details: { reason: string } } } }
    ).getResponse()
    return body.error.details.reason
  }
}

/** A text of `length` UTF-16 units. */
const text = (length: number): string => 'a'.repeat(length)

/** One field of a record the bound applies to: how to put `value` there. */
interface Field {
  readonly name: string
  readonly context?: (value: string) => Partial<MeteringContext>
  readonly usage?: (value: string) => Partial<NormalizedUsage>
  readonly estimate?: (value: string) => HoldEstimate
}

const FIELDS: readonly Field[] = [
  { name: 'context.feature', context: (feature) => ({ feature }) },
  { name: 'context.systemCostCategory', context: (systemCostCategory) => ({ systemCostCategory }) },
  { name: 'context.baseModel', context: (baseModel) => ({ baseModel }) },
  {
    name: 'context.scope.id',
    context: (id) => ({ scope: { type: 'user', id } })
  },
  {
    name: 'context.beneficiary.type',
    context: (type) => ({ beneficiary: { type: type as 'user', id: 'b1' } })
  },
  {
    name: 'context.beneficiary.id',
    context: (id) => ({ beneficiary: { type: 'user', id } })
  },
  { name: 'usage.provider', usage: (provider) => ({ provider }) },
  { name: 'usage.model', usage: (model) => ({ model }) },
  { name: 'estimate.provider', estimate: (provider) => ({ ...ESTIMATE_A, provider }) },
  { name: 'estimate.model', estimate: (model) => ({ ...ESTIMATE_A, model }) }
]

/** Run the path of `field` with `value` there, on a service that rates nothing strictly. */
function run(built: Built, path: 'record' | 'hold', field: Field, value: string): Promise<unknown> {
  const ctx = context({ ...field.context?.(value) })
  if (path === 'record') {
    return built.service.record({ context: ctx, usage: normalized({ ...field.usage?.(value) }) })
  }
  return built.service.hold(ctx, field.estimate?.(value) ?? ESTIMATE_A)
}

/** Whether the field is written on the path: a usage on a record, an estimate on a hold, a context on both. */
function appliesTo(path: 'record' | 'hold', field: Field): boolean {
  if (field.usage !== undefined) return path === 'record'
  if (field.estimate !== undefined) return path === 'hold'
  return true
}

describe.each(['record', 'hold'] as const)('the text bound on %s', (path) => {
  describe.each(FIELDS.filter((field) => appliesTo(path, field)))('$name', (field) => {
    it('accepts a text of exactly the bound', async () => {
      const built = build({ strict: false })
      expect(await reasonOf(() => run(built, path, field, text(MAX_RECORD_TEXT_LENGTH)))).toBe(
        undefined
      )
    })

    it('refuses a text one unit over the bound, naming the field and the bound, and writes nothing', async () => {
      const built = build({ strict: false })
      const value = text(MAX_RECORD_TEXT_LENGTH + 1)
      const reason = await reasonOf(() => run(built, path, field, value))
      expect(reason).toContain(field.name)
      expect(reason).toContain(String(MAX_RECORD_TEXT_LENGTH))
      expect(reason).not.toContain(value)
      expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
    })

    it.each([
      ['NUL', '\u0000'],
      ['a newline', '\n'],
      ['a C1 control', '\u0085'],
      ['DEL', '\u007f']
    ])('refuses %s inside the text', async (_label, control) => {
      const built = build({ strict: false })
      const value = `a${control}b`
      const reason = await reasonOf(() => run(built, path, field, value))
      expect(reason).toContain(field.name)
      expect(reason).toMatch(/NUL character|control character/)
      expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
    })
  })
})

describe('the text bound on a price', () => {
  describe.each(['provider', 'model'] as const)('%s', (field) => {
    const put = (built: Built, value: string): Promise<unknown> =>
      new PricingService(
        {
          pricing: { strict: false, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} }
        } as never,
        built.pricingStore
      ).upsertPrice({
        provider: 'openai',
        model: 'gpt-5',
        operation: 'chat',
        inputNanoUsdPerMillion: 1n,
        outputNanoUsdPerMillion: 1n,
        effectiveFrom: new Date(Date.now() + 3_600_000),
        [field]: value
      } as never)

    it('accepts a text of exactly the bound', async () => {
      expect(await reasonOf(() => put(build(), text(MAX_RECORD_TEXT_LENGTH)))).toBe(undefined)
    })

    it('refuses one unit over the bound and a control character, naming the field', async () => {
      const over = await reasonOf(() => put(build(), text(MAX_RECORD_TEXT_LENGTH + 1)))
      expect(over).toContain(field)
      expect(over).toContain(String(MAX_RECORD_TEXT_LENGTH))
      const control = await reasonOf(() => put(build(), 'a\nb'))
      expect(control).toContain('control character')
    })
  })
})

describe('the text bound where no hold is made', () => {
  const OVER = text(MAX_RECORD_TEXT_LENGTH + 1)

  /** `meter()` without an estimate has no hold to refuse the text, so it refuses it itself, before the metered call is made. */
  it.each([
    ['scope.id', { scope: { type: 'user' as const, id: OVER } }, 'context.scope.id'],
    [
      'scope.id with a control character',
      { scope: { type: 'user' as const, id: 'a\nb' } },
      'context.scope.id'
    ],
    ['feature', { feature: OVER }, 'context.feature'],
    ['baseModel', { baseModel: OVER }, 'context.baseModel'],
    ['systemCostCategory', { systemCostCategory: 'a\nb' }, 'context.systemCostCategory'],
    [
      'beneficiary.type',
      { beneficiary: { type: OVER as 'user', id: 'b1' } },
      'context.beneficiary.type'
    ],
    [
      'beneficiary.id',
      { beneficiary: { type: 'user' as const, id: OVER } },
      'context.beneficiary.id'
    ]
  ])('refuses %s on meter() before its function runs', async (_label, over, field) => {
    const built = build({ strict: false })
    const fn = jest.fn(() => Promise.resolve(normalized()))
    const reason = await reasonOf(() =>
      built.service.meter(fn, context(over), (usage: unknown) => usage)
    )
    expect(reason).toContain(field)
    expect(fn).not.toHaveBeenCalled()
    expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
  })

  /** A host's own preset names the provider the record carries: an id the bound refuses is refused before the function is called. */
  it.each([
    ['over the bound', OVER],
    ['with a control character', 'deepseek\r']
  ])(
    'refuses a preset provider %s on meter() before its function runs',
    async (_label, provider) => {
      const built = build({ strict: false })
      const fn = jest.fn(() => Promise.resolve(normalized()))
      const preset = {
        provider,
        normalizer: (raw: unknown) => raw,
        ratingMode: 'rate-table'
      } as never
      const reason = await reasonOf(() =>
        built.service.meter(fn, context({ preset }), (usage: unknown) => usage)
      )
      expect(reason).toContain('context.preset.provider')
      expect(reason).not.toContain(provider)
      expect(fn).not.toHaveBeenCalled()
      expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
    }
  )

  /**
   * `record()` runs after the provider call and stores `usage.provider`, which is bounded on its own: a preset whose own provider is
   * refused but whose normalizer stamps a valid one still records. `input.preset` is the only preset `record()` reads.
   */
  it('records under the stamped provider when the preset of the input has a provider the bound refuses', async () => {
    const built = build({ strict: false })
    const preset = {
      provider: OVER,
      normalizer: () => normalized({ provider: 'openai' }),
      ratingMode: 'rate-table'
    } as never
    const recorded = await built.service.record({
      usage: { raw: true },
      preset,
      context: context()
    })
    expect(recorded.provider).toBe('openai')
    expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toHaveLength(1)
  })

  /** A token estimate and a bare context take their provider from the preset, so the preset is bounded too. */
  it.each([
    ['a tokens estimate', { tokens: 10 }],
    ['an amount estimate', { amountNanoUsd: 5n }]
  ])('refuses a preset provider over the bound on %s', async (_label, estimate) => {
    const built = build({ strict: false })
    const preset = { provider: OVER, model: 'm', operation: 'chat' } as never
    const reason = await reasonOf(() => built.service.hold(context({ preset }), estimate))
    expect(reason).toContain('context.preset.provider')
    expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
  })
})

describe('the text bound on the operation of a usage a normalizer returns', () => {
  /** The operation of a custom normalizer's result is not held to the known list, and a summary groups by it. */
  it.each([
    ['one unit over the bound', text(MAX_RECORD_TEXT_LENGTH + 1)],
    ['a control character', 'a\nb']
  ])('refuses %s, naming the field, and writes nothing', async (_label, operation) => {
    const built = build({ strict: false })
    const reason = await reasonOf(() =>
      built.service.record({
        context: context(),
        usage: {},
        normalizer: () => normalized({ operation: operation as NormalizedUsage['operation'] })
      })
    )
    expect(reason).toContain('usage.operation')
    expect(await built.ledgerStore.query({ tenantId: 'tenant-1' })).toEqual([])
  })
})
