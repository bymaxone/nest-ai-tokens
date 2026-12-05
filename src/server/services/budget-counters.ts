/**
 * @fileoverview Live-counter operations of the budget enforcement paths (§10.8):
 * the fast-path pre-check, the signed capture adjustment, and the best-effort
 * rollback. The window row in the store stays authoritative; a counter that fails
 * is logged and never blocks the call.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import type { Budget } from '../../shared'
import type { BudgetDelta, BudgetLimits, IBudgetCounterStore } from '../interfaces'
import { counterDimensions, counterKey, counterTtlSeconds } from './budget.keys'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { dimensionCode } from './budget-math'
import type { FailingDimension } from './budget-math'
import type { CounterIncrement } from './budget-keyed'

/** A budget window located in time. */
export interface LocatedWindow {
  budget: Budget
  windowStart: Date
  windowEnd: Date | null
  limits: BudgetLimits
}

/** The counter fast-path outcome: a hard reject (with its failing dimension) or a pass to the DB. */
export type FastPathResult =
  | { rejected: true; failing: FailingDimension }
  | { rejected: false; increments: CounterIncrement[] }

/**
 * The ceiling used as the limit for an unconditional counter increment (capture ±delta never re-blocks): `2^53 − 1`, the largest
 * integer the Redis Lua doubles hold exactly. A larger limit is answered as out of range by the official Redis store, so every
 * positive adjustment would throw and leave the counter short.
 */
export const UNBOUNDED_COUNTER_LIMIT = 9_007_199_254_740_991n

/** Decrement the live counter of each limited dimension by `delta`, when a counter is bound. */
export async function decrementCounters(
  logger: Logger,
  counter: IBudgetCounterStore | undefined,
  delta: BudgetDelta,
  located: LocatedWindow
): Promise<void> {
  if (counter === undefined) return
  for (const dimension of counterDimensions(delta, located.limits)) {
    await decrCounters(logger, counter, [
      {
        key: counterKey(located.budget.id, located.windowStart, dimension.name),
        amount: dimension.amount
      }
    ])
  }
}

/**
 * Unconditionally move a live counter by a signed capture ±delta (never re-blocks).
 * A positive move uses `incrIfBelow` against the counter ceiling; a `false` result
 * means the increment would pass it (or the backend treats the ceiling as a
 * hard cap), so the counter has DIVERGED from the authoritative DB window — it is
 * then resynced to `authoritative` (the post-adjust window spend) rather than left
 * holding a stale value the fast path would trust. A negative move decrements.
 */
export async function adjustCounter(
  logger: Logger,
  counter: IBudgetCounterStore,
  key: string,
  amount: bigint,
  authoritative: bigint,
  ttl: number
): Promise<void> {
  try {
    if (amount < 1n) {
      await counter.decr(key, -amount)
      return
    }
    if (await counter.incrIfBelow(key, amount, UNBOUNDED_COUNTER_LIMIT, ttl)) return
    await resyncCounter(logger, counter, key, authoritative, ttl)
  } catch {
    logEvent(logger, LOG_EVENTS.budgetCounterAdjustFailed, 'failed to adjust a budget counter', {
      counterKey: key
    })
  }
}

/** Discard a diverged counter and reseed it to the authoritative DB window spend (§10.8). */
async function resyncCounter(
  logger: Logger,
  counter: IBudgetCounterStore,
  key: string,
  authoritative: bigint,
  ttl: number
): Promise<void> {
  await counter.reset(key)
  // The reset cleared the key to zero, and the seed's boolean is not checked: against the ceiling it answers true. A window spend
  // above the counter range is refused by a store that bounds its values, which throws and leaves the counter at zero; the caller
  // logs that as a failed adjustment. A counter below the window only lets the fast path pass, and the database consume that
  // follows is the authoritative block, so no budget is overspent by it.
  await counter.incrIfBelow(key, authoritative, UNBOUNDED_COUNTER_LIMIT, ttl)
  logEvent(
    logger,
    LOG_EVENTS.budgetCounterOverflow,
    'a budget counter overflowed its ceiling; resynced to the database window spend',
    { counterKey: key }
  )
}

/**
 * Try the live-counter fast path. On a hard reject it reports the FAILING dimension
 * (whose `incrIfBelow` returned `false`) so the block raises the correct §16 code
 * — a count/token quota is a 429, not the spend 402 the DB-window default would
 * infer when the counter is ahead of the window row. Otherwise it reports the
 * increments made; an outage gives them back and reports none (the DB decides).
 */
export async function counterFastPath(
  logger: Logger,
  counter: IBudgetCounterStore,
  located: LocatedWindow,
  delta: BudgetDelta
): Promise<FastPathResult> {
  const ttl = counterTtlSeconds(located.windowStart, located.windowEnd)
  const increments: CounterIncrement[] = []
  try {
    for (const dimension of counterDimensions(delta, located.limits)) {
      const key = counterKey(located.budget.id, located.windowStart, dimension.name)
      if (await counter.incrIfBelow(key, dimension.amount, dimension.limit, ttl)) {
        increments.push({ key, amount: dimension.amount })
        continue
      }
      await decrCounters(logger, counter, increments)
      return { rejected: true, failing: dimensionCode(dimension.name) }
    }
    return { rejected: false, increments }
  } catch {
    await decrCounters(logger, counter, increments)
    logEvent(
      logger,
      LOG_EVENTS.budgetCounterFallback,
      'a budget counter is unavailable; falling back to the database',
      { budgetId: located.budget.id }
    )
    return { rejected: false, increments: [] }
  }
}

/** Best-effort counter decrement (rollback); failures are logged, never thrown. */
export async function decrCounters(
  logger: Logger,
  counter: IBudgetCounterStore,
  increments: CounterIncrement[]
): Promise<void> {
  for (const increment of increments) {
    try {
      await counter.decr(increment.key, increment.amount)
    } catch {
      logEvent(
        logger,
        LOG_EVENTS.budgetCounterRollbackFailed,
        'failed to roll back a budget counter',
        { counterKey: increment.key }
      )
    }
  }
}
