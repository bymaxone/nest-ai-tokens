/**
 * @fileoverview The Prometheus contributor of the library. It counts from the library's own typed events (one source of truth),
 * through a sink added next to the host's, and reads the active holds from the store on scrape. A failure while recording a
 * metric is contained here and never reaches consume, hold or settle.
 * @layer observability
 */

import { BymaxMetricsContributor, type IMetricsContributor, type MetricsRegistry } from '@bymax-one/nest-core/metrics'
import { BYMAX_AI_TOKENS_LEDGER_STORE, BYMAX_AI_TOKENS_OBSERVABILITY, type IObservabilityTap, type ILedgerStore, type AiTokensEvent } from '@bymax-one/nest-ai-tokens'
import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { Counter, Gauge } from 'prom-client'
import { withDeadline } from './deadline'
import { HOLDS_COUNT_FAILED, HOLDS_GAUGE_UNSUPPORTED, METRIC_RECORD_FAILED, warnEvent } from './log-events'

/** How long one count of the active holds may take before the scrape moves on without it. */
export const HOLDS_COUNT_TIMEOUT_MS = 2_000

/** How long a counted value answers further scrapes, so a tight scrape interval does not become a query per scrape. */
export const HOLDS_COUNT_CACHE_MS = 5_000

/** The closed set of `outcome` label values. */
export const REQUEST_OUTCOMES = ['ok', 'blocked', 'error'] as const

/** One value of the `outcome` label. */
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number]

/** The collectors a registration creates. */
interface Collectors {
  readonly requests: Counter<'outcome'>
  readonly spend: Counter
  readonly reaped: Counter
}

/** Add to the spend counter; a value that is not a finite non-negative number is refused, not clamped, so one bad event cannot poison the series. */
function addSpend(spend: Counter, nanoUsd: number): void {
  if (!Number.isFinite(nanoUsd) || nanoUsd < 0) throw new RangeError('spend is not a finite non-negative number')
  spend.inc(nanoUsd)
}

/** Map one typed event to its sample. */
function countEvent(collectors: Collectors, event: AiTokensEvent): void {
  const data = event.data as Record<string, unknown>
  switch (event.type) {
    case 'ai_tokens.usage.recorded':
      collectors.requests.inc({ outcome: 'ok' })
      addSpend(collectors.spend, Number(data.billedCostNanoUsd))
      break
    case 'ai_tokens.budget.exceeded':
      if (data.policy === 'block') collectors.requests.inc({ outcome: 'blocked' })
      break
    case 'ai_tokens.settle.failed':
      collectors.requests.inc({ outcome: 'error' })
      break
    case 'ai_tokens.hold.released':
      if (data.expired === true) collectors.reaped.inc()
      break
    default:
  }
}

/** The metrics of the library, registered once at bootstrap when the host enables metrics. */
@BymaxMetricsContributor()
@Injectable()
export class AiTokensMetrics implements IMetricsContributor {
  private readonly logger = new Logger('AiTokensObservability')
  private cached: { at: number; value: number } | undefined
  private removeSink: (() => void) | undefined

  constructor(
    @Inject(BYMAX_AI_TOKENS_OBSERVABILITY) private readonly tap: IObservabilityTap,
    @Inject(BYMAX_AI_TOKENS_LEDGER_STORE) private readonly store: ILedgerStore,
    @Optional() private readonly now: () => number = Date.now
  ) {}

  /** Register the collectors and start counting from the typed events. */
  registerMetrics(registry: MetricsRegistry): void {
    const requests = new Counter({
      name: 'bymax_ai_tokens_requests_total',
      help: 'Metered requests by outcome: ok, blocked by a budget, or error at settlement.',
      labelNames: ['outcome'],
      registers: [registry]
    })
    for (const outcome of REQUEST_OUTCOMES) requests.inc({ outcome }, 0)
    const spend = new Counter({
      name: 'bymax_ai_tokens_spend_nano_usd_total',
      help: 'Billed cost recorded, in nano-USD, as a float64 (exact to 2^53).',
      registers: [registry]
    })
    const reaped = new Counter({
      name: 'bymax_ai_tokens_holds_reaped_total',
      help: 'Holds the reaper released after they expired.',
      registers: [registry]
    })
    this.registerHoldsGauge(registry)
    this.removeSink?.()
    const collectors: Collectors = { requests, spend, reaped }
    this.removeSink = this.tap.addEventSink({
      deliver: (event) =>
        new Promise<void>((resolve) => {
          this.count(collectors, event)
          resolve()
        })
    })
  }

  /** Count one event; a failure is logged by its closed code and never thrown. */
  private count(collectors: Collectors, event: AiTokensEvent): void {
    try {
      countEvent(collectors, event)
    } catch {
      warnEvent(this.logger, METRIC_RECORD_FAILED, 'a metric could not be recorded from an event')
    }
  }

  /** Register the active-holds gauge only for a store that can count them. */
  private registerHoldsGauge(registry: MetricsRegistry): void {
    const store = this.store
    if (typeof store.countActiveHolds !== 'function') {
      warnEvent(this.logger, HOLDS_GAUGE_UNSUPPORTED, 'the store has no countActiveHolds, so the holds gauge is not registered')
      return
    }
    const gauge: Gauge = new Gauge({
      name: 'bymax_ai_tokens_active_holds',
      help: 'Holds that are pending now.',
      registers: [registry],
      collect: async () => {
        const value = await this.activeHolds(store)
        if (value === undefined) gauge.remove()
        else gauge.set(value)
      }
    })
  }

  /** The count of active holds, from the short cache or the store; `undefined` when it failed or ran out of time. */
  private async activeHolds(store: ILedgerStore): Promise<number | undefined> {
    const at = this.now()
    if (this.cached !== undefined && at - this.cached.at < HOLDS_COUNT_CACHE_MS) return this.cached.value
    try {
      const value = await withDeadline(() => (store.countActiveHolds as () => Promise<number>)(), HOLDS_COUNT_TIMEOUT_MS)
      this.cached = { at, value }
      return value
    } catch {
      this.cached = undefined
      warnEvent(this.logger, HOLDS_COUNT_FAILED, 'the active holds could not be counted; the gauge reports nothing')
      return undefined
    }
  }
}
