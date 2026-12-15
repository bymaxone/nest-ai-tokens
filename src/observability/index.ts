/**
 * @fileoverview The `./observability` subpath: Prometheus metrics, a readiness indicator and OpenTelemetry spans for the library.
 * `@bymax-one/nest-core`, `@prometheus-io/client` and `@opentelemetry/api` are peers of this subpath only; the main entry imports none of them.
 * @layer observability
 */

export { AiTokensObservabilityModule } from './observability.module'
export { AiTokensMetrics, CONSUMPTION_OUTCOMES } from './metrics.contributor'
export type { ConsumptionOutcome } from './metrics.contributor'
export { AiTokensHealthIndicator } from './health.indicator'
export { OtelOperationTracer } from './otel.tracer'
