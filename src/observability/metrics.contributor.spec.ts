/**
 * @fileoverview The metrics of the library: one scrape sample per shipped outcome, the spend counter, the reaped counter, the
 * holds gauge (bounded, cached, absent for a store that cannot count), containment of a failure while recording, and a closed label set.
 * @layer test
 */

import { Logger } from '@nestjs/common'
import { Registry } from 'prom-client'
import type { AiTokensEvent, IEventSink, ILedgerStore, IObservabilityTap } from '@bymax-one/nest-ai-tokens'
import { AiTokensMetrics, HOLDS_COUNT_CACHE_MS, HOLDS_COUNT_TIMEOUT_MS, REQUEST_OUTCOMES } from './metrics.contributor'

/** An event as a sink receives it. */
function event(type: AiTokensEvent['type'], data: Record<string, unknown>): AiTokensEvent {
  return { id: 'e1', type, occurredAt: new Date(0).toISOString(), tenantId: 't1', data } as unknown as AiTokensEvent
}

/** A tap that keeps the sinks added to it. */
class FakeTap implements IObservabilityTap {
  private readonly sinks = new Set<IEventSink>()

  addEventSink(sink: IEventSink): () => void {
    this.sinks.add(sink)
    return () => {
      this.sinks.delete(sink)
    }
  }

  useTracer(): () => void {
    return () => undefined
  }

  eventSinks(): IEventSink[] {
    return [...this.sinks]
  }
}

/** A store with only what the metrics read. */
function storeWith(countActiveHolds?: () => Promise<number>): ILedgerStore {
  return { countActiveHolds } as unknown as ILedgerStore
}

/** Register the metrics over a fresh registry and tap; `deliver` pushes one event through the tap's sinks. */
function setup(store: ILedgerStore = storeWith(), now: () => number = () => 0): { registry: Registry; tap: FakeTap; deliver: (e: AiTokensEvent) => Promise<void>; metrics: AiTokensMetrics } {
  const registry = new Registry()
  const tap = new FakeTap()
  const metrics = new AiTokensMetrics(tap, store, now)
  metrics.registerMetrics(registry)
  const deliver = async (e: AiTokensEvent): Promise<void> => {
    for (const sink of tap.eventSinks()) await sink.deliver(e)
  }
  return { registry, tap, deliver, metrics }
}

/** The value of one sample, or `undefined` when the scrape has none. */
async function sample(registry: Registry, name: string, labels?: Record<string, string>): Promise<number | undefined> {
  const metric = (await registry.getMetricsAsJSON()).find((each) => each.name === name)
  const values = (metric?.values ?? []) as { value: number; labels: Record<string, string> }[]
  return values.find((each) => labels === undefined || each.labels.outcome === labels.outcome)?.value
}

describe('AiTokensMetrics', () => {
  /** A recorded usage is an ok request and adds its billed cost. */
  it('counts a recorded usage as ok and adds its billed nano-USD', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: '1500000000' }))
    expect(await sample(registry, 'bymax_ai_tokens_requests_total', { outcome: 'ok' })).toBe(1)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(1_500_000_000)
  })

  /** Only a blocking budget refusal is a blocked request. */
  it('counts a block refusal as blocked and an allow as nothing', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.budget.exceeded', { policy: 'allow' }))
    await deliver(event('ai_tokens.budget.exceeded', { policy: 'block' }))
    expect(await sample(registry, 'bymax_ai_tokens_requests_total', { outcome: 'blocked' })).toBe(1)
  })

  /** A settlement failure is an error. */
  it('counts a settle failure as error', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.settle.failed', {}))
    expect(await sample(registry, 'bymax_ai_tokens_requests_total', { outcome: 'error' })).toBe(1)
  })

  /** Only an expired release is a reaped hold. */
  it('counts an expired hold release as reaped and a plain release as nothing', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.hold.released', { expired: false }))
    await deliver(event('ai_tokens.hold.released', { expired: true }))
    expect(await sample(registry, 'bymax_ai_tokens_holds_reaped_total')).toBe(1)
  })

  /** An event the metrics do not map changes no sample. */
  it('counts nothing for an event type it does not map', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.wallet.granted', {}))
    expect(await sample(registry, 'bymax_ai_tokens_requests_total', { outcome: 'ok' })).toBe(0)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(0)
  })

  /** Every outcome has a sample from the first scrape, and the label values are the closed set. */
  it('exposes only the closed outcome values, each from the first scrape', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: '1' }))
    const metric = (await registry.getMetricsAsJSON()).find((each) => each.name === 'bymax_ai_tokens_requests_total')
    const outcomes = (metric?.values as { labels: Record<string, string> }[]).map((each) => each.labels.outcome).sort()
    expect(outcomes).toEqual([...REQUEST_OUTCOMES].sort())
    for (const each of metric?.values as { labels: Record<string, string> }[]) expect(Object.keys(each.labels)).toEqual(['outcome'])
  })

  /** A tenant, a scope or an id never becomes a label or a sample name. */
  it('carries no tenant, scope or id in any sample', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: '1', feature: 'secret-feature', usageRecordId: 'rec-secret' }))
    const text = await registry.metrics()
    expect(text).not.toMatch(/secret|t1|u1/)
  })

  /** A value the counter refuses is logged by its closed code and never thrown into the event path. */
  it('contains a failure while recording a metric', async () => {
    const { registry, deliver } = setup()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    await expect(deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: 'not-a-number' }))).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'AI_TOKENS_OBS_METRIC_RECORD_FAILED' }))
    expect(await sample(registry, 'bymax_ai_tokens_requests_total', { outcome: 'ok' })).toBe(1)
    warn.mockRestore()
  })

  /** The gauge reads the store, and a second scrape inside the cache window does not query again. */
  it('reads the active holds and caches the value for a short window', async () => {
    let at = 0
    const count = jest.fn(() => Promise.resolve(3))
    const { registry } = setup(storeWith(count), () => at)
    expect(await sample(registry, 'bymax_ai_tokens_active_holds')).toBe(3)
    at = HOLDS_COUNT_CACHE_MS - 1
    await sample(registry, 'bymax_ai_tokens_active_holds')
    expect(count).toHaveBeenCalledTimes(1)
    at = HOLDS_COUNT_CACHE_MS
    await sample(registry, 'bymax_ai_tokens_active_holds')
    expect(count).toHaveBeenCalledTimes(2)
  })

  /** A failing count reports nothing and logs a coded event, and the scrape still answers. */
  it('reports nothing and logs when the count fails', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith(() => Promise.reject(new Error('db password=hunter2'))))
    expect(await sample(registry, 'bymax_ai_tokens_active_holds')).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED' }))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2')
    warn.mockRestore()
  })

  /** A count that never answers is cut off by the deadline. */
  it('stops waiting for a count after the deadline', async () => {
    jest.useFakeTimers()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith(() => new Promise<number>(() => undefined)))
    const scraped = sample(registry, 'bymax_ai_tokens_active_holds')
    await jest.advanceTimersByTimeAsync(HOLDS_COUNT_TIMEOUT_MS)
    expect(await scraped).toBeUndefined()
    jest.useRealTimers()
    warn.mockRestore()
  })

  /** A store that cannot count gets no gauge and one boot warning. */
  it('registers no holds gauge for a store without countActiveHolds, with one warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith())
    expect((await registry.getMetricsAsJSON()).map((each) => each.name)).not.toContain('bymax_ai_tokens_active_holds')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED' }))
    warn.mockRestore()
  })

  /** Registering twice replaces the sink instead of counting every event twice. */
  it('adds one sink per registration', () => {
    const { tap, metrics } = setup()
    metrics.registerMetrics(new Registry())
    expect(tap.eventSinks()).toHaveLength(1)
  })
})
