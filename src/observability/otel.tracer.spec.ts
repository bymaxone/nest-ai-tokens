/**
 * @fileoverview The span tracer: one span per operation with the closed name, attributes from closed sets only, ERROR status with
 * the library error code on failure, a lazily resolved API, and no secret in a span.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { loadOtel, OtelOperationTracer, type OtelApi } from './otel.tracer'

/** What a fake span recorded. */
interface Recorded {
  name: string
  attributes: Record<string, unknown>
  status?: { code: number; message?: string }
  ended: number
}

/** An API whose spans are recorded. */
function fakeApi(): { api: OtelApi; spans: Recorded[] } {
  const spans: Recorded[] = []
  const api = {
    SpanStatusCode: { ERROR: 2 },
    trace: {
      getTracer: () => ({
        startActiveSpan: <T>(name: string, fn: (span: never) => T): T => {
          const rec: Recorded = { name, attributes: {}, ended: 0 }
          spans.push(rec)
          const span = {
            setAttribute: (key: string, value: unknown) => {
              rec.attributes[key] = value
            },
            setStatus: (status: { code: number; message?: string }) => {
              rec.status = status
            },
            end: () => {
              rec.ended += 1
            }
          }
          return fn(span as never)
        }
      })
    }
  } as unknown as OtelApi
  return { api, spans }
}

describe('OtelOperationTracer', () => {
  /** Each operation is one span under its closed name, ended once. */
  it.each(['consume', 'hold', 'settle'] as const)('opens one span for %s', async (operation) => {
    const { api, spans } = fakeApi()
    await expect(new OtelOperationTracer(api).trace(operation, () => Promise.resolve(7))).resolves.toBe(7)
    expect(spans).toEqual([{ name: `ai_tokens.${operation}`, attributes: { 'bymax.ai_tokens.operation': operation }, ended: 1 }])
  })

  /** A library refusal sets ERROR with its code and is rethrown unchanged. */
  it('sets ERROR with the library error code and rethrows', async () => {
    const { api, spans } = fakeApi()
    const error = new AiTokensException('AI_TOKENS_INSUFFICIENT_CREDITS')
    await expect(new OtelOperationTracer(api).trace('consume', () => Promise.reject(error))).rejects.toBe(error)
    expect(spans[0]?.status).toEqual({ code: 2, message: 'AI_TOKENS_INSUFFICIENT_CREDITS' })
    expect(spans[0]?.attributes['bymax.ai_tokens.error_code']).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(spans[0]?.ended).toBe(1)
  })

  /** A host error text never reaches a span: an unknown error is reported as UNKNOWN. */
  it('reports a non-library error as UNKNOWN without its text', async () => {
    const { api, spans } = fakeApi()
    await expect(new OtelOperationTracer(api).trace('hold', () => Promise.reject(new Error('token=sk-secret')))).rejects.toThrow('token=sk-secret')
    expect(JSON.stringify(spans)).not.toContain('sk-secret')
    expect(spans[0]?.status?.message).toBe('UNKNOWN')
  })

  /** The attribute keys of every span belong to the closed set. */
  it('uses only the closed attribute keys', async () => {
    const { api, spans } = fakeApi()
    const tracer = new OtelOperationTracer(api)
    await tracer.trace('settle', () => Promise.resolve(1))
    await tracer.trace('settle', () => Promise.reject(new Error('x'))).catch(() => undefined)
    for (const span of spans) for (const key of Object.keys(span.attributes)) expect(['bymax.ai_tokens.operation', 'bymax.ai_tokens.error_code']).toContain(key)
  })

  /** A host without the API gets `undefined`, not a throw. */
  it('resolves to undefined when the OpenTelemetry API cannot be loaded', async () => {
    jest.resetModules()
    jest.doMock('@opentelemetry/api', () => {
      throw new Error('Cannot find module')
    })
    const { loadOtel: load } = await import('./otel.tracer')
    expect(await load()).toBeUndefined()
    jest.dontMock('@opentelemetry/api')
  })

  /** The API is resolved from the host's install. */
  it('loads the OpenTelemetry API when it is installed', async () => {
    expect(await loadOtel()).toBeDefined()
  })
})
