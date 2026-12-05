/**
 * @fileoverview The span tracer of the library over `@opentelemetry/api`, an optional peer resolved lazily. One span per operation
 * (`ai_tokens.consume`, `ai_tokens.hold`, `ai_tokens.settle`); attributes come only from closed sets and never carry a tenant,
 * a user, an amount or text. On failure the span status is ERROR with the library error code.
 * @layer observability
 */

import type * as OtelModule from '@opentelemetry/api'
import type { IOperationTracer, MeteringOperation } from '@bymax-one/nest-ai-tokens'

/** The subset of `@opentelemetry/api` the tracer uses. */
export type OtelApi = Pick<typeof OtelModule, 'trace' | 'SpanStatusCode'>

/** The closed set of library error codes a span may carry; anything else is reported as `UNKNOWN`. */
function codeOf(error: unknown): string {
  const body = (error as { getResponse?: () => unknown } | null)?.getResponse?.()
  const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code
  return typeof code === 'string' && /^AI_TOKENS_[A-Z_]+$/.test(code) ? code : 'UNKNOWN'
}

/** Load `@opentelemetry/api`, or `undefined` when the host did not install it. */
export async function loadOtel(): Promise<OtelApi | undefined> {
  try {
    return await import('@opentelemetry/api')
  } catch {
    // The peer is not installed: the tracer is simply not attached.
  }
  return undefined
}

/** A tracer that opens one span per metered operation. */
export class OtelOperationTracer implements IOperationTracer {
  constructor(private readonly api: OtelApi) {}

  trace<T>(operation: MeteringOperation, run: () => Promise<T>): Promise<T> {
    return this.api.trace
      .getTracer('@bymax-one/nest-ai-tokens')
      .startActiveSpan(`ai_tokens.${operation}`, async (span) => {
        span.setAttribute('bymax.ai_tokens.operation', operation)
        try {
          return await run()
        } catch (error) {
          const code = codeOf(error)
          span.setAttribute('bymax.ai_tokens.error_code', code)
          span.setStatus({ code: this.api.SpanStatusCode.ERROR, message: code })
          throw error
        } finally {
          span.end()
        }
      })
  }
}
