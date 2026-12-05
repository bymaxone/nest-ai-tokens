/**
 * @fileoverview The authoritative consume of one budget window for `BudgetService`: the once-per-application store
 * call, the optional live-counter fast path, and the fail-closed fallback when the store is unavailable.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import { AiTokensException } from '../errors'
import { attachCause } from '../errors/attach-cause'
import { storeFailureCode } from '../errors/store-availability'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import type {
  ApplicationOutcome,
  BudgetDelta,
  IBudgetCounterStore,
  IBudgetStore
} from '../interfaces'
import type { BudgetServiceOptions } from './budget.service'
import { counterFastPath, decrCounters } from './budget-counters'
import type { LocatedWindow } from './budget-counters'
import { guardOf, referenceOf } from './budget-keyed'
import type { CounterIncrement, GuardResult, Keyed } from './budget-keyed'

/** Consumes one located window against the store (and the counter, when one is bound). */
export class BudgetConsumer {
  constructor(
    private readonly store: IBudgetStore,
    private readonly options: BudgetServiceOptions,
    private readonly logger: Logger
  ) {}

  /** The authoritative consume of a window: once per application when keyed, every time when not. */
  private async consumeInStore(
    located: LocatedWindow,
    delta: BudgetDelta,
    keyed?: Keyed
  ): Promise<ApplicationOutcome> {
    if (keyed !== undefined)
      return this.store.consumeWindowOnce(
        referenceOf(keyed, located.budget.id),
        located.windowStart,
        delta,
        located.limits
      )
    return (await this.store.conditionalConsume(
      located.budget.id,
      located.windowStart,
      delta,
      located.limits
    ))
      ? 'applied'
      : 'refused'
  }

  /**
   * The atomic §10.8 consume with the optional live-counter fast path and
   * fail-closed fallback. With a counter bound, each limited dimension is checked
   * cheaply via `incrIfBelow` FIRST (a reject touches no DB); on pass the DB
   * conditional consume remains authoritative and rolls the counter back on a DB
   * shortfall. A counter that is UNAVAILABLE falls back to the DB alone; if the DB
   * is also down, `failClosed` blocks (else it allows with a warning). Without a
   * counter it is the plain DB conditional consume.
   */
  async guardedConsume(
    located: LocatedWindow,
    delta: BudgetDelta,
    keyed?: Keyed
  ): Promise<GuardResult> {
    const counter = this.options.counter
    if (counter === undefined) return guardOf(await this.consumeInStore(located, delta, keyed))
    const fast = await counterFastPath(this.logger, counter, located, delta)
    if (!fast.rejected) return this.databaseConsume(counter, located, delta, fast.increments, keyed)
    if (keyed === undefined) return { ok: false, increments: [], failing: fast.failing }
    // A retry whose application is already recorded is over the counter only because its own consumption is in it:
    // the database, which holds the application, decides.
    // The counter's dimension is read only when the result is a block.
    return { ...guardOf(await this.consumeInStore(located, delta, keyed)), failing: fast.failing }
  }

  /** Run the authoritative DB consume, rolling the counter back on a shortfall and failing closed on an outage. */
  private async databaseConsume(
    counter: IBudgetCounterStore,
    located: LocatedWindow,
    delta: BudgetDelta,
    increments: CounterIncrement[],
    keyed?: Keyed
  ): Promise<GuardResult> {
    try {
      const outcome = await this.consumeInStore(located, delta, keyed)
      if (outcome === 'replayed') {
        // Nothing moved, so the increments the fast path just made are given back.
        await decrCounters(this.logger, counter, increments)
        return { ok: true, increments: [], replayed: true }
      }
      if (outcome === 'mismatch') {
        await decrCounters(this.logger, counter, increments)
        return { ok: false, increments: [], mismatch: true }
      }
      if (outcome === 'refused') {
        await decrCounters(this.logger, counter, increments)
        return { ok: false, increments: [] }
      }
      return { ok: true, increments }
    } catch (error) {
      await decrCounters(this.logger, counter, increments)
      if (this.options.failClosed)
        throw attachCause(new AiTokensException(storeFailureCode(error), undefined, {}), error)
      logEvent(
        this.logger,
        LOG_EVENTS.budgetStoreUnavailable,
        'the budget store is unavailable; allowing (failClosed disabled)',
        { budgetId: located.budget.id }
      )
      return { ok: true, increments: [] }
    }
  }
}
