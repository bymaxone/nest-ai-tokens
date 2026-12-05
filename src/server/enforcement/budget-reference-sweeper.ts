/**
 * @fileoverview The sweep of budget references an attempt left behind. A keyed budget movement holds one reference per
 * attempt; an attempt that dies between the take and the commit leaves its reference, and with it the movement, counted
 * for nobody. The sweep lists the references that are older than the grace, looks at the ledger row under each key, and
 * gives each the verdict of `verdictFor`: give it back, rename it to `row`, or leave it. It is idempotent, takes no lock,
 * and a second sweeper only repeats verdicts that already took effect. A tick walks a bounded number of pages from an
 * in-memory cursor that wraps, so the kept `row` references of live calls cannot starve the ones that need a verdict.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { describeError } from '../errors/describe-error'
import { fieldOf, methodOf } from '../utils/field-names'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { guardedStore } from '../utils/guarded-store'
import { settled } from '../utils/host-settled'
import { budgetRow } from '../services/budget-math'
import type { Budget, UsageRecord } from '../../shared'
import type {
  IBudgetStore,
  StaleCursor,
  StaleReference,
  StaleReferenceQuery,
  StaleSelection
} from '../interfaces'
import type { LedgerService } from '../services/ledger.service'
import { judge, kindOf, ledgerKeyOf, lookupOf } from '../services/budget-reference-verdict'

/** The references read per page. */
const PAGE_SIZE = 100
/** The most pages a tick walks for each selection. */
const PAGES_PER_TICK = 5
/** Milliseconds per second. */
const MS_PER_SECOND = 1_000

/** The times the sweep reads. */
export interface BudgetReferenceSweeperOptions {
  /** A reference named by an attempt is judged once it is older than this. */
  graceSeconds: number
  /** The committed reservation of a hold is judged once it is older than this plus the grace. */
  holdTtlSeconds: number
  /** An application that ended, or was given back, is deleted once it is older than this. */
  retentionSeconds: number
}

/** Tuning of the walk, for tests. */
export interface BudgetReferenceSweepTuning {
  pageSize?: number
  pages?: number
}

/** The store's listing of stale references, bound to the store. */
type ListStale = (query: StaleReferenceQuery) => Promise<StaleReference[]>

/** What a walk does with one stale reference, given the budget lookups its page already made. */
type StaleHandler = (
  reference: StaleReference,
  budgets: Map<string, Promise<Budget | null>>
) => Promise<void>

/** The sweep of stale budget references over one budget store and one ledger. */
export class BudgetReferenceSweeper {
  private readonly logger = new Logger(BudgetReferenceSweeper.name)
  private readonly cursors: Record<StaleSelection, StaleCursor | undefined> = {
    attempt: undefined,
    held: undefined,
    retained: undefined
  }
  private readonly pageSize: number
  private readonly pages: number

  private readonly store: IBudgetStore

  constructor(
    store: IBudgetStore,
    private readonly ledger: LedgerService,
    private readonly options: BudgetReferenceSweeperOptions,
    private readonly now: () => Date = (): Date => new Date(),
    tuning: BudgetReferenceSweepTuning = {}
  ) {
    this.store = guardedStore(store)
    const pageSize = fieldOf(tuning, 'pageSize')
    const pages = fieldOf(tuning, 'pages')
    this.pageSize = (pageSize as number | undefined) ?? PAGE_SIZE
    this.pages = (pages as number | undefined) ?? PAGES_PER_TICK
  }

  /** Walk one tick: a bounded number of pages of each selection, one summary line for what could not be settled. */
  async sweep(): Promise<void> {
    const method = methodOf(this.store, 'findStaleReferences')
    const list = method as ListStale | undefined
    if (list === undefined) return
    const failed = { count: 0 }
    const graceMs = this.options.graceSeconds * MS_PER_SECOND
    const now = this.now().getTime()
    const settle = (
      reference: StaleReference,
      budgets: Map<string, Promise<Budget | null>>
    ): Promise<void> => this.settle(reference, budgets)
    await this.walk(list, 'attempt', new Date(now - graceMs), failed, settle)
    await this.walk(
      list,
      'held',
      new Date(now - graceMs - this.options.holdTtlSeconds * MS_PER_SECOND),
      failed,
      settle
    )
    await this.prune(list, new Date(now - this.options.retentionSeconds * MS_PER_SECOND), failed)
    if (failed.count > 0)
      logEvent(
        this.logger,
        LOG_EVENTS.budgetSweepSettleFailed,
        'references a tick could not settle',
        { count: failed.count }
      )
  }

  /** Walk pages of one selection from its cursor; an empty page wraps the cursor to the start and ends the walk. */
  private async walk(
    list: ListStale,
    selection: StaleSelection,
    olderThan: Date,
    failed: { count: number },
    handle: StaleHandler
  ): Promise<void> {
    for (let page = 0; page < this.pages; page++) {
      const after = this.cursors[selection]
      let found: StaleReference[]
      try {
        found = await settled(
          list({
            selection,
            olderThan,
            limit: this.pageSize,
            ...(after === undefined ? {} : { after })
          })
        )
      } catch (error) {
        logEvent(
          this.logger,
          LOG_EVENTS.budgetSweepScanFailed,
          'the listing of stale references failed',
          { error: describeError(error) }
        )
        return
      }
      const last = found[found.length - 1]
      if (last === undefined) {
        this.cursors[selection] = undefined
        return
      }
      this.cursors[selection] = {
        createdAt: last.createdAt,
        key: last.key,
        budgetId: last.budgetId,
        attempt: last.attempt
      }
      await this.handlePage(found, handle, failed)
    }
  }

  /** Handle every reference of one page, sharing one budget lookup per budget; a reference that fails is counted and the rest go on. */
  private async handlePage(
    found: StaleReference[],
    handle: StaleHandler,
    failed: { count: number }
  ): Promise<void> {
    const budgets = new Map<string, Promise<Budget | null>>()
    for (const reference of found) {
      try {
        await handle(reference, budgets)
      } catch {
        failed.count += 1
      }
    }
  }

  /**
   * Delete what no longer protects anything: the applications given back before the retention, and the applications whose
   * committed reference belongs to a row that ended, with no effects owed, once they are older than the retention. A pending
   * hold, a row that still owes effects, a row that cannot be found and a key the table does not know are left alone.
   */
  private async prune(list: ListStale, before: Date, failed: { count: number }): Promise<void> {
    try {
      await this.pruneGivenBack(before)
    } catch {
      failed.count += 1
    }
    if (methodOf(this.store, 'pruneApplication') === undefined) return
    await this.walk(list, 'retained', before, failed, (reference) =>
      this.pruneOne(reference, before)
    )
  }

  /**
   * Delete the applications given back before `before`. A given-back application names no row, so it stays while a row of its
   * tenant still owes effects past the retention: a retry of that row's release would otherwise find no application and give the
   * movement back a second time. The tenants that owe are spared one by one when the store can do that and the listing of their
   * markers is whole; otherwise the pruning waits for every marker.
   */
  private async pruneGivenBack(before: Date): Promise<void> {
    const owing = await this.tenantsOwingBefore(before)
    if (owing === null) {
      const pruneMethod = methodOf(this.store, 'pruneGivenBack')
      const pruneExceptMethod = methodOf(this.store, 'pruneGivenBackExcept')
      const prune = pruneMethod as IBudgetStore['pruneGivenBack']
      const pruneExcept = pruneExceptMethod as IBudgetStore['pruneGivenBackExcept']
      if (prune === undefined && pruneExcept === undefined) return
      if (await this.owesBefore(before))
        logEvent(
          this.logger,
          LOG_EVENTS.budgetSweepPruneSkipped,
          'given-back pruning skipped: an owed marker is older than the retention'
        )
      else if (prune === undefined) await pruneExcept?.(before, this.pageSize, [])
      else await prune(before, this.pageSize)
      return
    }
    if (owing.length > 0)
      logEvent(
        this.logger,
        LOG_EVENTS.budgetSweepPruneSkipped,
        'given-back pruning skipped for some tenants: an owed marker is older than the retention',
        { tenants: owing.length }
      )
    const exceptMethod = methodOf(this.store, 'pruneGivenBackExcept')
    await (exceptMethod as IBudgetStore['pruneGivenBackExcept'])?.(before, this.pageSize, owing)
  }

  /**
   * The tenants of the rows that have owed effects since before `before`, or `null` when they cannot be named: the store cannot
   * spare a tenant, or the listing came back longer than a page and may have left tenants out.
   */
  private async tenantsOwingBefore(before: Date): Promise<string[] | null> {
    if (methodOf(this.store, 'pruneGivenBackExcept') === undefined) return null
    const owed = await this.ledger.findEffectsOwed(before, this.pageSize + 1)
    return owed.length > this.pageSize
      ? null
      : [...new Set(owed.map((item) => item.record.tenantId))]
  }

  /** Delete one application when the row it belongs to ended and owes nothing. */
  private async pruneOne(reference: StaleReference, before: Date): Promise<void> {
    const lookup = lookupOf(reference.key)
    if (lookup === null) return
    const row =
      lookup.by === 'key'
        ? await this.ledger.findByIdempotencyKey(reference.tenantId, lookup.value)
        : await this.ledger.findById(lookup.value)
    if (row?.tenantId !== reference.tenantId || !lookup.ended(row.status)) return
    // A reversal's marker is on the compensating row, which the original names, so both rows are read.
    if (await this.owesEffects(row)) return
    const applicationMethod = methodOf(this.store, 'pruneApplication')
    await (applicationMethod as IBudgetStore['pruneApplication'])?.(reference, before)
  }

  /** Whether any row has owed its effects since before `before`. */
  private async owesBefore(before: Date): Promise<boolean> {
    return (await this.ledger.findEffectsOwed(before, 1)).length > 0
  }

  /** Whether the row, or the compensating row that reversed it, still owes effects. */
  private async owesEffects(row: UsageRecord): Promise<boolean> {
    if ((await this.ledger.findEffectsOwedFor(row.id)) !== null) return true
    return (
      row.reversedByRecordId !== undefined &&
      (await this.ledger.findEffectsOwedFor(row.reversedByRecordId)) !== null
    )
  }

  /** The budget a reference names, read as fields. A native wait, never a chain: the species a chain reads is live and a host could answer for the store. */
  private async budgetOf(reference: StaleReference): Promise<Budget | null> {
    return budgetRow(
      await settled(
        this.store.findBudgetById({ tenantId: reference.tenantId, id: reference.budgetId })
      )
    )
  }

  /** Give one reference its verdict and apply it. */
  private async settle(
    reference: StaleReference,
    budgets: Map<string, Promise<Budget | null>>
  ): Promise<void> {
    const kind = kindOf(reference.key)
    if (kind === null) return
    let budget = budgets.get(reference.budgetId)
    if (budget === undefined) {
      // The row is read as fields, so a key planted on Object.prototype is not one of the budget's: the verdict compares its features and scope with the call's.
      budget = this.budgetOf(reference)
      budgets.set(reference.budgetId, budget)
    }
    const row: UsageRecord | null = await this.ledger.findByIdempotencyKey(
      reference.tenantId,
      ledgerKeyOf(reference.key, kind)
    )
    const verdict = judge(reference, await budget, row)
    if (verdict === 'drop') await this.store.dropReference(reference)
    else if (verdict === 'commit') await this.store.commitReference(reference)
  }
}
