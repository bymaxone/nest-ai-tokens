/**
 * @fileoverview The metrics of the library: one scrape sample per shipped outcome, the spend counter, the reaped counter, the
 * holds gauge (bounded, cached, absent for a store that cannot count), containment of a failure while recording, and a closed label set.
 * @layer test
 */

import { Logger } from '@nestjs/common'
import { Counter, Registry } from '@prometheus-io/client'
import type {
  AiTokensEvent,
  IEventSink,
  ILedgerStore,
  IObservabilityTap
} from '@bymax-one/nest-ai-tokens'
import {
  AiTokensMetrics,
  CONSUMPTION_OUTCOMES,
  HOLDS_COUNT_CACHE_MS,
  HOLDS_COUNT_TIMEOUT_MS,
  RECORDED_IDS_REMEMBERED
} from './metrics.contributor'

/** An event as a sink receives it. */
function event(type: AiTokensEvent['type'], data: Record<string, unknown>): AiTokensEvent {
  return {
    id: 'e1',
    type,
    occurredAt: new Date(0).toISOString(),
    tenantId: 't1',
    data
  } as unknown as AiTokensEvent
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
function storeWith(countActiveHolds?: () => Promise<unknown>): ILedgerStore {
  return { countActiveHolds } as unknown as ILedgerStore
}

/** Register the metrics over a fresh registry and tap; `deliver` pushes one event through the tap's sinks. */
function setup(
  store: ILedgerStore = storeWith(),
  now: () => number = () => 0
): {
  registry: Registry
  tap: FakeTap
  deliver: (e: AiTokensEvent) => Promise<void>
  metrics: AiTokensMetrics
} {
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
async function sample(
  registry: Registry,
  name: string,
  labels?: Record<string, string>
): Promise<number | undefined> {
  const metric = (await registry.getMetricsAsJSON()).find((each) => each.name === name)
  const values = (metric?.values ?? []) as { value: number; labels: Record<string, string> }[]
  return values.find((each) => labels === undefined || each.labels.outcome === labels.outcome)
    ?.value
}

/** The warning lines of the subpath, in the order the four failures above raise them. */
const PINNED_WARNINGS = [
  {
    context: 'AiTokensObservability',
    line: {
      event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED',
      message:
        'ai_tokens.observability.holds_gauge_unsupported the store has no countActiveHolds, so the holds gauge is not registered'
    }
  },
  {
    context: 'AiTokensObservability',
    line: {
      event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED',
      message:
        'ai_tokens.observability.holds_gauge_unsupported the store has no countActiveHolds, so the holds gauge is not registered'
    }
  },
  {
    context: 'AiTokensObservability',
    line: {
      event: 'AI_TOKENS_OBS_METRIC_RECORD_FAILED',
      message:
        'ai_tokens.observability.metric_record_failed a metric could not be recorded from an event'
    }
  },
  {
    context: 'AiTokensObservability',
    line: {
      event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED',
      message:
        'ai_tokens.observability.holds_count_failed the active holds could not be counted; the gauge reports nothing'
    }
  }
]

describe('AiTokensMetrics', () => {
  /** A recorded usage is an ok consumption and adds its billed cost. */
  it('counts a recorded usage as ok and adds its billed nano-USD', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: '1500000000' }))
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(1)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(1_500_000_000)
  })

  /** Only a blocking budget refusal is a blocked request. */
  it('counts a block refusal as blocked and an allow as nothing', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.budget.exceeded', { policy: 'allow' }))
    await deliver(event('ai_tokens.budget.exceeded', { policy: 'block' }))
    expect(
      await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'blocked' })
    ).toBe(1)
  })

  /** A throttle is its own outcome, and no other policy is counted as one. */
  it.each([
    ['throttle', 1],
    ['block', 0],
    ['allow', 0]
  ])('counts a budget exceeded with policy %s as %s throttled', async (policy, expected) => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.budget.exceeded', { policy }))
    expect(
      await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'throttled' })
    ).toBe(expected)
  })

  /** A debit refused for lack of credit is its own outcome and moves no other one. */
  it('counts a wallet insufficient event as insufficient_funds only', async () => {
    const { registry, deliver } = setup()
    await deliver(
      event('ai_tokens.wallet.insufficient', { balanceNanoUsd: 0n, requestedNanoUsd: 5n })
    )
    expect(
      await sample(registry, 'bymax_ai_tokens_consumptions_total', {
        outcome: 'insufficient_funds'
      })
    ).toBe(1)
    for (const other of ['ok', 'blocked', 'error', 'throttled']) {
      expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: other })).toBe(
        0
      )
    }
  })

  /** A refusal by the guard carries the same event as the consume-time one and counts once as blocked. */
  it('counts a guard refusal once as blocked', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.budget.exceeded', { policy: 'block', dimension: 'cost' }))
    expect(
      await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'blocked' })
    ).toBe(1)
  })

  /** A settlement failure is an error. */
  it('counts a settle failure as error', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.settle.failed', {}))
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'error' })).toBe(
      1
    )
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
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(0)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(0)
  })

  /** Every outcome has a sample from the first scrape, and the label values are the closed set. */
  it('exposes only the closed outcome values, each from the first scrape', async () => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: '1' }))
    const metric = (await registry.getMetricsAsJSON()).find(
      (each) => each.name === 'bymax_ai_tokens_consumptions_total'
    )
    const outcomes = (metric?.values as { labels: Record<string, string> }[])
      .map((each) => each.labels.outcome)
      .sort()
    expect(outcomes).toEqual([...CONSUMPTION_OUTCOMES].sort())
    for (const each of metric?.values as { labels: Record<string, string> }[])
      expect(Object.keys(each.labels)).toEqual(['outcome'])
  })

  /** A tenant, a scope or an id never becomes a label or a sample name. */
  it('carries no tenant, scope or id in any sample', async () => {
    const { registry, deliver } = setup()
    await deliver(
      event('ai_tokens.usage.recorded', {
        billedCostNanoUsd: '1',
        feature: 'secret-feature',
        usageRecordId: 'rec-secret'
      })
    )
    const text = await registry.metrics()
    expect(text).not.toMatch(/secret|t1|u1/)
  })

  /** A value the counter refuses is logged by its closed code and never thrown into the event path. */
  it('contains a failure while recording a metric', async () => {
    const { registry, deliver } = setup()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    await expect(
      deliver(event('ai_tokens.usage.recorded', { billedCostNanoUsd: 'not-a-number' }))
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'AI_TOKENS_OBS_METRIC_RECORD_FAILED' })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(1)
    warn.mockRestore()
  })

  /** The gauge reads the store, and a second scrape inside the cache window does not query again. */
  it('reads the active holds and caches the value for a short window', async () => {
    let at = 1_000_000
    const count = jest.fn(() => Promise.resolve(3))
    const { registry } = setup(storeWith(count), () => at)
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBe(3)
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS - 1
    await sample(registry, 'bymax_ai_tokens_holds_active')
    expect(count).toHaveBeenCalledTimes(1)
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS
    await sample(registry, 'bymax_ai_tokens_holds_active')
    expect(count).toHaveBeenCalledTimes(2)
  })

  /** A failing count reports nothing and logs a coded event, and the scrape still answers. */
  it('reports nothing and logs when the count fails', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith(() => Promise.reject(new Error('db-host-marker refused'))))
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED' })
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain('db-host-marker')
    warn.mockRestore()
  })

  /** A count that never answers is cut off by the deadline. */
  it('stops waiting for a count after the deadline', async () => {
    jest.useFakeTimers()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith(() => new Promise<number>(() => undefined)))
    const scraped = sample(registry, 'bymax_ai_tokens_holds_active')
    await jest.advanceTimersByTimeAsync(HOLDS_COUNT_TIMEOUT_MS)
    expect(await scraped).toBeUndefined()
    jest.useRealTimers()
    warn.mockRestore()
  })

  /** A count that never answers is the only query in flight: later scrapes start none and log nothing, and a count that settles frees the next read. */
  it('keeps one query in flight for a count that never answers and logs it once', async () => {
    jest.useFakeTimers()
    let at = 1_000_000
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    let settle: (value: number) => void = () => undefined
    const count = jest
      .fn<Promise<number>, []>(() => Promise.resolve(7))
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            settle = resolve
          })
      )
    const { registry } = setup(storeWith(count), () => at)
    const first = sample(registry, 'bymax_ai_tokens_holds_active')
    await jest.advanceTimersByTimeAsync(HOLDS_COUNT_TIMEOUT_MS)
    expect(await first).toBeUndefined()
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBeUndefined()
    at = 1_000_000 + 2 * HOLDS_COUNT_CACHE_MS
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBeUndefined()
    expect(count).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    settle(1)
    await jest.advanceTimersByTimeAsync(0)
    at = 1_000_000 + 3 * HOLDS_COUNT_CACHE_MS
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBe(7)
    expect(count).toHaveBeenCalledTimes(2)
    jest.useRealTimers()
    warn.mockRestore()
  })

  /** A count that throws before it returns a promise does not leave the query marked as in flight. */
  it('queries again after a count that throws synchronously', async () => {
    let at = 1_000_000
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const count = jest.fn((): Promise<number> => {
      throw new Error('sync')
    })
    const { registry } = setup(storeWith(count), () => at)
    await sample(registry, 'bymax_ai_tokens_holds_active')
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS
    await sample(registry, 'bymax_ai_tokens_holds_active')
    expect(count).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  /** A store that cannot count gets no gauge and one boot warning. */
  it('registers no holds gauge for a store without countActiveHolds, with one warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry } = setup(storeWith())
    expect((await registry.getMetricsAsJSON()).map((each) => each.name)).not.toContain(
      'bymax_ai_tokens_holds_active'
    )
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED' })
    )
    warn.mockRestore()
  })

  /** The names of the series are part of the contract, so a rename is a visible change. */
  it('exposes exactly the documented series names', async () => {
    const { registry } = setup(storeWith(() => Promise.resolve(0)))
    const names = (await registry.getMetricsAsJSON()).map((each) => each.name).sort()
    expect(names).toEqual([
      'bymax_ai_tokens_consumptions_total',
      'bymax_ai_tokens_holds_active',
      'bymax_ai_tokens_holds_reaped_total',
      'bymax_ai_tokens_spend_nano_usd_total'
    ])
  })

  /** A system cost is a consumption that is observed, but it adds no spend. */
  it('counts a system cost as ok and adds no spend', async () => {
    const { registry, deliver } = setup()
    await deliver(
      event('ai_tokens.usage.recorded', {
        usageRecordId: 'r1',
        billedCostNanoUsd: '700',
        isSystemCost: true
      })
    )
    await deliver(
      event('ai_tokens.usage.recorded', {
        usageRecordId: 'r2',
        billedCostNanoUsd: '300',
        isSystemCost: false
      })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(2)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(300)
  })

  /** The settlement sweep emits the usage of a row again; that usage is counted once. */
  it('counts a usage once when its event is emitted again', async () => {
    const { registry, deliver } = setup()
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'r1', billedCostNanoUsd: '100' })
    )
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'r1', billedCostNanoUsd: '100' })
    )
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'r2', billedCostNanoUsd: '50' })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(2)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(150)
  })

  /** What is remembered is bounded: past the bound the oldest id is forgotten, the newest is not. */
  it('remembers a bounded number of usage ids', async () => {
    const { registry, deliver } = setup()
    for (let index = 0; index <= RECORDED_IDS_REMEMBERED; index += 1)
      await deliver(
        event('ai_tokens.usage.recorded', {
          usageRecordId: `r${String(index)}`,
          billedCostNanoUsd: '1'
        })
      )
    await deliver(
      event('ai_tokens.usage.recorded', {
        usageRecordId: `r${String(RECORDED_IDS_REMEMBERED)}`,
        billedCostNanoUsd: '1'
      })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(
      RECORDED_IDS_REMEMBERED + 1
    )
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'r0', billedCostNanoUsd: '1' })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(
      RECORDED_IDS_REMEMBERED + 2
    )
  })

  /** The bound is inclusive: exactly as many ids as the bound are all still remembered, and the one after it forgets the oldest only. */
  it('still remembers the oldest id while the count equals the bound', async () => {
    const { registry, deliver } = setup()
    for (let index = 0; index < RECORDED_IDS_REMEMBERED; index += 1)
      await deliver(
        event('ai_tokens.usage.recorded', {
          usageRecordId: `r${String(index)}`,
          billedCostNanoUsd: '1'
        })
      )
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'r0', billedCostNanoUsd: '1' })
    )
    expect(await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'ok' })).toBe(
      RECORDED_IDS_REMEMBERED
    )
  })

  /** A count a store returns as a bigint or a numeric string is read; one that is not a count is refused, and the scrape still answers. */
  it.each([
    ['a bigint', 5n, 5],
    ['a numeric string', '5', 5],
    ['a number', 5, 5],
    ['zero', 0n, 0],
    ['NaN', Number.NaN, undefined],
    ['infinity', Number.POSITIVE_INFINITY, undefined],
    ['a negative number', -1, undefined],
    ['a negative bigint', -1n, undefined],
    ['a non-numeric string', 'five', undefined],
    ['an empty string', '', undefined],
    ['a signed string', '-5', undefined],
    ['a hex string', '0x10', undefined],
    ['an exponent string', '1e3', undefined],
    ['a padded string', ' 12', undefined],
    ['several digits', '12', 12],
    ['null', null, undefined],
    ['an object', { count: 5 }, undefined]
  ])(
    'reads %s from the store as a count without failing the scrape',
    async (_name, returned, expected) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const { registry } = setup(storeWith(() => Promise.resolve(returned)))
      await expect(registry.metrics()).resolves.toEqual(expect.any(String))
      expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBe(expected)
      if (expected === undefined)
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED' })
        )
      else expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    }
  )

  /** Scrapes that overlap a read share it. */
  it('runs one count for scrapes that overlap', async () => {
    let finish: (value: number) => void = () => undefined
    const count = jest.fn(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve
        })
    )
    const { registry } = setup(storeWith(count))
    const first = sample(registry, 'bymax_ai_tokens_holds_active')
    const second = sample(registry, 'bymax_ai_tokens_holds_active')
    await Promise.resolve()
    finish(4)
    expect(await first).toBe(4)
    expect(await second).toBe(4)
    expect(count).toHaveBeenCalledTimes(1)
  })

  /** A failed read answers the scrapes of its cache window, so a store that is down is not queried on every scrape. */
  it('does not query again inside the cache window after a failed count', async () => {
    let at = 1_000_000
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const count = jest.fn(() => Promise.reject(new Error('down')))
    const { registry } = setup(storeWith(count), () => at)
    await sample(registry, 'bymax_ai_tokens_holds_active')
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS - 1
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBeUndefined()
    expect(count).toHaveBeenCalledTimes(1)
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS
    await sample(registry, 'bymax_ai_tokens_holds_active')
    expect(count).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  /** A logger that throws while a failed count is written must not leave the read behind: the next cache window reads again and answers. */
  it('recovers on the next cache window after a failed count with a logger that throws', async () => {
    let at = 1_000_000
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
      throw new Error('logger down')
    })
    const count = jest.fn<Promise<unknown>, []>(() => Promise.reject(new Error('down')))
    const { registry } = setup(storeWith(count), () => at)
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBeUndefined()
    count.mockImplementation(() => Promise.resolve(4))
    at = 1_000_000 + HOLDS_COUNT_CACHE_MS
    expect(await sample(registry, 'bymax_ai_tokens_holds_active')).toBe(4)
    warn.mockRestore()
  })

  /** A spend that is negative is refused as a failure of that event and adds nothing; zero is a valid spend. */
  it('refuses a negative spend and accepts zero', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const { registry, deliver } = setup()
    const spend = registry.getSingleMetric('bymax_ai_tokens_spend_nano_usd_total')
    if (!(spend instanceof Counter)) throw new Error('the spend metric is not a counter')
    const inc = jest.spyOn(spend, 'inc')
    warn.mockClear()
    await deliver(event('ai_tokens.usage.recorded', { usageRecordId: 'z', billedCostNanoUsd: '0' }))
    expect(warn).not.toHaveBeenCalled()
    await deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'n', billedCostNanoUsd: '-5' })
    )
    expect(warn).toHaveBeenCalledTimes(1)
    expect(await sample(registry, 'bymax_ai_tokens_spend_nano_usd_total')).toBe(0)
    expect(inc).not.toHaveBeenCalledWith(-5)
    inc.mockRestore()
    warn.mockRestore()
  })

  /** Only a budget with policy `block` is a refused call; a throttle is not counted as one. */
  it.each([
    ['block', 1],
    ['throttle', 0],
    ['warn', 0]
  ])('counts a budget exceeded with policy %s as %s blocked', async (policy, expected) => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.budget.exceeded', { policy }))
    expect(
      await sample(registry, 'bymax_ai_tokens_consumptions_total', { outcome: 'blocked' })
    ).toBe(expected)
  })

  /** Only a hold the reaper released because it expired is a reaped hold. */
  it.each([
    [true, 1],
    [false, 0],
    [undefined, 0]
  ])('counts a released hold with expired=%s as %s reaped', async (expired, expected) => {
    const { registry, deliver } = setup()
    await deliver(event('ai_tokens.hold.released', { expired }))
    expect(await sample(registry, 'bymax_ai_tokens_holds_reaped_total')).toBe(expected)
  })

  /** Every log line carries the closed code, the tagged library text and the subpath's logger context. */
  it('writes its warnings under its own context with the pinned text', async () => {
    const lines: { context: unknown; line: unknown }[] = []
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(function (
      this: Logger,
      line: unknown
    ) {
      lines.push({ context: (this as unknown as { context?: unknown }).context, line })
    })
    const none = setup()
    none.metrics.registerMetrics(new Registry())
    await none.deliver(
      event('ai_tokens.usage.recorded', { usageRecordId: 'bad', billedCostNanoUsd: 'x' })
    )
    const failing = setup(storeWith(() => Promise.reject(new Error('down'))))
    await failing.registry.metrics()
    expect(lines).toEqual(PINNED_WARNINGS)
    warn.mockRestore()
  })

  /** Registering twice replaces the sink instead of counting every event twice. */
  it('adds one sink per registration', () => {
    const { tap, metrics } = setup()
    metrics.registerMetrics(new Registry())
    expect(tap.eventSinks()).toHaveLength(1)
  })
})
