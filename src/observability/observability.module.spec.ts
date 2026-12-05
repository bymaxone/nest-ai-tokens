/**
 * @fileoverview The observability module: it provides the metrics contributor and the indicator, registers the span tracer on the
 * library's tap at init, and removes it at destroy.
 * @layer test
 */

import { Global, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import {
  BYMAX_AI_TOKENS_LEDGER_STORE,
  BYMAX_AI_TOKENS_OBSERVABILITY,
  type IOperationTracer
} from '@bymax-one/nest-ai-tokens'
import { AiTokensHealthIndicator } from './health.indicator'
import { AiTokensMetrics } from './metrics.contributor'
import {
  AiTokensHealthIndicator as FromBarrel,
  AiTokensMetrics as MetricsFromBarrel,
  AiTokensObservabilityModule,
  OtelOperationTracer,
  CONSUMPTION_OUTCOMES
} from './index'
import * as otel from './otel.tracer'

/** Compile the module over a recording tap and a bare store. */
async function compile(): Promise<{
  tracers: IOperationTracer[]
  removed: number
  init: () => Promise<void>
  destroy: () => Promise<void>
  module: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>
}> {
  const state = { tracers: [] as IOperationTracer[], removed: 0 }
  const tap = {
    addEventSink: () => () => undefined,
    useTracer: (tracer: IOperationTracer) => {
      state.tracers.push(tracer)
      return () => {
        state.removed += 1
      }
    }
  }
  const providers = [
    { provide: BYMAX_AI_TOKENS_OBSERVABILITY, useValue: tap },
    { provide: BYMAX_AI_TOKENS_LEDGER_STORE, useValue: {} }
  ]
  /** Stands in for the global `BymaxAiTokensModule`, which exports both tokens to every module. */
  @Global()
  @Module({ providers, exports: providers.map((each) => each.provide) })
  class HostModule {}
  const module = await Test.createTestingModule({
    imports: [HostModule, AiTokensObservabilityModule]
  }).compile()
  return {
    get tracers() {
      return state.tracers
    },
    get removed() {
      return state.removed
    },
    init: () => module.init(),
    destroy: () => module.close(),
    module
  } as never
}

describe('the observability barrel', () => {
  /** The barrel names what the README documents. */
  it('exports the module, the contributor, the indicator, the tracer and the outcomes', () => {
    expect(FromBarrel).toBe(AiTokensHealthIndicator)
    expect(MetricsFromBarrel).toBe(AiTokensMetrics)
    expect(OtelOperationTracer).toBe(otel.OtelOperationTracer)
    expect(CONSUMPTION_OUTCOMES).toEqual([
      'ok',
      'blocked',
      'throttled',
      'insufficient_funds',
      'error'
    ])
  })
})

describe('AiTokensObservabilityModule', () => {
  /** The two providers resolve. */
  it('provides the metrics contributor and the health indicator', async () => {
    const { module } = await compile()
    expect(module.get(AiTokensMetrics)).toBeInstanceOf(AiTokensMetrics)
    expect(module.get(AiTokensHealthIndicator)).toBeInstanceOf(AiTokensHealthIndicator)
  })

  /** With the OpenTelemetry API installed, init registers the tracer and destroy removes it. */
  it('registers the tracer at init and removes it at destroy', async () => {
    const built = await compile()
    await built.init()
    expect(built.tracers).toHaveLength(1)
    await built.destroy()
    expect(built.removed).toBe(1)
  })

  /** Without the API, init registers nothing and destroy is a no-op. */
  it('registers no tracer when the OpenTelemetry API is absent', async () => {
    jest.spyOn(otel, 'loadOtel').mockResolvedValue(undefined)
    const built = await compile()
    await built.init()
    expect(built.tracers).toHaveLength(0)
    await built.destroy()
    expect(built.removed).toBe(0)
  })
})
