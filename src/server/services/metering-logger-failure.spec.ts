/**
 * @fileoverview A host logger that throws does not fail `record()`: the usage row is posted, a sink and an event listener that fail
 * are written to a logger that throws too, and the call still resolves with the posted record.
 * @layer test
 */
import { Logger } from '@nestjs/common'
import type { ModuleRef } from '@nestjs/core'
import type { NormalizedUsage } from '../../shared'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import type { ResolvedAiTokensOptions } from '../config'
import { EventDispatcher } from '../events/event-dispatcher'
import { createMeteringEventHooks } from '../events/event-hooks'
import type { MeteringContext } from '../interfaces'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'

const CONTEXT: MeteringContext = {
  tenantId: 'tenant-1',
  scope: { type: 'user', id: 'u1' },
  feature: 'chat.reply'
}

const USAGE: NormalizedUsage = {
  provider: 'openai',
  model: 'gpt-5',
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

describe('MeteringService.record with a host logger that throws', () => {
  /** A sink and an emitter listener fail and the logger throws on each line: record() still resolves with the posted record. */
  it('resolves with the posted record when a sink, a listener and the logger all throw', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {
      throw new Error('logger down')
    })
    const options = {
      ratingMode: 'rate-table',
      markup: 1,
      ledger: { hashChain: false },
      pricing: { strict: true, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
      holds: { ttlSeconds: 60, reaperIntervalSeconds: 300 },
      wallets: { enabled: false },
      budgets: { enabled: false },
      events: { emitter: true, sink: { deliver: () => Promise.reject(new Error('webhook down')) } }
    } as unknown as ResolvedAiTokensOptions
    const emitter = {
      emit: (): never => {
        throw new Error('listener boom')
      }
    }
    const dispatcher = new EventDispatcher({ get: () => emitter } as unknown as ModuleRef, options)
    await dispatcher.onModuleInit()
    const ledgerStore = new InMemoryLedgerStore()
    const pricingStore = new InMemoryPricingStore()
    await pricingStore.upsertPrice({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: 1_250_000_000n,
      outputNanoUsdPerMillion: 10_000_000_000n,
      effectiveFrom: new Date(0)
    })
    const service = new MeteringService(
      new LedgerService(ledgerStore, options),
      new PricingService(options, pricingStore),
      new MarkupResolver(options),
      options,
      createMeteringEventHooks(dispatcher)
    )

    const result = await service.record({ usage: USAGE, context: CONTEXT })

    expect(result.tenantId).toBe('tenant-1')
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
})
