/**
 * @fileoverview A model id that normalizes to nothing: an upsert refuses it, and the prefix match never lets a row that
 * already holds one answer another model.
 * @layer server
 */

import type { AiTokensException } from '../errors'
import type { ResolvedAiTokensOptions } from '../config'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { PricingService } from './pricing.service'

const AT = new Date('2026-06-01T00:00:00.000Z')
const EMPTY_IDS = ['models/', 'us.', 'EU.', '   ']

function service(store: InMemoryPricingStore): PricingService {
  const pricing = { seedFromSnapshot: false, strict: true, cacheTtlMs: 300_000, modelAliases: {} }
  return new PricingService({ pricing } as ResolvedAiTokensOptions, store)
}

function hold(store: InMemoryPricingStore, model: string): Promise<unknown> {
  return store.upsertPrice({
    provider: 'openai',
    model,
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_000_000_000n,
    effectiveFrom: new Date(0)
  })
}

describe('a model id that normalizes to nothing', () => {
  /** Invariant: such an id is refused before the store is read or written, with the code the other bad fields use. */
  it.each(EMPTY_IDS)('refuses to price %j and writes nothing', async (model) => {
    const store = new InMemoryPricingStore()
    const write = jest.spyOn(store, 'upsertPriceVersion')
    const refused = await service(store)
      .upsertPrice({
        provider: 'openai',
        model,
        operation: 'chat',
        effectiveFrom: new Date(0)
      })
      .catch((error: unknown) => error as AiTokensException)
    expect(refused).toMatchObject({ response: { error: { code: 'AI_TOKENS_INVALID_CONFIG' } } })
    expect(JSON.stringify((refused as AiTokensException).getResponse())).toContain(
      'must name a model'
    )
    expect(write).not.toHaveBeenCalled()
  })

  /** Invariant: a stored row with such an id answers its own exact id and never another model by prefix. */
  it.each(EMPTY_IDS.slice(0, 2))('lets a stored %j row answer only itself', async (model) => {
    const store = new InMemoryPricingStore()
    await hold(store, model)
    const pricing = service(store)
    const query = { provider: 'openai', operation: 'chat', at: AT } as const
    expect((await pricing.resolveRate({ ...query, model }))?.model).toBe(model)
    await expect(pricing.resolveRate({ ...query, model: 'gpt-5' })).rejects.toThrow(
      'No effective-dated price was found'
    )
  })

  /** Invariant: skipping the empty candidate keeps the longest real prefix. */
  it('still resolves the longest real prefix next to such a row', async () => {
    const store = new InMemoryPricingStore()
    await hold(store, 'models/')
    await hold(store, 'gpt-5')
    const rate = await service(store).resolveRate({
      provider: 'openai',
      model: 'gpt-5-turbo',
      operation: 'chat',
      at: AT
    })
    expect(rate?.model).toBe('gpt-5')
  })
})
