/**
 * @fileoverview `AiTokensObservabilityModule`: provides the metrics contributor and the health indicator, and registers the span
 * tracer on the library's tap at init when `@opentelemetry/api` is installed. Import it next to `BymaxAiTokensModule`.
 * @layer observability
 */

import { BYMAX_AI_TOKENS_OBSERVABILITY, type IObservabilityTap } from '@bymax-one/nest-ai-tokens'
import { Inject, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { AiTokensHealthIndicator } from './health.indicator'
import { AiTokensMetrics } from './metrics.contributor'
import { loadOtel, OtelOperationTracer } from './otel.tracer'

/** The observability add-on of the library. */
@Module({
  providers: [AiTokensMetrics, AiTokensHealthIndicator],
  exports: [AiTokensMetrics, AiTokensHealthIndicator]
})
export class AiTokensObservabilityModule implements OnModuleInit, OnModuleDestroy {
  private removeTracer: (() => void) | undefined

  constructor(@Inject(BYMAX_AI_TOKENS_OBSERVABILITY) private readonly tap: IObservabilityTap) {}

  /** Register the span tracer when the OpenTelemetry API is present. */
  async onModuleInit(): Promise<void> {
    const api = await loadOtel()
    if (api !== undefined) this.removeTracer = this.tap.useTracer(new OtelOperationTracer(api))
  }

  /** Remove the tracer. */
  onModuleDestroy(): void {
    this.removeTracer?.()
  }
}
