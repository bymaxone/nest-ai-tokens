/**
 * @fileoverview The Prometheus contributor of the library. It counts from the library's own typed events (one source of truth),
 * through a sink added next to the host's, and reads the active holds from the store on scrape. A failure while recording a
 * metric is contained here and never reaches consume, hold or settle.
 * @layer observability
 */

import {
  BymaxMetricsContributor,
  type IMetricsContributor,
  type MetricsRegistry
} from '@bymax-one/nest-core/metrics'
import {
  BYMAX_AI_TOKENS_LEDGER_STORE,
  BYMAX_AI_TOKENS_OBSERVABILITY,
  type IObservabilityTap,
  type ILedgerStore,
  type AiTokensEvent
} from '@bymax-one/nest-ai-tokens'
import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { Counter, Gauge } from '@prometheus-io/client'
import { withDeadline } from './deadline'
import {
  HOLDS_COUNT_FAILED,
  HOLDS_GAUGE_UNSUPPORTED,
  METRIC_RECORD_FAILED,
  warnEvent
} from './log-events'

/** How long one count of the active holds may take before the scrape moves on without it. */
export const HOLDS_COUNT_TIMEOUT_MS = 2_000

/** How long a counted value answers further scrapes, so a tight scrape interval does not become a query per scrape. */
export const HOLDS_COUNT_CACHE_MS = 5_000

/** How many settled usage record ids are remembered, so a settlement sweep that emits a usage again is not counted twice. */
export const RECORDED_IDS_REMEMBERED = 10_000

/** The closed set of `outcome` label values. */
export const CONSUMPTION_OUTCOMES = [
  'ok',
  'blocked',
  'throttled',
  'insufficient_funds',
  'error'
] as const

/** One value of the `outcome` label. */
export type ConsumptionOutcome = (typeof CONSUMPTION_OUTCOMES)[number]

/** The collectors a registration creates, and the usage ids already counted. */
interface Collectors {
  readonly consumptions: Counter<'outcome'>
  readonly spend: Counter
  readonly reaped: Counter
  readonly counted: Set<string>
}

/** Whether this usage id is new; a new id is remembered, and the oldest one is forgotten past the bound. */
function firstSighting(counted: Set<string>, id: unknown): boolean {
  if (typeof id !== 'string') return true
  if (counted.has(id)) return false
  counted.add(id)
  if (counted.size > RECORDED_IDS_REMEMBERED) {
    for (const oldest of counted) {
      counted.delete(oldest)
      break
    }
  }
  return true
}

/** The text of the warning logged whenever the active holds could not be counted. */
const HOLDS_UNCOUNTED = 'the active holds could not be counted; the gauge reports nothing'

/** A count read from a store as a finite non-negative number, or `undefined` when it is not one (a bigint and a numeric string are accepted). */
function toCount(raw: unknown): number | undefined {
  let value: number
  if (typeof raw === 'bigint') value = Number(raw)
  else if (typeof raw === 'string' && /^\d+$/.test(raw)) value = Number(raw)
  else if (typeof raw === 'number') value = raw
  else return undefined
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Add to the spend counter; a value that is not a finite non-negative number is refused, not clamped, so one bad event cannot poison the series. */
function addSpend(spend: Counter, nanoUsd: number): void {
  if (!Number.isFinite(nanoUsd) || nanoUsd < 0) throw new RangeError()
  spend.inc(nanoUsd)
}

/** Map one typed event to its sample. */
function countEvent(collectors: Collectors, event: AiTokensEvent): void {
  const data = event.data as Record<string, unknown>
  switch (event.type) {
    case 'ai_tokens.usage.recorded':
      if (!firstSighting(collectors.counted, data.usageRecordId)) break
      collectors.consumptions.inc({ outcome: 'ok' })
      if (data.isSystemCost !== true) addSpend(collectors.spend, Number(data.billedCostNanoUsd))
      break
    case 'ai_tokens.budget.exceeded':
      if (data.policy === 'block') collectors.consumptions.inc({ outcome: 'blocked' })
      else if (data.policy === 'throttle') collectors.consumptions.inc({ outcome: 'throttled' })
      break
    case 'ai_tokens.wallet.insufficient':
      collectors.consumptions.inc({ outcome: 'insufficient_funds' })
      break
    case 'ai_tokens.settle.failed':
      collectors.consumptions.inc({ outcome: 'error' })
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
  private cached: { at: number; value: number | undefined } | undefined
  private pendingRead: Promise<number | undefined> | undefined
  private storeCallRunning = false
  private removeSink: (() => void) | undefined

  constructor(
    @Inject(BYMAX_AI_TOKENS_OBSERVABILITY) private readonly tap: IObservabilityTap,
    @Inject(BYMAX_AI_TOKENS_LEDGER_STORE) private readonly store: ILedgerStore,
    @Optional() private readonly now: () => number = Date.now
  ) {}

  /** Register the collectors and start counting from the typed events. */
  registerMetrics(registry: MetricsRegistry): void {
    const consumptions = new Counter({
      name: 'bymax_ai_tokens_consumptions_total',
      help: 'Metered consumptions by outcome: ok, blocked or throttled by a budget, refused for insufficient funds, or error at settlement.',
      labelNames: ['outcome'],
      registers: [registry]
    })
    for (const outcome of CONSUMPTION_OUTCOMES) consumptions.inc({ outcome }, 0)
    const spend = new Counter({
      name: 'bymax_ai_tokens_spend_nano_usd_total',
      help: 'Billed cost recorded, in nano-USD, as a float64 (exact to 2^53); system costs are not included.',
      registers: [registry]
    })
    const reaped = new Counter({
      name: 'bymax_ai_tokens_holds_reaped_total',
      help: 'Holds the reaper released after they expired.',
      registers: [registry]
    })
    this.registerHoldsGauge(registry)
    this.removeSink?.()
    const collectors: Collectors = { consumptions, spend, reaped, counted: new Set<string>() }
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
      warnEvent(
        this.logger,
        HOLDS_GAUGE_UNSUPPORTED,
        'the store has no countActiveHolds, so the holds gauge is not registered'
      )
      return
    }
    const gauge: Gauge = new Gauge({
      name: 'bymax_ai_tokens_holds_active',
      help: 'Holds that are pending now.',
      registers: [registry],
      collect: async () => {
        const value = await this.activeHolds(store)
        if (value === undefined) gauge.remove()
        else gauge.set(value)
      }
    })
  }

  /**
   * The count of active holds, from the short cache, the read in flight or the store; `undefined` when it failed or ran out of time.
   * While an earlier store call is still running after its deadline, no second call starts and the scrape reports no sample.
   */
  private async activeHolds(store: ILedgerStore): Promise<number | undefined> {
    const at = this.now()
    if (this.cached !== undefined && at - this.cached.at < HOLDS_COUNT_CACHE_MS)
      return this.cached.value
    if (this.pendingRead === undefined && this.storeCallRunning) return undefined
    this.pendingRead ??= this.readHolds(store, at)
    return this.pendingRead
  }

  /** The store call itself, marked as running until it settles, so a call the deadline gave up on still counts as in flight. */
  private async countOnce(store: ILedgerStore): Promise<unknown> {
    this.storeCallRunning = true
    try {
      return await (store.countActiveHolds as () => Promise<unknown>)()
    } finally {
      this.storeCallRunning = false
    }
  }

  /** One bounded read of the store. Its outcome, a failure included, answers the scrapes of the next cache window. */
  private async readHolds(store: ILedgerStore, at: number): Promise<number | undefined> {
    let value: number | undefined
    try {
      value = toCount(await withDeadline(() => this.countOnce(store), HOLDS_COUNT_TIMEOUT_MS))
      if (value === undefined) warnEvent(this.logger, HOLDS_COUNT_FAILED, HOLDS_UNCOUNTED)
    } catch {
      warnEvent(this.logger, HOLDS_COUNT_FAILED, HOLDS_UNCOUNTED)
    }
    this.cached = { at, value }
    this.pendingRead = undefined
    return value
  }
}
