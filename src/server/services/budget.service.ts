/**
 * @fileoverview `BudgetService` — multi-dimension budget CRUD, enforcement, and
 * the read-side status query (spec §10). Budgets cap spend/tokens/operation-count
 * per scope per window; windows anchor to calendar UTC or a per-subject `anchorAt`
 * with month-end clamping (§10.1). Unlimited semantics are NORMATIVE (§10.2): no
 * budget row / an absent limit = unlimited, a present `0` = a hard block, negatives
 * are rejected at validation. Every matching budget across the scope hierarchy is
 * checked and consumes INDEPENDENTLY (§10.3). Consumption is race-safe: `'block'`
 * budgets go through the atomic §10.8 `conditionalConsume` (never a check-then-write)
 * and roll back on any partial failure; `'allow'`/`'throttle'` record spend and
 * signal. `reconcileWindow` recomputes a window from the ledger with the SAME §10.7
 * predicate. `upsertBudget`/`removeBudget`/`rotateWindow` are admin-plane mutations
 * the host MUST restrict to privileged roles and that emit `ai_tokens.audit` (§14.4).
 * All money is bigint nano-USD.
 * @layer server
 */

import { Injectable, Logger } from '@nestjs/common'
import type { Budget, BudgetPolicy, BudgetStatus, MeteringScope } from '../../shared'
import type { ResolvedBudgetsOptions } from '../config'
import { filterList, appendTo, mapList } from '../../shared/utils/native-promise'
import { AiTokensException } from '../errors'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import {
  assertBudgetShape,
  assertObject,
  assertOptionalText,
  assertTenant,
  assertTexts
} from '../utils/argument-guards'
import { lookupScope, readDate, readOptionalDate, withStrictDates } from '../utils/date-guards'
import { UPSERT_BUDGET_SHAPE } from '../utils/input-fields'
import { auditOf, readActor, readActorOption } from '../utils/actor'
import type { BudgetCallOptions } from '../interfaces'
import {
  MANAGER_OPTION_NAMES,
  managerNotSupported,
  readManager,
  readManagerOption,
  withoutManager
} from '../utils/budget-manager'
import { effectivePolicy, isBudgetPolicy } from '../utils/enum-guards'
import { isCount, isFraction, isNonNegativeBigint } from '../utils/numeric-guards'
import { counterDimensions, counterKey, counterTtlSeconds, dimensionSpends } from './budget.keys'
import type {
  BudgetDelta,
  BudgetKey,
  BudgetWindowSpend,
  IBudgetStore,
  MeteringContext
} from '../interfaces'
import {
  addSpend,
  budgetInput,
  budgetRow,
  buildStatus,
  featureMatches,
  limitsOf,
  negate
} from './budget-math'
import { COMMITTED_REFERENCE } from '../utils/budget-references'
import {
  keyNamesAnotherCall,
  keyedOf,
  referenceOf,
  type CounterIncrement,
  type Keyed
} from './budget-keyed'
import { adjustCounter, decrCounters, decrementCounters } from './budget-counters'
import type { LocatedWindow } from './budget-counters'
import { budgetAuditFields } from './budget-audit'
import { BudgetSignals } from './budget-signals'
import { BudgetConsumer } from './budget-consumer'
import { BudgetExceededSignals } from './budget-exceeded'
import type { LedgerService } from './ledger.service'
import { recordConsumesBudget } from './budget-predicate'
import { resetsAtFor, windowStartFor } from '../utils/window-anchor'
import { assertWindowKind } from '../utils/window-kind'
import { callerRefusalArgument, markCallerRefusal } from '../../shared/utils/caller-refusal'
import { guardedStore } from '../utils/guarded-store'
import { NOOP_BUDGET_HOOKS } from './budget-hooks'
import type { BudgetEventHooks } from './budget-hooks'

export type { BudgetEventHooks }

/** The resolved budget settings the service consumes (the enabled half of the union). */
export type BudgetServiceOptions = Extract<ResolvedBudgetsOptions, { enabled: true }>

/** Input to {@link BudgetService.upsertBudget}: `softThresholds`/`policy` default from options. */
export type UpsertBudgetInput = Omit<Budget, 'id' | 'createdAt' | 'softThresholds' | 'policy'> & {
  id?: string
  softThresholds?: number[]
  policy?: BudgetPolicy
  /** Who made the change, for the audit event only; see {@link AdminCallOptions.actor}. */
  actor?: string
}

/** A zero window-spend snapshot. */
const ZERO_SPEND: BudgetWindowSpend = { spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 }

/** A recorded consumption, kept for rollback on a partial multi-budget failure. */
interface Consumed {
  located: LocatedWindow
  delta: BudgetDelta
  increments: CounterIncrement[]
  /** The application the consumption was recorded under, so a rollback drops the reference this attempt took. */
  keyed: Keyed | undefined
}

/**
 * Multi-dimension budget CRUD, enforcement, and read-side status queries.
 * Budgets cap spend/tokens/operation-count per scope per window; unlimited
 * semantics are NORMATIVE (no row = no budget; 0 = block all). See file overview.
 */
@Injectable()
export class BudgetService {
  private readonly logger = new Logger(BudgetService.name)

  /**
   * @param store The budget persistence port.
   * @param ledger The ledger service (reconcileWindow reads the source of truth).
   * @param options The resolved budget settings (policy, thresholds, throttle callback).
   * @param now The injected clock.
   * @param events The event hooks; the module wires them to the dispatcher.
   */
  private readonly store: IBudgetStore
  private readonly signals: BudgetSignals
  private readonly consumer: BudgetConsumer
  private readonly exceeded: BudgetExceededSignals

  constructor(
    store: IBudgetStore,
    private readonly ledger: LedgerService,
    private readonly options: BudgetServiceOptions,
    private readonly now: () => Date = (): Date => new Date(),
    private readonly events: BudgetEventHooks = NOOP_BUDGET_HOOKS
  ) {
    this.store = guardedStore(store)
    this.signals = new BudgetSignals(events, () => this.now())
    this.consumer = new BudgetConsumer(this.store, options, this.logger)
    this.exceeded = new BudgetExceededSignals(events, options, this.logger)
  }

  /**
   * Create or replace a budget (ADMIN PLANE — §14.4; restrict to privileged roles).
   * Applies the §10.2 normative validation and emits `ai_tokens.audit`. A name the input does not take is refused;
   * `createdAt`, which a stored budget carries, is tolerated and dropped.
   *
   * @param request The budget definition (`softThresholds`/`policy` default from options).
   * @returns The stored budget.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` on a negative limit, no limit dimension, a threshold outside `(0, 1]`, or a window kind that is not `'day'`, `'week'`, `'month'`, `'total'` or `{ customSeconds }` with a positive whole number of seconds up to 3153600000.
   */
  async upsertBudget(request: UpsertBudgetInput): Promise<Budget> {
    assertObject('input', request)
    const input = withStrictDates(request, UPSERT_BUDGET_SHAPE, ['anchorAt', 'expiresAt'])
    const actor = readActor(input.actor)
    assertBudgetShape(input)
    assertTenant(input.tenantId)
    this.assertLimits(input)
    assertWindowKind(input.window)
    const managedBy = readManager(input.managedBy)
    if (managedBy !== undefined && typeof this.store.replaceManaged !== 'function')
      throw managerNotSupported('replaceManaged')
    const given: unknown = input.policy
    if (given !== undefined && given !== null && !isBudgetPolicy(given))
      throw invalid('policy must be one of block, throttle or allow')
    const softThresholds = input.softThresholds ?? [...this.options.alertThresholds]
    if (!Array.isArray(softThresholds) || !(softThresholds as unknown[]).every(isFraction))
      throw invalid('softThresholds must be a list of numbers within (0, 1]', 'softThresholds')
    const existing = await this.existingOf(input.tenantId, input.id)
    // The manager travels beside the definition, never in it: only `replaceManaged` writes one.
    const definition = budgetInput(
      withoutManager({
        ...input,
        softThresholds,
        policy: input.policy ?? this.options.defaultPolicy,
        createdAt: this.now()
      })
    )
    const { budget, previous } = await this.saved(definition, existing, managedBy)
    // The caller named no id when the store, not the caller, answered another tenant's row: that is the store's fault.
    if (
      budget.tenantId !== input.tenantId ||
      (previous !== null && previous.tenantId !== input.tenantId)
    )
      throw unavailableBudgetId(input.id === undefined ? undefined : 'id')
    await auditOf(
      this.events,
      'ai_tokens.budget.upserted',
      {
        tenantId: budget.tenantId,
        budgetId: budget.id,
        created: previous === null,
        ...budgetAuditFields(budgetRow(budget)),
        ...(previous === null ? {} : { previous: budgetAuditFields(previous) })
      },
      actor
    )
    return budget
  }

  /** The row the caller's id names, read before the save; another tenant's row is refused as an id that is not available. */
  private async existingOf(tenantId: string, id: string | undefined): Promise<Budget | null> {
    if (id === undefined) return null
    const existing = budgetRow(await this.store.findBudgetById({ tenantId, id }))
    if (existing !== null && existing.tenantId !== tenantId) throw unavailableBudgetId('id')
    return existing
  }

  /** The save: through the store's `replace` when it has one, which answers the row its own write replaced; otherwise through `upsert`, with the row read before it. */
  private async saved(
    definition: Parameters<IBudgetStore['upsert']>[0],
    existing: Budget | null,
    managedBy: string | undefined
  ): Promise<{ budget: Budget; previous: Budget | null }> {
    if (managedBy !== undefined && typeof this.store.replaceManaged === 'function') {
      const saved = await this.store.replaceManaged(definition, managedBy)
      return { budget: saved.budget, previous: budgetRow(saved.previous ?? null) }
    }
    if (typeof this.store.replace !== 'function')
      return { budget: await this.store.upsert(definition), previous: existing }
    const { budget, previous } = await this.store.replace(definition)
    return { budget, previous: budgetRow(previous ?? null) }
  }

  /**
   * Delete a budget (ADMIN PLANE — §14.4). Emits `ai_tokens.audit`.
   *
   * @param budgetId The budget id.
   * @param tenantId The owning tenant (audit context).
   * @param options The actor behind the call, for the audit event.
   * @returns `true` once the budget was removed and audited, `false` for an id the tenant does not have; on a store without `removeManaged`, two callers that both read it before either removes may both get `true`; with it the second gets `false`.
   *
   * The audit event names the row that was removed. With a store that has `removeManaged` (`PrismaAiTokensStore` does) that is the row locked by the removal itself, so a save that landed before it is shown. Without it, the row was read before the removal, and a save that lands between the read and the removal makes the event show the limits the budget had before that save.
   */
  async removeBudget(
    budgetId: string,
    tenantId: string,
    options?: BudgetCallOptions
  ): Promise<boolean> {
    assertTexts({ budgetId })
    assertTenant(tenantId)
    const actor = readActorOption(options, MANAGER_OPTION_NAMES)
    const managedBy = readManagerOption(options)
    // A budget of another tenant answers as an unknown id does: nothing is removed and nothing is audited.
    const removed = await this.removedRow({ tenantId, id: budgetId }, managedBy)
    if (removed === null) return false
    await auditOf(
      this.events,
      'ai_tokens.budget.removed',
      { tenantId, budgetId, ...budgetAuditFields(removed) },
      actor
    )
    return true
  }

  /**
   * List budgets applicable to a scope (the exact scope plus tenant-wide budgets).
   * Defaults to the tenant scope when no scope is supplied.
   *
   * @param tenantId The owning tenant.
   * @param scope The scope to list for; defaults to tenant-wide.
   * @returns The applicable budgets.
   */
  list(tenantId: string, scope?: MeteringScope): Promise<Budget[]> {
    return this.matching(tenantId, scope ?? { type: 'tenant', id: tenantId })
  }

  /**
   * Force a fresh window now (or at `newWindowStart`) and re-anchor the budget so
   * subsequent windows follow the new cycle (ADMIN PLANE — §14.4). Emits
   * `ai_tokens.audit`.
   *
   * @param budgetId The budget id.
   * @param tenantId The owning tenant; a budget of another tenant answers as an unknown id.
   * @param newWindowStart The new window start; defaults to now.
   * @param options The actor behind the call, for the audit event.
   * @returns The budget as the store holds it once re-anchored.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the budget does not exist.
   */
  async rotateWindow(
    budgetId: string,
    tenantId: string,
    newWindowStart?: Date,
    options?: BudgetCallOptions
  ): Promise<Budget> {
    assertTexts({ budgetId })
    assertTenant(tenantId)
    const actor = readActorOption(options, MANAGER_OPTION_NAMES)
    const managedBy = readManagerOption(options)
    const requested = readOptionalDate('newWindowStart', newWindowStart)
    if (managedBy !== undefined && typeof this.store.rotate !== 'function')
      throw managerNotSupported('rotate')
    const key = { tenantId, id: budgetId }
    const budget = await this.requireBudget(key)
    const start = requested ?? this.now()
    // Anchored at `start`, every window kind starts at `start`, so the row the store locked cannot change it.
    const windowStart = windowStartFor({ ...budget, anchorAt: start }, start)
    const stored = await this.moved(key, budget, start, windowStart, managedBy)
    const counter = this.options.counter
    if (counter !== undefined) {
      for (const dimension of counterDimensions(
        { nanoUsd: 1n, tokens: 1, count: 1 },
        limitsOf(stored)
      )) {
        try {
          await counter.reset(counterKey(budgetId, windowStart, dimension.name))
        } catch {
          logEvent(
            this.logger,
            LOG_EVENTS.budgetCounterResetFailed,
            'failed to reset a budget counter',
            { budgetId }
          )
        }
      }
    }
    await auditOf(
      this.events,
      'ai_tokens.budget.rotated',
      {
        tenantId: budget.tenantId,
        budgetId,
        windowStart: start.toISOString(),
        ...(stored.managedBy === undefined ? {} : { managedBy: stored.managedBy })
      },
      actor
    )
    return stored
  }

  /**
   * Write the new anchor and the new window start. A store with `rotate` does both in one write that changes nothing else of the row,
   * for every rotation. Without it the budget read is saved whole with its new anchor, and the window start is set after, which is
   * the path of a call that names no manager.
   */
  private async moved(
    key: BudgetKey,
    budget: Budget,
    anchorAt: Date,
    windowStart: Date,
    managedBy: string | undefined
  ): Promise<Budget> {
    if (typeof this.store.rotate === 'function') {
      const row = budgetRow(await this.store.rotate(key, { anchorAt, windowStart, managedBy }))
      // A row that is gone, or that is not the tenant's, answers as an unknown budget does.
      if (row?.tenantId !== key.tenantId) throw invalid('the budget does not exist', 'budgetId')
      return row
    }
    let stored: Budget
    try {
      stored = await this.store.upsert(budgetInput(withoutManager({ ...budget, anchorAt })))
    } catch (error: unknown) {
      // The id here is the caller's `budgetId`: a store that finds it taken since the read names it so.
      throw callerRefusalArgument(error) === undefined ? error : unavailableBudgetId('budgetId')
    }
    await this.store.setWindowStart(key, windowStart)
    return stored
  }

  /**
   * Consume every matching budget for a metered call (§10.3/§10.8). `'block'`
   * budgets use the atomic conditional consume and roll back all prior consumption
   * on a shortfall (throwing the dimension's typed error); `'allow'`/`'throttle'`
   * budgets record the spend and signal. Called by the hold/record enforcement paths.
   *
   * @param context The metering context (payer scope, feature — trusted input).
   * @param delta The spend to consume across the three dimensions.
   * @param at The instant that locates the windows to charge; defaults to now. A back-dated record is
   *   charged to its own window, so its rollback and reversal release the window it consumed.
   * @param key What caused the consumption: with a key, each budget's window moves once however many attempts or
   *   instances run it, and {@link release} with the same key gives that movement back. Without one it moves every time.
   * @param attempt The attempt that consumes, unique per attempt: it holds a reference on each budget's application, and a
   *   failed attempt gives back its own reference only, so the movement goes back when its last reference goes. Omitted, the
   *   movement is held by a ledger row (the committed reference).
   * @throws {AiTokensException} `AI_TOKENS_BUDGET_EXCEEDED` (402, cost) or `AI_TOKENS_QUOTA_EXCEEDED` (429, tokens/count) when a `'block'` budget is exhausted.
   */
  async consume(
    context: MeteringContext,
    delta: BudgetDelta,
    at?: Date,
    key?: string,
    attempt?: string
  ): Promise<void> {
    // The key and the attempt are the primary key of the application and of the reference rows.
    assertOptionalText('key', key)
    assertOptionalText('attempt', attempt)
    const windows = await this.matchingWindows(context.tenantId, context.scope, context.feature, at)
    const consumed: Consumed[] = []
    for (const located of windows) {
      const before =
        (await this.store.getWindow(located.budget.id, located.windowStart)) ?? ZERO_SPEND
      await this.applyConsumption(context, located, delta, before, consumed, keyedOf(key, attempt))
    }
  }

  /**
   * Release a previously-consumed delta across every matching budget (capture
   * delta, hold release, reversal). Best-effort signed subtraction.
   *
   * @param context The metering context.
   * @param delta The spend to release.
   * @param at The instant that locates the windows to release; defaults to now. A hold settles at its own
   *   `occurredAt`, so a settlement after a window boundary releases the window the hold consumed.
   * @param key The key {@link consume} recorded the movement under: each window drops the reference of `attempt`, and the
   *   movement goes back, from the window it moved, when that was its last reference. A window with no application at all
   *   (one that predates keys) is released by `delta` once, under a key of its own, when `attempt` is the committed reference.
   * @param attempt The attempt whose reference is dropped; omitted, the committed reference of the ledger row.
   */
  async release(
    context: MeteringContext,
    delta: BudgetDelta,
    at?: Date,
    key?: string,
    attempt?: string
  ): Promise<void> {
    // The key and the attempt are the primary key of the application and of the reference rows.
    assertOptionalText('key', key)
    assertOptionalText('attempt', attempt)
    const windows = await this.matchingWindows(context.tenantId, context.scope, context.feature, at)
    const counter = this.options.counter
    const keyed = keyedOf(key, attempt)
    for (const located of windows) {
      if (keyed !== undefined) {
        const outcome = await this.store.dropReference(referenceOf(keyed, located.budget.id))
        if (outcome === 'unapplied') await decrementCounters(this.logger, counter, delta, located)
        if (outcome !== 'absent' || keyed.attempt !== COMMITTED_REFERENCE) continue
      }
      await this.adjustWindowOf(
        located,
        negate(delta),
        keyed === undefined
          ? undefined
          : { key: `release:${keyed.key}`, attempt: COMMITTED_REFERENCE }
      )
    }
  }

  /**
   * Make the reference of `attempt` the committed one on every matching budget, once the call's ledger row stands. A
   * reference that was reclaimed while the call was in flight is taken again, and the movement counted without limits:
   * the spend has happened, so a committed call is always counted and never fails here.
   *
   * @param context The metering context.
   * @param delta The spend the call consumed.
   * @param at The instant that located the windows when the call consumed.
   * @param key The key the call consumed under.
   * @param attempt The attempt that consumed.
   */
  async commit(
    context: MeteringContext,
    delta: BudgetDelta,
    at: Date,
    key: string,
    attempt: string
  ): Promise<void> {
    assertTexts({ key, attempt })
    const windows = await this.matchingWindows(context.tenantId, context.scope, context.feature, at)
    for (const located of windows) {
      const outcome = await this.store.commitReference(
        referenceOf({ key, attempt }, located.budget.id)
      )
      // The sweeper that reclaimed the reference moved the window and no counter, so the counter still holds the movement: only the window takes it again.
      if (outcome === 'gone')
        await this.adjustWindowOf(located, delta, { key, attempt: COMMITTED_REFERENCE }, false)
    }
  }

  /**
   * Apply a SIGNED spend delta to every matching budget window WITHOUT enforcement
   * — the capture settlement ±delta (§11.2). A positive delta records extra spend
   * (actual above the hold estimate), a negative delta releases (actual below);
   * capture NEVER re-blocks, so this never throws a budget/quota error. Keeps the
   * live counter in sync (increment/decrement per dimension sign).
   *
   * @param context The metering context (payer scope, feature).
   * @param delta The signed spend delta across the three dimensions.
   * @param at The instant that locates the windows to adjust; defaults to now. A capture settles at the hold's
   *   `occurredAt`, so a settlement after a window boundary adjusts the window the hold consumed.
   * @param key What causes the adjustment (a settlement of one record): each window moves once however many times it runs.
   */
  async adjust(
    context: MeteringContext,
    delta: BudgetDelta,
    at?: Date,
    key?: string
  ): Promise<void> {
    assertOptionalText('key', key)
    const windows = await this.matchingWindows(context.tenantId, context.scope, context.feature, at)
    for (const located of windows)
      await this.adjustWindowOf(
        located,
        delta,
        key === undefined ? undefined : { key, attempt: COMMITTED_REFERENCE }
      )
  }

  /** Move one budget window by a signed delta, once per application when keyed, and keep its live counter in step unless `moveCounter` is false. */
  private async adjustWindowOf(
    located: LocatedWindow,
    delta: BudgetDelta,
    keyed?: Keyed,
    moveCounter = true
  ): Promise<void> {
    const counter = this.options.counter
    const before =
      (await this.store.getWindow(located.budget.id, located.windowStart)) ?? ZERO_SPEND
    if (keyed === undefined)
      await this.store.adjustWindow(located.budget.id, located.windowStart, delta)
    else {
      const outcome = await this.store.adjustWindowOnce(
        referenceOf(keyed, located.budget.id),
        located.windowStart,
        delta
      )
      if (outcome === 'mismatch') throw keyNamesAnotherCall()
      if (outcome === 'replayed') return
    }
    if (counter === undefined || !moveCounter) return
    const spends = dimensionSpends(addSpend(before, delta))
    const ttl = counterTtlSeconds(located.windowStart, located.windowEnd)
    for (const dimension of counterDimensions(delta, located.limits)) {
      const key = counterKey(located.budget.id, located.windowStart, dimension.name)
      await adjustCounter(this.logger, counter, key, dimension.amount, spends[dimension.name], ttl)
    }
  }

  /**
   * Recompute a window's counters from the ledger using the §10.7 predicate — the
   * ledger is the reconcilable source of truth; the window row is a cache.
   *
   * @param budgetId The budget id.
   * @param tenantId The owning tenant; a budget of another tenant answers as an unknown id.
   * @param windowStart A window start for the budget.
   */
  async reconcileWindow(budgetId: string, tenantId: string, windowStart: Date): Promise<void> {
    assertTexts({ budgetId })
    assertTenant(tenantId)
    windowStart = readDate('windowStart', windowStart)
    const budget = await this.requireBudget({ tenantId, id: budgetId })
    const windowEnd = resetsAtFor(budget, windowStart)
    const upperBound = windowEnd !== null ? { to: windowEnd } : {}
    const filter = { tenantId: budget.tenantId, from: windowStart, ...upperBound }
    const records = await this.ledger.query(filter)
    const computed: BudgetWindowSpend = { spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 }
    for (const record of records) {
      if (!recordConsumesBudget(record, budget, windowStart, windowEnd)) continue
      computed.spentNanoUsd += record.billedCostNanoUsd
      computed.spentTokens += record.totalTokens
      // A compensating record undoes the count of the original it reverses, as the live release does.
      computed.spentCount += record.reversesRecordId === undefined ? 1 : -1
    }
    const current = (await this.store.getWindow(budgetId, windowStart)) ?? ZERO_SPEND
    await this.store.adjustWindow(budgetId, windowStart, {
      nanoUsd: computed.spentNanoUsd - current.spentNanoUsd,
      tokens: computed.spentTokens - current.spentTokens,
      count: computed.spentCount - current.spentCount
    })
  }

  /**
   * The read-side "how much is left" query across every matching budget (§10.6) —
   * the usage-meter data source. Reads live window rows (documented freshness
   * trade-off; no counter read).
   *
   * @param tenantId The owning tenant.
   * @param scope The scope to report for.
   * @returns One {@link BudgetStatus} per matching budget.
   * @example
   * const budgets = await budgetService.status(tenantId, scope)
   * res.json(toJsonSafe(budgets)) // bigint fields become decimal strings (§15.5)
   */
  async status(tenantId: string, scope: MeteringScope): Promise<BudgetStatus[]> {
    const budgets = await this.matching(tenantId, scope)
    const statuses: BudgetStatus[] = []
    for (const budget of budgets) {
      const windowStart = windowStartFor(budget, this.now())
      const spend = (await this.store.getWindow(budget.id, windowStart)) ?? ZERO_SPEND
      appendTo(statuses, buildStatus(budget, windowStart, resetsAtFor(budget, windowStart), spend))
    }
    return statuses
  }

  /** Apply consumption for one located window (throws through {@link blockExceeded} on a hard shortfall). */
  private async applyConsumption(
    context: MeteringContext,
    located: LocatedWindow,
    delta: BudgetDelta,
    before: BudgetWindowSpend,
    consumed: Consumed[],
    keyed?: Keyed
  ): Promise<void> {
    let increments: CounterIncrement[] = []
    let replayed: boolean
    if (effectivePolicy(located.budget.policy) === 'block') {
      const result = await this.consumer.guardedConsume(located, delta, keyed)
      if (!result.ok) {
        await this.rollback(consumed)
        if (result.mismatch === true) throw keyNamesAnotherCall()
        await this.exceeded.blockExceeded(context, located, before, delta, result.failing)
      }
      increments = result.increments
      replayed = result.replayed === true
    } else {
      replayed = await this.adjustForConsume(located, delta, keyed, consumed)
      if (!replayed) await this.exceeded.softOverLimit(context, located, before, delta)
    }
    // Every budget this attempt holds a reference on is kept for the rollback of a later budget's block, which drops only these references.
    consumed.push({ located, delta, increments, keyed })
    // A replayed application moved nothing, so there is no new spend to signal.
    if (!replayed)
      await this.signals.signalThresholds(context, located, before, addSpend(before, delta))
  }

  /** Record the spend of a non-blocking budget; whether this application had already moved the window. */
  private async adjustForConsume(
    located: LocatedWindow,
    delta: BudgetDelta,
    keyed: Keyed | undefined,
    consumed: Consumed[]
  ): Promise<boolean> {
    if (keyed === undefined) {
      await this.store.adjustWindow(located.budget.id, located.windowStart, delta)
      return false
    }
    const outcome = await this.store.adjustWindowOnce(
      referenceOf(keyed, located.budget.id),
      located.windowStart,
      delta
    )
    if (outcome === 'mismatch') {
      await this.rollback(consumed)
      throw keyNamesAnotherCall()
    }
    return outcome === 'replayed'
  }

  /** The matching, feature-relevant budgets located in the current window. */
  private async matchingWindows(
    tenantId: string,
    scope: MeteringScope,
    feature: string,
    at?: Date
  ): Promise<LocatedWindow[]> {
    const given = readOptionalDate('at', at)
    const budgets = await this.matching(tenantId, scope)
    const now = given ?? this.now()
    return budgets
      .filter((budget) => featureMatches(budget.features, feature))
      .map((budget) => {
        const windowStart = windowStartFor(budget, now)
        return {
          budget,
          windowStart,
          windowEnd: resetsAtFor(budget, windowStart),
          limits: limitsOf(budget)
        }
      })
  }

  /** Undo every recorded consumption (signed DB subtraction + live-counter decrement). */
  private async rollback(consumed: Consumed[]): Promise<void> {
    const counter = this.options.counter
    for (const entry of consumed) {
      if (entry.keyed !== undefined) {
        // The movement goes back, and its counter with it, only when this was the last reference on it.
        if (
          (await this.store.dropReference(referenceOf(entry.keyed, entry.located.budget.id))) ===
          'unapplied'
        )
          await decrementCounters(this.logger, counter, entry.delta, entry.located)
        continue
      }
      await this.store.adjustWindow(
        entry.located.budget.id,
        entry.located.windowStart,
        negate(entry.delta)
      )
      if (counter !== undefined) await decrCounters(this.logger, counter, entry.increments)
    }
  }

  /**
   * Remove the budget of `key` and answer the row removed, or `null` when the tenant has none. A store with `removeManaged` locks the
   * row, checks the manager and deletes in one write, for every removal; without it a removal that names a manager is refused.
   */
  private async removedRow(key: BudgetKey, managedBy: string | undefined): Promise<Budget | null> {
    if (typeof this.store.removeManaged === 'function') {
      const row = budgetRow(await this.store.removeManaged(key, managedBy))
      return row?.tenantId === key.tenantId ? row : null
    }
    if (managedBy !== undefined) throw managerNotSupported('removeManaged')
    const found = await this.findOwned(key)
    if (found !== null) await this.store.remove(key)
    return found
  }

  /** Load a budget by id or throw an invalid-config error. */
  private async requireBudget(key: BudgetKey): Promise<Budget> {
    const budget = await this.findOwned(key)
    if (budget === null) throw invalid('the budget does not exist', 'budgetId')
    return budget
  }

  /** The budget of the tenant for `key`, or `null`; a store that returns another tenant's budget is not believed. The row is copied as fields before its tenant is compared, so a tenant planted on Object.prototype is not the row's. */
  private async findOwned(key: BudgetKey): Promise<Budget | null> {
    const budget = budgetRow(await this.store.findBudgetById(key))
    return budget?.tenantId === key.tenantId ? budget : null
  }

  /** The tenant's budgets that apply to `scope`; a store that returns another tenant's budget is not believed. */
  private async matching(tenantId: string, scope: MeteringScope): Promise<Budget[]> {
    const rows = await this.store.findMatching(tenantId, lookupScope(tenantId, scope))
    // An answer that is no array is not read as an empty list: no budget row means unlimited, so the call fails closed instead.
    if (!Array.isArray(rows))
      throw invalid('the store answered the budgets of a tenant with something that is no list')
    return filterList(
      mapList(rows, (row) => budgetRow(row)),
      (budget) => budget.tenantId === tenantId
    )
  }

  /** Validate the §10.2 limit rules: no negatives and at least one limit dimension. */
  private assertLimits(input: UpsertBudgetInput): void {
    if (input.limitNanoUsd !== undefined && !isNonNegativeBigint(input.limitNanoUsd)) {
      throw invalid('limitNanoUsd must be a bigint from 0 to 9223372036854775807 (§10.2)')
    }
    for (const [name, value] of [
      ['limitTokens', input.limitTokens],
      ['limitCount', input.limitCount]
    ] as const) {
      if (value !== undefined && !isCount(value))
        throw invalid(`${name} must be a whole number of 0 or more (§10.2)`)
    }
    if (
      input.limitNanoUsd === undefined &&
      input.limitTokens === undefined &&
      input.limitCount === undefined
    ) {
      throw invalid('a budget must define at least one limit dimension', 'limit')
    }
  }
}

/** The refusal of a budget id another tenant owns: a config error that does not say whose it is. */
function unavailableBudgetId(argument?: string): AiTokensException {
  return invalid('budget id is not available', argument)
}

/** Build the invalid-config exception with an actionable reason. */
function invalid(reason: string, argument?: string): AiTokensException {
  const error = new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
  return argument === undefined ? error : markCallerRefusal(error, argument)
}
