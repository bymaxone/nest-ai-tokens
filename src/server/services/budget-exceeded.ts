/**
 * @fileoverview The `exceeded` announcements of `BudgetService`: the hard block that throws the dimension's typed
 * error, the `allow` signal, and the throttle with its host callback.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import type { BudgetWindowSpend, BudgetDelta, MeteringContext } from '../interfaces'
import { AiTokensException } from '../errors'
import { absorbHostCallAndWait } from '../utils/absorb-host-call'
import { suppliedDetails } from '../utils/detail-text'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import type { BudgetServiceOptions } from './budget.service'
import type { LocatedWindow } from './budget-counters'
import type { BudgetEventHooks } from './budget-hooks'
import {
  addSpend,
  buildStatus,
  failingDimension,
  failingDimensionOrNull,
  limitSnapshot,
  spendSnapshot
} from './budget-math'
import type { FailingDimension } from './budget-math'

/** Announces what a budget's policy does when a consume would pass its limit. */
export class BudgetExceededSignals {
  constructor(
    private readonly events: BudgetEventHooks,
    private readonly options: BudgetServiceOptions,
    private readonly logger: Logger
  ) {}

  /**
   * Emit `exceeded` and throw the dimension's typed error for a blocked budget. The
   * failing dimension is threaded from the counter fast-path reject when it decided
   * the block; the DB conditional-consume path passes none, so it defaults to the
   * over-limit dimension of the DB window spend — both routes map to the same §16 code.
   */
  async blockExceeded(
    context: MeteringContext,
    located: LocatedWindow,
    before: BudgetWindowSpend,
    delta: BudgetDelta,
    failing: FailingDimension = failingDimension(addSpend(before, delta), located.limits)
  ): Promise<never> {
    await this.events.exceeded(context.tenantId, located.budget.scope, {
      budgetId: located.budget.id,
      policy: 'block',
      dimension: failing.dimension,
      limit: limitSnapshot(located.limits),
      spent: spendSnapshot(before),
      resetsAt: located.windowEnd
    })
    throw new AiTokensException(
      failing.code,
      undefined,
      suppliedDetails({ budgetId: located.budget.id, dimension: failing.dimension })
    )
  }

  /** Signal an over-limit `'allow'`/`'throttle'` budget (records spend, never throws). */
  async softOverLimit(
    context: MeteringContext,
    located: LocatedWindow,
    before: BudgetWindowSpend,
    delta: BudgetDelta
  ): Promise<void> {
    const failing = failingDimensionOrNull(addSpend(before, delta), located.limits)
    if (failing === null) return
    if (located.budget.policy === 'throttle') {
      await this.throttle(context, located, before, failing.dimension)
      return
    }
    await this.events.exceeded(context.tenantId, located.budget.scope, {
      budgetId: located.budget.id,
      policy: 'allow',
      dimension: failing.dimension,
      limit: limitSnapshot(located.limits),
      spent: spendSnapshot(before),
      resetsAt: located.windowEnd
    })
  }

  /** Announce the throttle as `exceeded`, then invoke the host throttle callback (or warn + allow when none is configured). */
  private async throttle(
    context: MeteringContext,
    located: LocatedWindow,
    before: BudgetWindowSpend,
    dimension: 'cost' | 'tokens' | 'count'
  ): Promise<void> {
    await this.announceThrottled(context, located, before, dimension)
    const status = buildStatus(located.budget, located.windowStart, located.windowEnd, before)
    if (this.options.onThrottle === undefined) {
      logEvent(
        this.logger,
        LOG_EVENTS.throttleNoCallback,
        "a budget was exceeded with policy 'throttle' but no onThrottle callback is configured",
        { budgetId: located.budget.id }
      )
      return
    }
    const onThrottle = this.options.onThrottle
    await absorbHostCallAndWait(this.logger, LOG_EVENTS.onThrottleFailed, () =>
      onThrottle({ context, budget: located.budget, status })
    )
  }

  /** Emit `exceeded` for a throttled budget. A hook that fails never turns the allowed consume into a failure or skips the callback. */
  private async announceThrottled(
    context: MeteringContext,
    located: LocatedWindow,
    before: BudgetWindowSpend,
    dimension: 'cost' | 'tokens' | 'count'
  ): Promise<void> {
    try {
      await this.events.exceeded(context.tenantId, located.budget.scope, {
        budgetId: located.budget.id,
        policy: 'throttle',
        dimension,
        limit: limitSnapshot(located.limits),
        spent: spendSnapshot(before),
        resetsAt: located.windowEnd
      })
    } catch {
      // The dispatcher behind the hook logs its own failures; the throttle goes on.
    }
  }
}
