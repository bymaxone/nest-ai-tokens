/**
 * @fileoverview The observability subpath on top of the real server module: an event emitted by the metering service reaches a
 * metric through the library's own tap, with nothing stubbed between them.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { Registry } from '@prometheus-io/client'
import {
  BymaxAiTokensModule,
  MeteringService,
  type NormalizedUsage
} from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { putPrice } from '../../test/fakes/put-price'
import { AiTokensMetrics } from './metrics.contributor'
import { AiTokensObservabilityModule } from './observability.module'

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

/** Read the value of one series from a registry, or undefined when it has no sample. */
async function sample(
  registry: Registry,
  name: string,
  labels: Record<string, string> = {}
): Promise<number | undefined> {
  const metric = await registry.getSingleMetric(name)?.get()
  return metric?.values.find((each) =>
    Object.entries(labels).every(([key, value]) => each.labels[key] === value)
  )?.value
}

describe('the observability module over the real server module', () => {
  /** A recorded usage is counted by the contributor through the tap the server module provides, and its spend is added once. */
  it('turns a recorded usage into the consumption and spend series', async () => {
    const store = makeFullStore()
    await putPrice(store, {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: 1_250_000_000n,
      outputNanoUsdPerMillion: 10_000_000_000n,
      unitRates: {},
      effectiveFrom: new Date(0)
    })
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxAiTokensModule.forRoot({ store, pricing: { seedFromSnapshot: false } }),
        AiTokensObservabilityModule
      ]
    }).compile()
    await moduleRef.init()
    try {
      const registry = new Registry()
      moduleRef.get(AiTokensMetrics).registerMetrics(registry)
      const record = await moduleRef.get(MeteringService).record({
        usage: USAGE,
        context: {
          tenantId: 'tenant-1',
          scope: { type: 'user', id: 'u1' },
          feature: 'chat.reply'
        }
      })
      expect(record.billedCostNanoUsd).toBeGreaterThan(0n)
      expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(
        1
      )
      expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(
        Number(record.billedCostNanoUsd)
      )
    } finally {
      await moduleRef.close()
    }
  })
})
