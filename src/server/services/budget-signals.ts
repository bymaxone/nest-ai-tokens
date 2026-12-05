/**
 * @fileoverview Soft-threshold and projection signalling of the budget service,
 * with the per-instance dedupe state that keeps each event once per window (§20).
 * @layer server
 */

import type { BudgetWindowSpend, MeteringContext } from '../interfaces'
import { windowKey } from './budget.keys'
import { limitSnapshot, remainingSnapshot, spendSnapshot, usedFraction } from './budget-math'
import type { BudgetEventHooks } from './budget-hooks'
import type { LocatedWindow } from './budget-counters'

/** Emits threshold and projection events for a located window, deduplicated per instance. */
export class BudgetSignals {
  /** Highest soft-threshold emitted per `(budgetId, windowStartISO)` — per-instance dedupe (§20). */
  private readonly notifiedThreshold = new Map<string, number>()
  /** Windows that have already emitted a projected-exceeded event, per instance. */
  private readonly projected = new Set<string>()

  constructor(
    private readonly events: BudgetEventHooks,
    private readonly now: () => Date
  ) {}

  /** Emit each soft threshold crossed by this delta, once per window (per-instance dedupe). */
  async signalThresholds(
    context: MeteringContext,
    located: LocatedWindow,
    before: BudgetWindowSpend,
    after: BudgetWindowSpend
  ): Promise<void> {
    const key = windowKey(located.budget.id, located.windowStart)
    const fractionBefore = usedFraction(before, located.limits)
    const fractionAfter = usedFraction(after, located.limits)
    const emitted = this.notifiedThreshold.get(key) ?? 0
    for (const threshold of [...located.budget.softThresholds].sort((a, b) => a - b)) {
      if (threshold > emitted && threshold > fractionBefore && threshold <= fractionAfter) {
        await this.emitThreshold(context, located, threshold, fractionAfter, after)
        this.notifiedThreshold.set(key, threshold)
      }
    }
    await this.signalProjection(context, located, fractionAfter)
  }

  /** Emit one `threshold_crossed` event. */
  private emitThreshold(
    context: MeteringContext,
    located: LocatedWindow,
    threshold: number,
    fraction: number,
    after: BudgetWindowSpend
  ): void | Promise<void> {
    return this.events.thresholdCrossed(context.tenantId, located.budget.scope, {
      budgetId: located.budget.id,
      threshold,
      usedFraction: fraction,
      limit: limitSnapshot(located.limits),
      spent: spendSnapshot(after),
      remaining: remainingSnapshot(located.limits, after),
      resetsAt: located.windowEnd
    })
  }

  /** Emit `projected_exceeded` once per window when the burn rate projects crossing before reset. */
  private async signalProjection(
    context: MeteringContext,
    located: LocatedWindow,
    fraction: number
  ): Promise<void> {
    if (located.windowEnd === null || fraction <= 0 || fraction >= 1) return
    const key = windowKey(located.budget.id, located.windowStart)
    if (this.projected.has(key)) return
    const elapsedMs = this.now().getTime() - located.windowStart.getTime()
    if (elapsedMs <= 0) return
    const projectedAt = new Date(located.windowStart.getTime() + elapsedMs / fraction)
    if (projectedAt >= located.windowEnd) return
    this.projected.add(key)
    await this.events.projectedExceeded(context.tenantId, located.budget.scope, {
      budgetId: located.budget.id,
      projectedAt,
      usedFraction: fraction,
      resetsAt: located.windowEnd
    })
  }
}
