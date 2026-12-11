/**
 * @fileoverview The library on the registry of `@bymax-one/nest-core`: its series are collectors of the one registry every
 * contributor of the host is handed, the scrape endpoint serves them, and the client's global registry holds none of them.
 * @layer test
 */

import { BymaxCoreModule, BYMAX_METRICS_REGISTRY } from '@bymax-one/nest-core'
import {
  BymaxMetricsContributor,
  type IMetricsContributor,
  type MetricsRegistry
} from '@bymax-one/nest-core/metrics'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Server } from 'node:http'
import { register, Registry } from '@prometheus-io/client'
import request from 'supertest'
import { makeFullStore } from '../../test/fakes/full-store'
import { AiTokensObservabilityModule } from './observability.module'

const SERIES = [
  'bymax_ai_tokens_consumptions_total',
  'bymax_ai_tokens_spend_nano_usd_total',
  'bymax_ai_tokens_holds_reaped_total',
  'bymax_ai_tokens_holds_active'
]

/** Another library of the host, which keeps the registry it is handed. */
@BymaxMetricsContributor()
@Injectable()
class OtherLibraryMetrics implements IMetricsContributor {
  registry: MetricsRegistry | undefined

  registerMetrics(registry: MetricsRegistry): void {
    this.registry = registry
  }
}

describe('the series of the library on the registry of nest-core', () => {
  /** One registry instance serves the library, any other contributor and the endpoint. */
  it('registers them on the registry every contributor is handed, which the endpoint serves', async () => {
    const store = { ...makeFullStore(), countActiveHolds: () => Promise.resolve(0) }
    const moduleRef = await Test.createTestingModule({
      imports: [
        BymaxCoreModule.forRoot({ metrics: { enabled: true, collectDefaultMetrics: false } }),
        BymaxAiTokensModule.forRoot({ store, pricing: { seedFromSnapshot: false } }),
        AiTokensObservabilityModule
      ],
      providers: [OtherLibraryMetrics]
    }).compile()
    const app = moduleRef.createNestApplication()
    await app.init()
    try {
      const registry = app.get<Registry>(BYMAX_METRICS_REGISTRY, { strict: false })
      expect(registry).toBeInstanceOf(Registry)
      expect(app.get(OtherLibraryMetrics).registry).toBe(registry)
      for (const name of SERIES) {
        expect(registry.getSingleMetric(name)).toBeDefined()
        expect(register.getSingleMetric(name)).toBeUndefined()
      }
      const response = await request(app.getHttpServer() as Server).get('/metrics')
      expect(response.status).toBe(200)
      for (const name of SERIES) expect(response.text).toContain(`# TYPE ${name} `)
    } finally {
      await app.close()
    }
  })
})
