/**
 * @fileoverview The points of the realm guard that a later guard hides from a test of the error code alone: each row leaves the realm dirty
 * where only that point stands between it and what it protects (a token total, a price, a multiplier, a value of the host, a read of
 * what the caller passed).
 * @layer server
 */

import { rig } from '../test/fakes/call-registry'
import { defined } from '../test/fakes/defined'
import { InMemoryPricingStore } from '../test/fakes/in-memory-pricing-store'
import { makeFullStore } from '../test/fakes/full-store'
import { applyDefaults } from './server/config'
import { AiTokensException } from './server/errors'
import { MarkupResolver } from './server/services/markup.resolver'
import { MeteringService } from './server/services/metering.service'
import { PricingService } from './server/services/pricing.service'
import { settled } from './server/utils/host-settled'
import { holdOwnerArguments, recordInput } from './server/utils/metering-arguments'
import { assertCleanRealm } from './server/utils/prototype-guard'

const values = Object.values

/** Replaces a built-in the money path reads, which is what a dirty realm is. */
function dirty(): void {
  ;(Object as { values: unknown }).values = (): unknown[] => []
}

/** The code of the typed refusal a call raises, or `undefined` when it returns. */
async function codeOf(run: () => unknown): Promise<string | undefined> {
  try {
    await run()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { code: string } }).error.code
  } finally {
    ;(Object as { values: unknown }).values = values
  }
  return undefined
}

/** Makes the private step `name` of a service leave the realm dirty once it has answered. */
function dirtyAfter(owner: object, name: string): jest.SpyInstance {
  const original = Reflect.get(owner, name) as (...given: unknown[]) => Promise<unknown>
  return jest.spyOn(owner as never, name as never).mockImplementation(async function (
    this: unknown,
    ...given: unknown[]
  ) {
    const answer = await original.apply(this, given)
    dirty()
    return answer
  } as never)
}

/** An object whose every read of `name` is counted. */
function watched(name: string): { given: object; read: jest.Mock } {
  const read = jest.fn(() => 'openai')
  return { given: Object.defineProperty({}, name, { get: read, enumerable: true }), read }
}

const MARKUP_CONTEXT = {
  scope: { type: 'user', id: 'u' },
  provider: 'openai',
  model: 'gpt-4o',
  operation: 'chat',
  serviceTier: 'standard'
} as const

describe('a dirty realm at a guard that a later one would hide', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  /** The amounts of a settlement are computed after the markup answers: a built-in replaced by then must not run over them. */
  it('does not total the tokens of a settlement with a replaced built-in', async () => {
    const { calls } = await rig()
    const capture = defined(calls['metering.capture'])
    const args = await capture.base()
    const resolve = Reflect.get(MarkupResolver.prototype, 'resolve')
    const reduce = Reflect.get(Array.prototype, 'reduce') as (...given: unknown[]) => unknown
    let totalled = 0
    jest.spyOn(MarkupResolver.prototype, 'resolve').mockImplementation(async function (
      this: MarkupResolver,
      ...given
    ) {
      const markup = await resolve.apply(this, given)
      Reflect.set(Array.prototype, 'reduce', function (this: unknown[], ...call: unknown[]) {
        if (this.includes('inputTokens')) totalled += 1
        return reduce.apply(this, call)
      })
      return markup
    })
    let code: string | undefined
    try {
      code = await codeOf(() => capture.run(args))
    } finally {
      Reflect.set(Array.prototype, 'reduce', reduce)
    }
    expect(code).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(totalled).toBe(0)
  })

  it('does not hand out a settled record loaded into a dirty realm', async () => {
    const { calls } = await rig()
    const capture = defined(calls['metering.capture'])
    const args = await capture.base()
    await capture.run(args)
    dirtyAfter(MeteringService.prototype, 'loadHoldRecord')
    expect(await codeOf(() => capture.run(args))).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  it('does not hand back what resolving a price answered', async () => {
    const options = applyDefaults({
      store: makeFullStore(),
      pricing: { seedFromSnapshot: false, strict: false }
    })
    const pricing = new PricingService(options, new InMemoryPricingStore())
    dirtyAfter(PricingService.prototype, 'resolveUncached')
    expect(
      await codeOf(() =>
        pricing.resolveRate({
          provider: 'openai',
          model: 'gpt-4o',
          operation: 'chat',
          at: new Date()
        })
      )
    ).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  it('does not apply a multiplier of the host policy', async () => {
    const resolver = new MarkupResolver({ markup: { resolve: () => Promise.resolve(2) } })
    dirtyAfter(MarkupResolver.prototype, 'invokePolicy')
    expect(await codeOf(() => resolver.resolve(MARKUP_CONTEXT))).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  it('does not hand on what a host resolved with', async () => {
    const pending = new Promise<number>((resolve) => {
      setImmediate(() => {
        dirty()
        resolve(1)
      })
    })
    expect(await codeOf(() => settled(pending))).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  it('does not read the request for a rate', async () => {
    const options = applyDefaults({ store: makeFullStore() })
    const pricing = new PricingService(options, new InMemoryPricingStore())
    const { given, read } = watched('provider')
    dirty()
    expect(await codeOf(() => pricing.resolveRate(given as never))).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(read).not.toHaveBeenCalled()
  })

  it('does not read the input of a record', async () => {
    const { given, read } = watched('usage')
    dirty()
    expect(await codeOf(() => recordInput(given as never))).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(read).not.toHaveBeenCalled()
  })

  it('does not read the hold or the caller of a settlement', async () => {
    const hold = watched('id')
    const caller = watched('tenantId')
    dirty()
    expect(await codeOf(() => holdOwnerArguments(hold.given as never, caller.given as never))).toBe(
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(hold.read).not.toHaveBeenCalled()
    expect(caller.read).not.toHaveBeenCalled()
  })
})

describe('the refusal of a dirty realm', () => {
  /** A host logs the stack of what it catches: the refusal is built without a constructor, so the stack is attached by hand. */
  it('carries a stack that names the exception and leads to the caller', () => {
    let caught: unknown
    try {
      dirty()
      assertCleanRealm()
    } catch (error) {
      caught = error
    } finally {
      ;(Object as { values: unknown }).values = values
    }
    const { stack } = caught as Error
    expect(stack).toContain('AiTokensException: ')
    expect(stack).toContain('realm-guard-points.spec.ts')
  })
})
