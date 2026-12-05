/**
 * @fileoverview The rig the budget-reference sweeper specs share: the retention constants, the log lines the sweep writes, a clock the
 * stores and the sweeper share, and a sweeper wired to in-memory budget and ledger stores.
 * @layer test
 */

import { Logger } from '@nestjs/common'
import type { Budget, UsageStatus } from '../../src/shared'
import { InMemoryBudgetStore } from './in-memory-budget-store'
import { usageRecord } from './budget-fixtures'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { LedgerService } from '../../src/server/services/ledger.service'
import { LOG_EVENTS } from '../../src/server/utils/log-events'
import { BudgetReferenceSweeper } from '../../src/server/enforcement/budget-reference-sweeper'

export const GRACE = 300
export const TTL = 900
export const RETENTION = 7 * 24 * 3600
export const WINDOW = new Date('2026-06-01T00:00:00.000Z')
export const OCCURRED = new Date('2026-06-10T00:00:00.000Z')
export const ZERO = { spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 }
/** The prune-skipped event of a store that cannot spare one tenant, as the sweep writes it. */
export const ALL_LINE = {
  event: LOG_EVENTS.budgetSweepPruneSkipped.event,
  message:
    'ai_tokens.budget_reference_sweep.prune_skipped given-back pruning skipped: an owed marker is older than the retention'
}
/** The prune-skipped event of a tick that keeps the given-back applications of `count` tenants. */
export const TENANT_LINE = (count: number): Record<string, unknown> => ({
  event: LOG_EVENTS.budgetSweepPruneSkipped.event,
  message:
    'ai_tokens.budget_reference_sweep.prune_skipped given-back pruning skipped for some tenants: an owed marker is older than the retention',
  tenants: count
})
/** The settle-failed event of a tick that left `count` references behind. */
export const SETTLE_LINE = (count: number): Record<string, unknown> => ({
  event: LOG_EVENTS.budgetSweepSettleFailed.event,
  message: 'ai_tokens.budget_reference_sweep.settle_failed references a tick could not settle',
  count
})
/** Every object the logger received at warn, in order. */
export const warned = (): Record<string, unknown>[] =>
  (Logger.prototype.warn as jest.Mock).mock.calls.map(([entry]) => entry as Record<string, unknown>)

/** A clock the stores and the sweeper share. */
export function clock(): { now: () => Date; advance: (seconds: number) => void } {
  const state = { at: new Date('2026-06-10T12:00:00.000Z') }
  return {
    now: (): Date => state.at,
    advance: (seconds): void => void (state.at = new Date(state.at.getTime() + seconds * 1000))
  }
}

export interface Rig {
  budgets: InMemoryBudgetStore
  ledgerStore: InMemoryLedgerStore
  sweeper: BudgetReferenceSweeper
  advance: (seconds: number) => void
  now: () => Date
  budget: Budget
}

export async function rig(over: { pageSize?: number; pages?: number } = {}): Promise<Rig> {
  const { now, advance } = clock()
  const budgets = new InMemoryBudgetStore({ now })
  const ledgerStore = new InMemoryLedgerStore(now)
  const budget = await budgets.upsert({
    id: 'b1',
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    window: 'month',
    softThresholds: [],
    policy: 'block'
  })
  const sweeper = new BudgetReferenceSweeper(
    budgets,
    new LedgerService(ledgerStore),
    { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
    now,
    over
  )
  return { budgets, ledgerStore, sweeper, advance, now, budget }
}

/** The references left on every application, as `key/attempt`. */
export function references(store: InMemoryBudgetStore): Promise<string[]> {
  return Promise.resolve(store.heldReferences())
}

export const DELTA = { nanoUsd: 25n, tokens: 100, count: 1 }

/** An application held under `row` by a committed call, with its ledger row, aged past the retention. */
export async function committed(
  r: Rig,
  key: string,
  status: UsageStatus,
  owed = false
): Promise<void> {
  const reference = { key, budgetId: 'b1', attempt: 'a' }
  await r.budgets.consumeWindowOnce(reference, WINDOW, DELTA, {})
  await r.budgets.commitReference(reference)
  const idempotencyKey = key.slice(key.indexOf(':') + 1)
  await r.ledgerStore.append(
    usageRecord({
      tenantId: 't1',
      scope: { type: 'user', id: 'u1' },
      status,
      idempotencyKey,
      occurredAt: OCCURRED
    }),
    'hash',
    undefined,
    owed ? { reason: 'refund' } : undefined
  )
}
